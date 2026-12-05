import fs from "node:fs";
import path from "node:path";
import { cleanupGitWorktree, cleanupTaskCheckpoints } from "../gate/index.js";
import { assertSafeSegment, deriveTaskStatus, type KilnStore } from "../store/index.js";
import { findOverlappingDirtyPaths } from "./deliver-merge-diagnostics.js";
import { runGitCommand } from "./orchestrator-git.js";

export interface ExecuteAtomicFastForwardMergeParams {
  taskId: string;
  mergeTargetDir: string;
  baseRef: string;
  allowSelectiveStash?: boolean;
  cardTitle?: string;
  worktreePath?: string;
}

export type AtomicFastForwardMergeResult =
  | {
      ok: true;
      deliverRef: string;
      strategy: "update_ref" | "ff_only";
      stashedFiles: string[];
    }
  | {
      ok: false;
      kind: "local_overlap" | "git_failed";
      overlappingFiles: string[];
      errorMessage: string;
    };

async function maybeCreateSquashedDeliveryCommit(params: {
  taskId: string;
  mergeTargetDir: string;
  oldBaseRef: string;
  rawTaskHead: string;
  cardTitle?: string;
}): Promise<{ head: string; isAncestor: boolean }> {
  const { taskId, mergeTargetDir, oldBaseRef, rawTaskHead, cardTitle } = params;
  const isAncestor = await runGitCommand([
    "-C",
    mergeTargetDir,
    "merge-base",
    "--is-ancestor",
    oldBaseRef,
    rawTaskHead,
  ])
    .then(() => true)
    .catch(() => false);
  if (!isAncestor) {
    return { head: rawTaskHead, isAncestor: false };
  }

  const aheadCount = Number(
    (
      await runGitCommand([
        "-C",
        mergeTargetDir,
        "rev-list",
        "--count",
        `${oldBaseRef}..${rawTaskHead}`,
      ]).catch(() => "0")
    ).trim(),
  );
  if (aheadCount <= 1) {
    return { head: rawTaskHead, isAncestor: true };
  }

  const headSubject = (
    await runGitCommand(["-C", mergeTargetDir, "log", "-1", "--format=%s", rawTaskHead]).catch(
      () => "",
    )
  ).trim();
  const treeSha = (
    await runGitCommand(["-C", mergeTargetDir, "rev-parse", `${rawTaskHead}^{tree}`])
  ).trim();
  const cleanTitle = cardTitle?.trim();
  const cleanSubject = headSubject.replace(/\s*\(round \d+\)\s*$/, "").trim();
  const commitMsg = cleanTitle
    ? `kiln(${taskId}): ${cleanTitle}`
    : cleanSubject || `kiln(${taskId}): deliver`;
  const squashed = (
    await runGitCommand([
      "-C",
      mergeTargetDir,
      "commit-tree",
      treeSha,
      "-p",
      oldBaseRef,
      "-m",
      commitMsg,
    ])
  ).trim();
  return { head: squashed, isAncestor: true };
}

async function syncSquashedTaskBranchRef(params: {
  mergeTargetDir: string;
  taskBranch: string;
  rawTaskHead: string;
  newTaskHead: string;
  worktreePath?: string;
}): Promise<void> {
  if (params.newTaskHead === params.rawTaskHead) {
    return;
  }
  if (params.worktreePath) {
    await runGitCommand(["-C", params.worktreePath, "reset", "--soft", params.newTaskHead]);
  } else {
    await runGitCommand([
      "-C",
      params.mergeTargetDir,
      "update-ref",
      `refs/heads/${params.taskBranch}`,
      params.newTaskHead,
      params.rawTaskHead,
    ]);
  }
}

/**
 * Advances `baseRef` in `mergeTargetDir` to `kiln/<taskId>` without touching unrelated dirty files:
 * - If `HEAD` is on another branch, atomically CAS-updates `refs/heads/<baseRef>`.
 * - If `HEAD` is on `baseRef`, delegates per-file conflict checking to `git merge --ff-only`.
 * - Only when `allowSelectiveStash` is explicitly chosen does it stash overlapping dirty files.
 */
export async function executeAtomicFastForwardMerge(
  params: ExecuteAtomicFastForwardMergeParams,
): Promise<AtomicFastForwardMergeResult> {
  const {
    taskId,
    mergeTargetDir,
    baseRef,
    allowSelectiveStash = false,
    cardTitle,
    worktreePath,
  } = params;
  const targetRef = `refs/heads/${baseRef}`;
  const taskBranch = `kiln/${taskId}`;

  const oldBaseRef = (
    await runGitCommand(["-C", mergeTargetDir, "rev-parse", "--verify", targetRef]).catch(() =>
      runGitCommand(["-C", mergeTargetDir, "rev-parse", baseRef]),
    )
  ).trim();
  const rawTaskHead = (await runGitCommand(["-C", mergeTargetDir, "rev-parse", taskBranch])).trim();

  const currentBranch = (
    await runGitCommand(["-C", mergeTargetDir, "rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")
  ).trim();

  const { head: newTaskHead, isAncestor } = await maybeCreateSquashedDeliveryCommit({
    taskId,
    mergeTargetDir,
    oldBaseRef,
    rawTaskHead,
    ...(cardTitle !== undefined ? { cardTitle } : {}),
  });
  if (!isAncestor) {
    return {
      ok: false,
      kind: "git_failed",
      overlappingFiles: [],
      errorMessage: `Base ref "${baseRef}" is not an ancestor of ${taskBranch} (branch history has diverged)`,
    };
  }

  if (currentBranch !== baseRef) {
    try {
      await runGitCommand(["-C", mergeTargetDir, "update-ref", targetRef, newTaskHead, oldBaseRef]);
    } catch (err) {
      return {
        ok: false,
        kind: "git_failed",
        overlappingFiles: [],
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
    await syncSquashedTaskBranchRef({
      mergeTargetDir,
      taskBranch,
      rawTaskHead,
      newTaskHead,
      ...(worktreePath !== undefined ? { worktreePath } : {}),
    }).catch(() => {});
    return {
      ok: true,
      deliverRef: newTaskHead,
      strategy: "update_ref",
      stashedFiles: [],
    };
  }

  let stashedFiles: string[] = [];
  if (allowSelectiveStash) {
    const rawStatus = await runGitCommand([
      "-C",
      mergeTargetDir,
      "status",
      "--porcelain",
      "-uall",
    ]).catch(() => "");
    const diffNames = await runGitCommand([
      "-C",
      mergeTargetDir,
      "diff",
      "--name-only",
      `${oldBaseRef}..${newTaskHead}`,
    ]).catch(() => "");
    const overlapping = findOverlappingDirtyPaths(rawStatus, diffNames);
    if (overlapping.length > 0) {
      await runGitCommand([
        "-C",
        mergeTargetDir,
        "stash",
        "push",
        "--include-untracked",
        "-m",
        `kiln-backup-${taskId}`,
        "--",
        ...overlapping,
      ]);
      stashedFiles = overlapping;
    }
  }

  try {
    await runGitCommand(["-C", mergeTargetDir, "merge", "--ff-only", newTaskHead]);
  } catch (mergeErr) {
    await runGitCommand(["-C", mergeTargetDir, "merge", "--abort"]).catch(() => {});
    const rawStatus = await runGitCommand([
      "-C",
      mergeTargetDir,
      "status",
      "--porcelain",
      "-uall",
    ]).catch(() => "");
    const diffNames = await runGitCommand([
      "-C",
      mergeTargetDir,
      "diff",
      "--name-only",
      `${oldBaseRef}..${newTaskHead}`,
    ]).catch(() => "");
    const overlapping = findOverlappingDirtyPaths(rawStatus, diffNames);
    const errMsg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
    return {
      ok: false,
      kind: overlapping.length > 0 ? "local_overlap" : "git_failed",
      overlappingFiles: overlapping,
      errorMessage: errMsg,
    };
  }

  await syncSquashedTaskBranchRef({
    mergeTargetDir,
    taskBranch,
    rawTaskHead,
    newTaskHead,
    ...(worktreePath !== undefined ? { worktreePath } : {}),
  }).catch(() => {});
  const finalRef = (await runGitCommand(["-C", mergeTargetDir, "rev-parse", "HEAD"])).trim();
  return {
    ok: true,
    deliverRef: finalRef || newTaskHead,
    strategy: "ff_only",
    stashedFiles,
  };
}

export async function cleanupCancelledTaskWorktree(params: {
  store: KilnStore;
  worktreePath: string;
  taskId: string;
}): Promise<void> {
  const safeTaskId = assertSafeSegment(params.taskId, "taskId");
  let card;
  try {
    card = params.store.readTaskCard(safeTaskId);
  } catch {
    return;
  }
  const derived = deriveTaskStatus(card, params.store.readStateEvents(safeTaskId));
  if (derived.status !== "cancelled" || card.workspace_mode !== "git_worktree") {
    return;
  }
  const expectedWt = path.resolve(params.store.paths.workspaceDir(safeTaskId), "worktree");
  if (path.resolve(params.worktreePath) !== expectedWt) {
    return;
  }
  const space = params.store.readSpace(card.space);
  if (!space?.repo_path || !fs.existsSync(space.repo_path)) {
    return;
  }
  const cleaned = await cleanupGitWorktree({
    repoPath: space.repo_path,
    worktreePath: params.worktreePath,
    taskStatus: "cancelled",
    gatePassed: false,
    awaitingHumanReview: false,
    deleteBranch: `kiln/${safeTaskId}`,
  }).catch(() => null);
  if (cleaned?.deleted) {
    await cleanupTaskCheckpoints(space.repo_path, safeTaskId).catch(() => {});
  }
}

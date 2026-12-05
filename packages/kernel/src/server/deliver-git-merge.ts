import { findOverlappingDirtyPaths } from "./deliver-merge-diagnostics.js";
import { runGitCommand } from "./orchestrator-git.js";

export interface ExecuteAtomicFastForwardMergeParams {
  taskId: string;
  mergeTargetDir: string;
  baseRef: string;
  allowSelectiveStash?: boolean;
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

/**
 * Advances `baseRef` in `mergeTargetDir` to `kiln/<taskId>` without touching unrelated dirty files:
 * - If `HEAD` is on another branch, atomically CAS-updates `refs/heads/<baseRef>`.
 * - If `HEAD` is on `baseRef`, delegates per-file conflict checking to `git merge --ff-only`.
 * - Only when `allowSelectiveStash` is explicitly chosen does it stash overlapping dirty files.
 */
export async function executeAtomicFastForwardMerge(
  params: ExecuteAtomicFastForwardMergeParams,
): Promise<AtomicFastForwardMergeResult> {
  const { taskId, mergeTargetDir, baseRef, allowSelectiveStash = false } = params;
  const targetRef = `refs/heads/${baseRef}`;
  const taskBranch = `kiln/${taskId}`;

  const oldBaseRef = (
    await runGitCommand(["-C", mergeTargetDir, "rev-parse", "--verify", targetRef]).catch(() =>
      runGitCommand(["-C", mergeTargetDir, "rev-parse", baseRef]),
    )
  ).trim();
  const newTaskHead = (await runGitCommand(["-C", mergeTargetDir, "rev-parse", taskBranch])).trim();

  const currentBranch = (
    await runGitCommand(["-C", mergeTargetDir, "rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")
  ).trim();

  if (currentBranch !== baseRef) {
    try {
      await runGitCommand(["-C", mergeTargetDir, "update-ref", targetRef, newTaskHead, oldBaseRef]);
      return {
        ok: true,
        deliverRef: newTaskHead,
        strategy: "update_ref",
        stashedFiles: [],
      };
    } catch (err) {
      return {
        ok: false,
        kind: "git_failed",
        overlappingFiles: [],
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  let stashedFiles: string[] = [];
  if (allowSelectiveStash) {
    const rawStatus = await runGitCommand(["-C", mergeTargetDir, "status", "--porcelain"]).catch(
      () => "",
    );
    const diffNames = await runGitCommand([
      "-C",
      mergeTargetDir,
      "diff",
      "--name-only",
      `${oldBaseRef}..${newTaskHead}`,
    ]).catch(() => "");
    const overlapping = findOverlappingDirtyPaths(rawStatus, diffNames);
    if (rawStatus.trim().length > 0) {
      const stashArgs = [
        "-C",
        mergeTargetDir,
        "stash",
        "push",
        "--include-untracked",
        "-m",
        `kiln-backup-${taskId}`,
      ];
      if (overlapping.length > 0) {
        stashArgs.push("--", ...overlapping);
      }
      await runGitCommand(stashArgs);
      stashedFiles = overlapping;
    }
  }

  try {
    await runGitCommand(["-C", mergeTargetDir, "merge", "--ff-only", newTaskHead]);
    const finalRef = (await runGitCommand(["-C", mergeTargetDir, "rev-parse", "HEAD"])).trim();
    return {
      ok: true,
      deliverRef: finalRef || newTaskHead,
      strategy: "ff_only",
      stashedFiles,
    };
  } catch (mergeErr) {
    await runGitCommand(["-C", mergeTargetDir, "merge", "--abort"]).catch(() => {});
    const rawStatus = await runGitCommand(["-C", mergeTargetDir, "status", "--porcelain"]).catch(
      () => "",
    );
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
}

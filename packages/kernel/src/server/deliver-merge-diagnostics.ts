import { randomUUID } from "node:crypto";
import { PendingDecisionSchema, type PendingDecision } from "@kiln/protocol";

/** Summarizes `git status --porcelain` entries for human-facing merge block cards. */
export function formatGitDirtySummary(statusOut: string, maxItems = 5): string {
  const entries = statusOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (entries.length === 0) return "";
  if (entries.length <= maxItems) {
    return entries.join("、");
  }
  return `${entries.slice(0, maxItems).join("、")} 等共 ${entries.length} 项`;
}

/** Formats actionable context when the task worktree still has uncommitted changes before merge. */
export function buildWorktreeDirtyQuestion(input: {
  taskId: string;
  deliverMode: string;
  worktreePath: string;
  statusOut: string;
}): string {
  const dirty = formatGitDirtySummary(input.statusOut);
  const dirtyDetail = dirty ? `（${dirty}）` : "";
  return (
    `工作树分支 kiln/${input.taskId}（${input.worktreePath}）存在未提交改动${dirtyDetail}，` +
    `无法执行 ${input.deliverMode}，请先处理未提交变更后再重试合并。`
  );
}

/** Formats actionable context when the target main/parent repo blocks `merge_main`/`merge_parent`. */
export function buildMainRepoNotReadyQuestion(input: {
  taskId: string;
  aheadCount: number;
  baseRef: string;
  mergeTargetLabel: string;
  mergeTargetDir: string;
  currentBranch: string;
  mainStatus: string;
}): string {
  const reasons: string[] = [];
  const actions: string[] = [];
  const dirty = formatGitDirtySummary(input.mainStatus);
  if (dirty) {
    reasons.push(`${input.mergeTargetLabel}（${input.mergeTargetDir}）存在未提交改动：${dirty}`);
    actions.push(`在 ${input.mergeTargetDir} 执行 git status 并提交、暂存或还原上述变更`);
  }
  if (input.currentBranch !== input.baseRef) {
    reasons.push(
      `${input.mergeTargetLabel}（${input.mergeTargetDir}）当前位于 "${input.currentBranch || "unknown"}" 而非 "${input.baseRef}"`,
    );
    actions.push(`切回 ${input.baseRef} 分支`);
  }
  const hint = actions.length > 0 ? `请先${actions.join("，并")}后再重试合并。` : "";
  return `分支 kiln/${input.taskId} 尚有 ${input.aheadCount} 个提交未合并至 ${input.baseRef}，但${reasons.join("且")}；已保留 worktree 等待处理。${hint}`;
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

/** Parses repo-relative paths from raw `git status --porcelain` output without trimming column 1. */
export function parseGitPorcelainPaths(rawPorcelain: string): string[] {
  const paths = new Set<string>();
  for (const line of rawPorcelain.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const payload = line.slice(3);
    const arrowIdx = payload.indexOf(" -> ");
    if (arrowIdx >= 0) {
      const oldP = unquoteGitPath(payload.slice(0, arrowIdx));
      const newP = unquoteGitPath(payload.slice(arrowIdx + 4));
      if (oldP) paths.add(oldP);
      if (newP) paths.add(newP);
    } else {
      const single = unquoteGitPath(payload);
      if (single) paths.add(single);
    }
  }
  return Array.from(paths).sort();
}

/** Computes locale-independent overlap between dirty working tree paths and incoming branch diff. */
export function findOverlappingDirtyPaths(rawPorcelain: string, diffNameOnly: string): string[] {
  const dirtyPaths = parseGitPorcelainPaths(rawPorcelain);
  const diffPaths = diffNameOnly
    .split(/\r?\n/)
    .map((line) => unquoteGitPath(line))
    .filter((line) => line.length > 0);
  if (dirtyPaths.length === 0 || diffPaths.length === 0) {
    return [];
  }
  const overlaps = new Set<string>();
  for (const dirty of dirtyPaths) {
    const dirtyNorm = dirty.replace(/\/+$/, "");
    for (const diff of diffPaths) {
      if (
        dirtyNorm === diff ||
        diff.startsWith(`${dirtyNorm}/`) ||
        dirtyNorm.startsWith(`${diff}/`)
      ) {
        overlaps.add(dirtyNorm || dirty);
      }
    }
  }
  return Array.from(overlaps).sort();
}

/** Checks `decisions.md` frontmatter to see whether a given decision chose a specific option ID. */
export function wasDecisionOptionChosen(
  decisionsMarkdown: string,
  decisionId: string,
  optionId: string,
): boolean {
  if (!decisionsMarkdown || !decisionId || !optionId) return false;
  const blocks = decisionsMarkdown.split(/^---\s*$/m);
  for (const block of blocks) {
    if (
      new RegExp(`^id:\\s*${escapeRegExp(decisionId)}\\s*$`, "m").test(block) &&
      new RegExp(`^chosen_option_id:\\s*${escapeRegExp(optionId)}\\s*$`, "m").test(block)
    ) {
      return true;
    }
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Formats actionable conflict context when `merge --ff-only` collides with local edits. */
export function buildLocalOverlapMergeBlockedQuestion(input: {
  taskId: string;
  aheadCount: number;
  baseRef: string;
  mergeTargetLabel: string;
  mergeTargetDir: string;
  overlappingFiles: readonly string[];
  gitErrorExcerpt?: string;
}): string {
  const files = input.overlappingFiles;
  const fileSummary =
    files.length === 0
      ? input.gitErrorExcerpt?.trim() || "本地存在冲突改动"
      : files.length <= 5
        ? files.join("、")
        : `${files.slice(0, 5).join("、")} 等共 ${files.length} 个文件`;
  if (files.length === 0) {
    return (
      `分支 kiln/${input.taskId} 尚有 ${input.aheadCount} 个提交待合入 ${input.baseRef}，` +
      `因${input.mergeTargetLabel}（${input.mergeTargetDir}）合入前置检查未通过而暂缓：${fileSummary}。` +
      `请在目标目录处理后点击「我已手动处理，重试合并」。`
    );
  }
  return (
    `分支 kiln/${input.taskId} 尚有 ${input.aheadCount} 个提交待合入 ${input.baseRef}，` +
    `仅因${input.mergeTargetLabel}（${input.mergeTargetDir}）中同文件本地改动与本次交付重叠而暂缓：${fileSummary}。` +
    `可直接点击「备份冲突改动到 git stash 并立即合并」（仅暂存上述重叠文件，不影响其余无关改动）。`
  );
}

export function buildDeliverMergeBlockedDecision(input: {
  taskId: string;
  contractVersion: number;
  isParentMerge: boolean;
  aheadCount: number;
  baseRef: string;
  mergeTargetLabel: string;
  mergeTargetDir: string;
  overlappingFiles: readonly string[];
  gitErrorExcerpt?: string;
}): PendingDecision {
  const hasOverlap = input.overlappingFiles.length > 0;
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: input.taskId,
    contract_version: input.contractVersion,
    reason: input.isParentMerge
      ? "parent_worktree_not_ready_for_merge"
      : "main_repo_not_ready_for_merge",
    category: "deliver_merge_blocked",
    question: buildLocalOverlapMergeBlockedQuestion({
      taskId: input.taskId,
      aheadCount: input.aheadCount,
      baseRef: input.baseRef,
      mergeTargetLabel: input.mergeTargetLabel,
      mergeTargetDir: input.mergeTargetDir,
      overlappingFiles: input.overlappingFiles,
      ...(input.gitErrorExcerpt !== undefined ? { gitErrorExcerpt: input.gitErrorExcerpt } : {}),
    }),
    options: [
      ...(hasOverlap
        ? [
            {
              id: "opt-stash-and-merge",
              label: "备份冲突改动到 git stash 并立即合并",
              action: "resume" as const,
              target_stage: "deliver" as const,
              recommended: true,
            },
          ]
        : []),
      {
        id: "opt-retry-deliver",
        label: "我已手动处理，重试合并",
        action: "resume",
        target_stage: "deliver",
        recommended: !hasOverlap,
      },
      {
        id: "opt-finish",
        label: "跳过合并直接标记完成（保留工作树）",
        action: "finish",
        recommended: false,
      },
    ],
    created_at: new Date().toISOString(),
  });
}

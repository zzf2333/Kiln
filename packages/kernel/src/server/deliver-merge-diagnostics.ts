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

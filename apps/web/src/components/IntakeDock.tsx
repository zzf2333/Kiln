import { diagnoseDispatchErrorCard } from "../state/readiness";
import { getProjectSpaces, useKilnStore } from "../state/store";

export function IntakeDock() {
  const { store, state } = useKilnStore();

  const onConfigView = state.view === "settings" || state.view === "lineup";
  const preferIntakeDock = state.returnToTaskId === null && state.intakeActiveOpen;
  if (onConfigView && !preferIntakeDock) {
    const waitingConfigTasks = state.tasks
      .filter((t) => t.status === "waiting")
      .map((t) => {
        const dec = state.pendingDecisions.find((d) => d.task_id === t.id);
        return { task: t, dec, diag: diagnoseDispatchErrorCard(state, t, dec) };
      })
      .filter((entry) => entry.diag.kind !== "normal");

    const fallbackEntry =
      waitingConfigTasks.length === 1 &&
      waitingConfigTasks[0]!.task.id !== state.returnDockDismissedTaskId
        ? waitingConfigTasks[0]
        : undefined;
    const targetEntry =
      (state.returnToTaskId
        ? waitingConfigTasks.find((e) => e.task.id === state.returnToTaskId)
        : undefined) ?? fallbackEntry;

    if (targetEntry) {
      const isReady = targetEntry.diag.kind === "ready_to_resume";
      return (
        <aside className="intake-dock" aria-label="待恢复任务引导" data-task-return-dock="true">
          <button
            type="button"
            className="intake-dock-main"
            onClick={() => {
              if (isReady) {
                void store.resumeBlockedTaskAndReturn(targetEntry.task.id);
              } else {
                store.openTask(targetEntry.task.id);
              }
            }}
          >
            <span className={`intake-dock-dot ${isReady ? "is-ready" : ""}`} />
            <span className="intake-dock-info">
              <span className="intake-dock-meta">
                <span>{isReady ? "配置已就绪 · 可恢复原卡" : "原任务等待配置"}</span>
                <span className="mono muted">{targetEntry.task.id}</span>
              </span>
              <span className="intake-dock-title">{targetEntry.task.title}</span>
            </span>
            <span className={`intake-dock-cta ${isReady ? "is-ready" : ""}`}>
              {isReady ? "恢复推进原卡" : "查看原卡"}
            </span>
          </button>
          <button
            type="button"
            className="intake-dock-close"
            aria-label="收起待恢复任务提示"
            title="收起提示"
            onClick={() => store.clearReturnToTask(targetEntry.task.id)}
          >
            ×
          </button>
        </aside>
      );
    }
  }

  if (
    !state.intakeActiveOpen ||
    state.view === "intake" ||
    state.view === "resolve" ||
    state.view === "detail"
  ) {
    return null;
  }

  const {
    intakeForm,
    intakeComposerText,
    intakeMessages,
    intakeBusy,
    intakeHasUnreadReply,
    spaces,
  } = state;
  const firstUserMsg = intakeMessages.find((m) => m.who === "me")?.text.trim() ?? "";
  const rawTitle =
    intakeForm.title.trim() || firstUserMsg || intakeComposerText.trim() || "未命名的立项对话";
  const displayTitle = rawTitle.length > 34 ? `${rawTitle.slice(0, 34)}…` : rawTitle;

  const projectSpaces = getProjectSpaces(spaces);
  const spaceLabel =
    intakeForm.mode === "local"
      ? "本机 / 临时"
      : (spaces[intakeForm.space]?.name ??
        (projectSpaces.length > 0 ? intakeForm.space || "项目任务" : "待选项目"));

  const scopeCount = intakeForm.scope
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean).length;
  const readyFields = [
    intakeForm.title.trim().length > 0,
    intakeForm.priority !== "",
    intakeForm.mode === "local"
      ? intakeForm.space === "local"
      : Boolean(spaces[intakeForm.space]?.repo_path),
    intakeForm.track !== "",
    intakeForm.mode === "local"
      ? intakeForm.workspace_mode === "scratch_dir" || intakeForm.workspace_mode === "host_scoped"
      : intakeForm.workspace_mode === "git_worktree",
    intakeForm.end.trim().length > 0,
    intakeForm.accept_cmd.trim().length > 0,
    scopeCount > 0,
  ].filter(Boolean).length;

  const statusText = intakeBusy
    ? "AI 正在回复…"
    : intakeHasUnreadReply
      ? "已有新回复"
      : "未完成的新需求";

  return (
    <aside className="intake-dock" aria-label="未完成的新需求对话" data-intake-dock="true">
      <button type="button" className="intake-dock-main" onClick={() => store.go("intake")}>
        <span
          className={`intake-dock-dot ${
            intakeBusy ? "is-busy" : intakeHasUnreadReply ? "is-unread" : ""
          }`}
        />
        <span className="intake-dock-info">
          <span className="intake-dock-meta">
            <span>{statusText}</span>
            <span className="mono muted">
              {spaceLabel} · {readyFields}/8
            </span>
          </span>
          <span className="intake-dock-title">{displayTitle}</span>
        </span>
        <span className="intake-dock-cta">继续对话</span>
      </button>

      <button
        type="button"
        className="intake-dock-close"
        aria-label="关闭未完成的新需求对话"
        title="关闭对话"
        disabled={state.attachmentUploadBusy}
        onClick={() => void store.closeIntakeSession()}
      >
        ×
      </button>
    </aside>
  );
}

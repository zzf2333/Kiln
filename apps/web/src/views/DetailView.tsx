import { useEffect, useMemo, useState } from "react";
import type { StageId } from "@kiln/protocol/web";
import type { TaskAttachment } from "../api/types";
import { AttachmentLightbox } from "../components/AttachmentLightbox";
import { CheckpointPopover } from "../components/CheckpointPopover";
import { DeliverPrModal } from "../components/DeliverPrModal";
import { GitPrIcon, TerminalIcon } from "../components/Icons";
import { PrioritySelect } from "../components/PrioritySelect";
import { ReviewChecklistPanel } from "../components/ReviewChecklistPanel";
import { ScriptDrawer } from "../components/ScriptDrawer";
import { ViewFrame } from "../components/ViewFrame";
import { DetailAcceptBarSection } from "../components/detail/DetailAcceptBarSection";
import {
  DetailActionAlertsBand,
  type WaitingChildDecisionItem,
} from "../components/detail/DetailActionAlertsBand";
import { DetailBriefModal } from "../components/detail/DetailBriefModal";
import { DetailFlowRail } from "../components/detail/DetailFlowRail";
import { DetailRetroBudgetSection } from "../components/detail/DetailRetroBudgetSection";
import { DetailSessionOverviewFold } from "../components/detail/DetailSessionOverviewFold";
import { DetailStageLedger } from "../components/detail/DetailStageLedger";
import { DetailTaskDocsSection } from "../components/detail/DetailTaskDocsSection";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";
import {
  deriveActiveFastForwards,
  deriveAlignHeadline,
  deriveAntiDriftGates,
} from "../components/detail/detailGovernanceHelpers";
import { deriveStageLedgerModel } from "../components/detail/stageLedgerModel";
import {
  STATUS_CHIP,
  TRACK_LABEL,
  WORKFLOW_PRESET_LABEL,
  WORKSPACE_LABEL,
  fmtUsd,
  getPipelineStages,
  isSafeHttpUrl,
  stageMeta,
} from "../state/format";
import { computeGrandSavedUsd, computeTaskCostUsd, computeTurnsCostUsd } from "../state/pricing";
import { isProjectSpace, useKilnStore } from "../state/store";
import { computeParentRollup } from "../state/task-rollup";

interface LedgerUiState {
  taskId: string | null;
  openStageId: StageId | null;
  hasUserCollapsed: boolean;
  activeItemByStage: Record<string, string>;
}

export function DetailView() {
  const { store, state } = useKilnStore();
  const [deliverPrOpen, setDeliverPrOpen] = useState(false);
  const [briefModalOpen, setBriefModalOpen] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [timelineState, setTimelineState] = useState<{ taskId: string | null; open: boolean }>({
    taskId: null,
    open: false,
  });
  const [ledgerUi, setLedgerUi] = useState<LedgerUiState>({
    taskId: null,
    openStageId: null,
    hasUserCollapsed: false,
    activeItemByStage: {},
  });
  const [tickNow, setTickNow] = useState(() => Date.now());
  const [lightboxAttachment, setLightboxAttachment] = useState<TaskAttachment | null>(null);
  const [lightboxCustomUrl, setLightboxCustomUrl] = useState<string | null>(null);

  const taskId = state.taskId;
  const detail = taskId ? state.taskDetails[taskId] : undefined;
  const taskSummary = taskId ? state.tasks.find((t) => t.id === taskId) : undefined;
  const detailSpaceId = detail?.card.space;
  const detailTaskId = detail?.card.id;

  const childTasks = useMemo(
    () =>
      detailTaskId
        ? state.tasks.filter((t) => t.parent_id === detailTaskId && t.id !== detailTaskId)
        : [],
    [detailTaskId, state.tasks],
  );

  const parentRollup = useMemo(
    () =>
      detailTaskId
        ? computeParentRollup(
            detailTaskId,
            state.tasks,
            state.pendingDecisions,
            state.ratesByTask,
            state.pricing,
          )
        : null,
    [detailTaskId, state.tasks, state.pendingDecisions, state.ratesByTask, state.pricing],
  );

  const hasRunningChild = parentRollup
    ? parentRollup.runningChildren.length > 0
    : childTasks.some((c) => c.status === "running");

  const isRunningStatus =
    detail !== undefined &&
    detail.state.status !== "done" &&
    detail.state.status !== "cancelled" &&
    (detail.state.status === "running" || hasRunningChild);

  const timelineOpen =
    taskId !== null && timelineState.taskId === taskId ? timelineState.open : false;

  useEffect(() => {
    setDeliverPrOpen(false);
    setBriefModalOpen(false);
    setSteerOpen(false);
    setTimelineState({ taskId: null, open: false });
    setLedgerUi({
      taskId: null,
      openStageId: null,
      hasUserCollapsed: false,
      activeItemByStage: {},
    });
    setLightboxAttachment(null);
    setLightboxCustomUrl(null);
  }, [taskId]);

  useEffect(() => {
    if (!isRunningStatus || typeof window === "undefined") return;
    const id = window.setInterval(() => setTickNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunningStatus]);

  useEffect(() => {
    if (!detailTaskId || !detailSpaceId) return;
    if (state.scriptDrawerOpen || isProjectSpace(state.spaces[detailSpaceId])) {
      void store.loadScriptRunsForTask(detailSpaceId, detailTaskId);
    }
  }, [detailTaskId, detailSpaceId, state.scriptDrawerOpen]);

  const nowMs = useMemo(() => {
    if (isRunningStatus) return tickNow;
    const raw = detail?.state.updatedAt ?? detail?.card.updated_at;
    const parsed = raw ? Date.parse(raw) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }, [isRunningStatus, tickNow, detail?.state.updatedAt, detail?.card.updated_at]);
  const normalizedRuns = useMemo(
    () => (detail ? normalizeTaskRuns(detail, nowMs) : []),
    [detail, nowMs],
  );
  const pipelineStages = useMemo(() => {
    if (!detail) return [];
    const list = getPipelineStages(
      detail.state.track,
      detail.card.contract.human_accept,
      detail.card.workflow,
    );
    if (
      detail.state.stage &&
      !list.includes(detail.state.stage) &&
      (detail.state.stage === "triage" || detail.state.stage === "advise")
    ) {
      list.splice(list.length - 1, 0, detail.state.stage);
    }
    return list;
  }, [detail]);

  const stageModel = useMemo(
    () =>
      detail
        ? deriveStageLedgerModel({
            detail,
            pipelineStages,
            normalizedRuns,
            nowMs,
            pricing: state.pricing,
            rosterNames: state.roster.roster,
            childTasks,
          })
        : null,
    [detail, pipelineStages, normalizedRuns, nowMs, state.pricing, state.roster.roster, childTasks],
  );

  const waitingChildDecisions = useMemo<WaitingChildDecisionItem[]>(() => {
    if (!detail || detail.state.status === "cancelled" || detail.state.status === "done") {
      return [];
    }
    const waitingChildren = parentRollup
      ? parentRollup.waitingChildren
      : childTasks.filter((c) => c.status === "waiting");
    if (waitingChildren.length === 0) return [];
    const decisionByTask = new Map(state.pendingDecisions.map((d) => [d.task_id, d]));
    return waitingChildren.map((child) => ({
      child,
      decision: decisionByTask.get(child.id) ?? null,
    }));
  }, [detail, parentRollup, childTasks, state.pendingDecisions]);

  const clickableStageIds = useMemo(
    () => new Set<StageId>(stageModel ? stageModel.groups.map((g) => g.stageId) : []),
    [stageModel],
  );

  const sameTaskLedger = detail !== undefined && ledgerUi.taskId === detail.card.id;
  const activeItemByStage: Record<string, string> = useMemo(() => {
    const base: Record<string, string> = {};
    if (!stageModel) return base;
    for (const g of stageModel.groups) {
      base[g.stageId] = g.defaultItemId;
    }
    if (stageModel.defaultFocus.stageId && stageModel.defaultFocus.itemId) {
      base[stageModel.defaultFocus.stageId] = stageModel.defaultFocus.itemId;
    }
    if (sameTaskLedger) {
      Object.assign(base, ledgerUi.activeItemByStage);
    }
    return base;
  }, [stageModel, sameTaskLedger, ledgerUi.activeItemByStage]);

  if (!taskId) return null;

  if (!detail || !stageModel) {
    return (
      <ViewFrame
        left={
          <div className="crumbs">
            <button type="button" onClick={() => store.go("board")}>
              总览
            </button>
            <span>/</span>
            <span className="mono">{taskId}</span>
          </div>
        }
      >
        <div className="page">
          {state.taskDetailError ? (
            <div className="conflict-box">
              <div className="conflict-head">
                <span>加载任务详情失败</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void store.loadTaskDetail(taskId)}
                >
                  重试
                </button>
              </div>
              <p>{state.taskDetailError}</p>
            </div>
          ) : (
            <p className="empty">
              {taskSummary ? `正在加载 ${taskSummary.title}...` : "正在加载任务详情..."}
            </p>
          )}
        </div>
      </ViewFrame>
    );
  }

  const { card, state: taskState, brief, pendingDecision } = detail;
  const spaceName = state.spaces[card.space]?.name ?? card.space;
  const effectiveHeaderStatus = (() => {
    if (taskState.status === "cancelled" || taskState.status === "done") {
      return taskState.status;
    }
    if (parentRollup && parentRollup.task.status === taskState.status) {
      return parentRollup.effectiveStatus;
    }
    const activeChildren = childTasks.filter((c) => c.status !== "cancelled");
    if (taskState.status === "waiting" || activeChildren.some((c) => c.status === "waiting")) {
      return "waiting";
    }
    if (taskState.status === "running" || activeChildren.some((c) => c.status === "running")) {
      return "running";
    }
    if (taskState.status === "external") return "external";
    if (
      taskState.status === "paused" ||
      (activeChildren.some((c) => c.status === "paused") &&
        activeChildren.every((c) => c.status === "done" || c.status === "paused"))
    ) {
      return "paused";
    }
    return taskState.status;
  })();
  const statusChip = STATUS_CHIP[effectiveHeaderStatus];
  const parentTaskId = card.parent && card.parent !== card.id ? card.parent : null;
  const parentTaskSummary = parentTaskId
    ? (state.tasks.find((t) => t.id === parentTaskId) ?? null)
    : null;
  const parentCrumbLabel = parentTaskSummary?.title
    ? parentTaskSummary.title.length > 24
      ? `${parentTaskSummary.title.slice(0, 24)}…`
      : parentTaskSummary.title
    : parentTaskId;

  const defaultRunIdx = (() => {
    const liveIdx = normalizedRuns.findIndex(
      (r) =>
        r.visualState === "active" ||
        r.visualState === "paused" ||
        r.visualState === "paused_manual",
    );
    if (liveIdx >= 0) return liveIdx;
    return normalizedRuns.length > 0 ? normalizedRuns.length - 1 : -1;
  })();

  const selectedIdx =
    state.selectedRunIdx !== null &&
    state.selectedRunIdx >= 0 &&
    state.selectedRunIdx < normalizedRuns.length
      ? state.selectedRunIdx
      : defaultRunIdx;
  const selectedRun = selectedIdx >= 0 ? normalizedRuns[selectedIdx] : undefined;

  const taskRate = Math.round(state.ratesByTask[card.id] ?? 0);
  const canShowRestore = card.workspace_mode === "host_scoped" && detail.hostBackup !== null;
  const returnedCount = normalizedRuns.filter((r) => r.visualState === "returned").length;
  const rawTaskCostUsd = computeTurnsCostUsd(
    detail.usageTurns,
    detail.usage.costUsd,
    state.pricing,
  );
  const taskCostUsd = Number.isFinite(rawTaskCostUsd) && rawTaskCostUsd > 0 ? rawTaskCostUsd : 0;
  const taskSavedUsd = computeGrandSavedUsd(detail.usage, state.pricing);
  const childCostUsd = childTasks.reduce((sum, child) => {
    const cost = computeTaskCostUsd(child, state.pricing);
    return sum + (Number.isFinite(cost) && cost > 0 ? cost : 0);
  }, 0);
  const totalDisplayCostUsd = taskCostUsd + childCostUsd;
  const costKpiTitle =
    childCostUsd > 0
      ? `父卡 ${fmtUsd(taskCostUsd)} + ${childTasks.length} 张子切片 ${fmtUsd(childCostUsd)}`
      : undefined;

  const spaceObj = state.spaces[card.space];
  const spaceScripts = spaceObj?.scripts;
  const hasConfiguredScripts = Boolean(
    spaceScripts &&
    Object.values(spaceScripts).some((cmd) => typeof cmd === "string" && cmd.trim().length > 0),
  );
  const canToggleScriptDrawer = isProjectSpace(spaceObj) || hasConfiguredScripts;
  const hasRunningScript = Object.values(state.scriptRuns).some(
    (run) => run.spaceId === card.space && (run.taskId === card.id || !run.taskId) && !run.done,
  );

  const contextWindowInfo = (() => {
    const live = state.contextWindowByTask[card.id];
    if (live) return live;
    for (let i = detail.runs.length - 1; i >= 0; i -= 1) {
      const evs = detail.runs[i]!.events;
      for (let j = evs.length - 1; j >= 0; j -= 1) {
        const ev = evs[j]!;
        if (ev.kind === "context_window") {
          const percent =
            ev.percent ??
            Math.min(100, Math.round((ev.usedTokens / Math.max(1, ev.contextWindowTokens)) * 100));
          return {
            usedTokens: ev.usedTokens,
            contextWindowTokens: ev.contextWindowTokens,
            percent,
            at: ev.at,
          };
        }
      }
    }
    return null;
  })();

  const latestRunCwd = (() => {
    for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
      const cwd = normalizedRuns[i]!.raw.session?.cwd;
      if (cwd) return cwd;
    }
    return null;
  })();
  const scratchWorkspaceDir =
    state.authMode === "local" && card.workspace_mode === "scratch_dir"
      ? (detail.scratchWorkspace?.dir ?? latestRunCwd ?? null)
      : null;
  const scratchWorkspaceFiles = detail.scratchWorkspace?.files ?? [];

  const openStageId: StageId | null = sameTaskLedger
    ? ledgerUi.hasUserCollapsed
      ? null
      : (ledgerUi.openStageId ?? stageModel.defaultFocus.stageId)
    : stageModel.defaultFocus.stageId;

  const scrollToStageRow = (stageId: StageId): void => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`stage-${stageId}`);
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
  };

  const focusStageInLedger = (stageId: StageId, itemId?: string, runIdx?: number): void => {
    setLedgerUi((prev) => {
      const prevMap = prev.taskId === card.id ? prev.activeItemByStage : {};
      const nextMap = itemId ? { ...prevMap, [stageId]: itemId } : prevMap;
      return {
        taskId: card.id,
        openStageId: stageId,
        hasUserCollapsed: false,
        activeItemByStage: nextMap,
      };
    });
    if (typeof runIdx === "number" && runIdx >= 0) {
      store.selectRun(runIdx);
    }
    scrollToStageRow(stageId);
  };

  const taskAttachmentUrl = (att: TaskAttachment): string =>
    `/api/tasks/${encodeURIComponent(card.id)}/attachments/${encodeURIComponent(att.id)}`;

  const buildHandoffContent = (): string =>
    [
      `# ${card.id}: ${card.title}`,
      `space: ${card.space} | track: ${taskState.track} | contract_version: v${taskState.contractVersion}`,
      `goal: ${card.contract.goal}`,
      `accept_cmd: ${card.contract.accept_cmd}`,
      selectedRun?.raw.handoff ?? brief,
    ]
      .filter(Boolean)
      .join("\n\n");

  const handleCopyHandoff = async (): Promise<void> => {
    const content = buildHandoffContent();
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content);
        store.showToast("已复制交接包到剪贴板");
      } else {
        store.showToast("当前环境不支持剪贴板，请展开对应阶段交接单查看");
      }
    } catch {
      store.showToast("当前环境不支持剪贴板，请展开对应阶段交接单查看");
    }
  };

  const handleDownloadHandoff = (): void => {
    const content = buildHandoffContent();
    if (
      typeof document === "undefined" ||
      typeof Blob === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      store.showToast("当前环境不支持文件下载");
      return;
    }
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = `${card.id}-HANDOFF.md`;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      store.showToast(`已下载 ${card.id}-HANDOFF.md`);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  };

  const stateEventsList = detail.stateEvents ?? [];
  const { latestFastForward, reviewSkippedByFastForward, acceptSkippedByFastForward } =
    deriveActiveFastForwards(detail);
  const antiDriftGates = deriveAntiDriftGates({
    detail,
    normalizedRuns,
    pipelineStages,
    reviewSkippedByFastForward,
    roster: state.roster,
  });
  const alignHeadline = deriveAlignHeadline(detail, normalizedRuns);

  const latestWorkflowPatch = [...stateEventsList]
    .reverse()
    .find(
      (ev): ev is Extract<typeof ev, { type: "workflow_patched" }> =>
        ev.type === "workflow_patched" && ev.contract_version === card.contract_version,
    );
  const latestSubtasksSpawned = [...stateEventsList]
    .reverse()
    .find(
      (ev): ev is Extract<typeof ev, { type: "subtasks_spawned" }> =>
        ev.type === "subtasks_spawned" && ev.contract_version === card.contract_version,
    );
  const latestTestsLock = [...stateEventsList]
    .reverse()
    .find(
      (ev): ev is Extract<typeof ev, { type: "contract_tests_locked" }> =>
        ev.type === "contract_tests_locked" && ev.contract_version === card.contract_version,
    );
  const dualSynthesis = detail.dualSynthesis ?? null;
  const completedChildCount = childTasks.filter((t) => t.status === "done").length;
  const totalSplitCount =
    childTasks.length > 0 ? childTasks.length : (latestSubtasksSpawned?.child_task_ids.length ?? 0);

  const latestExternalEvent =
    taskState.status === "external" && detail.stateEvents
      ? [...detail.stateEvents]
          .reverse()
          .find(
            (ev) =>
              ev.type === "external" || (ev.type === "decided" && ev.action === "return_external"),
          )
      : undefined;

  const activeSoftStallWarning = (() => {
    if (taskState.status !== "running") return null;
    const latestRun = normalizedRuns[normalizedRuns.length - 1]?.raw;
    const lastEv = latestRun?.events[latestRun.events.length - 1];
    if (lastEv?.kind === "stall_warning" && lastEv.phase === "soft_warning") {
      return lastEv;
    }
    return null;
  })();

  const showChecklistAboveDecision =
    (detail.reviewChecklist?.length ?? 0) > 0 &&
    taskState.status === "waiting" &&
    pendingDecision !== null &&
    pendingDecision.reason !== "budget_exceeded" &&
    pendingDecision.reason !== "upstream_cancelled" &&
    pendingDecision.reason !== "host_apply_approval" &&
    pendingDecision.reason !== "read_only_workspace_mutation";

  return (
    <ViewFrame
      left={
        <div className="crumbs">
          <button type="button" onClick={() => store.go("board")}>
            总览
          </button>
          <span>/</span>
          <span>{spaceName}</span>
          {parentTaskId ? (
            <>
              <span>/</span>
              <button
                type="button"
                className={parentTaskSummary ? undefined : "mono"}
                aria-label={`返回父需求 ${parentCrumbLabel}`}
                title={
                  parentTaskSummary
                    ? `返回父需求：${parentTaskSummary.title} (${parentTaskId})`
                    : `返回父需求：${parentTaskId}`
                }
                onClick={() => store.openTask(parentTaskId)}
              >
                {parentCrumbLabel}
              </button>
            </>
          ) : null}
          <span>/</span>
          <span className="mono">{card.id}</span>
        </div>
      }
      right={
        <>
          {taskState.status === "running" ||
          taskState.status === "queued" ||
          taskState.status === "paused" ? (
            <button
              type="button"
              className={`btn ${steerOpen ? "btn-light" : ""}`}
              aria-expanded={steerOpen}
              onClick={() => setSteerOpen((v) => !v)}
            >
              补充纠偏
            </button>
          ) : null}
          {taskState.status === "running" || taskState.status === "queued" ? (
            <button type="button" className="btn" onClick={() => void store.pauseTask(card.id)}>
              暂停
            </button>
          ) : null}
          {taskState.status === "paused" || taskState.status === "external" ? (
            <button
              type="button"
              className="btn btn-light"
              onClick={() => void store.resumeTask(card.id)}
            >
              继续推进
            </button>
          ) : null}
          {taskState.status === "external" ? (
            <button type="button" className="btn" onClick={() => void store.completeTask(card.id)}>
              标记已完成
            </button>
          ) : null}
          {canShowRestore ? (
            <button
              type="button"
              className="btn"
              onClick={() => void store.restoreHostBackup(card.id)}
            >
              从备份恢复
            </button>
          ) : null}
          {isSafeHttpUrl(detail.liveViewUrl) ? (
            <a className="btn" href={detail.liveViewUrl} target="_blank" rel="noopener noreferrer">
              打开实时视图
            </a>
          ) : null}
          {card.workspace_mode === "git_worktree" ? (
            <>
              <CheckpointPopover
                taskId={card.id}
                checkpoints={detail.checkpoints ?? []}
                isRunning={taskState.status === "running"}
              />
              <button type="button" className="btn" onClick={() => setDeliverPrOpen(true)}>
                <GitPrIcon />
                <span>提交 / PR</span>
              </button>
            </>
          ) : null}
          {canToggleScriptDrawer ? (
            <button
              type="button"
              className={`btn ${state.scriptDrawerOpen ? "btn-light" : ""}`}
              aria-pressed={state.scriptDrawerOpen}
              title="开关脚本输出 (J)"
              onClick={() => store.toggleScriptDrawer()}
            >
              <TerminalIcon />
              <span>脚本</span>
              {hasRunningScript ? <span className="dot dot-run" /> : null}
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => void handleCopyHandoff()}>
            复制交接包
          </button>
          <button
            type="button"
            className="btn"
            aria-label="下载交接包 Markdown"
            onClick={() => handleDownloadHandoff()}
          >
            下载 .md
          </button>
          {taskState.status !== "done" && taskState.status !== "cancelled" ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void store.cancelTask(card.id, "用户在详情页取消")}
            >
              取消
            </button>
          ) : null}
          {taskState.status !== "running" ? (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                if (
                  typeof window === "undefined" ||
                  window.confirm(
                    `确认删除任务「${card.title}」(${card.id})？工作区与历史回执将一并移除。`,
                  )
                ) {
                  void store.deleteTask(card.id);
                }
              }}
            >
              删除
            </button>
          ) : null}
        </>
      }
    >
      <div className="detail detail-v2-ledger" data-detail-layout="kinetic-flow-stage">
        {/* 超薄身份顶栏 */}
        <div className="d-head-compact">
          <div className="d-head-left">
            <div className="d-title">
              <h1>{card.title}</h1>
              <span
                className={`chip ${statusChip[1]}`}
                title={
                  effectiveHeaderStatus !== taskState.status
                    ? "当前状态由活跃裂变子切片上卷"
                    : undefined
                }
              >
                {statusChip[0]}
              </span>
              {activeSoftStallWarning ? (
                <span className="chip chip-warn">
                  停滞告警 · 静默 {activeSoftStallWarning.silentSec}s
                </span>
              ) : null}
              {detail.mergeQueueEntry ? (
                <span
                  className={`chip ${detail.mergeQueueEntry.state === "merging" ? "chip-ok" : ""}`}
                >
                  {detail.mergeQueueEntry.state === "merging"
                    ? "合并队列 · 正在合入"
                    : `合并队列 #${detail.mergeQueueEntry.position}`}
                </span>
              ) : null}
              {latestWorkflowPatch ? (
                <span className="chip chip-ok" title={latestWorkflowPatch.rationale}>
                  顾问已动态重排流程
                </span>
              ) : null}
              {latestSubtasksSpawned || childTasks.length > 0 ? (
                <span
                  className={`chip ${totalSplitCount > 0 && completedChildCount === totalSplitCount ? "chip-ok" : "chip-warn"}`}
                >
                  {`已裂变子卡 ${completedChildCount}/${totalSplitCount} 完成`}
                </span>
              ) : null}
              {latestFastForward ? (
                <>
                  <span className="chip chip-ok">
                    {`0-Token 快进 · ${latestFastForward.reason === "docs_only" ? "纯文档变更" : "纯测试变更"}`}
                  </span>
                  <span className="chip" data-fast-forward-skipped="true">
                    {latestFastForward.reason === "docs_only"
                      ? "已跳过：独立审查 + 真实验收"
                      : "已跳过：真实验收"}
                  </span>
                </>
              ) : null}
              {latestTestsLock ? (
                <span className="chip chip-ok">
                  {`红绿锁卷 · 已锁定 ${latestTestsLock.test_files.length} 个考卷测试`}
                </span>
              ) : null}
              {dualSynthesis ? (
                <span
                  className={`chip ${
                    dualSynthesis.status === "synthesized"
                      ? "chip-ok"
                      : dualSynthesis.status === "awaiting_decision"
                        ? "chip-warn"
                        : ""
                  }`}
                >
                  {dualSynthesis.status === "synthesized"
                    ? `双脑博弈合成${dualSynthesis.reused_brain_a_session ? " · 复用A会话" : ""}`
                    : dualSynthesis.status === "adopted_single"
                      ? "双脑择优采纳"
                      : dualSynthesis.status === "fallback_single"
                        ? "单脑降级规划"
                        : dualSynthesis.status === "awaiting_decision"
                          ? "双脑待决分歧"
                          : "双脑草案失败"}
                </span>
              ) : null}
            </div>

            <div className="d-sub">
              <PrioritySelect
                value={taskState.priority}
                disabled={taskState.status === "done" || taskState.status === "cancelled"}
                onChange={(next) => void store.updatePriority(card.id, next)}
              />
              <span>
                {card.workflow ? `${WORKFLOW_PRESET_LABEL[card.workflow.preset]} · ` : ""}
                {TRACK_LABEL[taskState.track]} · {WORKSPACE_LABEL[card.workspace_mode]} · 契约 v
                {taskState.contractVersion}
              </span>
              {card.parent ? (
                <span>
                  · 属于父任务{" "}
                  <button
                    type="button"
                    className="link mono"
                    onClick={() => store.openTask(card.parent!)}
                  >
                    {card.parent}
                  </button>
                </span>
              ) : null}
            </div>
          </div>

          <div className="d-head-kpis">
            <span>
              轮次 <b>{normalizedRuns.length}</b>
            </span>
            {contextWindowInfo ? (
              <span>
                水位 <b>{contextWindowInfo.percent}%</b>
              </span>
            ) : null}
            <span title={costKpiTitle}>
              花费 <b>{fmtUsd(totalDisplayCostUsd)}</b>
            </span>
            {taskSavedUsd > 0 ? (
              <span className="d-kpi-saved">净省 {fmtUsd(taskSavedUsd)}</span>
            ) : null}
          </div>
        </div>

        {/* 2D 闭环流转工作区 */}
        <div className="d-kinetic-workspace" key={card.id}>
          <DetailActionAlertsBand
            detail={detail}
            pendingDecision={pendingDecision}
            latestExternalEvent={latestExternalEvent}
            showChecklistAboveDecision={showChecklistAboveDecision}
            steerOpen={steerOpen}
            onToggleSteer={() => setSteerOpen((v) => !v)}
            onCloseSteer={() => setSteerOpen(false)}
            waitingChildDecisions={waitingChildDecisions}
            onOpenTask={(id) => store.openTask(id)}
          />

          <DetailFlowRail
            detail={detail}
            childTasks={childTasks}
            pipelineStages={pipelineStages}
            normalizedRuns={normalizedRuns}
            selectedIdx={selectedIdx}
            nowMs={nowMs}
            taskRate={taskRate}
            ratesByTask={state.ratesByTask}
            pricing={state.pricing}
            detailsOpen={timelineOpen}
            onToggleDetails={() => setTimelineState({ taskId, open: !timelineOpen })}
            onSelectRun={(idx) => {
              const target = stageModel.runIdxToTarget[idx];
              if (target) {
                focusStageInLedger(target.stageId, target.itemId, idx);
              } else {
                store.selectRun(idx);
              }
            }}
            onOpenTask={(id) => store.openTask(id)}
            activeStageId={openStageId}
            clickableStageIds={clickableStageIds}
            onSelectStage={(stageId, preferredRunIdx) => {
              const grp = stageModel.groups.find((g) => g.stageId === stageId);
              const preferredId =
                preferredRunIdx !== undefined && preferredRunIdx >= 0
                  ? stageModel.runIdxToTarget[preferredRunIdx]?.itemId
                  : undefined;
              focusStageInLedger(stageId, preferredId ?? grp?.defaultItemId, preferredRunIdx);
            }}
            onSelectAdvisor={(runIdx) => {
              const implGroup = stageModel.groups.find((g) => g.stageId === "implement");
              const advItem =
                (runIdx >= 0 ? implGroup?.items.find((it) => it.runIdx === runIdx) : undefined) ??
                [...(implGroup?.items ?? [])].reverse().find((it) => it.isAdvise);
              if (advItem) {
                focusStageInLedger(
                  "implement",
                  advItem.id,
                  advItem.runIdx >= 0 ? advItem.runIdx : undefined,
                );
              } else {
                store.showToast("当前任务尚未触发顾问旁路介入");
              }
            }}
          />

          <main className="detail-main-stage" aria-label="步骤台账工作台">
            <div className="detail-stage-sheet">
              {scratchWorkspaceDir ? (
                <section
                  className="ledger-align-bar"
                  aria-label="临时沙盒产物目录"
                  data-scratch-workspace="true"
                >
                  <div className="ledger-align-head">
                    <b>沙盒产物目录</b>
                    <span className="ledger-align-headline mono" title={scratchWorkspaceDir}>
                      {scratchWorkspaceDir}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-light"
                      onClick={() => void store.revealLocalPath(scratchWorkspaceDir)}
                    >
                      打开目录
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        if (navigator.clipboard?.writeText) {
                          void navigator.clipboard
                            .writeText(scratchWorkspaceDir)
                            .then(() => store.showToast("已复制产物目录路径"))
                            .catch(() => store.showToast("复制路径失败"));
                        } else {
                          store.showToast(scratchWorkspaceDir);
                        }
                      }}
                    >
                      复制路径
                    </button>
                  </div>
                  {scratchWorkspaceFiles.length > 0 ? (
                    <div className="v7-scratch-files">
                      {scratchWorkspaceFiles.map((relFile) => (
                        <button
                          key={relFile}
                          type="button"
                          className="btn btn-sm mono"
                          title={`在文件管理器中定位 ${scratchWorkspaceDir}/${relFile}`}
                          onClick={() =>
                            void store.revealLocalPath(`${scratchWorkspaceDir}/${relFile}`)
                          }
                        >
                          {relFile}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {childTasks.length > 0 && !pipelineStages.includes("implement") ? (
                <section className="ledger-align-bar" aria-label="裂变子卡">
                  <div className="ledger-align-head">
                    <b>{`裂变子卡 (${completedChildCount}/${childTasks.length})`}</b>
                    <span className="ledger-align-headline">
                      子卡合入父工作树并全部完成后，父卡将自动唤醒执行总集成验收
                    </span>
                  </div>
                  <div className="log">
                    {childTasks.map((child) => {
                      const childChip = STATUS_CHIP[child.status];
                      return (
                        <div key={child.id} className="log-item v7-child-row">
                          <button
                            type="button"
                            className="link mono v7-nowrap"
                            onClick={() => store.openTask(child.id)}
                          >
                            {child.id}
                          </button>
                          <span>
                            {child.title} ·{" "}
                            <span className={`chip ${childChip[1]}`}>{childChip[0]}</span>
                            {child.stage ? ` · ${stageMeta(child.stage).label}` : ""}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              <DetailStageLedger
                taskId={card.id}
                model={stageModel}
                runsCount={normalizedRuns.length}
                openStageId={openStageId}
                activeItemByStage={activeItemByStage}
                authMode={state.authMode}
                ratesByTask={state.ratesByTask}
                onOpenTask={(id) => store.openTask(id)}
                onToggleStage={(stageId) => {
                  const isClosing = openStageId === stageId;
                  if (isClosing) {
                    setLedgerUi((prev) => ({
                      taskId: card.id,
                      openStageId: null,
                      hasUserCollapsed: true,
                      activeItemByStage: prev.taskId === card.id ? prev.activeItemByStage : {},
                    }));
                    return;
                  }
                  const grp = stageModel.groups.find((g) => g.stageId === stageId);
                  const activeId = activeItemByStage[stageId] ?? grp?.defaultItemId;
                  const target = activeId ? stageModel.itemLookup[activeId] : undefined;
                  focusStageInLedger(stageId, activeId, target?.runIdx);
                }}
                onToggleCollapseAll={() => {
                  if (openStageId) {
                    setLedgerUi((prev) => ({
                      taskId: card.id,
                      openStageId: null,
                      hasUserCollapsed: true,
                      activeItemByStage: prev.taskId === card.id ? prev.activeItemByStage : {},
                    }));
                  } else if (stageModel.defaultFocus.stageId) {
                    focusStageInLedger(
                      stageModel.defaultFocus.stageId,
                      stageModel.defaultFocus.itemId ?? undefined,
                    );
                  }
                }}
                onSelectItem={(stageId, itemId) => {
                  const target = stageModel.itemLookup[itemId];
                  focusStageInLedger(stageId, itemId, target?.runIdx);
                }}
                onJumpToItem={(itemId) => {
                  const target = stageModel.itemLookup[itemId];
                  if (target) {
                    focusStageInLedger(
                      target.stageId,
                      target.itemId,
                      target.runIdx >= 0 ? target.runIdx : undefined,
                    );
                  }
                }}
                onOpenRunTui={(tid, dir) => void store.openRunTui(tid, dir)}
                onQuickSteer={(msg, intr) => store.steerTask(card.id, msg, intr)}
                onOpenCustomLightbox={(url, att) => {
                  setLightboxCustomUrl(url);
                  setLightboxAttachment(att);
                }}
              />

              {!showChecklistAboveDecision ? (
                <ReviewChecklistPanel
                  taskId={card.id}
                  taskStatus={taskState.status}
                  taskStage={taskState.stage}
                  items={detail.reviewChecklist ?? []}
                  onResolved={() => store.loadTaskDetail(card.id)}
                />
              ) : null}

              <DetailAcceptBarSection
                detail={detail}
                normalizedRuns={normalizedRuns}
                pipelineStages={pipelineStages}
                authMode={state.authMode}
                alignHeadline={alignHeadline}
                antiDriftGates={antiDriftGates}
                reviewSkippedByFastForward={reviewSkippedByFastForward}
                acceptSkippedByFastForward={acceptSkippedByFastForward}
                onOpenBriefModal={() => setBriefModalOpen(true)}
                onOpenCustomLightbox={(url, att) => {
                  setLightboxCustomUrl(url);
                  setLightboxAttachment(att);
                }}
              />

              <DetailTaskDocsSection
                detail={detail}
                hasAnyRuns={normalizedRuns.length > 0}
                onOpenAttachment={(att) => setLightboxAttachment(att)}
                leadingFold={
                  <DetailSessionOverviewFold
                    detail={detail}
                    normalizedRuns={normalizedRuns}
                    selectedIdx={selectedIdx}
                    nowMs={nowMs}
                    isRemote={state.authMode === "remote"}
                    rosterNames={state.roster.roster}
                    onSelectRun={(idx) => {
                      const target = stageModel.runIdxToTarget[idx];
                      if (target) {
                        focusStageInLedger(target.stageId, target.itemId, idx);
                      } else {
                        store.selectRun(idx);
                      }
                    }}
                    onOpenRunTui={(tid, dir) => void store.openRunTui(tid, dir)}
                  />
                }
              />

              <DetailRetroBudgetSection
                detail={detail}
                store={store}
                runsCount={normalizedRuns.length}
                returnedCount={returnedCount}
                taskCostUsd={taskCostUsd}
                taskSavedUsd={taskSavedUsd}
                contextWindowInfo={contextWindowInfo}
              />
            </div>
          </main>
        </div>

        <ScriptDrawer spaceId={card.space} taskId={card.id} scripts={spaceScripts} />
      </div>

      <DeliverPrModal
        taskId={card.id}
        taskStatus={taskState.status}
        open={deliverPrOpen}
        onOpenChange={setDeliverPrOpen}
      />

      <AttachmentLightbox
        attachment={lightboxAttachment}
        imageUrl={
          lightboxAttachment ? (lightboxCustomUrl ?? taskAttachmentUrl(lightboxAttachment)) : null
        }
        onClose={() => {
          setLightboxAttachment(null);
          setLightboxCustomUrl(null);
        }}
      />

      <DetailBriefModal
        open={briefModalOpen}
        onOpenChange={setBriefModalOpen}
        markdown={brief || card.contract.goal}
      />
    </ViewFrame>
  );
}

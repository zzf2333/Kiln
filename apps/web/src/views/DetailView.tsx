import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import type { TaskAttachment } from "../api/types";
import { AttachmentLightbox } from "../components/AttachmentLightbox";
import { CheckpointPopover } from "../components/CheckpointPopover";
import { DecisionBox } from "../components/DecisionBox";
import { DeliverPrModal } from "../components/DeliverPrModal";
import { CloseIcon, GitPrIcon, TerminalIcon } from "../components/Icons";
import { MarkdownContent } from "../components/MarkdownContent";
import { PrioritySelect } from "../components/PrioritySelect";
import { ReviewChecklistPanel } from "../components/ReviewChecklistPanel";
import { ScriptDrawer } from "../components/ScriptDrawer";
import { ViewFrame } from "../components/ViewFrame";
import {
  DetailAcceptBarSection,
  type AntiDriftGateBadge,
} from "../components/detail/DetailAcceptBarSection";
import { DetailActiveRunStage } from "../components/detail/DetailActiveRunStage";
import { DetailFlowRail } from "../components/detail/DetailFlowRail";
import { DetailRetroBudgetSection } from "../components/detail/DetailRetroBudgetSection";
import { DetailTaskDocsSection } from "../components/detail/DetailTaskDocsSection";
import { isGatePassed, normalizeTaskRuns } from "../components/detail/detailHelpers";
import {
  STATUS_CHIP,
  TRACK_LABEL,
  WORKFLOW_PRESET_LABEL,
  WORKSPACE_LABEL,
  fmtTime,
  fmtUsd,
  getPipelineStages,
  isSafeHttpUrl,
  stageMeta,
} from "../state/format";
import { computeGrandSavedUsd, computeTurnsCostUsd } from "../state/pricing";
import { isProjectSpace, useKilnStore } from "../state/store";
import { HostStagedDiffSection } from "./ResolveView";

export function DetailView() {
  const { store, state } = useKilnStore();
  const [showHandoff, setShowHandoff] = useState(false);
  const [showRawEvents, setShowRawEvents] = useState(false);
  const [deliverPrOpen, setDeliverPrOpen] = useState(false);
  const [briefModalOpen, setBriefModalOpen] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [steerSubmitting, setSteerSubmitting] = useState(false);
  const [lightboxAttachment, setLightboxAttachment] = useState<TaskAttachment | null>(null);
  const [lightboxCustomUrl, setLightboxCustomUrl] = useState<string | null>(null);

  const taskId = state.taskId;
  const detail = taskId ? state.taskDetails[taskId] : undefined;
  const taskSummary = taskId ? state.tasks.find((t) => t.id === taskId) : undefined;
  const activeTaskIdRef = useRef(taskId);
  const steerReqSeqRef = useRef(0);
  activeTaskIdRef.current = taskId;

  useEffect(() => {
    steerReqSeqRef.current += 1;
    setShowHandoff(false);
    setShowRawEvents(false);
    setDeliverPrOpen(false);
    setBriefModalOpen(false);
    setSteerOpen(false);
    setSteerText("");
    setSteerSubmitting(false);
    setLightboxAttachment(null);
    setLightboxCustomUrl(null);
  }, [taskId]);

  const detailSpaceId = detail?.card.space;
  const detailTaskId = detail?.card.id;
  useEffect(() => {
    if (!detailTaskId || !detailSpaceId) return;
    if (state.scriptDrawerOpen || isProjectSpace(state.spaces[detailSpaceId])) {
      void store.loadScriptRunsForTask(detailSpaceId, detailTaskId);
    }
  }, [detailTaskId, detailSpaceId, state.scriptDrawerOpen]);

  if (!taskId) return null;

  if (!detail) {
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
  const statusChip = STATUS_CHIP[taskState.status];
  const nowMs = Date.now();

  const normalizedRuns = normalizeTaskRuns(detail, nowMs);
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

  const pipelineStages = getPipelineStages(
    taskState.track,
    card.contract.human_accept,
    card.workflow,
  );
  if (
    taskState.stage &&
    !pipelineStages.includes(taskState.stage) &&
    (taskState.stage === "triage" || taskState.stage === "advise")
  ) {
    pipelineStages.splice(pipelineStages.length - 1, 0, taskState.stage);
  }

  const taskRate = Math.round(state.ratesByTask[card.id] ?? 0);
  const canShowRestore = card.workspace_mode === "host_scoped" && detail.hostBackup !== null;
  const returnedCount = normalizedRuns.filter((r) => r.visualState === "returned").length;
  const taskCostUsd = computeTurnsCostUsd(detail.usageTurns, detail.usage.costUsd, state.pricing);
  const taskSavedUsd = computeGrandSavedUsd(detail.usage, state.pricing);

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

  const latestGate = (() => {
    for (let i = detail.runs.length - 1; i >= 0; i -= 1) {
      if (detail.runs[i]!.gate) return detail.runs[i]!.gate!;
    }
    return null;
  })();
  const latestImplMeta = (() => {
    for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
      if (normalizedRuns[i]!.stage === "implement" && normalizedRuns[i]!.raw.meta) {
        return normalizedRuns[i]!.raw.meta!;
      }
    }
    return null;
  })();
  const latestReviewMeta = (() => {
    for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
      if (normalizedRuns[i]!.stage === "review" && normalizedRuns[i]!.raw.meta) {
        return normalizedRuns[i]!.raw.meta!;
      }
    }
    return null;
  })();

  const stateEventsList = detail.stateEvents ?? [];
  const activeFastForwards: Array<
    Extract<(typeof stateEventsList)[number], { type: "stage_fast_forwarded" }>
  > = [];
  for (let i = stateEventsList.length - 1; i >= 0; i -= 1) {
    const ev = stateEventsList[i]!;
    if (ev.type === "contract_updated" || (ev.type === "running" && ev.stage === "implement")) {
      break;
    }
    if (
      ev.type === "stage_fast_forwarded" &&
      (ev.contract_version === undefined || ev.contract_version === card.contract_version)
    ) {
      activeFastForwards.push(ev);
    }
  }
  const latestFastForward = activeFastForwards[0];
  const reviewSkippedByFastForward = activeFastForwards.some(
    (ev) => ev.skipped_stage === "review" || ev.reason === "docs_only",
  );
  const acceptSkippedByFastForward = activeFastForwards.some(
    (ev) =>
      ev.skipped_stage === "accept" ||
      (ev.to_stage === "deliver" && (ev.reason === "docs_only" || ev.reason === "tests_only")),
  );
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

  const antiDriftGates: AntiDriftGateBadge[] = [
    latestGate
      ? {
          label: "范围门禁",
          text: latestGate.scope_ok ? "0 越界" : `${latestGate.out_of_scope_paths.length} 越界`,
          tone: latestGate.scope_ok ? "ok" : "bad",
        }
      : card.workspace_mode === "scratch_dir"
        ? { label: "沙盒隔离", text: "仅 scratch_dir", tone: "ok" }
        : { label: "范围门禁", text: `已锁 ${card.contract.scope.length} 项`, tone: "ok" },
    latestGate
      ? {
          label: "冻结测试",
          text:
            latestGate.frozen_files_changed.length === 0
              ? "SHA256 一致"
              : `${latestGate.frozen_files_changed.length} 处改动`,
          tone: latestGate.frozen_files_changed.length === 0 ? "ok" : "bad",
        }
      : {
          label: "冻结测试",
          text: card.contract.accept_files_hash === "pending" ? "待锁定" : "SHA256 就绪",
          tone: card.contract.accept_files_hash === "pending" ? "warn" : "ok",
        },
    latestImplMeta && latestReviewMeta
      ? {
          label: "异构审查",
          text: `${latestImplMeta.agent} ${
            latestImplMeta.agent === latestReviewMeta.agent &&
            latestImplMeta.model === latestReviewMeta.model
              ? "="
              : "≠"
          } ${latestReviewMeta.agent}`,
          tone:
            latestImplMeta.agent === latestReviewMeta.agent &&
            latestImplMeta.model === latestReviewMeta.model
              ? "bad"
              : "ok",
        }
      : reviewSkippedByFastForward
        ? { label: "异构审查", text: "快进已跳过", tone: "ok" }
        : !pipelineStages.includes("review")
          ? { label: "流程模式", text: "直出短链", tone: "ok" }
          : {
              label: "异构审查",
              text: state.roster.heterogeneous_review ? "异构开启" : "同家族允许",
              tone: state.roster.heterogeneous_review ? "ok" : "warn",
            },
    latestGate
      ? {
          label: "验收门禁",
          text: isGatePassed(latestGate)
            ? `exit ${latestGate.accept_exit_code}`
            : `未通过 (exit ${latestGate.accept_exit_code})`,
          tone: isGatePassed(latestGate) ? "ok" : "bad",
        }
      : { label: "验收门禁", text: "待运行", tone: "warn" },
  ];

  const alignHeadline =
    normalizedRuns[normalizedRuns.length - 1]?.raw.antiDriftSummary?.output ??
    card.workflow?.pm_rationale ??
    card.contract.goal;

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
        setShowHandoff(true);
        store.showToast("已展开交接包全文");
      }
    } catch {
      setShowHandoff(true);
      store.showToast("已展开交接包全文");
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
      setShowHandoff(true);
      store.showToast("已展开交接包全文");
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

  const restoreErr = state.restoreResult && !state.restoreResult.ok ? state.restoreResult : null;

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
  const childTasks = state.tasks.filter((t) => t.parent_id === card.id);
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
    if (!latestRun || latestRun.events.length === 0) return null;
    for (let i = latestRun.events.length - 1; i >= 0; i -= 1) {
      const ev = latestRun.events[i]!;
      if (ev.kind === "stall_warning") return ev.phase === "soft_warning" ? ev : null;
      if (ev.kind === "exit") return null;
      return null;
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
      <div className="detail detail-v2-ledger" data-detail-layout="narrow-left-ledger">
        {/* 超薄身份顶栏 */}
        <div className="d-head-compact">
          <div className="d-head-left">
            <div className="d-title">
              <h1>{card.title}</h1>
              <span className={`chip ${statusChip[1]}`}>{statusChip[0]}</span>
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
            <span>
              花费 <b>{fmtUsd(taskCostUsd)}</b>
            </span>
            {taskSavedUsd > 0 ? (
              <span style={{ color: "var(--ok-fg)" }}>净省 {fmtUsd(taskSavedUsd)}</span>
            ) : null}
          </div>
        </div>

        {/* 方案 B 主工作区：左 308px 实况流程轨 + 右宽阔精密台账工作台 */}
        <div className="d-ledger-workspace" key={card.id}>
          <DetailFlowRail
            detail={detail}
            pipelineStages={pipelineStages}
            normalizedRuns={normalizedRuns}
            selectedIdx={selectedIdx}
            nowMs={nowMs}
            taskRate={taskRate}
            onSelectRun={(idx) => store.selectRun(idx)}
          />

          <main className="detail-main-stage" aria-label="步骤台账工作台">
            <div className="detail-stage-sheet">
              {/* 冲突与即时行动区 */}
              {restoreErr ? (
                <div className="conflict-box" role="alert">
                  <div className="conflict-head">
                    <span>
                      {restoreErr.code === "hash_mismatch"
                        ? "拦截恢复：目标文件已被后续修改（409 hash_mismatch）"
                        : restoreErr.message}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => store.clearRestoreResult()}
                    >
                      关闭
                    </button>
                  </div>
                  {restoreErr.conflicts && restoreErr.conflicts.length > 0 ? (
                    restoreErr.conflicts.map((c, idx) => (
                      <div key={idx} style={{ marginTop: "8px" }}>
                        <div className="conflict-meta">
                          <div>冲突路径：{c.targetCanonicalPath}</div>
                          <div>期望 SHA256：{c.expectedPostSha256 ?? "<none>"}</div>
                          <div>实际 SHA256：{c.actualSha256 ?? "<missing>"}</div>
                        </div>
                        {c.diff ? <div className="code">{c.diff}</div> : null}
                      </div>
                    ))
                  ) : restoreErr.hashMismatch ? (
                    <div className="conflict-meta">
                      <div>冲突路径：{restoreErr.hashMismatch.path}</div>
                      <div>期望 SHA256：{restoreErr.hashMismatch.expectedSha256}</div>
                      <div>实际 SHA256：{restoreErr.hashMismatch.actualSha256}</div>
                      {restoreErr.hashMismatch.diff ? (
                        <div className="code">{restoreErr.hashMismatch.diff}</div>
                      ) : null}
                    </div>
                  ) : null}
                  {restoreErr.lockConflicts && restoreErr.lockConflicts.length > 0 ? (
                    <div className="conflict-meta">
                      {restoreErr.lockConflicts
                        .map((lc) => `${lc.path}（被 ${lc.heldByTaskId} 占用）`)
                        .join("；")}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {showChecklistAboveDecision ? (
                <ReviewChecklistPanel
                  taskId={card.id}
                  taskStatus={taskState.status}
                  taskStage={taskState.stage}
                  items={detail.reviewChecklist ?? []}
                  onResolved={() => store.loadTaskDetail(card.id)}
                />
              ) : null}

              {taskState.status === "waiting" && pendingDecision ? (
                <DecisionBox
                  decision={pendingDecision}
                  currentAcceptCmd={card.contract.accept_cmd}
                  onSubmit={(payload) => store.submitDecision(card.id, payload)}
                  onOpenResolve={() => store.openResolve(card.id)}
                />
              ) : null}

              {taskState.status === "external" ? (
                <section className="external-box" role="status">
                  <div className="external-head">
                    <span>外部等待中（当前不会自动继续推进）</span>
                    {latestExternalEvent ? (
                      <span className="muted mono">{fmtTime(latestExternalEvent.at)}</span>
                    ) : null}
                  </div>
                  <p className="external-meta">
                    {latestExternalEvent?.type === "external" && latestExternalEvent.detail
                      ? `说明：${latestExternalEvent.detail}。`
                      : latestExternalEvent?.type === "decided"
                        ? `于 ${fmtTime(latestExternalEvent.at)} 经人工选择转入外部等待（decision ${latestExternalEvent.decision_id}）。`
                        : "当前任务处于外部等待挂起状态。"}
                    请确认外部前置条件已就绪后点「继续推进」，或直接点「标记已完成」结束任务。
                  </p>
                  <div className="external-actions">
                    <button
                      type="button"
                      className="btn btn-light"
                      onClick={() => void store.resumeTask(card.id)}
                    >
                      继续推进
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void store.completeTask(card.id)}
                    >
                      标记已完成
                    </button>
                  </div>
                </section>
              ) : null}

              <HostStagedDiffSection detail={detail} />

              {!showChecklistAboveDecision ? (
                <ReviewChecklistPanel
                  taskId={card.id}
                  taskStatus={taskState.status}
                  taskStage={taskState.stage}
                  items={detail.reviewChecklist ?? []}
                  onResolved={() => store.loadTaskDetail(card.id)}
                />
              ) : null}

              {steerOpen || (detail.steers && detail.steers.length > 0) ? (
                <section className="steer-panel" aria-label="运行中补充纠偏">
                  <div className="steer-head">
                    <b>运行中补充纠偏（不改动契约）</b>
                    {taskState.status === "running" ||
                    taskState.status === "queued" ||
                    taskState.status === "paused" ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setSteerOpen((v) => !v)}
                      >
                        {steerOpen ? "收起输入" : "追加提示"}
                      </button>
                    ) : null}
                  </div>
                  {steerOpen &&
                  (taskState.status === "running" ||
                    taskState.status === "queued" ||
                    taskState.status === "paused") ? (
                    <div className="steer-form">
                      <textarea
                        className="steer-input"
                        rows={2}
                        aria-label="补充纠偏指令"
                        placeholder="在不修改目标与 scope 的前提下补充执行提示（如：优先复用现有 helper）"
                        value={steerText}
                        disabled={steerSubmitting}
                        onChange={(e) => setSteerText(e.target.value)}
                      />
                      <div className="steer-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-light"
                          disabled={steerSubmitting || steerText.trim().length === 0}
                          onClick={async () => {
                            const reqTaskId = card.id;
                            const seq = ++steerReqSeqRef.current;
                            const isCurrent = () =>
                              activeTaskIdRef.current === reqTaskId &&
                              steerReqSeqRef.current === seq;
                            setSteerSubmitting(true);
                            const ok = await store.steerTask(reqTaskId, steerText, false);
                            if (!isCurrent()) return;
                            setSteerSubmitting(false);
                            if (ok) {
                              setSteerText("");
                              setSteerOpen(false);
                            }
                          }}
                        >
                          下一棒生效
                        </button>
                        {taskState.status === "running" ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={steerSubmitting || steerText.trim().length === 0}
                            onClick={async () => {
                              const reqTaskId = card.id;
                              const seq = ++steerReqSeqRef.current;
                              const isCurrent = () =>
                                activeTaskIdRef.current === reqTaskId &&
                                steerReqSeqRef.current === seq;
                              setSteerSubmitting(true);
                              const ok = await store.steerTask(reqTaskId, steerText, true);
                              if (!isCurrent()) return;
                              setSteerSubmitting(false);
                              if (ok) {
                                setSteerText("");
                                setSteerOpen(false);
                              }
                            }}
                          >
                            中断当前棒并立即重跑
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {detail.steers && detail.steers.length > 0 ? (
                    <ul className="steer-list">
                      {detail.steers.map((s) => (
                        <li key={s.id} className="steer-item">
                          <span className="mono muted">{fmtTime(s.at)}</span>
                          <span className="chip">{s.interrupt ? "中断重跑" : "下一棒生效"}</span>
                          <span className="steer-msg">{s.message}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </section>
              ) : null}

              {scratchWorkspaceDir ? (
                <section
                  className="ledger-align-bar"
                  aria-label="临时沙盒产物目录"
                  data-scratch-workspace="true"
                >
                  <div className="ledger-align-head" style={{ flexWrap: "wrap" }}>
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
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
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

              {childTasks.length > 0 ? (
                <section className="ledger-align-bar" aria-label="并行裂变子卡">
                  <div className="ledger-align-head">
                    <b>{`并行裂变子卡 (${completedChildCount}/${childTasks.length})`}</b>
                    <span className="ledger-align-headline">
                      子卡合入父工作树并全部完成后，父卡将自动唤醒执行总集成验收
                    </span>
                  </div>
                  <div className="log">
                    {childTasks.map((child) => {
                      const childChip = STATUS_CHIP[child.status];
                      return (
                        <div
                          key={child.id}
                          className="log-item"
                          style={{ gridTemplateColumns: "auto 1fr", alignItems: "center" }}
                        >
                          <button
                            type="button"
                            className="link mono"
                            style={{ whiteSpace: "nowrap" }}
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

              {/* 紧凑门禁与验真矩阵条 */}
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

              {/* 核心层：当前选中步骤的精密台账审查区 */}
              <DetailActiveRunStage
                detail={detail}
                normalizedRuns={normalizedRuns}
                selectedIdx={selectedIdx}
                selectedRun={selectedRun}
                authMode={state.authMode}
                rosterNames={state.roster.roster}
                showHandoff={showHandoff}
                showRawEvents={showRawEvents}
                onToggleRawEvents={() => setShowRawEvents((v) => !v)}
                onSelectRun={(idx) => store.selectRun(idx)}
                onOpenRunTui={(tid, dir) => void store.openRunTui(tid, dir)}
                onQuickSteer={(msg, intr) => store.steerTask(card.id, msg, intr)}
              />

              {/* 任务方案文档、交付契约与流转台账（全部长文默认折叠） */}
              <DetailTaskDocsSection
                detail={detail}
                hasAnyRuns={normalizedRuns.length > 0}
                onOpenAttachment={(att) => setLightboxAttachment(att)}
              />

              {/* 资源水位、单卡预算、RETRO 复盘与 GitHub PR 反馈 */}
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

      {briefModalOpen ? (
        <Dialog.Root open={briefModalOpen} onOpenChange={setBriefModalOpen}>
          <Dialog.Portal>
            <Dialog.Overlay
              className="palette-mask open"
              onClick={(e) => {
                if (e.target === e.currentTarget) setBriefModalOpen(false);
              }}
            >
              <Dialog.Content
                className="modal-card modal-card-wide"
                aria-describedby={undefined}
                onEscapeKeyDown={(e) => {
                  e.preventDefault();
                  setBriefModalOpen(false);
                }}
              >
                <div className="modal-head">
                  <Dialog.Title>立项方案原文（BRIEF.md）</Dialog.Title>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="关闭 BRIEF 弹窗"
                    onClick={() => setBriefModalOpen(false)}
                  >
                    <CloseIcon />
                  </button>
                </div>
                <div className="modal-body">
                  <MarkdownContent text={brief || card.contract.goal} />
                </div>
              </Dialog.Content>
            </Dialog.Overlay>
          </Dialog.Portal>
        </Dialog.Root>
      ) : null}
    </ViewFrame>
  );
}

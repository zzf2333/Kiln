import type {
  AcceptVerificationReport,
  GateReport,
  PricingConfig,
  StageId,
} from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse, UsageTurnRow } from "../../api/types";
import { fmtTime, stageMeta } from "../../state/format";
import { computeTurnsCostUsd } from "../../state/pricing";
import { isGatePassed, type NormalizedRun } from "./detailHelpers";
import type { StationCls } from "./kineticFlowTypes";
import type { ReceiptFinding } from "./receiptParser";

export type StageLedgerTone = "done" | "live" | "blocked" | "returned" | "todo";

export function agentDotKey(agent: string): "pi" | "agy" | "codex" | "kernel" {
  const lower = agent.toLowerCase();
  if (lower.includes("pi")) return "pi";
  if (lower.includes("agy")) return "agy";
  if (lower.includes("codex")) return "codex";
  return "kernel";
}

export type SubtaskTopologyMode = "parallel" | "serial" | "mixed" | "single";

export interface StageLedgerSubtaskSliceItem {
  task: BootstrapTask;
  cls: StationCls;
  stageLabel: string;
  dependsOnIds: string[];
  waitingOnWaveNumbers: number[];
  tokens: number;
  costUsd: number;
  agent: string;
  model: string;
  /** 0=排队未启动, 1=实施, 2=门禁, 3=审验, 4=合入 */
  miniStepIndex: 0 | 1 | 2 | 3 | 4;
}

export interface StageLedgerSubtaskWave {
  waveNumber: number;
  mode: "parallel" | "serial";
  status: StationCls;
  items: StageLedgerSubtaskSliceItem[];
}

export interface StageLedgerSubtaskSlices {
  topologyMode: SubtaskTopologyMode;
  modeBadge: string;
  mechanismNote: string;
  doneCount: number;
  totalCount: number;
  runningCount: number;
  waitingCount: number;
  activeWaveNumber: number | null;
  totalTokens: number;
  totalCostUsd: number;
  waves: StageLedgerSubtaskWave[];
}

export interface AdvisorStageDetail {
  decisionKind: string;
  triggerProblem: string;
  chosenApproach: string;
  actionPlan: string;
  redlineVerdict: string;
  redlineTriggered: boolean;
}

export interface UpstreamTriggerInfo {
  sourceItemId: string;
  sourceTitle: string;
  issues: string[];
}

export interface StageLedgerItem {
  id: string;
  stageId: StageId;
  groupStageId: StageId;
  runIdx: number;
  run: NormalizedRun | null;
  dirName: string;
  sourceDirName: string;
  round: number;
  tabLabel: string;
  isAdvise: boolean;
  isSynthetic: boolean;
  tone: StageLedgerTone;
  statusText: string;
  agent: string;
  model: string;
  roleLabel: string;
  timeRange: string;
  durationMs: number;
  durationText: string;
  totalTokens: number;
  tokensText: string;
  cacheHitPct: number;
  costUsd: number;
  costText: string;
  eventsCount: number;
  toolCalls: number;
  toolFails: number;
  tuiSupported: boolean;
  tuiPreview: string | null;
  tuiUnavailableReason: string | null;
  goal: string;
  inputTitle: string;
  inputRef: string | null;
  checkpointRef: string | null;
  summary: string;
  fixExcerpt: string;
  changedPaths: string[];
  findings: ReceiptFinding[];
  scenarios: AcceptVerificationReport["scenarios"];
  acceptReport: AcceptVerificationReport | null;
  acceptEntryMode: string | null;
  gate: GateReport | null;
  gatePassSummary: string;
  gateOutputTail: string;
  advisorDetail: AdvisorStageDetail | null;
  jumpToFixItemId: string | null;
  jumpToFixLabel: string | null;
  upstreamTrigger: UpstreamTriggerInfo | null;
  retroSummary: string | null;
  rawReceipt: string | null;
  rawHandoff: string | null;
  hasHandoff?: boolean;
}

export interface StageLedgerGroup {
  stageId: StageId;
  num: string;
  label: string;
  items: StageLedgerItem[];
  defaultItemId: string;
  latestItem: StageLedgerItem;
  tuiItem: StageLedgerItem | null;
  countText: string;
  rejects: number;
  advises: number;
  tone: StageLedgerTone;
  statusText: string;
  hadIssues: boolean;
  totalDurationText: string;
  totalTokensText: string;
  totalCostText: string;
  subtaskSlices?: StageLedgerSubtaskSlices | null;
}

export interface StageLedgerModel {
  groups: StageLedgerGroup[];
  itemLookup: Record<string, { stageId: StageId; itemId: string; runIdx: number }>;
  runIdxToTarget: Record<number, { stageId: StageId; itemId: string }>;
  defaultFocus: { stageId: StageId | null; itemId: string | null };
}

export function summarizeRunTurns(
  turns: readonly UsageTurnRow[],
  run: NormalizedRun,
  pricing: PricingConfig | null,
): { totalTokens: number; cacheHitPct: number; costUsd: number } {
  if (turns.length === 0) {
    const io = run.raw.ioSummary;
    return {
      totalTokens: io?.totalTokens ?? 0,
      cacheHitPct: 0,
      costUsd: io?.costUsd ?? 0,
    };
  }
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  for (const t of turns) {
    inputTokens += t.input_tokens;
    cachedTokens += t.cached_input_tokens;
    outputTokens += t.output_tokens;
  }
  const totalTokens = inputTokens + outputTokens;
  const cacheHitPct =
    inputTokens > 0 ? Math.min(100, Math.round((cachedTokens / inputTokens) * 100)) : 0;
  const costUsd = computeTurnsCostUsd(turns, run.raw.ioSummary?.costUsd ?? 0, pricing);
  return { totalTokens, cacheHitPct, costUsd };
}

export function makeSyntheticVerifyItems(items: StageLedgerItem[]): StageLedgerItem[] {
  return items
    .filter((it) => it.gate !== null)
    .map((it, idx) => {
      const g = it.gate!;
      const ok = isGatePassed(g);
      return {
        ...it,
        id: `verify-${it.id}`,
        stageId: "verify",
        groupStageId: "verify",
        dirName: `${it.dirName} / GATE.yaml`,
        tabLabel: `${it.tabLabel} 门禁`,
        isAdvise: false,
        isSynthetic: true,
        tone: ok ? "done" : "returned",
        statusText: ok ? "已核验" : `异常 exit=${g.accept_exit_code}`,
        agent: "kernel",
        model: "0-token-gate",
        roleLabel: "隔离确定性门禁",
        durationMs: g.accept_duration_ms,
        durationText: `${(g.accept_duration_ms / 1000).toFixed(1)}s`,
        totalTokens: 0,
        tokensText: "0 tok",
        cacheHitPct: 0,
        costUsd: 0,
        costText: "$0.00",
        eventsCount: 0,
        toolCalls: 1,
        toolFails: ok ? 0 : 1,
        tuiSupported: false,
        tuiPreview: null,
        tuiUnavailableReason: "确定性门禁由内核直接执行，无 Agent 会话",
        goal: "零 AI Token 消耗：隔离校验 Schema、Scope 范围、冻结基线与验收构建命令。",
        inputTitle: `来自 ${it.dirName} 产出的 0-Token 门禁校验`,
        inputRef: it.dirName,
        checkpointRef: null,
        run: null,
        summary: it.gatePassSummary || g.accept_cmd || "0-Token 门禁校验完成",
        fixExcerpt: "",
        changedPaths: [],
        findings: [],
        scenarios: [],
        acceptReport: null,
        acceptEntryMode: null,
        advisorDetail: null,
        upstreamTrigger: null,
        rawReceipt: null,
        rawHandoff: null,
        round: idx + 1,
      };
    });
}

export function makeSyntheticBoundaryItem(
  stageId: StageId,
  detail: TaskDetailResponse,
): StageLedgerItem {
  const { card, state: taskState } = detail;
  const isIntake = stageId === "intake";
  const isDeliver = stageId === "deliver";
  const doneEvent = detail.stateEvents
    ? [...detail.stateEvents].reverse().find((ev) => ev.type === "done")
    : undefined;
  let tone: StageLedgerTone = "todo";
  let statusText = "待执行";
  if (isIntake) {
    tone = "done";
    statusText = `契约 v${taskState.contractVersion}`;
  } else if (isDeliver) {
    if (taskState.status === "done") {
      tone = "done";
      statusText = "已交付";
    } else if (taskState.stage === "deliver" && taskState.status === "running") {
      tone = "live";
      statusText = "交付中";
    } else if (taskState.stage === "deliver" && taskState.status === "waiting") {
      tone = "blocked";
      statusText = "等你决定";
    }
  } else if (
    stageId === "verify" &&
    taskState.stage === "verify" &&
    taskState.status === "running"
  ) {
    tone = "live";
    statusText = "门禁执行中";
  }

  return {
    id: `synth-${stageId}-${card.id}`,
    stageId,
    groupStageId: stageId,
    runIdx: -1,
    run: null,
    dirName: isIntake ? `contract-v${taskState.contractVersion}` : stageId,
    sourceDirName: "",
    round: 1,
    tabLabel: isIntake ? `契约 v${taskState.contractVersion}` : isDeliver ? "终态" : "待执行",
    isAdvise: false,
    isSynthetic: true,
    tone,
    statusText,
    agent: "kernel",
    model: isDeliver ? card.workspace_mode : isIntake ? "contract" : "pending",
    roleLabel: isIntake ? "立项契约" : isDeliver ? "交付归档" : "阶段排队中",
    timeRange: isIntake
      ? fmtTime(card.created_at)
      : isDeliver && taskState.status === "done"
        ? fmtTime(doneEvent?.at ?? card.updated_at)
        : "—",
    durationMs: 0,
    durationText: "—",
    totalTokens: 0,
    tokensText: "0 tok",
    cacheHitPct: 0,
    costUsd: 0,
    costText: "$0.00",
    eventsCount: 0,
    toolCalls: 0,
    toolFails: 0,
    tuiSupported: false,
    tuiPreview: null,
    tuiUnavailableReason: "内核确定性阶段，无独立 Agent 会话",
    goal: isIntake
      ? card.contract.goal
      : isDeliver
        ? `按 ${card.contract.deliver.mode} 模式完成交付并沉淀任务归档。`
        : `${stageMeta(stageId).label}阶段尚未启动执行。`,
    inputTitle: isIntake ? card.contract.goal : `${stageMeta(stageId).label}任务输入`,
    inputRef: isIntake ? card.contract.accept_cmd : null,
    checkpointRef: null,
    summary: isIntake
      ? card.contract.goal
      : isDeliver
        ? taskState.status === "done"
          ? `交付完成 · ${card.contract.deliver.mode} (${card.workspace_mode})`
          : "等待前置门禁与验收全部通过后交付"
        : "尚未进入该阶段",
    fixExcerpt: "",
    changedPaths: isIntake ? card.contract.scope : [],
    findings: [],
    scenarios: [],
    acceptReport: null,
    acceptEntryMode: null,
    gate: null,
    gatePassSummary: "",
    gateOutputTail: "",
    advisorDetail: null,
    jumpToFixItemId: null,
    jumpToFixLabel: null,
    upstreamTrigger: null,
    retroSummary: isDeliver ? (detail.retro?.report.summary ?? null) : null,
    rawReceipt: null,
    rawHandoff: null,
  };
}

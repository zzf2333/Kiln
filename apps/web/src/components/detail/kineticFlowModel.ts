import type { StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse } from "../../api/types";
import { fmtDurationMs, stageMeta } from "../../state/format";
import { computeStationStatus, extractLiveBurnSteps, type NormalizedRun } from "./detailHelpers";

export type StationCls = ReturnType<typeof computeStationStatus>["cls"];
export type ConduitState = "idle" | "done" | "active";
export type ConduitTone = "copper" | "teal" | "amber" | "crimson";
export type ConduitRouteKind =
  | "linear"
  | "fork_up"
  | "fork_down"
  | "merge_up"
  | "merge_down"
  | "adv_up"
  | "adv_down"
  | "rework_bus";

export interface KineticConduitSpec {
  id: string;
  from: string;
  to: string;
  kind: ConduitRouteKind;
  state: ConduitState;
  tone: ConduitTone;
}

export interface KineticStageNode {
  id: StageId;
  label: string;
  roleCode: string;
  isGate: boolean;
  cls: StationCls;
  sub: string;
  runIdx: number;
  run: NormalizedRun | null;
  executorLabel: string;
  durText: string;
  stepText: string;
  active: boolean;
}

export interface KineticAdvisorNode {
  visible: boolean;
  code: string;
  label: string;
  cls: StationCls;
  sub: string;
  runIdx: number;
  durText: string;
  stepText: string;
}

export interface KineticSyncGate {
  visible: boolean;
  cls: "live" | "done" | "blocked" | "todo";
  label: string;
}

export interface KineticReworkBus {
  visible: boolean;
  active: boolean;
  hasHistory: boolean;
  rounds: number;
  returnedCount: number;
  badgeText: string;
  sourceId: string | null;
  targetId: string | null;
}

export interface KineticCircuitModel {
  isParallelVerify: boolean;
  preForkStages: StageId[];
  forkPair: [StageId, StageId] | null;
  postForkStages: StageId[];
  linearStages: StageId[];
  nodes: Record<string, KineticStageNode>;
  advisor: KineticAdvisorNode;
  syncGate: KineticSyncGate;
  reworkBus: KineticReworkBus;
  conduits: KineticConduitSpec[];
  spotlightNodeIds: Array<{ id: string; tone: "copper" | "amber" | "teal" }>;
  headline: string;
  dockTicker: {
    badge: string;
    text: string;
    tone: "live" | "blocked" | "done" | "returned" | "idle";
    rateText: string;
  };
}

const ROLE_CODE_MAP: Record<StageId, string> = {
  intake: "INIT",
  research: "SPEC",
  plan: "SPEC",
  implement: "BUILD",
  verify: "GATE",
  accept: "EVAL",
  review: "AUDIT",
  deliver: "SHIP",
  advise: "AD",
  triage: "TRIAGE",
};

export function findLatestRunIndexForStage(runs: NormalizedRun[], stage: StageId): number {
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    if (runs[i]!.stage === stage) return i;
  }
  return -1;
}

function findLatestAdvisorRunIndex(runs: NormalizedRun[]): number {
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const st = runs[i]!.stage;
    if (st === "advise" || st === "triage") return i;
  }
  return -1;
}

function detectParallelVerify(
  pipelineStages: StageId[],
  normalizedRuns: NormalizedRun[],
  detail: TaskDetailResponse,
): boolean {
  if (!pipelineStages.includes("accept") || !pipelineStages.includes("review")) {
    return false;
  }
  const hasWorkflowFlag = Boolean(
    detail.card.workflow?.steps.some((step) => step.kind === "loop" && step.parallel_verify),
  );
  if (hasWorkflowFlag) return true;
  if (detail.card.workflow) return false;

  const acceptRuns = normalizedRuns.filter((r) => r.stage === "accept");
  const reviewRuns = normalizedRuns.filter((r) => r.stage === "review");
  if (
    acceptRuns.some((r) => r.visualState === "active") &&
    reviewRuns.some((r) => r.visualState === "active")
  ) {
    return true;
  }
  return acceptRuns.some((ar) =>
    reviewRuns.some((rr) => Math.abs(ar.startMs - rr.startMs) <= 2500),
  );
}

function deriveLinearConduitState(
  fromCls: StationCls | undefined,
  toCls: StationCls | undefined,
  downstreamActiveOrDone: boolean,
): { state: ConduitState; tone: ConduitTone } {
  if (toCls === "live") return { state: "active", tone: "copper" };
  if (toCls === "blocked") return { state: "active", tone: "amber" };
  if (fromCls === "done" && (toCls === "done" || toCls === "returned" || downstreamActiveOrDone)) {
    return { state: "done", tone: "teal" };
  }
  return { state: "idle", tone: "teal" };
}

function buildAdvisorNode(
  normalizedRuns: NormalizedRun[],
  detail: TaskDetailResponse,
  nowMs: number,
  visible: boolean,
): KineticAdvisorNode {
  const runIdx = findLatestAdvisorRunIndex(normalizedRuns);
  const run = runIdx >= 0 ? normalizedRuns[runIdx]! : null;
  const activeTaskStage = detail.state.stage === "advise" || detail.state.stage === "triage";
  const stageTag = activeTaskStage ? detail.state.stage : run?.stage;
  const code = stageTag === "triage" ? "TR" : "AD";
  const label = stageTag === "triage" ? "异常研判旁路" : "技术顾问旁路";
  let cls: StationCls = "todo";
  let sub = "旁路待命";

  if (run && (run.visualState === "active" || run.visualState === "paused")) {
    if (run.visualState === "active") {
      cls = "live";
      sub = stageTag === "triage" ? "诊断分析中" : "会诊破局中";
    } else {
      cls = "blocked";
      sub = "建议待批";
    }
  } else if (activeTaskStage && detail.state.status === "running") {
    cls = "live";
    sub = stageTag === "triage" ? "诊断分析中" : "会诊破局中";
  } else if (activeTaskStage && detail.state.status === "waiting") {
    cls = "blocked";
    sub = "等你裁定";
  } else if (run) {
    if (run.visualState === "paused_manual") {
      cls = "paused-manual";
      sub = "已暂停";
    } else if (run.visualState === "returned") {
      cls = "returned";
      sub = "已退出";
    } else {
      cls = "done";
      sub = "已出裁定";
    }
  }

  const durText = run ? fmtDurationMs(Math.max(0, (run.endMs ?? nowMs) - run.startMs)) : "";
  const liveSteps = run ? extractLiveBurnSteps(run.raw.events) : [];
  const stepText =
    liveSteps.length > 0 ? liveSteps[liveSteps.length - 1]!.label : run?.outLabel || sub;

  return { visible, code, label, cls, sub, runIdx, durText, stepText };
}

function buildReworkBus(
  normalizedRuns: NormalizedRun[],
  nodes: Record<string, KineticStageNode>,
  pipelineStages: StageId[],
  isParallelVerify: boolean,
  cardStatus: string,
): KineticReworkBus {
  const targetId = pipelineStages.includes("implement") ? "implement" : null;
  const sourceId = isParallelVerify
    ? "review"
    : ((["review", "accept", "verify"] as const)
        .filter((s) => pipelineStages.includes(s))
        .sort((a, b) => pipelineStages.indexOf(b) - pipelineStages.indexOf(a))[0] ?? null);

  if (!targetId || !sourceId) {
    return {
      visible: false,
      active: false,
      hasHistory: false,
      rounds: 1,
      returnedCount: 0,
      badgeText: "",
      sourceId: null,
      targetId: null,
    };
  }

  const returnedRuns = normalizedRuns.filter((r) => r.visualState === "returned");
  const maxRound = normalizedRuns.reduce((acc, r) => Math.max(acc, r.round), 1);
  const returnedCount = Math.max(returnedRuns.length, maxRound - 1);
  const hasHistory = returnedCount > 0;
  const lastRun = normalizedRuns[normalizedRuns.length - 1];
  const isTerminal = cardStatus === "done" || cardStatus === "cancelled";
  const inLoopLive =
    nodes.implement?.cls === "live" ||
    nodes.verify?.cls === "live" ||
    nodes.accept?.cls === "live" ||
    nodes.review?.cls === "live";
  const active = !isTerminal && hasHistory && (inLoopLive || lastRun?.visualState === "returned");

  const badgeText = hasHistory
    ? `自动打回闭环 · 第 ${maxRound} 轮${returnedCount > 0 ? ` (${returnedCount} 次退回)` : ""}`
    : "自动打回闭环 · 待命";

  return {
    visible: true,
    active,
    hasHistory,
    rounds: maxRound,
    returnedCount,
    badgeText,
    sourceId,
    targetId,
  };
}

export function deriveKineticCircuitModel(params: {
  pipelineStages: StageId[];
  normalizedRuns: NormalizedRun[];
  detail: TaskDetailResponse;
  nowMs: number;
  taskRate: number;
}): KineticCircuitModel {
  const { normalizedRuns, detail, nowMs, taskRate } = params;
  const pipelineStages = params.pipelineStages.filter((s) => s !== "advise" && s !== "triage");
  const nodes: Record<string, KineticStageNode> = {};

  for (const st of pipelineStages) {
    const info = computeStationStatus(st, normalizedRuns, detail);
    const meta = stageMeta(st);
    const runIdx = findLatestRunIndexForStage(normalizedRuns, st);
    const run = runIdx >= 0 ? normalizedRuns[runIdx]! : null;
    const durText = run ? fmtDurationMs(Math.max(0, (run.endMs ?? nowMs) - run.startMs)) : "";
    const steps = run ? extractLiveBurnSteps(run.raw.events) : [];
    const stepText = steps.length > 0 ? steps[steps.length - 1]!.label : (run?.outLabel ?? "");

    nodes[st] = {
      id: st,
      label: meta.label,
      roleCode: ROLE_CODE_MAP[st] ?? "EXEC",
      isGate: st === "verify",
      cls: info.cls,
      sub: info.sub,
      runIdx,
      run,
      executorLabel: run?.executorLabel ?? "",
      durText,
      stepText,
      active: info.cls === "live",
    };
  }

  const isParallelVerify = detectParallelVerify(pipelineStages, normalizedRuns, detail);
  let preForkStages: StageId[] = [];
  let forkPair: [StageId, StageId] | null = null;
  let postForkStages: StageId[] = [];
  let linearStages: StageId[] = [];

  if (isParallelVerify) {
    const acceptIdx = pipelineStages.indexOf("accept");
    const reviewIdx = pipelineStages.indexOf("review");
    const forkStart = Math.min(acceptIdx, reviewIdx);
    const forkEnd = Math.max(acceptIdx, reviewIdx);
    preForkStages = pipelineStages.slice(0, forkStart);
    forkPair = ["accept", "review"];
    postForkStages = pipelineStages.slice(forkEnd + 1);
  } else {
    linearStages = [...pipelineStages];
  }

  const syncGate: KineticSyncGate = (() => {
    if (!isParallelVerify) {
      return { visible: false, cls: "todo", label: "待命" };
    }
    const ac = nodes.accept?.cls ?? "todo";
    const rv = nodes.review?.cls ?? "todo";
    if (ac === "done" && rv === "done") {
      return { visible: true, cls: "done", label: "已同步" };
    }
    if (ac === "blocked" || rv === "blocked" || ac === "returned" || rv === "returned") {
      return { visible: true, cls: "blocked", label: "等待同步" };
    }
    if (ac === "live" || rv === "live") {
      return { visible: true, cls: "live", label: "并行汇合" };
    }
    return { visible: true, cls: "todo", label: "待命" };
  })();

  const hasImplement = pipelineStages.includes("implement");
  const advisor = buildAdvisorNode(
    normalizedRuns,
    detail,
    nowMs,
    hasImplement ||
      detail.state.stage === "advise" ||
      detail.state.stage === "triage" ||
      normalizedRuns.some((r) => r.stage === "advise" || r.stage === "triage"),
  );

  const reworkBus = buildReworkBus(
    normalizedRuns,
    nodes,
    pipelineStages,
    isParallelVerify,
    detail.state.status,
  );

  const conduits: KineticConduitSpec[] = [];
  const hasActiveDownstream = (ids: StageId[]) =>
    ids.some((id) => {
      const c = nodes[id]?.cls;
      return c && c !== "todo";
    });

  if (isParallelVerify && forkPair) {
    for (let i = 0; i < preForkStages.length - 1; i += 1) {
      const from = preForkStages[i]!;
      const to = preForkStages[i + 1]!;
      const { state, tone } = deriveLinearConduitState(
        nodes[from]?.cls,
        nodes[to]?.cls,
        hasActiveDownstream(preForkStages.slice(i + 1)) ||
          nodes.accept?.cls !== "todo" ||
          nodes.review?.cls !== "todo",
      );
      conduits.push({ id: `${from}__${to}`, from, to, kind: "linear", state, tone });
    }

    const forkAnchor = preForkStages[preForkStages.length - 1];
    if (forkAnchor) {
      for (const branch of forkPair) {
        const bCls = nodes[branch]?.cls;
        const kind: ConduitRouteKind = branch === "accept" ? "fork_up" : "fork_down";
        const { state, tone } = deriveLinearConduitState(
          nodes[forkAnchor]?.cls,
          bCls,
          hasActiveDownstream(postForkStages),
        );
        conduits.push({
          id: `${forkAnchor}__${branch}`,
          from: forkAnchor,
          to: branch,
          kind,
          state,
          tone,
        });
      }
    }

    const postHead = postForkStages[0];
    const postActive = postHead ? nodes[postHead]?.cls !== "todo" : false;
    for (const branch of forkPair) {
      const bCls = nodes[branch]?.cls;
      const other = branch === "accept" ? "review" : "accept";
      const kind: ConduitRouteKind = branch === "accept" ? "merge_up" : "merge_down";
      let state: ConduitState = "idle";
      let tone: ConduitTone = "teal";
      if (syncGate.cls === "done" || postActive) {
        state = "done";
        tone = "teal";
      } else if (
        bCls === "done" &&
        (nodes[other]?.cls === "live" ||
          syncGate.cls === "live" ||
          nodes[postHead ?? ""]?.cls === "live")
      ) {
        state = "active";
        tone = "copper";
      } else if (bCls === "done") {
        state = "done";
        tone = "teal";
      } else if (bCls === "blocked" || bCls === "returned") {
        state = "active";
        tone = "amber";
      }
      conduits.push({ id: `${branch}__sync`, from: branch, to: "sync", kind, state, tone });
    }

    if (postHead) {
      const headCls = nodes[postHead]?.cls;
      const { state, tone } = deriveLinearConduitState(
        syncGate.cls === "done" ? "done" : syncGate.cls === "blocked" ? "blocked" : "todo",
        headCls,
        hasActiveDownstream(postForkStages.slice(1)),
      );
      conduits.push({
        id: `sync__${postHead}`,
        from: "sync",
        to: postHead,
        kind: "linear",
        state,
        tone,
      });
    }

    for (let i = 0; i < postForkStages.length - 1; i += 1) {
      const from = postForkStages[i]!;
      const to = postForkStages[i + 1]!;
      const { state, tone } = deriveLinearConduitState(
        nodes[from]?.cls,
        nodes[to]?.cls,
        hasActiveDownstream(postForkStages.slice(i + 2)),
      );
      conduits.push({ id: `${from}__${to}`, from, to, kind: "linear", state, tone });
    }
  } else {
    for (let i = 0; i < linearStages.length - 1; i += 1) {
      const from = linearStages[i]!;
      const to = linearStages[i + 1]!;
      const { state, tone } = deriveLinearConduitState(
        nodes[from]?.cls,
        nodes[to]?.cls,
        hasActiveDownstream(linearStages.slice(i + 2)),
      );
      conduits.push({ id: `${from}__${to}`, from, to, kind: "linear", state, tone });
    }
  }

  if (advisor.visible && hasImplement) {
    const advState: ConduitState =
      advisor.cls === "live" || advisor.cls === "blocked"
        ? "active"
        : advisor.cls === "done"
          ? "done"
          : "idle";
    const advTone: ConduitTone = advState === "done" ? "teal" : "amber";
    conduits.push({
      id: "adv-up",
      from: "implement",
      to: "advise",
      kind: "adv_up",
      state: advState,
      tone: advTone,
    });
    conduits.push({
      id: "adv-dn",
      from: "advise",
      to: "implement",
      kind: "adv_down",
      state: advState,
      tone: advTone,
    });
  }

  if (reworkBus.visible && reworkBus.sourceId && reworkBus.targetId) {
    conduits.push({
      id: "rw-bus",
      from: reworkBus.sourceId,
      to: reworkBus.targetId,
      kind: "rework_bus",
      state: reworkBus.active ? "active" : reworkBus.hasHistory ? "done" : "idle",
      tone: reworkBus.active ? "crimson" : "teal",
    });
  }

  const spotlightNodeIds: Array<{ id: string; tone: "copper" | "amber" | "teal" }> = [];
  for (const st of pipelineStages) {
    const n = nodes[st];
    if (!n) continue;
    if (n.cls === "live") spotlightNodeIds.push({ id: st, tone: "copper" });
    else if (n.cls === "blocked") spotlightNodeIds.push({ id: st, tone: "amber" });
    else if (st === "deliver" && n.cls === "done") spotlightNodeIds.push({ id: st, tone: "teal" });
  }
  if (advisor.visible && (advisor.cls === "live" || advisor.cls === "blocked")) {
    spotlightNodeIds.push({ id: "advise", tone: "amber" });
  }

  const liveNode = pipelineStages.map((s) => nodes[s]).find((n) => n?.cls === "live");
  const blockedNode = pipelineStages.map((s) => nodes[s]).find((n) => n?.cls === "blocked");
  const lastRun = normalizedRuns[normalizedRuns.length - 1];
  const lastSteps = lastRun ? extractLiveBurnSteps(lastRun.raw.events) : [];
  const latestTickerText =
    advisor.cls === "live"
      ? advisor.stepText
      : (lastSteps.length > 0 ? lastSteps[lastSteps.length - 1]!.label : "") ||
        liveNode?.stepText ||
        blockedNode?.stepText ||
        lastRun?.outLabel ||
        "等待进入下一阶段";

  const fallbackStage = detail.state.stage ?? blockedNode?.id ?? lastRun?.stage ?? "intake";
  let headline = `${stageMeta(fallbackStage).label} · 就绪`;
  let tickerBadge = stageMeta(fallbackStage).label;
  let tickerTone: "live" | "blocked" | "done" | "returned" | "idle" = "idle";

  if (advisor.cls === "live") {
    headline = "技术顾问会诊中 · 正在定位阻塞并拟定建议";
    tickerBadge = "AD 顾问旁路";
    tickerTone = "blocked";
  } else if (blockedNode || detail.state.status === "waiting") {
    headline = `等待人工裁定 · ${blockedNode?.label ?? stageMeta(fallbackStage).label}`;
    tickerBadge = blockedNode?.label ?? stageMeta(fallbackStage).label;
    tickerTone = "blocked";
  } else if (liveNode) {
    headline = reworkBus.active
      ? `第 ${reworkBus.rounds} 轮打回修复中 · 当前 ${liveNode.label}`
      : `实时推进中 · ${liveNode.label}`;
    tickerBadge = liveNode.label;
    tickerTone = "live";
  } else if (detail.state.status === "done") {
    headline = "闭环流水线已交付完成";
    tickerBadge = "已交付";
    tickerTone = "done";
  } else if (detail.state.status === "cancelled") {
    headline = "流水线已取消";
    tickerBadge = "已取消";
    tickerTone = "returned";
  } else if (detail.state.status === "external") {
    headline = `等待外部条件 · ${stageMeta(fallbackStage).label}`;
    tickerBadge = "外部等待";
    tickerTone = "idle";
  } else if (detail.state.status === "paused") {
    headline = "流水线已人工暂停";
    tickerBadge = "已暂停";
    tickerTone = "idle";
  } else if (lastRun?.visualState === "returned") {
    headline = `已打回 · ${stageMeta(lastRun.stage).label}`;
    tickerBadge = stageMeta(lastRun.stage).label;
    tickerTone = "returned";
  }

  const rateText = taskRate >= 1 ? `${Math.round(taskRate)} tok/s` : "待机";

  return {
    isParallelVerify,
    preForkStages,
    forkPair,
    postForkStages,
    linearStages,
    nodes,
    advisor,
    syncGate,
    reworkBus,
    conduits,
    spotlightNodeIds,
    headline,
    dockTicker: {
      badge: tickerBadge,
      text: latestTickerText,
      tone: tickerTone,
      rateText,
    },
  };
}

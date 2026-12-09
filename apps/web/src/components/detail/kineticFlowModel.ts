import type { PricingConfig, StageId } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse } from "../../api/types";
import { stageMeta } from "../../state/format";
import { computeStationStatus, extractLiveBurnSteps, type NormalizedRun } from "./detailHelpers";
import { deriveKineticNarratives } from "./kineticFlowNarratives";
import { deriveImplementSubmodule } from "./kineticSubtaskWaves";
import type {
  ConduitRouteKind,
  ConduitState,
  ConduitTone,
  KineticAdvisorNode,
  KineticCircuitModel,
  KineticConduitSpec,
  KineticImplementSubmodule,
  KineticReworkBus,
  KineticStageNode,
  KineticSyncGate,
  StationCls,
} from "./kineticFlowTypes";

export type {
  ConduitRouteKind,
  ConduitState,
  ConduitTone,
  KineticAdvisorNode,
  KineticCircuitModel,
  KineticConduitSpec,
  KineticImplementSubmodule,
  KineticReworkBus,
  KineticStageNode,
  KineticSubtaskItem,
  KineticSubtaskMiniStep,
  KineticSubtaskWave,
  KineticSyncGate,
  StationCls,
  SubtaskMetaTone,
  SubtaskMiniStepKey,
  SubtaskMiniStepState,
  SubtaskWaveLinkState,
} from "./kineticFlowTypes";

const IDLE_AGENT_HINT: Record<StageId, string> = {
  intake: "范围&契约",
  research: "代码侦察",
  plan: "方案蓝图",
  implement: "实现与单测",
  verify: "0-Token 门禁",
  accept: "真实验收",
  review: "独立审查",
  deliver: "git_worktree",
  advise: "advisor",
  triage: "triage",
};

function fmtClockMs(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function fmtCompactDur(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}h${rm}m` : `${h}h`;
}

function compactAgentText(run: NormalizedRun | null, stage: StageId): string {
  if (!run?.raw.meta) return IDLE_AGENT_HINT[stage] ?? stage;
  const agent = run.raw.meta.agent.trim();
  const rawModel = run.raw.meta.model
    .trim()
    .replace(/-20\d{6}$/, "")
    .replace(/-orchestrator-neon$/i, "")
    .replace(/^(gemini-\d+-carbon)-high$/i, "$1")
    .replace(/^claude-([a-z0-9-]+)-\d{8}$/i, "claude-$1");
  if (!rawModel || rawModel.toLowerCase() === agent.toLowerCase()) return agent;
  const prefix = `${agent.toLowerCase()}-`;
  const shortModel = rawModel.toLowerCase().startsWith(prefix)
    ? rawModel.slice(prefix.length)
    : rawModel;
  return `${agent} · ${shortModel}`;
}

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
  if (!pipelineStages.includes("accept") || !pipelineStages.includes("review")) return false;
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
    cls = run.visualState === "active" ? "live" : "blocked";
    sub =
      run.visualState === "active"
        ? stageTag === "triage"
          ? "诊断分析中"
          : "会诊破局中"
        : "建议待批";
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

  const elapsedMs = run ? Math.max(0, (run.endMs ?? nowMs) - run.startMs) : 0;
  const durText =
    run && elapsedMs >= 1000
      ? run.visualState === "active"
        ? fmtClockMs(elapsedMs)
        : fmtCompactDur(elapsedMs)
      : "";
  const liveSteps = run ? extractLiveBurnSteps(run.raw.events) : [];
  const stepText =
    liveSteps.length > 0 ? liveSteps[liveSteps.length - 1]!.label : run?.outLabel || sub;

  return {
    visible,
    code,
    label,
    cls,
    sub,
    runIdx,
    agentDisplay: run ? compactAgentText(run, run.stage) : "advisor · 按需介入",
    durText,
    stepText,
  };
}

function buildReworkBus(
  normalizedRuns: NormalizedRun[],
  nodes: Record<string, KineticStageNode>,
  pipelineStages: StageId[],
  isParallelVerify: boolean,
  cardStatus: string,
): KineticReworkBus {
  const targetId = pipelineStages.includes("implement") ? "implement" : null;
  let lastReturnedStage: StageId | null = null;
  for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
    const r = normalizedRuns[i]!;
    if (
      r.visualState === "returned" &&
      (r.stage === "accept" || r.stage === "review" || r.stage === "verify") &&
      pipelineStages.includes(r.stage)
    ) {
      lastReturnedStage = r.stage;
      break;
    }
  }
  const sourceId =
    lastReturnedStage ??
    (isParallelVerify
      ? "review"
      : ((["review", "accept", "verify"] as const)
          .filter((s) => pipelineStages.includes(s))
          .sort((a, b) => pipelineStages.indexOf(b) - pipelineStages.indexOf(a))[0] ?? null));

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
    ? `自动纠偏回路 · 第 ${maxRound} 轮 (${returnedCount} 次退回)`
    : "自动纠偏回路 · 待命";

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
  childTasks?: readonly BootstrapTask[];
  nowMs: number;
  taskRate: number;
  ratesByTask?: Readonly<Record<string, number>>;
  pricing?: PricingConfig | null;
}): KineticCircuitModel {
  const { normalizedRuns, detail, childTasks, nowMs, taskRate, ratesByTask, pricing } = params;
  const pipelineStages = params.pipelineStages.filter((s) => s !== "advise" && s !== "triage");
  const nodes: Record<string, KineticStageNode> = {};

  let seqNo = 0;
  for (const st of pipelineStages) {
    const isGate = st === "verify";
    if (!isGate) seqNo += 1;
    const badgeText = isGate ? "G1" : String(seqNo).padStart(2, "0");
    const info = computeStationStatus(st, normalizedRuns, detail);
    const meta = stageMeta(st);
    const runIdx = findLatestRunIndexForStage(normalizedRuns, st);
    const run = runIdx >= 0 ? normalizedRuns[runIdx]! : null;
    const elapsedMs = run ? Math.max(0, (run.endMs ?? nowMs) - run.startMs) : 0;
    const durText =
      run && elapsedMs >= 1000
        ? run.visualState === "active"
          ? fmtClockMs(elapsedMs)
          : fmtCompactDur(elapsedMs)
        : "";
    const steps = run ? extractLiveBurnSteps(run.raw.events) : [];
    const stepText = steps.length > 0 ? steps[steps.length - 1]!.label : (run?.outLabel ?? "");

    nodes[st] = {
      id: st,
      label: meta.label,
      badgeText,
      isGate,
      cls: info.cls,
      sub: info.sub,
      runIdx,
      run,
      agentDisplay: compactAgentText(run, st),
      durText,
      stepText,
      active: info.cls === "live",
    };
  }

  const implementSubmodule: KineticImplementSubmodule | null =
    pipelineStages.includes("implement") && childTasks && childTasks.length > 0
      ? deriveImplementSubmodule(childTasks, detail, { ratesByTask, pricing })
      : null;

  const hasLiveOwnImplementRun = normalizedRuns.some(
    (r) => r.stage === "implement" && r.visualState === "active",
  );
  if (implementSubmodule && nodes.implement && !hasLiveOwnImplementRun) {
    nodes.implement = {
      ...nodes.implement,
      cls: implementSubmodule.aggregateCls,
      sub: implementSubmodule.aggregateSub,
      agentDisplay: implementSubmodule.modeBadge,
      stepText: implementSubmodule.summaryText,
      active: implementSubmodule.aggregateCls === "live",
    };
  }

  const isParallelVerify = detectParallelVerify(pipelineStages, normalizedRuns, detail);
  let preForkStages: StageId[] = [];
  let forkPair: [StageId, StageId] | null = null;
  let postForkStages: StageId[] = [];
  let linearStages: StageId[] = [];

  if (isParallelVerify) {
    const forkStart = Math.min(pipelineStages.indexOf("accept"), pipelineStages.indexOf("review"));
    const forkEnd = Math.max(pipelineStages.indexOf("accept"), pipelineStages.indexOf("review"));
    preForkStages = pipelineStages.slice(0, forkStart);
    forkPair = ["accept", "review"];
    postForkStages = pipelineStages.slice(forkEnd + 1);
  } else {
    linearStages = [...pipelineStages];
  }

  const syncGate: KineticSyncGate = (() => {
    if (!isParallelVerify) return { visible: false, cls: "todo", label: "0/2 待命" };
    const ac = nodes.accept?.cls ?? "todo";
    const rv = nodes.review?.cls ?? "todo";
    const doneCnt = (ac === "done" ? 1 : 0) + (rv === "done" ? 1 : 0);
    if (ac === "done" && rv === "done") return { visible: true, cls: "done", label: "2/2 放行" };
    if (ac === "blocked" || rv === "blocked" || ac === "returned" || rv === "returned") {
      return { visible: true, cls: "blocked", label: `${doneCnt}/2 等待` };
    }
    if (ac === "live" || rv === "live") {
      return { visible: true, cls: "live", label: `${doneCnt}/2 就绪` };
    }
    return { visible: true, cls: "todo", label: "0/2 待命" };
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
    ids.some((id) => (nodes[id]?.cls ?? "todo") !== "todo");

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
        const kind: ConduitRouteKind = branch === "accept" ? "fork_up" : "fork_down";
        const { state, tone } = deriveLinearConduitState(
          nodes[forkAnchor]?.cls,
          nodes[branch]?.cls,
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
      } else if (
        bCls === "done" &&
        (nodes[other]?.cls === "live" ||
          syncGate.cls === "live" ||
          nodes[postHead ?? ""]?.cls === "live")
      ) {
        state = "active";
      } else if (bCls === "done") {
        state = "done";
      } else if (bCls === "blocked" || bCls === "returned") {
        state = "active";
        tone = "amber";
      }
      conduits.push({ id: `${branch}__sync`, from: branch, to: "sync", kind, state, tone });
    }
    if (postHead) {
      const { state, tone } = deriveLinearConduitState(
        syncGate.cls === "done" ? "done" : syncGate.cls === "blocked" ? "blocked" : "todo",
        nodes[postHead]?.cls,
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
      kind: isParallelVerify && reworkBus.sourceId === "accept" ? "rework_bus_upper" : "rework_bus",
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

  const ownRate = Number.isFinite(taskRate) && taskRate > 0 ? taskRate : 0;
  const effectiveRate = ownRate + (implementSubmodule?.childTotalRate ?? 0);

  const narrative = deriveKineticNarratives({
    pipelineStages,
    nodes,
    implementSubmodule,
    advisor,
    reworkBus,
    normalizedRuns,
    detail,
    isParallelVerify,
    taskRate: effectiveRate,
  });

  const waveCount = implementSubmodule?.waves.length ?? 0;
  const stageTrack = (st: StageId) => {
    if (st === "implement") {
      if (waveCount >= 4) return "minmax(716px, 5.2fr)";
      if (waveCount === 3) return "minmax(556px, 4.1fr)";
      if (waveCount === 2) return "minmax(396px, 2.95fr)";
      if (waveCount === 1) return "minmax(290px, 2.2fr)";
      return "minmax(150px, 1.18fr)";
    }
    if (st === "plan") return "minmax(142px, 1.12fr)";
    if (st === "deliver") return "minmax(122px, 0.96fr)";
    return "minmax(132px, 1.04fr)";
  };
  const stageMinWidthPx = waveCount > 0 ? 1150 + 130 + Math.max(0, waveCount - 1) * 165 : 1150;
  const colDefs = isParallelVerify
    ? [
        ...preForkStages.map(stageTrack),
        "minmax(162px, 1.28fr)",
        "92px",
        ...postForkStages.map(stageTrack),
      ]
    : linearStages.map(stageTrack);
  const totalCols = Math.max(1, colDefs.length);
  const implIdxRaw = isParallelVerify
    ? preForkStages.indexOf("implement")
    : linearStages.indexOf("implement");
  const advColStart = implIdxRaw >= 0 ? implIdxRaw + 1 : 1;

  return {
    isParallelVerify,
    preForkStages,
    forkPair,
    postForkStages,
    linearStages,
    gridTemplateColumns: colDefs.join(" "),
    stageMinWidthPx,
    advColStart,
    redlineColStart: Math.min(totalCols, advColStart + 2),
    hasRightRedlineSlot: totalCols >= advColStart + 3,
    nodes,
    implementSubmodule,
    advisor,
    syncGate,
    reworkBus,
    conduits,
    spotlightNodeIds,
    effectiveRate,
    ...narrative,
  };
}

import type { PricingConfig, StageId } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse } from "../../api/types";
import { fmtTokens, fmtUsd, stageMeta } from "../../state/format";
import { computeTaskCostUsd } from "../../state/pricing";
import type {
  KineticImplementSubmodule,
  KineticSubtaskItem,
  KineticSubtaskMiniStep,
  KineticSubtaskWave,
  StationCls,
  SubtaskMetaTone,
  SubtaskMiniStepKey,
  SubtaskMiniStepState,
  SubtaskWaveLinkState,
} from "./kineticFlowTypes";

export interface DeriveImplementSubmoduleOptions {
  ratesByTask?: Readonly<Record<string, number>>;
  pricing?: PricingConfig | null;
}

const SUBTASK_MINI_STEPS: ReadonlyArray<{ key: SubtaskMiniStepKey; label: string }> = [
  { key: "implement", label: "实施" },
  { key: "verify", label: "门禁" },
  { key: "check", label: "审验" },
  { key: "merge", label: "合入" },
];

function stageToMiniStepIndex(stage: StageId | null | undefined): number {
  switch (stage) {
    case "verify":
      return 1;
    case "accept":
    case "review":
      return 2;
    case "deliver":
      return 3;
    case "intake":
    case "research":
    case "plan":
    case "implement":
    case "advise":
    case "triage":
    default:
      return 0;
  }
}

function computeSubtaskMiniSteps(task: BootstrapTask): KineticSubtaskMiniStep[] {
  if (task.status === "done") {
    return SUBTASK_MINI_STEPS.map((s) => ({ ...s, state: "done" }));
  }
  if (task.status === "queued") {
    return SUBTASK_MINI_STEPS.map((s) => ({ ...s, state: "todo" }));
  }

  const activeIdx = stageToMiniStepIndex(task.stage);
  return SUBTASK_MINI_STEPS.map((step, idx) => {
    let state: SubtaskMiniStepState = "todo";
    if (idx < activeIdx) {
      state = "done";
    } else if (idx === activeIdx) {
      if (task.status === "running") state = "live";
      else if (task.status === "waiting") state = "blocked";
      else if (task.status === "cancelled") state = "returned";
      else state = "todo";
    }
    return { ...step, state };
  });
}

function compactChildExecutor(task: BootstrapTask): string {
  const raw = (task.agent ?? task.executor ?? "").trim();
  if (!raw) return "";
  if (raw.includes("·")) {
    const parts = raw
      .split("·")
      .map((s) => s.trim())
      .filter(Boolean);
    const afterRole = parts[1] ?? parts[0] ?? "";
    return (afterRole.split("/")[0] ?? afterRole).trim();
  }
  return (raw.split("/")[0] ?? raw).trim();
}

function deriveChildMeta(params: {
  task: BootstrapTask;
  dependsOnIds: readonly string[];
  waitingOnWaveNumbers: readonly number[];
  rateTokPerSec: number;
  totalTokens: number;
  costUsd: number;
}): { metaText: string; metaRight: string; metaTone: SubtaskMetaTone } {
  const { task, dependsOnIds, waitingOnWaveNumbers, rateTokPerSec, totalTokens, costUsd } = params;
  const exec = compactChildExecutor(task);
  const tokText = totalTokens > 0 ? fmtTokens(totalTokens) : "";
  const costText = costUsd >= 0.005 ? fmtUsd(costUsd) : "";

  switch (task.status) {
    case "waiting":
      return {
        metaText: "需你拍板",
        metaRight: tokText || exec,
        metaTone: "blocked",
      };
    case "queued":
      if (waitingOnWaveNumbers.length > 0) {
        return {
          metaText: `等 W${waitingOnWaveNumbers.join(",")} 合入解锁`,
          metaRight: "",
          metaTone: "waiting-dep",
        };
      }
      return {
        metaText: dependsOnIds.length > 0 ? "已解锁 · 待调度" : "待槽位调度",
        metaRight: "",
        metaTone: "muted",
      };
    case "running": {
      const roundedRate = Math.round(rateTokPerSec);
      if (roundedRate >= 1) {
        return {
          metaText: exec ? `${exec} · ${roundedRate} tok/s` : `${roundedRate} tok/s`,
          metaRight: tokText,
          metaTone: "live",
        };
      }
      if (exec && tokText) {
        return { metaText: `${exec} · ${tokText}`, metaRight: "", metaTone: "live" };
      }
      if (exec) {
        return { metaText: `${exec} · worktree`, metaRight: "", metaTone: "live" };
      }
      if (tokText) {
        return { metaText: `${tokText} tok`, metaRight: "", metaTone: "live" };
      }
      return { metaText: "独立 worktree 执行", metaRight: "", metaTone: "live" };
    }
    case "done":
      if (exec && tokText) {
        return { metaText: `${exec} · ${tokText}`, metaRight: costText, metaTone: "done" };
      }
      if (tokText) {
        return { metaText: `${tokText} · 已合入`, metaRight: costText, metaTone: "done" };
      }
      if (exec) {
        return { metaText: `${exec} · 已合入`, metaRight: costText, metaTone: "done" };
      }
      return { metaText: "已合入父工作树", metaRight: costText, metaTone: "done" };
    case "paused":
      return {
        metaText: exec ? `${exec} · 已暂停` : "已人工暂停",
        metaRight: tokText,
        metaTone: "muted",
      };
    case "cancelled":
      return {
        metaText: "已取消中止",
        metaRight: tokText,
        metaTone: "muted",
      };
    default:
      return {
        metaText: exec || "外部等待",
        metaRight: tokText,
        metaTone: "default",
      };
  }
}

function formatWaveMechanismHint(params: {
  mode: "parallel" | "serial";
  status: StationCls;
  dependsOnWaveNumbers: readonly number[];
  waitingOnWaveNumbers: readonly number[];
}): string {
  const { mode, status, dependsOnWaveNumbers, waitingOnWaveNumbers } = params;
  if (waitingOnWaveNumbers.length > 0) {
    return `等 W${waitingOnWaveNumbers.join(",")} 合入`;
  }
  if (status === "done") {
    return "已合入";
  }
  if (mode === "parallel") {
    return "独立 worktree";
  }
  if (dependsOnWaveNumbers.length > 0) {
    return "接力 worktree";
  }
  return "独立 worktree";
}

function childTaskToStationCls(task: BootstrapTask): StationCls {
  switch (task.status) {
    case "done":
      return "done";
    case "running":
      return "live";
    case "waiting":
      return "blocked";
    case "paused":
      return "paused-manual";
    case "cancelled":
      return "returned";
    default:
      return "todo";
  }
}

function summarizeWaveStatus(items: readonly KineticSubtaskItem[]): StationCls {
  if (items.length === 0) return "todo";
  if (items.every((it) => it.cls === "done")) return "done";
  if (items.some((it) => it.cls === "blocked")) return "blocked";
  if (items.some((it) => it.cls === "live")) return "live";
  if (items.some((it) => it.cls === "paused-manual")) return "paused-manual";
  if (items.some((it) => it.cls === "returned")) return "returned";
  return "todo";
}

function resolveCanonicalChildOrder(
  childTasks: readonly BootstrapTask[],
  detail: TaskDetailResponse,
): BootstrapTask[] {
  const events = detail.stateEvents ?? [];
  const exactSpawn = [...events]
    .reverse()
    .find(
      (ev): ev is Extract<typeof ev, { type: "subtasks_spawned" }> =>
        ev.type === "subtasks_spawned" && ev.contract_version === detail.card.contract_version,
    );
  const fallbackSpawn =
    exactSpawn ??
    [...events]
      .reverse()
      .find(
        (ev): ev is Extract<typeof ev, { type: "subtasks_spawned" }> =>
          ev.type === "subtasks_spawned",
      );

  const spawnOrder = new Map<string, number>();
  fallbackSpawn?.child_task_ids.forEach((id, idx) => {
    if (!spawnOrder.has(id)) spawnOrder.set(id, idx);
  });

  return [...childTasks].sort((a, b) => {
    const ia = spawnOrder.get(a.id);
    const ib = spawnOrder.get(b.id);
    if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
    if (ia !== undefined && ib === undefined) return -1;
    if (ia === undefined && ib !== undefined) return 1;
    const ca = new Date(a.created_at).getTime();
    const cb = new Date(b.created_at).getTime();
    if (Number.isFinite(ca) && Number.isFinite(cb) && ca !== cb) return ca - cb;
    return a.id.localeCompare(b.id);
  });
}

function computeSiblingWaveDepths(ordered: readonly BootstrapTask[]): Map<string, number> {
  const siblingSet = new Set(ordered.map((t) => t.id));
  const depthById = new Map<string, number>();
  for (const t of ordered) depthById.set(t.id, 0);

  const maxPasses = ordered.length;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    for (const t of ordered) {
      let maxUpstream = -1;
      for (const dep of t.depends_on ?? []) {
        if (!siblingSet.has(dep) || dep === t.id) continue;
        const depDepth = depthById.get(dep) ?? 0;
        if (depDepth > maxUpstream) maxUpstream = depDepth;
      }
      const nextDepth = maxUpstream >= 0 ? Math.min(maxPasses - 1, maxUpstream + 1) : 0;
      if (nextDepth > (depthById.get(t.id) ?? 0)) {
        depthById.set(t.id, nextDepth);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return depthById;
}

function formatChildStageLabel(
  task: BootstrapTask,
  waitingOnWaveNumbers: readonly number[],
): string {
  switch (task.status) {
    case "done":
      return "已合入";
    case "running":
      return `${stageMeta(task.stage ?? "implement").label}中`;
    case "waiting":
      return "等你决定";
    case "paused":
      return "已暂停";
    case "cancelled":
      return "已取消";
    default:
      if (waitingOnWaveNumbers.length > 0) {
        return `等 W${waitingOnWaveNumbers.join(",")}`;
      }
      return "排队中";
  }
}

export function deriveImplementSubmodule(
  childTasks: readonly BootstrapTask[],
  detail: TaskDetailResponse,
  options?: DeriveImplementSubmoduleOptions,
): KineticImplementSubmodule {
  const ordered = resolveCanonicalChildOrder(childTasks, detail);
  const taskById = new Map(ordered.map((t) => [t.id, t]));
  const siblingIds = new Set(ordered.map((t) => t.id));
  const canonicalIdx = new Map(ordered.map((t, i) => [t.id, i]));
  const depthById = computeSiblingWaveDepths(ordered);
  const ratesByTask = options?.ratesByTask;
  const pricing = options?.pricing ?? null;

  const waveNumbersById = new Map<string, number>();
  const rawDepths = Array.from(new Set(depthById.values())).sort((a, b) => a - b);
  const compactWaveByDepth = new Map<number, number>();
  rawDepths.forEach((d, idx) => compactWaveByDepth.set(d, idx + 1));
  for (const t of ordered) {
    waveNumbersById.set(t.id, compactWaveByDepth.get(depthById.get(t.id) ?? 0) ?? 1);
  }

  const buckets = new Map<number, BootstrapTask[]>();
  for (const t of ordered) {
    const wn = waveNumbersById.get(t.id) ?? 1;
    const list = buckets.get(wn);
    if (list) list.push(t);
    else buckets.set(wn, [t]);
  }

  const rawWaves: KineticSubtaskWave[] = Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([waveNumber, list]) => {
      list.sort((a, b) => (canonicalIdx.get(a.id) ?? 0) - (canonicalIdx.get(b.id) ?? 0));
      const waveDependsSet = new Set<number>();
      const waveWaitingSet = new Set<number>();

      const items: KineticSubtaskItem[] = list.map((task) => {
        const deps = (task.depends_on ?? []).filter((d) => siblingIds.has(d) && d !== task.id);
        const waitingOnSet = new Set<number>();
        for (const dep of deps) {
          const depWave = waveNumbersById.get(dep);
          if (depWave !== undefined && depWave < waveNumber) {
            waveDependsSet.add(depWave);
          }
          const depTask = taskById.get(dep);
          if (depTask && depTask.status !== "done") {
            if (depWave !== undefined) {
              waitingOnSet.add(depWave);
              if (depWave < waveNumber) waveWaitingSet.add(depWave);
            }
          }
        }
        const waitingOnWaveNumbers = Array.from(waitingOnSet).sort((a, b) => a - b);
        const rawRate = task.status === "running" ? (ratesByTask?.[task.id] ?? 0) : 0;
        const rateTokPerSec = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 0;
        const rawTokens = task.tokens?.total_tokens ?? 0;
        const totalTokens = Number.isFinite(rawTokens) && rawTokens > 0 ? rawTokens : 0;
        const rawCost = computeTaskCostUsd(task, pricing);
        const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
        const meta = deriveChildMeta({
          task,
          dependsOnIds: deps,
          waitingOnWaveNumbers,
          rateTokPerSec,
          totalTokens,
          costUsd,
        });

        return {
          task,
          dependsOnIds: deps,
          waitingOnWaveNumbers,
          cls: childTaskToStationCls(task),
          stageLabel: formatChildStageLabel(task, waitingOnWaveNumbers),
          miniSteps: computeSubtaskMiniSteps(task),
          rateTokPerSec,
          totalTokens,
          costUsd,
          ...meta,
        };
      });

      const mode: "parallel" | "serial" = items.length > 1 ? "parallel" : "serial";
      const status = summarizeWaveStatus(items);
      const dependsOnWaveNumbers = Array.from(waveDependsSet).sort((a, b) => a - b);
      const waitingOnWaveNumbers = Array.from(waveWaitingSet).sort((a, b) => a - b);
      const modeLabel = mode === "parallel" ? `并行 x${items.length}` : "串联";
      const mechanismHint = formatWaveMechanismHint({
        mode,
        status,
        dependsOnWaveNumbers,
        waitingOnWaveNumbers,
      });

      return {
        waveNumber,
        mode,
        status,
        items,
        dependsOnWaveNumbers,
        waitingOnWaveNumbers,
        modeLabel,
        mechanismHint,
        inboundLinkState: null,
      };
    });

  const waves: KineticSubtaskWave[] = rawWaves.map((wave, idx) => {
    if (idx === 0) return wave;
    const prevWave = rawWaves[idx - 1]!;
    const upstreamMerged = prevWave.status === "done" && wave.waitingOnWaveNumbers.length === 0;
    let inboundLinkState: SubtaskWaveLinkState = "idle";
    if (upstreamMerged) {
      if (wave.status === "live") inboundLinkState = "active";
      else if (wave.status === "blocked") inboundLinkState = "blocked";
      else inboundLinkState = "done";
    }
    return { ...wave, inboundLinkState };
  });

  const allItems = waves.flatMap((w) => w.items);
  const doneCount = allItems.filter((it) => it.task.status === "done").length;
  const totalCount = allItems.length;
  const runningItems = allItems.filter((it) => it.task.status === "running");
  const waitingItems = allItems.filter((it) => it.task.status === "waiting");
  const pausedItems = allItems.filter((it) => it.task.status === "paused");
  const cancelledItems = allItems.filter((it) => it.task.status === "cancelled");
  const childTotalRate = allItems.reduce((sum, it) => sum + it.rateTokPerSec, 0);
  const mergeProgressPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const hasParallelWave = waves.some((w) => w.items.length > 1);
  const topologyMode: KineticImplementSubmodule["topologyMode"] =
    totalCount <= 1
      ? "single"
      : waves.length === 1
        ? "parallel"
        : hasParallelWave
          ? "mixed"
          : "serial";

  const modeBadge =
    topologyMode === "parallel"
      ? `并行 ${totalCount} 路`
      : topologyMode === "serial"
        ? `串行 ${waves.length} 波`
        : topologyMode === "mixed"
          ? `混合 ${waves.length} 波 · ${totalCount} 卡`
          : "子卡分片";

  let aggregateCls: StationCls = "live";
  let aggregateSub = `推进 ${doneCount}/${totalCount}`;
  if (doneCount === totalCount && totalCount > 0) {
    aggregateCls = "done";
    aggregateSub = `${doneCount}/${totalCount} 已合入`;
  } else if (waitingItems.length > 0) {
    aggregateCls = "blocked";
    aggregateSub = `待决 ${doneCount}/${totalCount}`;
  } else if (runningItems.length > 0) {
    aggregateCls = "live";
    aggregateSub = `实施 ${doneCount}/${totalCount}`;
  } else if (
    detail.state.status === "paused" ||
    (pausedItems.length > 0 && pausedItems.length + doneCount === totalCount)
  ) {
    aggregateCls = "paused-manual";
    aggregateSub = `暂停 ${doneCount}/${totalCount}`;
  } else if (detail.state.status === "cancelled" || cancelledItems.length > 0) {
    aggregateCls = "returned";
    aggregateSub = `中止 ${doneCount}/${totalCount}`;
  }

  const activeWave =
    waves.find((w) => w.items.some((it) => it.cls === "live")) ??
    waves.find((w) => w.items.some((it) => it.cls === "blocked")) ??
    waves.find((w) => w.items.some((it) => it.cls !== "done")) ??
    waves[waves.length - 1] ??
    null;

  const focusItem = waitingItems[0] ?? runningItems[0] ?? activeWave?.items[0];
  const summaryText = focusItem
    ? `${focusItem.task.id} · ${focusItem.stageLabel}`
    : `${doneCount}/${totalCount} 已合入`;

  return {
    topologyMode,
    modeBadge,
    waves,
    doneCount,
    totalCount,
    aggregateCls,
    aggregateSub,
    activeWaveNumber: activeWave?.waveNumber ?? null,
    runningItems,
    waitingItems,
    summaryText,
    mergeProgressPct,
    childTotalRate,
  };
}

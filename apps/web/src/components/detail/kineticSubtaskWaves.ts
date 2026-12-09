import type { BootstrapTask, TaskDetailResponse } from "../../api/types";
import { stageMeta } from "../../state/format";
import type {
  KineticImplementSubmodule,
  KineticSubtaskItem,
  KineticSubtaskWave,
  StationCls,
} from "./kineticFlowTypes";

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
): KineticImplementSubmodule {
  const ordered = resolveCanonicalChildOrder(childTasks, detail);
  const taskById = new Map(ordered.map((t) => [t.id, t]));
  const siblingIds = new Set(ordered.map((t) => t.id));
  const canonicalIdx = new Map(ordered.map((t, i) => [t.id, i]));
  const depthById = computeSiblingWaveDepths(ordered);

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

  const waves: KineticSubtaskWave[] = Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([waveNumber, list]) => {
      list.sort((a, b) => (canonicalIdx.get(a.id) ?? 0) - (canonicalIdx.get(b.id) ?? 0));
      const items: KineticSubtaskItem[] = list.map((task) => {
        const deps = (task.depends_on ?? []).filter((d) => siblingIds.has(d) && d !== task.id);
        const waitingOnSet = new Set<number>();
        for (const dep of deps) {
          const depTask = taskById.get(dep);
          if (depTask && depTask.status !== "done") {
            const wn = waveNumbersById.get(dep);
            if (wn !== undefined) waitingOnSet.add(wn);
          }
        }
        const waitingOnWaveNumbers = Array.from(waitingOnSet).sort((a, b) => a - b);
        return {
          task,
          dependsOnIds: deps,
          waitingOnWaveNumbers,
          cls: childTaskToStationCls(task),
          stageLabel: formatChildStageLabel(task, waitingOnWaveNumbers),
        };
      });
      return {
        waveNumber,
        mode: items.length > 1 ? "parallel" : "serial",
        status: summarizeWaveStatus(items),
        items,
      };
    });

  const allItems = waves.flatMap((w) => w.items);
  const doneCount = allItems.filter((it) => it.task.status === "done").length;
  const totalCount = allItems.length;
  const runningItems = allItems.filter((it) => it.task.status === "running");
  const waitingItems = allItems.filter((it) => it.task.status === "waiting");
  const pausedItems = allItems.filter((it) => it.task.status === "paused");
  const cancelledItems = allItems.filter((it) => it.task.status === "cancelled");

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
  };
}

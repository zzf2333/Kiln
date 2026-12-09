import type { PricingConfig } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse } from "../../api/types";
import { computeTaskCostUsd } from "../../state/pricing";
import type { StationCls } from "./kineticFlowTypes";
import { deriveImplementSubmodule } from "./kineticSubtaskWaves";
import type {
  StageLedgerSubtaskSliceItem,
  StageLedgerSubtaskSlices,
  StageLedgerSubtaskWave,
  StageLedgerTone,
  SubtaskTopologyMode,
} from "./stageLedgerTypes";

const SUBTASK_MECHANISM_NOTE: Record<SubtaskTopologyMode, string> = {
  serial: "子切片存在文件或接口依赖，按波次顺序合入父工作树后自动解锁下一波",
  parallel: "各切片工作范围互斥，同波在独立 git worktree 并发推进",
  mixed: "同波切片独立并行，跨波按依赖顺序合入父树后接力推进",
  single: "由独立子工作树实施并合入父工作树",
};

function deriveSliceMiniStepIndex(task: BootstrapTask): 0 | 1 | 2 | 3 | 4 {
  if (task.status === "done") return 4;
  switch (task.stage) {
    case "deliver":
      return 4;
    case "review":
    case "accept":
      return 3;
    case "verify":
      return 2;
    case "implement":
    case "plan":
    case "research":
    case "advise":
    case "triage":
    case "intake":
    case null:
    default:
      return task.status === "queued" ? 0 : 1;
  }
}

function resolveChildAgentModel(task: BootstrapTask): { agent: string; model: string } {
  const directAgent = task.agent?.trim();
  const directModel = task.model?.trim() ?? "";
  if (directAgent) {
    return { agent: directAgent, model: directModel };
  }
  const exec = task.executor?.trim();
  if (exec) {
    const parts = exec
      .split(/\s*[·/]\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      return { agent: parts[0]!, model: directModel || parts.slice(1).join(" / ") };
    }
    if (parts.length === 1) {
      return { agent: parts[0]!, model: directModel };
    }
  }
  return { agent: "kernel", model: directModel };
}

export function buildSubtaskSlices(
  childTasks: readonly BootstrapTask[],
  detail: TaskDetailResponse,
  pricing: PricingConfig | null,
): { slices: StageLedgerSubtaskSlices; aggregateCls: StationCls } {
  const sub = deriveImplementSubmodule(childTasks, detail);
  let totalTokens = 0;
  let totalCostUsd = 0;

  const waves: StageLedgerSubtaskWave[] = sub.waves.map((wave) => {
    const items: StageLedgerSubtaskSliceItem[] = wave.items.map((item) => {
      const rawTokens = item.task.tokens?.total_tokens;
      const tokens =
        typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens > 0
          ? rawTokens
          : 0;
      const rawCost = computeTaskCostUsd(item.task, pricing);
      const costUsd = Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
      totalTokens += tokens;
      totalCostUsd += costUsd;
      const { agent, model } = resolveChildAgentModel(item.task);
      return {
        task: item.task,
        cls: item.cls,
        stageLabel: item.stageLabel,
        dependsOnIds: item.dependsOnIds,
        waitingOnWaveNumbers: item.waitingOnWaveNumbers,
        tokens,
        costUsd,
        agent,
        model,
        miniStepIndex: deriveSliceMiniStepIndex(item.task),
      };
    });
    return {
      waveNumber: wave.waveNumber,
      mode: wave.mode,
      status: wave.status,
      items,
    };
  });

  return {
    slices: {
      topologyMode: sub.topologyMode,
      modeBadge: sub.modeBadge,
      mechanismNote: SUBTASK_MECHANISM_NOTE[sub.topologyMode],
      doneCount: sub.doneCount,
      totalCount: sub.totalCount,
      runningCount: sub.runningItems.length,
      waitingCount: sub.waitingItems.length,
      activeWaveNumber: sub.activeWaveNumber,
      totalTokens,
      totalCostUsd,
      waves,
    },
    aggregateCls: sub.aggregateCls,
  };
}

export function summarizeSubtaskGroupHeader(
  slices: StageLedgerSubtaskSlices,
  aggregateCls: StationCls,
): {
  tone: StageLedgerTone;
  statusText: string;
  summary: string;
  agent: string;
  model: string;
} {
  let tone: StageLedgerTone;
  let statusText: string;
  if (aggregateCls === "done") {
    tone = "done";
    statusText = `${slices.doneCount}/${slices.totalCount} 已合入`;
  } else if (aggregateCls === "blocked") {
    tone = "blocked";
    statusText = slices.waitingCount > 1 ? `子切片待决 (${slices.waitingCount})` : "子切片待决";
  } else if (aggregateCls === "paused-manual") {
    tone = "blocked";
    statusText = "已暂停";
  } else if (aggregateCls === "returned") {
    tone = "returned";
    statusText = `中止 ${slices.doneCount}/${slices.totalCount}`;
  } else if (aggregateCls === "live") {
    if (slices.runningCount > 0) {
      tone = "live";
      statusText = `实施 ${slices.doneCount}/${slices.totalCount}`;
    } else if (slices.doneCount === 0) {
      tone = "todo";
      statusText = `排队 0/${slices.totalCount}`;
    } else {
      tone = "live";
      statusText = `推进 ${slices.doneCount}/${slices.totalCount}`;
    }
  } else {
    tone = "todo";
    statusText = `排队 ${slices.doneCount}/${slices.totalCount}`;
  }

  const flatWithWave = slices.waves.flatMap((w) =>
    w.items.map((item) => ({ waveNumber: w.waveNumber, item })),
  );
  const focus =
    flatWithWave.find((x) => x.item.cls === "blocked") ??
    flatWithWave.find((x) => x.item.cls === "live") ??
    flatWithWave.find((x) => x.item.cls === "paused-manual" || x.item.cls === "returned") ??
    flatWithWave.find((x) => x.item.cls !== "done") ??
    flatWithWave[flatWithWave.length - 1] ??
    null;

  let summary: string;
  if (slices.doneCount === slices.totalCount && slices.totalCount > 0) {
    summary = `全部 ${slices.totalCount} 张切片已合入父工作树`;
  } else if (focus) {
    const extraRunning =
      focus.item.cls === "live" && slices.runningCount > 1
        ? `，另有 ${slices.runningCount - 1} 路并行`
        : "";
    summary = `W${focus.waveNumber} · ${focus.item.task.id} ${focus.item.task.title}（${focus.item.stageLabel}${extraRunning}）`;
  } else {
    summary = `${slices.doneCount}/${slices.totalCount} 已合入`;
  }

  return {
    tone,
    statusText,
    summary,
    agent: focus?.item.agent ?? "kernel",
    model: focus?.item.model ?? "",
  };
}

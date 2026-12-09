import type { StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse } from "../../api/types";
import { stageMeta } from "../../state/format";
import { extractLiveBurnSteps, type NormalizedRun } from "./detailHelpers";
import type {
  KineticAdvisorNode,
  KineticImplementSubmodule,
  KineticReworkBus,
  KineticStageNode,
} from "./kineticFlowTypes";

export interface KineticNarrativeResult {
  headline: string;
  subline: string;
  headerStatText: string;
  isFlowActive: boolean;
  dockTicker: {
    badge: string;
    text: string;
    tone: "live" | "blocked" | "done" | "returned" | "idle";
  };
}

export function deriveKineticNarratives(params: {
  pipelineStages: StageId[];
  nodes: Record<string, KineticStageNode>;
  implementSubmodule: KineticImplementSubmodule | null;
  advisor: KineticAdvisorNode;
  reworkBus: KineticReworkBus;
  normalizedRuns: NormalizedRun[];
  detail: TaskDetailResponse;
  isParallelVerify: boolean;
  taskRate: number;
}): KineticNarrativeResult {
  const {
    pipelineStages,
    nodes,
    implementSubmodule,
    advisor,
    reworkBus,
    normalizedRuns,
    detail,
    isParallelVerify,
    taskRate,
  } = params;

  const liveNode = pipelineStages.map((s) => nodes[s]).find((n) => n?.cls === "live");
  const blockedNode = pipelineStages.map((s) => nodes[s]).find((n) => n?.cls === "blocked");
  const lastRun = normalizedRuns[normalizedRuns.length - 1];
  const lastSteps = lastRun ? extractLiveBurnSteps(lastRun.raw.events) : [];
  let latestTickerText =
    blockedNode || detail.state.status === "waiting"
      ? blockedNode?.stepText || lastRun?.outLabel || advisor.stepText || "等待人工裁决"
      : advisor.cls === "live"
        ? advisor.stepText
        : (lastSteps.length > 0 ? lastSteps[lastSteps.length - 1]!.label : "") ||
          liveNode?.stepText ||
          lastRun?.outLabel ||
          "等待进入下一阶段";

  const fallbackStage = detail.state.stage ?? blockedNode?.id ?? lastRun?.stage ?? "intake";
  let headline = `闭环流转引擎就绪 · 当前聚焦「${stageMeta(fallbackStage).label}」`;
  let subline = isParallelVerify
    ? "主干推进 · 双轨并行验证 · 顾问旁路待命"
    : "线性闭环主干 · 顾问旁路待命";
  let tickerBadge = stageMeta(fallbackStage).label;
  let tickerTone: "live" | "blocked" | "done" | "returned" | "idle" = "idle";

  const parentBlocked =
    detail.state.status === "waiting" ||
    pipelineStages.some((s) => s !== "implement" && nodes[s]?.cls === "blocked");

  if (parentBlocked) {
    const parentBlockedNode = pipelineStages
      .filter((s) => s !== "implement")
      .map((s) => nodes[s])
      .find((n) => n?.cls === "blocked");
    const lbl = parentBlockedNode?.label ?? stageMeta(fallbackStage).label;
    headline = `人类硬红线停靠 · 挂起在「${lbl}」等待确认后继续流转`;
    subline = "已保留完整流转现场，点击节点或上方决策卡处理";
    tickerBadge = lbl;
    tickerTone = "blocked";
  } else if (advisor.cls === "live") {
    headline =
      advisor.code === "TR"
        ? "触发异常研判旁路 · 正在定位阻塞并拟定恢复方案"
        : "触发上方「技术顾问旁路」· 正在内部会诊破局（零打扰人工）";
    subline = "常规技术阻塞由顾问自决回流实施，五条人类硬红线守卫中";
    tickerBadge = advisor.code === "TR" ? "TR 异常研判" : "AD 顾问旁路";
    tickerTone = "blocked";
  } else if (implementSubmodule && implementSubmodule.aggregateCls === "blocked") {
    const waitingChild = implementSubmodule.waitingItems[0];
    headline = waitingChild
      ? `裂变实施挂起 · 子卡「${waitingChild.task.id}」等待人工裁决 (${implementSubmodule.doneCount}/${implementSubmodule.totalCount})`
      : `裂变实施挂起 · 子卡等待人工裁决 (${implementSubmodule.doneCount}/${implementSubmodule.totalCount})`;
    subline = `${implementSubmodule.modeBadge} · 需你拍板放行后继续合入父树并解锁后续波次`;
    tickerBadge = "实施分片";
    tickerTone = "blocked";
    latestTickerText = waitingChild
      ? `${waitingChild.task.id} ${waitingChild.task.title} · 需你拍板`
      : "子卡等待裁决";
  } else if (implementSubmodule && implementSubmodule.aggregateCls === "live") {
    const { activeWaveNumber, waves, runningItems, doneCount, totalCount, modeBadge } =
      implementSubmodule;
    const waveTag = `第 ${activeWaveNumber ?? 1}/${waves.length} 波`;
    const activeWave = waves.find((w) => w.waveNumber === activeWaveNumber);
    if (runningItems.length > 1) {
      headline = `裂变并行实施中 · ${waveTag} ${runningItems.length} 张子卡并发推进 (${doneCount}/${totalCount} 完成)`;
    } else if (runningItems.length === 1) {
      const curr = runningItems[0]!;
      headline = `裂变实施推进中 · ${waveTag}「${curr.task.id}」正在${curr.stageLabel} (${doneCount}/${totalCount} 完成)`;
    } else {
      headline = `裂变实施调度中 · ${modeBadge} (${doneCount}/${totalCount} 完成)`;
    }
    subline =
      activeWave?.mode === "parallel"
        ? `${modeBadge} · W${activeWave.waveNumber} 多路独立 worktree 并行，合入父树后唤醒 G1 验真`
        : `${modeBadge} · 各波次独立 worktree 接力合入父树，完成后唤醒 G1 验真`;
    tickerBadge = `实施 · W${activeWaveNumber ?? 1}`;
    tickerTone = "live";
    const focusChild = runningItems[0] ?? activeWave?.items.find((it) => it.cls !== "done");
    latestTickerText = focusChild
      ? `${focusChild.task.id} ${focusChild.task.title} · ${focusChild.stageLabel}${focusChild.rateTokPerSec >= 1 ? ` (${Math.round(focusChild.rateTokPerSec)} tok/s)` : ""}`
      : `${doneCount}/${totalCount} 子卡推进中`;
  } else if (reworkBus.active && liveNode) {
    headline = `第 ${reworkBus.rounds} 轮打回修复 · 回流总线正在驱动「${liveNode.label}」`;
    subline = "底部红色能量束携带打回上下文回流至实施端口";
    tickerBadge = liveNode.label;
    tickerTone = "live";
  } else if (isParallelVerify && (nodes.accept?.cls === "live" || nodes.review?.cls === "live")) {
    headline = "门禁放行后双轨并发 · 「验收」「审查」同步运转并向双绿合闸汇合";
    subline = "上下两路导流管同时输送，达成双绿后自动进入交付合并";
    tickerBadge = liveNode?.label ?? "双轨并发";
    tickerTone = "live";
  } else if (liveNode) {
    headline = `闭环流程图实时流转 · 主通道能量流正在驱动「${liveNode.label}」`;
    subline = "其余执行台账默认隐藏，点击任意节点展开查看";
    tickerBadge = liveNode.label;
    tickerTone = "live";
  } else if (detail.state.status === "done") {
    headline = "闭环全绿合入 · 全线转为稳定青色流光并完成交付";
    subline = "主干全绿导通、零挂起决策";
    tickerBadge = "已交付";
    tickerTone = "done";
  } else if (detail.state.status === "cancelled") {
    headline = "闭环流水线已取消终止";
    tickerBadge = "已取消";
    tickerTone = "returned";
  } else if (detail.state.status === "external") {
    headline = `外部前置条件等待中 · 悬停于「${stageMeta(fallbackStage).label}」`;
    tickerBadge = "外部等待";
    tickerTone = "idle";
  } else if (detail.state.status === "paused") {
    headline = "流水线已人工暂停";
    tickerBadge = "已暂停";
    tickerTone = "idle";
  } else if (lastRun?.visualState === "returned") {
    headline = `已拦截退回 · 「${stageMeta(lastRun.stage).label}」等待重改`;
    tickerBadge = stageMeta(lastRun.stage).label;
    tickerTone = "returned";
  }

  const doneCount = pipelineStages.filter((st) => nodes[st]?.cls === "done").length;

  return {
    headline,
    subline,
    headerStatText:
      taskRate >= 1
        ? `${Math.round(taskRate)} tok/s`
        : `${doneCount}/${pipelineStages.length} 阶段完成`,
    isFlowActive: Boolean(liveNode) || advisor.cls === "live" || reworkBus.active,
    dockTicker: { badge: tickerBadge, text: latestTickerText, tone: tickerTone },
  };
}

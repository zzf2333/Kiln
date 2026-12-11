import type { PricingConfig, StageId } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse, UsageTurnRow } from "../../api/types";
import { fmtDurationMs, fmtTime, fmtTokens, fmtUsd, stageMeta } from "../../state/format";
import { summarizeObservedRunTools, type NormalizedRun } from "./detailHelpers";
import {
  cleanMdExcerpt,
  extractMarkdownSection,
  parseReceiptDocument,
  summarizeGatePassLine,
} from "./receiptParser";
import { buildSubtaskSlices, summarizeSubtaskGroupHeader } from "./stageLedgerSubtaskSlices";
import {
  makeSyntheticBoundaryItem,
  makeSyntheticVerifyItems,
  summarizeRunTurns,
  type AdvisorStageDetail,
  type StageLedgerGroup,
  type StageLedgerItem,
  type StageLedgerModel,
  type StageLedgerTone,
} from "./stageLedgerTypes";

export type {
  AdvisorStageDetail,
  StageLedgerGroup,
  StageLedgerItem,
  StageLedgerModel,
  StageLedgerSubtaskSliceItem,
  StageLedgerSubtaskSlices,
  StageLedgerSubtaskWave,
  StageLedgerTone,
  SubtaskTopologyMode,
  UpstreamTriggerInfo,
} from "./stageLedgerTypes";

function resolveRunTone(run: NormalizedRun, parsedVerdict?: string): StageLedgerTone {
  if (run.visualState === "active") return "live";
  if (run.visualState === "paused" || run.visualState === "paused_manual") return "blocked";
  if (run.visualState === "returned") return "returned";
  if (parsedVerdict === "changes_requested" || parsedVerdict === "fail") return "returned";
  if (
    run.raw.acceptReport &&
    (run.raw.acceptReport.verdict !== "pass" || !run.raw.acceptReport.gate_ok)
  ) {
    return "returned";
  }
  return "done";
}

function extractStallDetail(
  events: readonly TaskDetailResponse["runs"][number]["events"][number][],
): string {
  let detail = "";
  for (const ev of events) {
    if (ev.kind === "stall_warning" && ev.detail) detail = ev.detail;
    if (ev.kind === "exit" && ev.detail) detail = ev.detail;
  }
  return detail;
}

function buildRunItem(params: {
  run: NormalizedRun;
  runIdx: number;
  groupStageId: StageId;
  detail: TaskDetailResponse;
  turnsByRun: Map<string, UsageTurnRow[]>;
  nowMs: number;
  pricing: PricingConfig | null;
  rosterNames: Record<string, { name?: string } | undefined>;
}): StageLedgerItem {
  const { run, runIdx, groupStageId, detail, turnsByRun, nowMs, pricing, rosterNames } = params;
  const parsed = parseReceiptDocument(run.raw.receipt);
  const acc = run.raw.acceptReport ?? null;
  const gate = run.raw.gate ?? null;
  const io = run.raw.ioSummary;
  const meta = run.raw.meta;
  const runId = meta?.run_id ?? "";
  const runTurns = runId ? (turnsByRun.get(runId) ?? []) : [];
  const usageStats = summarizeRunTurns(runTurns, run, pricing);
  const tools = summarizeObservedRunTools(run.raw.events);
  const stallDetail = extractStallDetail(run.raw.events);
  const startIso = run.raw.startedAt ?? meta?.started_at ?? detail.card.created_at;
  const endIso = run.endMs ? new Date(run.endMs).toISOString() : null;
  const durationMs = Math.max(0, (run.endMs ?? nowMs) - run.startMs);
  const tone = resolveRunTone(run, parsed.verdict);
  const scenarios =
    acc?.scenarios && acc.scenarios.length > 0
      ? acc.scenarios
      : parsed.scenarios.map((s) => ({ name: s.name, status: s.status, note: s.note }));

  let statusText = "已完成";
  if (tone === "live") statusText = "进行中";
  else if (tone === "blocked") {
    statusText = run.visualState === "paused_manual" ? "已暂停" : "等你决定";
  } else if (run.stage === "advise" || run.stage === "triage") {
    statusText = parsed.requiresHumanApproval ? "升级拍板" : "顾问自决救援";
  } else if (run.stage === "review") {
    statusText =
      tone === "returned"
        ? `打回 (${parsed.p0} P0 / ${parsed.p1} P1)`
        : `通过 (${parsed.p0} P0 / ${parsed.p1} P1)`;
  } else if (run.stage === "accept") {
    const passed = scenarios.filter((s) => s.status === "pass").length;
    const failed = scenarios.filter((s) => s.status === "fail").length;
    statusText =
      tone === "returned"
        ? `未通过 (${Math.max(failed, parsed.failedScenarios)} 失败)`
        : scenarios.length > 0
          ? `${passed} 场景全过`
          : "验收通过";
  } else if (tone === "returned") {
    statusText = stallDetail ? "运行中止" : "已退回";
  }

  let goal = io?.inputTitle ?? "";
  if (!goal) {
    if (run.stage === "plan") goal = "拆解任务契约并选定架构实施方案与验证路径。";
    else if (run.stage === "advise" || run.stage === "triage") {
      goal = `针对卡点 (${parsed.decisionKind ?? "stuck_recovery"}) 进行根因诊断并制定不越界恢复裁决。`;
    } else if (run.stage === "review") {
      goal = `对照 REVIEW.md 独立审查工作区提交 ${parsed.reviewedRef?.slice(0, 7) ?? ""}`.trim();
    } else if (run.stage === "accept") {
      goal = `以真实入口 (${acc?.entry_mode ?? parsed.entryMode ?? "cli"}) 执行黑盒验收。`;
    } else {
      goal =
        run.round === 1
          ? "依据契约与方案完成代码实现、单测验证与确定性门禁。"
          : `第 ${run.round} 轮实施：修复上游退回/阻塞问题并重跑门禁。`;
    }
  }

  const firstBodyLine = parsed.body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  let summary = io?.outputSummary ?? "";
  if (!summary) {
    if (run.stage === "plan") summary = parsed.chosenApproach ?? firstBodyLine ?? "已完成方案设计";
    else if (run.stage === "advise" || run.stage === "triage") {
      summary = parsed.chosenApproach ?? firstBodyLine ?? "已生成恢复裁决";
    } else if (run.stage === "review") {
      summary =
        tone === "returned"
          ? `打回重修：${parsed.findings[0]?.title ?? `${parsed.p1} 项 P1 / ${parsed.p2} 项 P2`}`
          : `审查通过：P0=${parsed.p0}，P1=${parsed.p1}，P2=${parsed.p2}`;
    } else if (run.stage === "accept") {
      const failed = scenarios.filter((s) => s.status === "fail");
      summary =
        failed.length > 0
          ? `验收未通过 (${failed.length}/${scenarios.length} 失败)：${failed[0]!.name}`
          : scenarios.length > 0
            ? `真实入口 ${scenarios.length}/${scenarios.length} 场景全部通过`
            : (parsed.outputRef ?? "真实验收完成");
    } else {
      summary =
        stallDetail && !parsed.body
          ? `运行中止：${stallDetail}`
          : (parsed.outputRef ?? firstBodyLine ?? `第 ${run.round} 轮实施完成`);
    }
  }

  const isAdvise = run.stage === "advise" || run.stage === "triage";
  const redlineTriggered =
    parsed.requiresHumanApproval || parsed.requiresScopeExpansion || parsed.requiresContractChange;
  const advisorDetail: AdvisorStageDetail | null = isAdvise
    ? {
        decisionKind: parsed.decisionKind ?? "stuck_recovery",
        triggerProblem:
          extractMarkdownSection(parsed.body, [
            /实证根因[\s\S]*?\n([\s\S]*?)(?:\n###|\n##|$)/,
            /根因定位[\s\S]*?\n([\s\S]*?)(?:\n###|\n##|$)/,
            /触发原因[\s\S]*?\n([\s\S]*?)(?:\n##|$)/,
          ]) ||
          stallDetail ||
          cleanMdExcerpt(parsed.body, 300) ||
          "执行触发阻塞诊断，已介入分析根因。",
        chosenApproach: parsed.chosenApproach ?? summary,
        actionPlan: extractMarkdownSection(parsed.body, [
          /授权裁决[\s\S]*?\n([\s\S]*?)(?:\n## 1|\n### 2|$)/,
          /恢复方案[\s\S]*?\n([\s\S]*?)(?:\n##|$)/,
        ]),
        redlineTriggered,
        redlineVerdict: redlineTriggered
          ? "触及人类红线 · 升级人工确认"
          : "未触及 5 条人类红线 · 顾问自动裁决放行",
      }
    : null;

  const changedPaths =
    io?.changedPaths && io.changedPaths.length > 0 ? io.changedPaths : parsed.changedPaths;
  const gateLines = (gate?.accept_output ?? "").trim().split(/\r?\n/).filter(Boolean);
  const session = run.raw.session;
  const roleLabel = meta?.roster_role
    ? (rosterNames[meta.roster_role]?.name ?? meta.roster_role)
    : (meta?.role ?? "内核");

  return {
    id: `step-${run.raw.dirName}-${runIdx}`,
    stageId: run.stage,
    groupStageId,
    runIdx,
    run,
    dirName: run.raw.dirName,
    sourceDirName: run.raw.dirName,
    round: run.round,
    tabLabel: isAdvise ? (run.stage === "triage" ? "TR 研判" : "AD 顾问救援") : `R${run.round}`,
    isAdvise,
    isSynthetic: false,
    tone,
    statusText,
    agent: meta?.agent ?? "kernel",
    model: meta?.model ?? "default",
    roleLabel,
    timeRange: `${fmtTime(startIso)} - ${endIso ? fmtTime(endIso) : "进行中"}`,
    durationMs,
    durationText: fmtDurationMs(durationMs),
    totalTokens: usageStats.totalTokens,
    tokensText: `${fmtTokens(usageStats.totalTokens)} tok`,
    cacheHitPct: usageStats.cacheHitPct,
    costUsd: usageStats.costUsd,
    costText: fmtUsd(usageStats.costUsd),
    eventsCount: run.raw.eventsCount ?? run.raw.events.length,
    toolCalls: tools.shellToolCalls + tools.mcpToolCalls,
    toolFails: tools.failedToolEnds.length,
    tuiSupported: Boolean(session?.tuiSupported),
    tuiPreview: session?.tuiCommandPreview ?? null,
    tuiUnavailableReason: session?.tuiUnavailableReason ?? null,
    goal,
    inputTitle: io?.inputTitle ?? goal,
    inputRef: io?.inputRef ?? parsed.inputRef ?? meta?.input_ref ?? null,
    checkpointRef: meta?.checkpoint_ref ? (meta.checkpoint_ref.split("/").pop() ?? null) : null,
    summary,
    fixExcerpt: cleanMdExcerpt(parsed.body, 320),
    changedPaths,
    findings: parsed.findings,
    scenarios,
    acceptReport: acc,
    acceptEntryMode: acc?.entry_mode ?? parsed.entryMode ?? null,
    gate,
    gatePassSummary: gate
      ? summarizeGatePassLine(
          gate.accept_output,
          gate.accept_cmd,
          gate.accept_exit_code,
          gate.accept_duration_ms,
        )
      : "",
    gateOutputTail: gateLines.slice(-10).join("\n"),
    advisorDetail,
    jumpToFixItemId: null,
    jumpToFixLabel: null,
    upstreamTrigger: null,
    retroSummary: null,
    rawReceipt: run.raw.receipt,
    rawHandoff: run.raw.handoff,
    hasHandoff: Boolean(run.raw.handoff || run.raw.hasHandoff),
  };
}

export function deriveStageLedgerModel(params: {
  detail: TaskDetailResponse;
  pipelineStages: StageId[];
  normalizedRuns: NormalizedRun[];
  nowMs: number;
  pricing: PricingConfig | null;
  rosterNames: Record<string, { name?: string } | undefined>;
  childTasks?: readonly BootstrapTask[];
}): StageLedgerModel {
  const { detail, pipelineStages, normalizedRuns, nowMs, pricing, rosterNames, childTasks } =
    params;
  const turnsByRun = new Map<string, UsageTurnRow[]>();
  for (const row of detail.usageTurns) {
    const list = turnsByRun.get(row.run_id) ?? [];
    list.push(row);
    turnsByRun.set(row.run_id, list);
  }

  const orderedStages = pipelineStages.filter((s) => s !== "advise" && s !== "triage");
  const allItems = normalizedRuns.map((run, runIdx) =>
    buildRunItem({
      run,
      runIdx,
      groupStageId: run.stage === "advise" || run.stage === "triage" ? "implement" : run.stage,
      detail,
      turnsByRun,
      nowMs,
      pricing,
      rosterNames,
    }),
  );

  for (let i = 0; i < allItems.length; i += 1) {
    const cur = allItems[i]!;
    const isIssue =
      cur.tone === "returned" ||
      cur.isAdvise ||
      (cur.stageId === "review" && cur.findings.length > 0 && cur.tone !== "done");
    if (!isIssue) continue;
    const nextImpl = allItems
      .slice(i + 1)
      .find((it) => it.stageId === "implement" && it.tone !== "returned");
    if (!nextImpl) continue;
    cur.jumpToFixItemId = nextImpl.id;
    cur.jumpToFixLabel = `定位修复轮「${nextImpl.tabLabel}」`;
    // 优先绑定离修复轮最近的上游退回/审查/顾问来源；仅在尚无外部源时保留同阶段 returned implement 作为兜底
    if (cur.stageId !== "implement" || !nextImpl.upstreamTrigger) {
      const issues =
        cur.findings.length > 0
          ? cur.findings.slice(0, 6).map((f) => `[${f.severity}] ${f.title}`)
          : cur.scenarios.filter((s) => s.status === "fail").length > 0
            ? cur.scenarios.filter((s) => s.status === "fail").map((s) => `[FAIL] ${s.name}`)
            : [cur.advisorDetail?.chosenApproach ?? cur.summary];
      nextImpl.upstreamTrigger = {
        sourceItemId: cur.id,
        sourceTitle: `${stageMeta(cur.stageId).label} ${cur.tabLabel}`,
        issues,
      };
    }
  }

  const verifyRealItems = allItems.filter((it) => it.stageId === "verify");
  const synthVerifyItems = verifyRealItems.length > 0 ? [] : makeSyntheticVerifyItems(allItems);

  const itemLookup: StageLedgerModel["itemLookup"] = {};
  const runIdxToTarget: StageLedgerModel["runIdxToTarget"] = {};
  const groups: StageLedgerGroup[] = [];

  for (let i = 0; i < orderedStages.length; i += 1) {
    const stageId = orderedStages[i]!;
    let items: StageLedgerItem[];
    if (stageId === "verify") {
      items = verifyRealItems.length > 0 ? verifyRealItems : synthVerifyItems;
    } else if (stageId === "implement") {
      items = allItems.filter(
        (it) => it.stageId === "implement" || it.stageId === "advise" || it.stageId === "triage",
      );
    } else {
      items = allItems.filter((it) => it.stageId === stageId);
    }
    if (items.length === 0) {
      items = [makeSyntheticBoundaryItem(stageId, detail)];
    }

    const adviseCount = items.filter((it) => it.isAdvise).length;
    if (adviseCount > 1) {
      let adSeq = 0;
      for (const it of items) {
        if (it.isAdvise) {
          adSeq += 1;
          it.tabLabel = `${it.stageId === "triage" ? "TR" : "AD"} #${adSeq}`;
        }
      }
    }

    const sliceBundle =
      stageId === "implement" && childTasks && childTasks.length > 0
        ? buildSubtaskSlices(childTasks, detail, pricing)
        : null;
    const subtaskSlices = sliceBundle?.slices ?? null;
    const sliceHeader = sliceBundle
      ? summarizeSubtaskGroupHeader(sliceBundle.slices, sliceBundle.aggregateCls)
      : null;

    const realImplRuns = items.filter((it) => !it.isSynthetic && !it.isAdvise);
    const isSyntheticOnly = items.length === 1 && items[0]!.isSynthetic;
    if (subtaskSlices && sliceHeader && isSyntheticOnly) {
      items = [
        {
          ...items[0]!,
          tone: sliceHeader.tone,
          statusText: sliceHeader.statusText,
          agent: sliceHeader.agent,
          model: sliceHeader.model || "subtasks",
          roleLabel: `裂变实施 · ${subtaskSlices.modeBadge}`,
          goal: detail.card.contract.goal,
          inputTitle: `${subtaskSlices.modeBadge} · ${subtaskSlices.mechanismNote}`,
          inputRef: "全部合入父工作树 → 自动唤醒 G1 验真",
          summary: sliceHeader.summary,
          totalTokens: subtaskSlices.totalTokens,
          tokensText: `${fmtTokens(subtaskSlices.totalTokens)} tok`,
          costUsd: subtaskSlices.totalCostUsd,
          costText: fmtUsd(subtaskSlices.totalCostUsd),
        },
      ];
    }

    for (const it of items) {
      itemLookup[it.id] = { stageId, itemId: it.id, runIdx: it.runIdx };
      if (it.runIdx >= 0 && !it.isSynthetic) {
        runIdxToTarget[it.runIdx] = { stageId, itemId: it.id };
      }
    }

    const baseLatestItem = items[items.length - 1]!;
    const latestItem =
      subtaskSlices && sliceHeader && !isSyntheticOnly && realImplRuns.length === 0
        ? {
            ...baseLatestItem,
            agent: sliceHeader.agent,
            summary: sliceHeader.summary,
            tone: sliceHeader.tone,
            statusText: sliceHeader.statusText,
          }
        : baseLatestItem;
    const tuiItem = [...items].reverse().find((it) => it.tuiSupported) ?? null;
    const rejects = items.filter((it) => it.tone === "returned").length;
    const advises = items.filter((it) => it.isAdvise).length;
    const implCount = items.filter((it) => !it.isAdvise).length;
    const totalDur = items.reduce((sum, it) => sum + it.durationMs, 0);
    const nonSyntheticTok = items
      .filter((it) => !it.isSynthetic)
      .reduce((sum, it) => sum + it.totalTokens, 0);
    const nonSyntheticCost = items
      .filter((it) => !it.isSynthetic)
      .reduce((sum, it) => sum + it.costUsd, 0);
    const totalTok = subtaskSlices
      ? nonSyntheticTok + subtaskSlices.totalTokens
      : items.reduce((sum, it) => sum + it.totalTokens, 0);
    const totalCost = subtaskSlices
      ? nonSyntheticCost + subtaskSlices.totalCostUsd
      : items.reduce((sum, it) => sum + it.costUsd, 0);

    let countText = latestItem.tabLabel;
    if (stageId === "implement" && subtaskSlices) {
      const adviseSuffix = advises > 0 ? ` + ${advises} 顾问` : "";
      const implSuffix = realImplRuns.length > 0 ? ` + ${realImplRuns.length} 轮` : "";
      countText = `${subtaskSlices.totalCount} 切片 · ${subtaskSlices.modeBadge}${implSuffix}${adviseSuffix}`;
    } else if (stageId === "implement") {
      countText = advises > 0 ? `共 ${implCount} 轮 + ${advises} 顾问` : `共 ${implCount} 轮`;
    } else if (items.length > 1) {
      countText = `共 ${items.length} 轮`;
    }

    let groupTone: StageLedgerTone = latestItem.tone;
    let statusText = latestItem.statusText;
    if (subtaskSlices && sliceHeader) {
      if (
        realImplRuns.length === 0 ||
        sliceHeader.tone === "live" ||
        sliceHeader.tone === "blocked"
      ) {
        groupTone = sliceHeader.tone;
        statusText = sliceHeader.statusText;
      } else if (latestItem.tone === "done" && advises > 0) {
        statusText = `AD×${advises} 后通过`;
      } else if (latestItem.tone === "done" && rejects > 0) {
        statusText = `${rejects} 次退回后通过`;
      }
    } else if (latestItem.tone === "done" && advises > 0) {
      statusText = `AD×${advises} 后通过`;
    } else if (latestItem.tone === "done" && rejects > 0) {
      statusText = `${rejects} 次退回后通过`;
    }

    groups.push({
      stageId,
      num: String(i + 1).padStart(2, "0"),
      label: stageMeta(stageId).label,
      items,
      defaultItemId: baseLatestItem.id,
      latestItem,
      tuiItem,
      countText,
      rejects,
      advises,
      tone: groupTone,
      statusText,
      hadIssues:
        rejects > 0 ||
        advises > 0 ||
        Boolean(
          subtaskSlices && (subtaskSlices.waitingCount > 0 || sliceHeader?.tone === "returned"),
        ),
      totalDurationText: totalDur > 0 ? fmtDurationMs(totalDur) : baseLatestItem.durationText,
      totalTokensText: `${fmtTokens(totalTok)} tok`,
      totalCostText: fmtUsd(totalCost),
      ...(subtaskSlices ? { subtaskSlices } : {}),
    });
  }

  const visibleItems = groups.flatMap((g) => g.items);
  const implIdx = groups.findIndex((g) => g.stageId === "implement");
  const implGroup = implIdx >= 0 ? groups[implIdx]! : null;
  const laterActiveGroup =
    implIdx >= 0
      ? (groups
          .slice(implIdx + 1)
          .find(
            (g) =>
              g.tone === "live" ||
              g.tone === "blocked" ||
              g.items.some((it) => it.tone === "live" || it.tone === "blocked"),
          ) ?? null)
      : null;

  let defaultFocus: StageLedgerModel["defaultFocus"];
  if (
    implGroup?.subtaskSlices &&
    (implGroup.tone === "live" || implGroup.tone === "blocked") &&
    !laterActiveGroup
  ) {
    defaultFocus = { stageId: "implement", itemId: implGroup.defaultItemId };
  } else {
    const activeOrBlocked =
      (implGroup?.subtaskSlices && laterActiveGroup
        ? (laterActiveGroup.items.find((it) => it.tone === "live" || it.tone === "blocked") ??
          laterActiveGroup.latestItem)
        : null) ??
      visibleItems.find((it) => it.tone === "live" || it.tone === "blocked") ??
      null;
    const lastNonSynthetic = [...visibleItems].reverse().find((it) => !it.isSynthetic) ?? null;
    defaultFocus = activeOrBlocked
      ? { stageId: activeOrBlocked.groupStageId, itemId: activeOrBlocked.id }
      : lastNonSynthetic
        ? { stageId: lastNonSynthetic.groupStageId, itemId: lastNonSynthetic.id }
        : { stageId: groups[0]?.stageId ?? null, itemId: groups[0]?.defaultItemId ?? null };
  }

  return { groups, itemLookup, runIdxToTarget, defaultFocus };
}

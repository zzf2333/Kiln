import {
  DIAGNOSE_ROOT_CAUSE_TAGS,
  TaskDiagnoseSummarySchema,
  type StageId,
  type TaskDiagnoseChildSummary,
  type TaskDiagnoseSummary,
} from "@kiln/protocol";
import type { TaskDiagnoseDiskBundle } from "../store/index.js";
import { parseTimestampMs, type InternalRunEvaluation } from "./task-diagnose-run.js";
import {
  addUsageSummaries,
  computeChatOverheadUsage,
  computeNetCodeSurvival,
  zeroTagCounts,
  zeroUsageSummary,
} from "./task-diagnose-survival.js";

export { evaluateRun, type InternalRunEvaluation } from "./task-diagnose-run.js";

const WASTED_CYCLE_STAGES = new Set<StageId>(["implement", "accept", "review", "triage", "advise"]);

export function summarizeTaskRuns(
  bundle: TaskDiagnoseDiskBundle,
  evaluations: InternalRunEvaluation[],
  derivedStatus: string,
): TaskDiagnoseSummary {
  if (derivedStatus === "done") {
    let finalCycleStartIdx = -1;
    for (let i = evaluations.length - 1; i >= 0; i -= 1) {
      if (evaluations[i]!.entry.stage === "implement" && !evaluations[i]!.rule1Failed) {
        finalCycleStartIdx = i;
        break;
      }
    }
    if (finalCycleStartIdx === -1) {
      for (let i = evaluations.length - 1; i >= 0; i -= 1) {
        if (evaluations[i]!.entry.stage === "implement") {
          finalCycleStartIdx = i;
          break;
        }
      }
    }
    for (let i = 0; i < finalCycleStartIdx; i += 1) {
      const item = evaluations[i]!;
      if (WASTED_CYCLE_STAGES.has(item.entry.stage)) item.entry.wasted = true;
    }
  } else {
    let lastImplIdx = -1;
    for (let i = evaluations.length - 1; i >= 0; i -= 1) {
      if (evaluations[i]!.entry.stage === "implement") {
        lastImplIdx = i;
        break;
      }
    }
    for (let i = 0; i < lastImplIdx; i += 1) {
      if (evaluations[i]!.entry.stage === "implement") evaluations[i]!.entry.wasted = true;
    }
  }

  let activeWallMs = 0;
  let llmWaitMs = 0;
  let toolExecMs = 0;
  let turns = 0;
  let totalToolCalls = 0;
  let bashCalls = 0;
  let bashCatDumpCalls = 0;
  let compactionCount = 0;
  let peakContextTokens = 0;
  let peakContextPercent: number | null = null;
  let runsUsage = zeroUsageSummary();
  let reworkWastedTokens = 0;
  let reworkWastedEffectiveTokens = 0;
  let reworkWastedCostUsd = 0;
  let failedRunTokens = 0;
  const tagCounts = zeroTagCounts();
  const seenContractVersions = new Set<number>();
  let totalReworkImplementRuns = 0;
  let hotReworkHits = 0;

  for (const { entry: r } of evaluations) {
    activeWallMs += r.wall_ms;
    llmWaitMs += r.llm_wait_ms;
    toolExecMs += r.tool_exec_ms;
    turns += r.turns;
    totalToolCalls += r.total_tool_calls;
    bashCalls += r.bash_calls;
    bashCatDumpCalls += r.bash_cat_dump_calls;
    compactionCount += r.compaction_count;
    if (r.peak_context_tokens > peakContextTokens) peakContextTokens = r.peak_context_tokens;
    if (
      r.peak_context_percent !== null &&
      (peakContextPercent === null || r.peak_context_percent > peakContextPercent)
    ) {
      peakContextPercent = r.peak_context_percent;
    }

    runsUsage = addUsageSummaries(runsUsage, {
      raw_tokens: r.raw_tokens,
      effective_tokens: r.effective_tokens,
      input_tokens: r.input_tokens,
      cached_input_tokens: r.cached_input_tokens,
      uncached_input_tokens: r.uncached_input_tokens,
      cache_write_tokens: r.cache_write_tokens,
      output_tokens: r.output_tokens,
      reasoning_tokens: r.reasoning_tokens,
      cost_usd: r.cost_usd,
    });

    if (r.failed) failedRunTokens += r.raw_tokens;
    if (r.wasted) {
      reworkWastedTokens += r.raw_tokens;
      reworkWastedEffectiveTokens += r.effective_tokens;
      reworkWastedCostUsd += r.cost_usd;
    }
    for (const tag of r.root_cause_tags) tagCounts[tag] += 1;

    if (r.status !== "rate_limited" && r.stage === "implement") {
      if (!seenContractVersions.has(r.contract_version)) {
        seenContractVersions.add(r.contract_version);
      } else {
        totalReworkImplementRuns += 1;
        if (r.session_reused) hotReworkHits += 1;
      }
    }
  }

  const chatOverheadUsage = computeChatOverheadUsage(bundle);
  const totalUsage = addUsageSummaries(runsUsage, chatOverheadUsage);

  const createdMs = parseTimestampMs(bundle.card.created_at);
  let lastAtMs = parseTimestampMs(bundle.card.updated_at);
  const bumpLast = (raw?: string): void => {
    const ms = parseTimestampMs(raw);
    if (Number.isFinite(ms) && (!Number.isFinite(lastAtMs) || ms > lastAtMs)) lastAtMs = ms;
  };
  for (const ev of bundle.stateEvents) bumpLast(ev.at);
  for (const run of bundle.runs) {
    bumpLast(run.runMeta?.started_at);
    for (const ev of run.events) bumpLast(ev.at);
  }
  const taskSpanMs =
    Number.isFinite(createdMs) && Number.isFinite(lastAtMs)
      ? Math.max(0, Math.round(lastAtMs - createdMs))
      : 0;

  return TaskDiagnoseSummarySchema.parse({
    run_count: evaluations.length,
    wall_ms: activeWallMs,
    active_wall_ms: activeWallMs,
    task_span_ms: taskSpanMs,
    llm_wait_ms: llmWaitMs,
    tool_exec_ms: toolExecMs,
    llm_wait_ratio: activeWallMs > 0 ? llmWaitMs / activeWallMs : 0,
    tool_exec_ratio: activeWallMs > 0 ? toolExecMs / activeWallMs : 0,
    turns,
    total_tool_calls: totalToolCalls,
    tools_per_turn: turns > 0 ? totalToolCalls / turns : 0,
    bash_calls: bashCalls,
    bash_ratio: totalToolCalls > 0 ? bashCalls / totalToolCalls : 0,
    bash_cat_dump_calls: bashCatDumpCalls,
    compaction_count: compactionCount,
    peak_context_tokens: peakContextTokens,
    peak_context_percent: peakContextPercent,
    runs_usage: runsUsage,
    chat_overhead_usage: chatOverheadUsage,
    total_usage: totalUsage,
    ...totalUsage,
    hot_rework_hit_rate:
      totalReworkImplementRuns > 0 ? hotReworkHits / totalReworkImplementRuns : null,
    hot_rework_hits: hotReworkHits,
    total_rework_implement_runs: totalReworkImplementRuns,
    net_code_survival_rate: computeNetCodeSurvival(bundle, bundle.runs),
    rework_wasted_tokens: reworkWastedTokens,
    rework_wasted_effective_tokens: reworkWastedEffectiveTokens,
    rework_wasted_cost_usd: Number(reworkWastedCostUsd.toFixed(8)),
    rework_wasted_ratio:
      totalUsage.raw_tokens > 0 ? Math.min(1, reworkWastedTokens / totalUsage.raw_tokens) : 0,
    failed_run_tokens: failedRunTokens,
    root_cause_tag_counts: tagCounts,
  });
}

export function aggregateTreeSummary(
  parentSummary: TaskDiagnoseSummary,
  children: readonly TaskDiagnoseChildSummary[],
): TaskDiagnoseSummary {
  if (children.length === 0) return parentSummary;
  const allSummaries = [parentSummary, ...children.map((c) => c.summary)];

  let runCount = 0;
  let activeWallMs = 0;
  let maxTaskSpanMs = 0;
  let llmWaitMs = 0;
  let toolExecMs = 0;
  let turns = 0;
  let totalToolCalls = 0;
  let bashCalls = 0;
  let bashCatDumpCalls = 0;
  let compactionCount = 0;
  let peakContextTokens = 0;
  let peakContextPercent: number | null = null;
  let runsUsage = zeroUsageSummary();
  let chatOverheadUsage = zeroUsageSummary();
  let hotReworkHits = 0;
  let totalReworkImplementRuns = 0;
  let reworkWastedTokens = 0;
  let reworkWastedEffectiveTokens = 0;
  let reworkWastedCostUsd = 0;
  let failedRunTokens = 0;
  const tagCounts = zeroTagCounts();
  let survivalNumerator = 0;
  let survivalDenominator = 0;
  let sawGitDiff = false;
  let sawFileProxy = false;

  for (const s of allSummaries) {
    runCount += s.run_count;
    activeWallMs += s.active_wall_ms;
    if (s.task_span_ms > maxTaskSpanMs) maxTaskSpanMs = s.task_span_ms;
    llmWaitMs += s.llm_wait_ms;
    toolExecMs += s.tool_exec_ms;
    turns += s.turns;
    totalToolCalls += s.total_tool_calls;
    bashCalls += s.bash_calls;
    bashCatDumpCalls += s.bash_cat_dump_calls;
    compactionCount += s.compaction_count;
    if (s.peak_context_tokens > peakContextTokens) peakContextTokens = s.peak_context_tokens;
    if (
      s.peak_context_percent !== null &&
      (peakContextPercent === null || s.peak_context_percent > peakContextPercent)
    ) {
      peakContextPercent = s.peak_context_percent;
    }
    runsUsage = addUsageSummaries(runsUsage, s.runs_usage);
    chatOverheadUsage = addUsageSummaries(chatOverheadUsage, s.chat_overhead_usage);
    hotReworkHits += s.hot_rework_hits;
    totalReworkImplementRuns += s.total_rework_implement_runs;
    reworkWastedTokens += s.rework_wasted_tokens;
    reworkWastedEffectiveTokens += s.rework_wasted_effective_tokens;
    reworkWastedCostUsd += s.rework_wasted_cost_usd;
    failedRunTokens += s.failed_run_tokens;
    for (const tag of DIAGNOSE_ROOT_CAUSE_TAGS) tagCounts[tag] += s.root_cause_tag_counts[tag];
    if (s.net_code_survival_rate.method === "git_diff") {
      sawGitDiff = true;
      survivalNumerator += s.net_code_survival_rate.numerator;
      survivalDenominator += s.net_code_survival_rate.denominator;
    } else if (s.net_code_survival_rate.method === "file_write_proxy") {
      sawFileProxy = true;
      survivalNumerator += s.net_code_survival_rate.numerator;
      survivalDenominator += s.net_code_survival_rate.denominator;
    }
  }

  const totalUsage = addUsageSummaries(runsUsage, chatOverheadUsage);
  const survivalMethod =
    survivalDenominator === 0 && !sawGitDiff && !sawFileProxy
      ? "unavailable"
      : sawFileProxy
        ? "file_write_proxy"
        : "git_diff";
  const survivalRate =
    survivalDenominator > 0
      ? Math.min(1, survivalNumerator / survivalDenominator)
      : survivalMethod === "git_diff" && survivalNumerator > 0
        ? 1
        : null;

  return TaskDiagnoseSummarySchema.parse({
    run_count: runCount,
    wall_ms: activeWallMs,
    active_wall_ms: activeWallMs,
    task_span_ms: maxTaskSpanMs,
    llm_wait_ms: llmWaitMs,
    tool_exec_ms: toolExecMs,
    llm_wait_ratio: activeWallMs > 0 ? llmWaitMs / activeWallMs : 0,
    tool_exec_ratio: activeWallMs > 0 ? toolExecMs / activeWallMs : 0,
    turns,
    total_tool_calls: totalToolCalls,
    tools_per_turn: turns > 0 ? totalToolCalls / turns : 0,
    bash_calls: bashCalls,
    bash_ratio: totalToolCalls > 0 ? bashCalls / totalToolCalls : 0,
    bash_cat_dump_calls: bashCatDumpCalls,
    compaction_count: compactionCount,
    peak_context_tokens: peakContextTokens,
    peak_context_percent: peakContextPercent,
    runs_usage: runsUsage,
    chat_overhead_usage: chatOverheadUsage,
    total_usage: totalUsage,
    ...totalUsage,
    hot_rework_hit_rate:
      totalReworkImplementRuns > 0 ? hotReworkHits / totalReworkImplementRuns : null,
    hot_rework_hits: hotReworkHits,
    total_rework_implement_runs: totalReworkImplementRuns,
    net_code_survival_rate: {
      rate: survivalRate,
      method: survivalMethod,
      numerator: survivalNumerator,
      denominator: survivalDenominator,
    },
    rework_wasted_tokens: reworkWastedTokens,
    rework_wasted_effective_tokens: reworkWastedEffectiveTokens,
    rework_wasted_cost_usd: Number(reworkWastedCostUsd.toFixed(8)),
    rework_wasted_ratio:
      totalUsage.raw_tokens > 0 ? Math.min(1, reworkWastedTokens / totalUsage.raw_tokens) : 0,
    failed_run_tokens: failedRunTokens,
    root_cause_tag_counts: tagCounts,
  });
}

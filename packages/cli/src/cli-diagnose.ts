import { parseArgs } from "node:util";
import { assertSafeSegment, diagnoseTask } from "@kiln/kernel";
import type { RunDiagnoseEntry, TaskDiagnoseReport, TaskDiagnoseSummary } from "@kiln/protocol";

export interface DiagnoseIo {
  out(line: string): void;
  err(line: string): void;
  getStdout(): string;
  getStderr(): string;
}

export interface DiagnoseRuntimeOptions {
  kilnHome?: string;
  homeDir?: string;
}

export interface DiagnoseResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  data?: unknown;
}

export interface CliDiagnoseDeps {
  usageError(message: string, helpText?: string): Error;
  applyCliKilnHomeOverride(
    options: DiagnoseRuntimeOptions,
    kilnHomeFlag: string | undefined,
    helpText?: string,
  ): DiagnoseRuntimeOptions;
  resolveCliKilnHome(options: DiagnoseRuntimeOptions): string;
}

export const DIAGNOSE_COMMAND_HELP =
  "Usage: kiln diagnose <task-id> [--json] [--no-children] [--kiln-home <dir>] [--home <dir>] [-h|--help]";

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const totalSec = ms / 1_000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) return `${mins}m${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h${remMins}m`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatSummaryBlock(label: string, s: TaskDiagnoseSummary): string[] {
  const hotReworkText =
    s.hot_rework_hit_rate === null
      ? "N/A (0 rework runs)"
      : `${formatPct(s.hot_rework_hit_rate)} (${s.hot_rework_hits}/${s.total_rework_implement_runs})`;
  const survivalText =
    s.net_code_survival_rate.rate === null
      ? `N/A (${s.net_code_survival_rate.method})`
      : `${formatPct(s.net_code_survival_rate.rate)} (${s.net_code_survival_rate.numerator}/${s.net_code_survival_rate.denominator}, ${s.net_code_survival_rate.method})`;
  const peakPct = s.peak_context_percent !== null ? ` (${s.peak_context_percent.toFixed(1)}%)` : "";

  return [
    `${label}:`,
    `  Runs: ${s.run_count} | Turns: ${s.turns} | Active Wall: ${formatDuration(s.active_wall_ms)} (LLM: ${formatDuration(s.llm_wait_ms)} [${formatPct(s.llm_wait_ratio)}], Tool: ${formatDuration(s.tool_exec_ms)} [${formatPct(s.tool_exec_ratio)}]) | Task Span: ${formatDuration(s.task_span_ms)}`,
    `  Tools: ${s.total_tool_calls} (${s.tools_per_turn.toFixed(2)}/turn) | Bash: ${s.bash_calls} (${formatPct(s.bash_ratio)}) | Bash cat-dumps: ${s.bash_cat_dump_calls}`,
    `  Compactions: ${s.compaction_count} | Peak Context: ${formatTokens(s.peak_context_tokens)}${peakPct}`,
    `  Tokens (Total): raw=${formatTokens(s.total_usage.raw_tokens)} (${s.total_usage.raw_tokens}) | effective=${formatTokens(s.total_usage.effective_tokens)} | in=${formatTokens(s.total_usage.input_tokens)} (cached=${formatTokens(s.total_usage.cached_input_tokens)}, uncached=${formatTokens(s.total_usage.uncached_input_tokens)}) | cache_write=${formatTokens(s.total_usage.cache_write_tokens)} | out=${formatTokens(s.total_usage.output_tokens)} | cost=$${s.total_usage.cost_usd.toFixed(4)}`,
    `    Runs: raw=${formatTokens(s.runs_usage.raw_tokens)} ($${s.runs_usage.cost_usd.toFixed(4)}) | Chat Overhead: raw=${formatTokens(s.chat_overhead_usage.raw_tokens)} ($${s.chat_overhead_usage.cost_usd.toFixed(4)})`,
    `  Hot Rework Hit Rate: ${hotReworkText} | Net Code Survival: ${survivalText}`,
    `  Rework Wasted: ${formatTokens(s.rework_wasted_tokens)} raw (${formatPct(s.rework_wasted_ratio)}, $${s.rework_wasted_cost_usd.toFixed(4)}) | Failed Run Tokens: ${formatTokens(s.failed_run_tokens)}`,
    `  Root-Cause Tags: 回执格式错=${s.root_cause_tag_counts["回执格式错"]}, 门禁失忆=${s.root_cause_tag_counts["门禁失忆"]}, 探针未明=${s.root_cause_tag_counts["探针未明"]}, 超时挂死=${s.root_cause_tag_counts["超时挂死"]}`,
  ];
}

function formatRunLine(r: RunDiagnoseEntry): string {
  const reuseTag = r.session_reused
    ? (r.handoff_warm_mode ?? r.session_resume_mode ?? "warm")
    : "cold";
  const isolationTag =
    r.isolation_mode !== null && r.isolation_mode !== undefined
      ? ` | isolation=${r.isolation_mode}${r.isolation_status ? `(${r.isolation_status})` : ""}`
      : "";
  const turn1Tag =
    r.first_turn_input_tokens !== null && r.first_turn_input_tokens !== undefined
      ? ` turn1_in=${formatTokens(r.first_turn_input_tokens)}`
      : "";
  const tags = r.root_cause_tags.length > 0 ? ` [${r.root_cause_tags.join(",")}]` : "";
  const waste = r.failed ? " FAILED" : r.wasted ? " WASTED" : "";
  const peakPct = r.peak_context_percent !== null ? `/${r.peak_context_percent.toFixed(0)}%` : "";
  return `  - ${r.run_dir} | ${r.stage}#${r.round} | ${r.model} | ${r.status} | ${reuseTag}${isolationTag} | wall=${formatDuration(r.wall_ms)} (llm=${formatPct(r.llm_wait_ratio)}) | turns=${r.turns} tools/t=${r.tools_per_turn.toFixed(1)} bash=${formatPct(r.bash_ratio)} | comp=${r.compaction_count}(${r.compaction_source}) peak=${formatTokens(r.peak_context_tokens)}${peakPct}${turn1Tag} | raw=${formatTokens(r.raw_tokens)} eff=${formatTokens(r.effective_tokens)} $${r.cost_usd.toFixed(4)}${waste}${tags}`;
}

export function formatDiagnoseReport(report: TaskDiagnoseReport): string {
  const lines: string[] = [
    `Kiln Diagnose: ${report.task_id} — ${report.title}`,
    `Space: ${report.space} | Track: ${report.track} | Status: ${report.status} | Contract: v${report.contract_version}${report.parent_id ? ` | Parent: ${report.parent_id}` : ""}`,
    "",
  ];

  if (report.children.length > 0) {
    lines.push(...formatSummaryBlock("Tree Summary (Parent + Children)", report.tree_summary), "");
    lines.push(...formatSummaryBlock("Parent Task Summary", report.summary));
  } else {
    lines.push(...formatSummaryBlock("Task Summary", report.summary));
  }

  if (report.runs.length > 0) {
    lines.push("", `Runs (${report.runs.length}):`);
    for (const r of report.runs) {
      lines.push(formatRunLine(r));
    }
  } else {
    lines.push("", "Runs: none");
  }

  if (report.children.length > 0) {
    lines.push("", `Child Subtasks (${report.children.length}):`);
    for (const child of report.children) {
      lines.push(
        `- ${child.task_id} [${child.status}] (${child.runs.length} runs, wall=${formatDuration(child.summary.active_wall_ms)}, raw=${formatTokens(child.summary.total_usage.raw_tokens)}, cost=$${child.summary.total_usage.cost_usd.toFixed(4)}) — ${child.title}`,
      );
    }
  }

  if (report.warnings.length > 0) {
    lines.push("", `Warnings (${report.warnings.length}):`);
    for (const w of report.warnings) {
      lines.push(`  ! ${w}`);
    }
  }

  return lines.join("\n");
}

export async function handleDiagnose(
  args: readonly string[],
  options: DiagnoseRuntimeOptions,
  io: DiagnoseIo,
  deps: CliDiagnoseDeps,
): Promise<DiagnoseResult> {
  const parsed = parseArgs({
    args: [...args],
    options: {
      json: { type: "boolean", default: false },
      "no-children": { type: "boolean", default: false },
      "kiln-home": { type: "string" },
      home: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  if (parsed.values.help) {
    io.out(DIAGNOSE_COMMAND_HELP);
    return { exitCode: 0, stdout: io.getStdout(), stderr: io.getStderr() };
  }

  if (parsed.positionals.length !== 1) {
    throw deps.usageError(
      "diagnose requires exactly one <task-id> argument",
      DIAGNOSE_COMMAND_HELP,
    );
  }

  let taskId: string;
  try {
    taskId = assertSafeSegment(parsed.positionals[0]!, "taskId");
  } catch (err) {
    throw deps.usageError(err instanceof Error ? err.message : String(err), DIAGNOSE_COMMAND_HELP);
  }

  let effectiveOptions: DiagnoseRuntimeOptions = { ...options };
  if (parsed.values.home !== undefined) {
    if (parsed.values.home.trim().length === 0) {
      throw deps.usageError("--home cannot be empty", DIAGNOSE_COMMAND_HELP);
    }
    effectiveOptions = { ...effectiveOptions, homeDir: parsed.values.home };
  }

  effectiveOptions = deps.applyCliKilnHomeOverride(
    effectiveOptions,
    parsed.values["kiln-home"],
    DIAGNOSE_COMMAND_HELP,
  );
  const kilnHome = deps.resolveCliKilnHome(effectiveOptions);

  let report: TaskDiagnoseReport;
  try {
    report = diagnoseTask({
      kilnHome,
      taskId,
      includeChildren: !parsed.values["no-children"],
    });
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return { exitCode: 1, stdout: io.getStdout(), stderr: io.getStderr() };
  }

  if (parsed.values.json) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    io.out(formatDiagnoseReport(report));
  }

  return {
    exitCode: 0,
    stdout: io.getStdout(),
    stderr: io.getStderr(),
    data: report,
  };
}

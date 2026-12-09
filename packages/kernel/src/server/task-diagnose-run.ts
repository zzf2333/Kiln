import {
  DIAGNOSE_ROOT_CAUSE_TAGS,
  RECEIPT_KINDS,
  RunDiagnoseEntrySchema,
  isGateReportPassed,
  parseAndValidateReceipt,
  parseFrontmatterMarkdown,
  toOrthogonalUsage,
  type DiagnoseCompactionSource,
  type DiagnoseRootCauseTag,
  type DiagnoseRunStatus,
  type DiagnoseWarmMode,
  type GateReport,
  type ReceiptKind,
  type RoleId,
  type RunDiagnoseEntry,
  type RunEvent,
  type StageId,
} from "@kiln/protocol";
import {
  toUsageTurnRow,
  type DiagnosedRunDiskData,
  type TaskDiagnoseDiskBundle,
  type UsageTurnRow,
} from "../store/index.js";
import { computeUsageSnapshot } from "./pending-decisions.js";

const BASH_TOOL_NAME_RE =
  /^(?:bash|sh|zsh|shell|exec|exec_command|run_command|run_shell|terminal|command)$/i;
const BASH_CAT_DUMP_RE = /(?:^|[;&|\s])(?:cat|head|tail|nl|sed)\s+/;
const HEREDOC_OR_REDIRECT_RE = /<<|(?<![0-9&])>(?!&)/;
const COMPACTION_WINDOW_MARGIN_MS = 5_000;
const USAGE_DROP_PREV_MIN_TOKENS = 80_000;
const USAGE_DROP_DELTA_MIN_TOKENS = 30_000;
const USAGE_DROP_MAX_RATIO = 0.65;
const PROBE_CHECK_NAME_RE = /probe[-_]?check|wb_probe_check/i;
const TIMEOUT_DETAIL_RE =
  /run_stalled|timed?\s*out|abort_hard_timeout|abort_dead|run_turns_exceeded/i;
const ACCEPT_TIMEOUT_DETAIL_RE = /timed?\s*out/i;
const BOARD_SCHEMA_FAIL_RE = /schema_invalid|回执无效/;

export function parseTimestampMs(raw: string | undefined): number {
  return raw ? Date.parse(raw) : NaN;
}

function inferStageFromDirName(runDirName: string): StageId {
  const lower = runDirName.toLowerCase();
  const candidates: StageId[] = [
    "intake",
    "plan",
    "implement",
    "research",
    "verify",
    "review",
    "accept",
    "triage",
    "advise",
    "deliver",
  ];
  return candidates.find((s) => lower.includes(s)) ?? "implement";
}

function inferRoleFromStage(stage: StageId): RoleId {
  switch (stage) {
    case "intake":
      return "intake";
    case "plan":
    case "advise":
      return "advisor";
    case "review":
      return "reviewer";
    case "accept":
      return "verifier";
    case "triage":
      return "triage";
    default:
      return "worker";
  }
}

function inferRoundFromDirName(runDirName: string): number {
  const m = /^(\d+)/.exec(runDirName);
  const n = m ? Number(m[1]) : 1;
  return Number.isInteger(n) && n > 0 ? n : 1;
}

function parseHandoffWarmMode(header: string | null): DiagnoseWarmMode | null {
  if (!header) return null;
  if (/回执修复|receipt.?repair/i.test(header)) return "warm_receipt_repair";
  if (/热返工|rework|返工/i.test(header)) return "warm_rework";
  if (/热会话|warm/i.test(header)) return "warm_generic";
  return null;
}

function toReceiptKind(role: RoleId): ReceiptKind | null {
  return (RECEIPT_KINDS as readonly string[]).includes(role) ? (role as ReceiptKind) : null;
}

function computeMergedToolExecMs(
  events: readonly RunEvent[],
  runStartMs: number,
  runEndMs: number,
  wallMs: number,
): number {
  if (!Number.isFinite(runStartMs) || !Number.isFinite(runEndMs) || wallMs <= 0) {
    return 0;
  }
  const boundEndMs = runStartMs + wallMs;
  const openStarts: Array<{ name: string; target: string; startMs: number; closed: boolean }> = [];
  const intervals: Array<[number, number]> = [];

  for (const ev of events) {
    if (ev.kind !== "tool") continue;
    const atMs = parseTimestampMs(ev.at);
    if (!Number.isFinite(atMs)) continue;

    if (ev.phase === "start") {
      openStarts.push({ name: ev.name, target: ev.target ?? "", startMs: atMs, closed: false });
    } else if (ev.phase === "end") {
      const target = ev.target ?? "";
      let idx = openStarts.findIndex((i) => !i.closed && i.name === ev.name && i.target === target);
      if (idx === -1) idx = openStarts.findIndex((i) => !i.closed && i.name === ev.name);
      if (idx !== -1) {
        const entry = openStarts[idx]!;
        entry.closed = true;
        const s = Math.max(runStartMs, Math.min(boundEndMs, entry.startMs));
        const e = Math.max(runStartMs, Math.min(boundEndMs, atMs));
        if (e > s) intervals.push([s, e]);
      }
    }
  }

  for (const item of openStarts) {
    if (!item.closed) {
      const s = Math.max(runStartMs, Math.min(boundEndMs, item.startMs));
      if (boundEndMs > s) intervals.push([s, boundEndMs]);
    }
  }
  if (intervals.length === 0) return 0;

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let mergedSum = 0;
  let curStart = intervals[0]![0];
  let curEnd = intervals[0]![1];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]!;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      mergedSum += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  mergedSum += curEnd - curStart;
  return Math.min(wallMs, Math.max(0, Math.round(mergedSum)));
}

function buildGateFailureSignature(gate: GateReport): string {
  const failedProbes = (gate.probe_results ?? [])
    .filter((p) => p.exit_code !== 0 || p.timed_out)
    .map((p) => p.name)
    .sort();
  return `${gate.accept_exit_code}|${failedProbes.join(",")}|${[...gate.out_of_scope_paths].sort().join(",")}`;
}

export interface InternalRunEvaluation {
  entry: RunDiagnoseEntry;
  rule1Failed: boolean;
}

export function evaluateRun(
  bundle: TaskDiagnoseDiskBundle,
  run: DiagnosedRunDiskData,
  seenFailedImplementGateSigs: Set<string>,
): InternalRunEvaluation {
  const runMeta = run.runMeta;
  const stage: StageId = runMeta?.stage ?? inferStageFromDirName(run.runDirName);
  const role: RoleId = runMeta?.role ?? inferRoleFromStage(stage);
  const round = runMeta?.round ?? inferRoundFromDirName(run.runDirName);
  const contractVersion = runMeta?.contract_version ?? bundle.card.contract_version;
  const runId = runMeta?.run_id ?? run.gate?.run_id ?? run.acceptReport?.run_id ?? run.runDirName;

  const turnMap = new Map<string, Extract<RunEvent, { kind: "usage" }>>();
  let lastExit: Extract<RunEvent, { kind: "exit" }> | null = null;
  let firstEventAtMs = NaN;
  let lastEventAtMs = NaN;
  let nativeCompactionCount = 0;
  let peakContextTokens = 0;
  let peakContextPercent: number | null = null;
  let hasStallWarning = false;
  let hasProbeCheckCall = false;

  for (const ev of run.events) {
    const atMs = parseTimestampMs(ev.at);
    if (Number.isFinite(atMs)) {
      if (!Number.isFinite(firstEventAtMs)) firstEventAtMs = atMs;
      lastEventAtMs = atMs;
    }
    if (ev.kind === "usage") {
      turnMap.set(ev.turnId, ev);
      if (ev.inputTokens > peakContextTokens) peakContextTokens = ev.inputTokens;
    } else if (ev.kind === "context_window") {
      if (ev.usedTokens > peakContextTokens) peakContextTokens = ev.usedTokens;
      const pct =
        ev.percent !== undefined
          ? ev.percent
          : Math.min(100, (ev.usedTokens / ev.contextWindowTokens) * 100);
      if (peakContextPercent === null || pct > peakContextPercent) {
        peakContextPercent = Number(pct.toFixed(2));
      }
    } else if (ev.kind === "compaction") {
      nativeCompactionCount += 1;
    } else if (ev.kind === "stall_warning") {
      hasStallWarning = true;
    } else if (ev.kind === "exit") {
      lastExit = ev;
    } else if (ev.kind === "tool") {
      if (
        PROBE_CHECK_NAME_RE.test(ev.name) ||
        (ev.target !== undefined && PROBE_CHECK_NAME_RE.test(ev.target))
      ) {
        hasProbeCheckCall = true;
      }
    }
  }

  const dedupedTurns = Array.from(turnMap.values());
  const turns = dedupedTurns.length;
  const firstTurnUsage = dedupedTurns[0];
  const firstTurnInputTokens = firstTurnUsage
    ? firstTurnUsage.inputTokens > 0
      ? firstTurnUsage.inputTokens
      : (() => {
          const orth = toOrthogonalUsage(firstTurnUsage);
          return orth.uncachedInputTokens + orth.cacheReadTokens;
        })()
    : null;
  const firstAgent = runMeta?.agent ?? dedupedTurns[0]?.agent ?? "unknown";
  const firstModel = runMeta?.model ?? dedupedTurns[0]?.model ?? "unknown";

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let uncachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  const usageRows: UsageTurnRow[] = [];

  for (const t of dedupedTurns) {
    const orth = toOrthogonalUsage(t);
    const cacheWrite = orth.cacheWriteTokens ?? 0;
    const reasoning = orth.reasoningTokens ?? 0;
    inputTokens += t.inputTokens;
    cachedInputTokens += t.cachedInputTokens;
    uncachedInputTokens += orth.uncachedInputTokens;
    cacheWriteTokens += cacheWrite;
    outputTokens += orth.outputTokens;
    reasoningTokens += reasoning;
    usageRows.push(
      toUsageTurnRow(
        {
          runId,
          taskId: bundle.taskId,
          stage,
          rosterRole: runMeta?.roster_role ?? null,
          sessionReused: Boolean(runMeta?.session_reused),
        },
        t,
      ),
    );
  }

  const rawTokens = inputTokens + cacheWriteTokens + outputTokens;
  const effectiveTokens = uncachedInputTokens + cacheWriteTokens + outputTokens;
  const costUsd = Number(computeUsageSnapshot(usageRows, bundle.pricing).costUsd.toFixed(8));

  const metaStartMs = parseTimestampMs(runMeta?.started_at);
  const runStartMs = Number.isFinite(metaStartMs) ? metaStartMs : firstEventAtMs;
  const exitAtMs = lastExit ? parseTimestampMs(lastExit.at) : NaN;
  const gateCheckedMs = parseTimestampMs(run.gate?.checked_at);
  const acceptCheckedMs = parseTimestampMs(run.acceptReport?.checked_at);
  const runEndMs = Number.isFinite(exitAtMs)
    ? exitAtMs
    : Number.isFinite(gateCheckedMs)
      ? gateCheckedMs
      : Number.isFinite(acceptCheckedMs)
        ? acceptCheckedMs
        : Number.isFinite(lastEventAtMs)
          ? lastEventAtMs
          : runStartMs;

  const wallMs =
    Number.isFinite(runStartMs) && Number.isFinite(runEndMs)
      ? Math.max(0, Math.round(runEndMs - runStartMs))
      : 0;
  const toolExecMs = computeMergedToolExecMs(run.events, runStartMs, runEndMs, wallMs);
  const llmWaitMs = Math.max(0, wallMs - toolExecMs);

  const nonEndToolEvents = run.events.filter(
    (ev): ev is Extract<RunEvent, { kind: "tool" }> => ev.kind === "tool" && ev.phase !== "end",
  );
  const countedTools =
    nonEndToolEvents.length > 0
      ? nonEndToolEvents
      : run.events.filter(
          (ev): ev is Extract<RunEvent, { kind: "tool" }> =>
            ev.kind === "tool" && ev.phase === "end",
        );

  const totalToolCalls = countedTools.length;
  let bashCalls = 0;
  let bashCatDumpCalls = 0;
  for (const ev of countedTools) {
    if (BASH_TOOL_NAME_RE.test(ev.name.trim())) {
      bashCalls += 1;
      if (
        ev.target !== undefined &&
        BASH_CAT_DUMP_RE.test(ev.target) &&
        !HEREDOC_OR_REDIRECT_RE.test(ev.target)
      ) {
        bashCatDumpCalls += 1;
      }
    }
  }

  let compactionCount = 0;
  let compactionSource: DiagnoseCompactionSource = "none";
  if (nativeCompactionCount > 0) {
    compactionCount = nativeCompactionCount;
    compactionSource = "run_events";
  } else if (run.providerSessionCompactions !== null) {
    if (Number.isFinite(runStartMs) && Number.isFinite(runEndMs)) {
      const minTs = runStartMs - COMPACTION_WINDOW_MARGIN_MS;
      const maxTs = runEndMs + COMPACTION_WINDOW_MARGIN_MS;
      compactionCount = run.providerSessionCompactions.filter(
        (c) => c.timestampMs >= minTs && c.timestampMs <= maxTs,
      ).length;
    }
    compactionSource = compactionCount > 0 ? "provider_session" : "none";
  } else {
    let heuristicCount = 0;
    for (let i = 1; i < dedupedTurns.length; i += 1) {
      const prev = dedupedTurns[i - 1]!;
      const curr = dedupedTurns[i]!;
      if (
        prev.inputTokens >= USAGE_DROP_PREV_MIN_TOKENS &&
        prev.inputTokens - curr.inputTokens >= USAGE_DROP_DELTA_MIN_TOKENS &&
        curr.inputTokens <= prev.inputTokens * USAGE_DROP_MAX_RATIO
      ) {
        heuristicCount += 1;
      }
    }
    compactionCount = heuristicCount;
    compactionSource = heuristicCount > 0 ? "usage_drop_heuristic" : "none";
  }

  const receiptKind = toReceiptKind(role);
  const receiptValidation =
    run.receiptRaw !== null && receiptKind !== null
      ? parseAndValidateReceipt(receiptKind, run.receiptRaw)
      : null;

  let receiptFrontmatter: Record<string, unknown> | null = null;
  if (receiptValidation?.ok) {
    receiptFrontmatter = receiptValidation.frontmatter as unknown as Record<string, unknown>;
  } else if (run.receiptRaw !== null) {
    try {
      receiptFrontmatter = parseFrontmatterMarkdown(run.receiptRaw).frontmatter;
    } catch {
      receiptFrontmatter = null;
    }
  }

  let status: DiagnoseRunStatus = "unknown";
  if (run.rateLimited) status = "rate_limited";
  else if (lastExit) status = lastExit.reason;
  else if (run.receiptRaw !== null || run.gate !== null || run.acceptReport !== null)
    status = "completed";
  else if (run.events.length > 0 || runMeta !== null) status = "running";

  const exitNotCompleted =
    lastExit !== null ? lastExit.reason !== "completed" : !receiptValidation?.ok;
  const gateFailed = run.gate !== null && !isGateReportPassed(run.gate);
  const acceptFailed =
    run.acceptReport !== null && (run.acceptReport.verdict !== "pass" || !run.acceptReport.gate_ok);
  const reviewRejected = stage === "review" && receiptFrontmatter?.verdict === "changes_requested";
  const rule1Failed = exitNotCompleted || gateFailed || acceptFailed || reviewRejected;

  const tagSet = new Set<DiagnoseRootCauseTag>();

  const boardHasSchemaFail = bundle.boardEntries.some(
    (b) => b.run_id === runId && b.status === "fail" && BOARD_SCHEMA_FAIL_RE.test(b.summary),
  );
  const acceptSchemaReject =
    run.acceptReport?.rejection_reasons.some(
      (r) =>
        r === "schema_invalid" ||
        r === "missing_visual_evidence" ||
        r === "missing_evidence_artifacts",
    ) ?? false;
  if (
    run.gate?.schema_ok === false ||
    (receiptValidation !== null && !receiptValidation.ok) ||
    acceptSchemaReject ||
    boardHasSchemaFail
  ) {
    tagSet.add("回执格式错");
  }

  const gateSemanticFail =
    run.gate !== null &&
    run.gate.schema_ok === true &&
    (!run.gate.scope_ok ||
      run.gate.frozen_files_changed.length > 0 ||
      run.gate.accept_exit_code !== 0 ||
      run.gate.probes_ok === false ||
      run.gate.invariants_ok === false);
  const workerFalseAcceptPass =
    role === "worker" &&
    receiptFrontmatter?.accept_result === "pass" &&
    run.gate !== null &&
    !isGateReportPassed(run.gate);
  const verifierFalseGatePass =
    role === "verifier" &&
    receiptFrontmatter?.verdict === "pass" &&
    run.acceptReport !== null &&
    run.acceptReport.gate_ok === false;
  let repeatedImplementGateFail = false;
  if (stage === "implement" && run.gate !== null && !isGateReportPassed(run.gate)) {
    const sig = buildGateFailureSignature(run.gate);
    if (seenFailedImplementGateSigs.has(sig)) repeatedImplementGateFail = true;
    else seenFailedImplementGateSigs.add(sig);
  }
  if (
    gateSemanticFail ||
    workerFalseAcceptPass ||
    verifierFalseGatePass ||
    repeatedImplementGateFail
  ) {
    tagSet.add("门禁失忆");
  }

  const acceptMissingProbeEvidence = (() => {
    if (stage !== "accept" || !run.acceptReport) return false;
    if (run.acceptReport.verdict !== "fail" && run.acceptReport.verdict !== "blocked") return false;
    if (run.acceptReport.command_error !== undefined) return true;
    const probeFiles = receiptFrontmatter?.probe_files;
    return !Array.isArray(probeFiles) || probeFiles.length === 0;
  })();
  const gateBlindProbeOutput =
    run.gate?.probe_results?.some(
      (p) => (p.exit_code !== 0 || p.timed_out) && (p.output ?? "").trim().length < 16,
    ) ?? false;
  const probesActive = bundle.hasActiveFrozenProbes || (run.gate?.probe_results?.length ?? 0) > 0;
  const implementSkippedProbeCheck =
    stage === "implement" && run.gate?.probes_ok === false && probesActive && !hasProbeCheckCall;
  if (acceptMissingProbeEvidence || gateBlindProbeOutput || implementSkippedProbeCheck) {
    tagSet.add("探针未明");
  }

  const exitTimedOut =
    lastExit?.reason === "failed" && TIMEOUT_DETAIL_RE.test(lastExit.detail ?? "");
  const gateTimedOut =
    run.gate?.accept_exit_code === 124 ||
    (run.gate?.probe_results?.some((p) => p.timed_out) ?? false);
  const acceptCmdTimedOut =
    run.acceptReport?.command_error !== undefined &&
    (run.acceptReport.command_error.exit_code === 124 ||
      ACCEPT_TIMEOUT_DETAIL_RE.test(run.acceptReport.command_error.detail));
  if (hasStallWarning || exitTimedOut || gateTimedOut || acceptCmdTimedOut) {
    tagSet.add("超时挂死");
  }

  const entry = RunDiagnoseEntrySchema.parse({
    run_dir: run.runDirName,
    run_id: runId,
    task_id: bundle.taskId,
    stage,
    round,
    role,
    roster_role: runMeta?.roster_role ?? null,
    agent: firstAgent,
    model: firstModel,
    contract_version: contractVersion,
    status,
    session_reused: Boolean(runMeta?.session_reused),
    session_resume_mode: runMeta?.session_resume_mode ?? null,
    handoff_warm_mode: parseHandoffWarmMode(run.handoffHeader),
    isolation_mode: runMeta?.isolation_mode ?? null,
    isolation_status: runMeta?.isolation_status ?? null,
    first_turn_input_tokens: firstTurnInputTokens,
    wall_ms: wallMs,
    llm_wait_ms: llmWaitMs,
    tool_exec_ms: toolExecMs,
    llm_wait_ratio: wallMs > 0 ? llmWaitMs / wallMs : 0,
    tool_exec_ratio: wallMs > 0 ? toolExecMs / wallMs : 0,
    turns,
    total_tool_calls: totalToolCalls,
    tools_per_turn: turns > 0 ? totalToolCalls / turns : 0,
    bash_calls: bashCalls,
    bash_ratio: totalToolCalls > 0 ? bashCalls / totalToolCalls : 0,
    bash_cat_dump_calls: bashCatDumpCalls,
    compaction_count: compactionCount,
    compaction_source: compactionSource,
    peak_context_tokens: peakContextTokens,
    peak_context_percent: peakContextPercent,
    raw_tokens: rawTokens,
    effective_tokens: effectiveTokens,
    input_tokens: inputTokens,
    cached_input_tokens: cachedInputTokens,
    uncached_input_tokens: uncachedInputTokens,
    cache_write_tokens: cacheWriteTokens,
    output_tokens: outputTokens,
    reasoning_tokens: reasoningTokens,
    cost_usd: costUsd,
    wasted: rule1Failed,
    failed: rule1Failed,
    root_cause_tags: DIAGNOSE_ROOT_CAUSE_TAGS.filter((t) => tagSet.has(t)),
  });

  return { entry, rule1Failed };
}

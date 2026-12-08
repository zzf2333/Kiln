import {
  AcceptVerificationReportSchema,
  parseAndValidateReceipt,
  parseFrontmatterMarkdown,
  type AcceptVerificationReport,
  type GateReport,
  type RunMeta,
} from "@kiln/protocol";
import { readYamlOptional, type KilnStore } from "../store/index.js";
import { readOptionalText } from "./pending-decisions.js";
import type { SubtaskExecutionWave, SubtaskSerialOverlap } from "./subtask-slicing-policy.js";
import {
  appendTaskBoardEntry,
  readTaskBoardEntries,
  taskBoardPath,
  type TaskBoardEntry,
  type TaskBoardEntryInput,
} from "./task-board.js";

export function compactBoardText(raw: string, maxChars = 180): string {
  const norm = raw.replace(/\s+/g, " ").trim();
  if (norm.length <= maxChars) return norm;
  return `${norm.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function appendTaskBoardEntryBestEffort(
  store: KilnStore,
  taskId: string,
  entry: TaskBoardEntryInput,
): TaskBoardEntry | null {
  try {
    return appendTaskBoardEntry(store.paths.taskDir(taskId), entry);
  } catch {
    return null;
  }
}

export function readRecentTaskBoardEntriesSafe(
  store: KilnStore,
  taskId: string,
  limit = 12,
): TaskBoardEntry[] {
  try {
    return readTaskBoardEntries(store.paths.taskDir(taskId), { limit });
  } catch {
    return [];
  }
}

export function getTaskBoardDiskPath(store: KilnStore, taskId: string): string {
  return taskBoardPath(store.paths.taskDir(taskId));
}

export function recordWorkerGateBoardEntries(input: {
  store: KilnStore;
  taskId: string;
  stage: "implement" | "verify";
  runMeta: RunMeta;
  parsedReceipt: ReturnType<typeof parseAndValidateReceipt<"worker">>;
  gateReport: GateReport;
  gatePassed: boolean;
}): void {
  const { store, taskId, stage, runMeta, parsedReceipt, gateReport, gatePassed } = input;
  if (stage === "implement" && parsedReceipt.ok) {
    const changed = parsedReceipt.frontmatter.changed_paths.filter((p) => p.trim().length > 0);
    appendTaskBoardEntryBestEffort(store, taskId, {
      stage: "implement",
      role: "worker",
      run_id: runMeta.run_id,
      kind: "implement",
      status: gatePassed ? "ok" : "fail",
      summary: `round ${runMeta.round} 提交回执 (outcome=${parsedReceipt.frontmatter.outcome}, accept_result=${parsedReceipt.frontmatter.accept_result}, files=${changed.length})`,
      ...(changed.length > 0 ? { refs: changed.slice(0, 8) } : {}),
    });
  }

  const failedProbes = (gateReport.probe_results ?? []).filter(
    (p) => p.exit_code !== 0 || p.timed_out,
  );
  const refs = Array.from(
    new Set([
      ...gateReport.out_of_scope_paths.slice(0, 6),
      ...gateReport.frozen_files_changed.slice(0, 4),
      ...failedProbes.slice(0, 4).map((p) => p.name),
    ]),
  );
  const details: string[] = [];
  if (gateReport.schema_errors && gateReport.schema_errors.length > 0) {
    details.push(...gateReport.schema_errors.slice(0, 3).map((e) => compactBoardText(e, 160)));
  }
  for (const probe of failedProbes.slice(0, 2)) {
    details.push(
      `probe ${probe.name} exit=${probe.exit_code}${probe.output ? `: ${compactBoardText(probe.output, 120)}` : ""}`,
    );
  }
  if (gateReport.invariant_failures && gateReport.invariant_failures.length > 0) {
    details.push(...gateReport.invariant_failures.slice(0, 2).map((f) => compactBoardText(f, 160)));
  }

  const reasons: string[] = [];
  if (!gateReport.schema_ok) reasons.push("schema_invalid");
  if (!gateReport.scope_ok) reasons.push(`out_of_scope(${gateReport.out_of_scope_paths.length})`);
  if (gateReport.frozen_files_changed.length > 0) {
    reasons.push(`frozen_changed(${gateReport.frozen_files_changed.length})`);
  }
  if (gateReport.accept_exit_code !== 0 && gateReport.accept_exit_code !== -1) {
    reasons.push(`accept_exit=${gateReport.accept_exit_code}`);
  }
  if (gateReport.probes_ok === false) reasons.push(`failed_probes(${failedProbes.length})`);
  if (gateReport.invariants_ok === false) reasons.push("invariants_failed");

  appendTaskBoardEntryBestEffort(store, taskId, {
    stage: "gate",
    role: "kernel",
    run_id: runMeta.run_id,
    kind: "gate",
    status: gatePassed ? "ok" : "fail",
    summary: gatePassed
      ? `${stage} round ${runMeta.round} 门禁通过 (exit=0)`
      : `${stage} round ${runMeta.round} 门禁未通过: ${reasons.join(", ") || "gate_failed"}`,
    ...(refs.length > 0 ? { refs } : {}),
    ...(details.length > 0 ? { details } : {}),
  });
}

export function recordAcceptBoardEntry(input: {
  store: KilnStore;
  taskId: string;
  runMeta: RunMeta;
  acceptReport: AcceptVerificationReport;
  archivedProbes?: readonly string[];
}): void {
  const { store, taskId, runMeta, acceptReport, archivedProbes = [] } = input;
  const passed = acceptReport.verdict === "pass" && acceptReport.gate_ok;
  const failedScenarios = acceptReport.scenarios.filter((s) => s.status === "fail");
  const refs = Array.from(
    new Set([
      ...archivedProbes.slice(0, 4),
      ...acceptReport.evidence_files
        .filter((ev) => ev.valid)
        .slice(0, 4)
        .map((ev) => ev.rel_path),
    ]),
  );
  const details = failedScenarios
    .slice(0, 3)
    .map((s) => `${s.name}${s.note ? `: ${compactBoardText(s.note, 140)}` : ""}`);
  if (details.length === 0 && acceptReport.rejection_reasons.length > 0) {
    details.push(`reasons: ${acceptReport.rejection_reasons.join(", ")}`);
  }

  appendTaskBoardEntryBestEffort(store, taskId, {
    stage: "accept",
    role: "verifier",
    run_id: runMeta.run_id,
    kind: "accept",
    status: passed ? "ok" : "fail",
    summary: passed
      ? `真实验收通过 (round ${runMeta.round}, scenarios=${acceptReport.scenarios.length})`
      : `真实验收未通过 (round ${runMeta.round}, verdict=${acceptReport.verdict}, failed=${failedScenarios.length}${acceptReport.rejection_reasons.length > 0 ? `, ${acceptReport.rejection_reasons.slice(0, 2).join("/")}` : ""})`,
    ...(refs.length > 0 ? { refs } : {}),
    ...(details.length > 0 ? { details } : {}),
  });
}

export function recordReviewBoardEntry(input: {
  store: KilnStore;
  taskId: string;
  runMeta: RunMeta;
  parsedReview: ReturnType<typeof parseAndValidateReceipt<"reviewer">>;
}): void {
  const { store, taskId, runMeta, parsedReview } = input;
  if (!parsedReview.ok) {
    appendTaskBoardEntryBestEffort(store, taskId, {
      stage: "review",
      role: "reviewer",
      run_id: runMeta.run_id,
      kind: "review",
      status: "fail",
      summary: `独立审查回执无效 (round ${runMeta.round}): ${compactBoardText(parsedReview.errors[0] ?? "invalid_receipt", 120)}`,
    });
    return;
  }

  const fm = parsedReview.frontmatter;
  const passed = fm.verdict === "pass";
  const findings = fm.findings ?? [];
  const refs = Array.from(
    new Set(
      findings
        .map((f) => f.location?.trim())
        .filter((loc): loc is string => Boolean(loc))
        .slice(0, 6),
    ),
  );
  const details = findings
    .slice(0, 3)
    .map(
      (f) =>
        `[${f.severity}] ${compactBoardText(f.title, 120)}${f.location ? ` (${f.location})` : ""}`,
    );

  appendTaskBoardEntryBestEffort(store, taskId, {
    stage: "review",
    role: "reviewer",
    run_id: runMeta.run_id,
    kind: "review",
    status: passed ? "ok" : "fail",
    summary: passed
      ? `独立审查放行 (round ${runMeta.round}, P0=${fm.p0}, P1=${fm.p1}, P2=${fm.p2})`
      : `独立审查退回 (round ${runMeta.round}, P0=${fm.p0}, P1=${fm.p1}, P2=${fm.p2})`,
    ...(refs.length > 0 ? { refs } : {}),
    ...(details.length > 0 ? { details } : {}),
  });
}

export function recordParallelVerifyBoardOutcomes(input: {
  store: KilnStore;
  taskId: string;
  acceptDirName: string;
  reviewDirName: string;
  acceptRunMeta: RunMeta;
  reviewRunMeta: RunMeta;
}): void {
  const { store, taskId, acceptDirName, reviewDirName, acceptRunMeta, reviewRunMeta } = input;
  const acceptReport = readYamlOptional(
    store.paths.runAcceptReportYaml(taskId, acceptDirName),
    AcceptVerificationReportSchema,
  );
  if (acceptReport) {
    recordAcceptBoardEntry({ store, taskId, runMeta: acceptRunMeta, acceptReport });
  }
  const rawReview = readOptionalText(store.paths.receiptMd(taskId, reviewDirName));
  if (rawReview) {
    recordReviewBoardEntry({
      store,
      taskId,
      runMeta: reviewRunMeta,
      parsedReview: parseAndValidateReceipt("reviewer", rawReview),
    });
  }
}

export function recordSubtaskWaveBoardEntry(input: {
  store: KilnStore;
  taskId: string;
  runId: string;
  rationale: string;
  waves: readonly SubtaskExecutionWave[];
  tempToRealId: ReadonlyMap<string, string>;
  serialOverlaps: readonly SubtaskSerialOverlap[];
}): string[] {
  const { store, taskId, runId, rationale, waves, tempToRealId, serialOverlaps } = input;
  const waveSummaryLines = waves.map((wave) => {
    const members = wave.tempIds.map((tid) => `${tid}(${tempToRealId.get(tid) ?? tid})`).join(", ");
    return `Wave ${wave.waveIndex} [${wave.mode}]: ${members}`;
  });
  if (serialOverlaps.length > 0) {
    const pairs = serialOverlaps
      .map((ov) => `${ov.upstreamTempId}->${ov.downstreamTempId}`)
      .join(", ");
    waveSummaryLines.push(`串行依赖重叠 scope 已放行: ${pairs}`);
  }

  const childIds = Array.from(tempToRealId.values());
  appendTaskBoardEntryBestEffort(store, taskId, {
    stage: "system",
    role: "kernel",
    run_id: runId,
    kind: "decision",
    status: "ok",
    summary: `裂变 ${childIds.length} 张子卡，编排 ${waves.length} 个执行波次（${compactBoardText(rationale, 100)}）`,
    refs: childIds.slice(0, 12),
    details: waveSummaryLines.slice(0, 6),
  });
  return waveSummaryLines;
}

interface ParsedDecisionBlock {
  id: string;
  decider: string;
  decidedAt: string;
  rationale: string;
  selectedLabel: string;
  chosenApproach: string;
}

function parseDecisionBlocks(rawDecisions: string): ParsedDecisionBlock[] {
  const trimmed = rawDecisions.trim();
  if (!trimmed) return [];
  const lines = trimmed.split(/\r?\n/);
  const starts: number[] = [];
  let i = 0;
  while (i < lines.length) {
    const isStart = lines[i] === "---" && (i === 0 || lines[i - 1]?.trim() === "");
    if (isStart) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j] === "---") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        const fmLines = lines.slice(i + 1, closeIdx);
        if (fmLines.some((l) => /^(?:decider|decided_at|schema_version):/.test(l))) {
          starts.push(i);
          i = closeIdx + 1;
          continue;
        }
      }
    }
    i += 1;
  }

  const blocks: ParsedDecisionBlock[] = [];
  for (let idx = 0; idx < starts.length; idx += 1) {
    const start = starts[idx]!;
    const end = idx + 1 < starts.length ? starts[idx + 1]! : lines.length;
    const rawBlock = lines.slice(start, end).join("\n").trim();
    try {
      const parsed = parseFrontmatterMarkdown(rawBlock);
      const fm = parsed.frontmatter;
      const id = typeof fm.id === "string" ? fm.id.trim() : "";
      if (!id) continue;
      const decider = typeof fm.decider === "string" ? fm.decider.trim() : "human";
      const decidedAt = typeof fm.decided_at === "string" ? fm.decided_at.trim() : "";
      const fmRationale = typeof fm.rationale === "string" ? fm.rationale.trim() : "";
      const bodyLines = parsed.body.split(/\r?\n/).map((l) => l.trim());
      const bodyRationale =
        bodyLines
          .find((l) => l.startsWith("- 说明:"))
          ?.slice("- 说明:".length)
          .trim() ?? "";
      const selectedRaw =
        bodyLines
          .find((l) => l.startsWith("- 选中项:"))
          ?.slice("- 选中项:".length)
          .trim() ?? "";
      const selectedLabel = selectedRaw.replace(/^`[^`]+`\s*[—-]\s*/, "").trim();
      const chosenApproach =
        bodyLines
          .find((l) => l.startsWith("- 选定方案:"))
          ?.slice("- 选定方案:".length)
          .trim() ?? "";
      blocks.push({
        id,
        decider,
        decidedAt,
        rationale: fmRationale || bodyRationale,
        selectedLabel,
        chosenApproach,
      });
    } catch {
      // Ignore malformed historical block; never block warm dispatch.
    }
  }
  return blocks;
}

/**
 * Extracts concise human/advisor `/decide(action="resume")` rationale lines recorded after
 * the latest `running(implement)` event so warm `backend.send()` resumes never drop user guidance.
 */
export function extractLatestImplementDecidedNotes(store: KilnStore, taskId: string): string[] {
  const stateEvents = store.readStateEvents(taskId);
  let lastImplRunIdx = -1;
  for (let idx = stateEvents.length - 1; idx >= 0; idx -= 1) {
    const ev = stateEvents[idx]!;
    if (ev.type === "running" && ev.stage === "implement") {
      lastImplRunIdx = idx;
      break;
    }
  }
  const lastImplRunAt = lastImplRunIdx >= 0 ? stateEvents[lastImplRunIdx]!.at : "";
  const resumedDecisions = stateEvents
    .slice(lastImplRunIdx + 1)
    .filter(
      (ev): ev is Extract<(typeof stateEvents)[number], { type: "decided" }> =>
        ev.type === "decided" && ev.action === "resume",
    );

  const rawDecisions = readOptionalText(store.paths.decisionsMd(taskId)) ?? "";
  const blocks = rawDecisions ? parseDecisionBlocks(rawDecisions) : [];
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const seenIds = new Set<string>();
  const notes: string[] = [];

  for (const ev of resumedDecisions) {
    seenIds.add(ev.decision_id);
    const block = blockById.get(ev.decision_id);
    if (block) {
      const mainText = block.rationale || block.chosenApproach || block.selectedLabel;
      const optSuffix =
        block.selectedLabel && mainText && !mainText.includes(block.selectedLabel)
          ? ` [选中: ${block.selectedLabel}]`
          : "";
      if (mainText) {
        notes.push(`裁决(${block.decider}): ${mainText}${optSuffix}`);
        continue;
      }
    }
    notes.push(
      `裁决(resume): decision=${ev.decision_id}${ev.target_stage ? ` -> ${ev.target_stage}` : ""}`,
    );
  }

  for (const block of blocks) {
    if (seenIds.has(block.id)) continue;
    if (block.decider === "advisor" && lastImplRunAt && block.decidedAt > lastImplRunAt) {
      const mainText = block.chosenApproach || block.rationale;
      if (mainText) {
        notes.push(`顾问裁决: ${mainText}`);
      }
    }
  }

  return notes;
}

import fs from "node:fs";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  RunEventSchema,
  isGateReportPassed,
  parseAndValidateReceipt,
  type AcceptVerificationReport,
  type BackendCapabilities,
  type GateReport,
  type MidFlightSubtaskSpec,
  type ReviewFindingItem,
  type RosterConfig,
  type RunMeta,
  type StageId,
  type TaskCard,
} from "@kiln/protocol";
import { AcceptProbeManifestSchema } from "../gate/index.js";
import {
  resolveRosterStageAssignment,
  type RateLimitKey,
  type ResolvedRoleAssignment,
} from "../scheduler/index.js";
import { readNdjsonValidated, readYamlOptional, type KilnStore } from "../store/index.js";
import {
  DEFAULT_COLD_RESET_CONTEXT_PERCENT,
  decideImplementSessionMode,
  isReceiptSchemaOnlyGateFailure,
  type ImplementSessionDecision,
  type WarmReworkBoardRef,
} from "./hot-rework-policy.js";
import {
  appendTaskBoardEntryBestEffort,
  compactBoardText,
  extractLatestImplementDecidedNotes,
  getTaskBoardDiskPath,
  readRecentTaskBoardEntriesSafe,
  recordAcceptBoardEntry,
  recordParallelVerifyBoardOutcomes,
  recordReviewBoardEntry,
  recordSubtaskWaveBoardEntry,
  recordWorkerGateBoardEntries,
} from "./orchestrator-board-log.js";
import { extractActiveSteerNotes } from "./orchestrator-steer-notes.js";
import { WARM_CONTEXT_PERCENT_LIMIT, type WarmSessionEntry } from "./orchestrator-warm-pool.js";
import { readOptionalText } from "./pending-decisions.js";
import {
  computeSubtaskExecutionWaves,
  validateSubtaskScopePartition,
  type SubtaskExecutionWave,
  type SubtaskScopeConflict,
  type SubtaskSerialOverlap,
} from "./subtask-slicing-policy.js";
import type { TaskBoardEntry } from "./task-board.js";
import { evaluateImplementTierEscalation } from "./worker-efficiency-policy.js";

export {
  appendTaskBoardEntryBestEffort,
  compactBoardText,
  getTaskBoardDiskPath,
  readRecentTaskBoardEntriesSafe,
  recordAcceptBoardEntry,
  recordParallelVerifyBoardOutcomes,
  recordReviewBoardEntry,
  recordWorkerGateBoardEntries,
};

export interface ScannedWindowRun {
  dirName: string;
  meta: RunMeta;
  hasReceipt: boolean;
  rateLimited: boolean;
}

const BASH_TOOL_NAME_RE =
  /^(?:bash|sh|zsh|shell|exec|exec_command|run_command|run_shell|terminal|command)$/i;
const GLOB_CHAR_RE = /[*?[\]{}]/;

export function hasActiveFrozenProbes(
  store: KilnStore,
  taskId: string,
  contractVersion: number,
): boolean {
  try {
    const manifest = readYamlOptional(
      store.paths.acceptProbeManifestYaml(taskId),
      AcceptProbeManifestSchema,
    );
    return Boolean(
      manifest && manifest.contract_version === contractVersion && manifest.entries.length > 0,
    );
  } catch {
    return false;
  }
}

export function buildReworkProbeCheckHint(input: {
  store: KilnStore;
  card: TaskCard;
  stage: StageId;
  round: number;
  mcpEnabled: boolean;
  hasPriorReworkSignal: boolean;
}): string | null {
  const { store, card, stage, round, mcpEnabled, hasPriorReworkSignal } = input;
  if (stage !== "implement") return null;
  if (round < 2 && !hasPriorReworkSignal) return null;
  if (!hasActiveFrozenProbes(store, card.id, card.contract_version)) return null;
  return mcpEnabled
    ? `已存在冻结回归探针：修复后提交回执前可先调用只读快速自检 \`wb_probe_check({ fast: true })\` 验证探针通过（无需访问探针源码，完整门禁仍由内核兜底）。`
    : `已存在冻结回归探针：修复后提交回执前可先运行 \`kiln probe-check --fast ${card.id}\` 快速自检（只读代理且不暴露探针源码，完整门禁仍由内核兜底）。`;
}

export interface LatestImplementReworkContext {
  lastGate: GateReport | null;
  lastAcceptReport: AcceptVerificationReport | null;
  reviewFindings: ReviewFindingItem[];
  hasReworkSignal: boolean;
}

export function collectLatestImplementReworkContext(input: {
  store: KilnStore;
  taskId: string;
  currentWindowRuns: readonly ScannedWindowRun[];
}): LatestImplementReworkContext {
  const { store, taskId, currentWindowRuns } = input;
  let lastGate: GateReport | null = null;
  let gateChecked = false;
  let lastAcceptReport: AcceptVerificationReport | null = null;
  let acceptResolved = false;
  let reviewFindings: ReviewFindingItem[] = [];
  let reviewResolved = false;

  for (let i = currentWindowRuns.length - 1; i >= 0; i -= 1) {
    const r = currentWindowRuns[i]!;
    if (!gateChecked && (r.meta.stage === "implement" || r.meta.stage === "verify")) {
      const gate = readYamlOptional(store.paths.gateYaml(taskId, r.dirName), GateReportSchema);
      if (gate) {
        gateChecked = true;
        if (!isGateReportPassed(gate) || gate.frozen_files_changed.length > 0) {
          lastGate = gate;
        }
      }
    }
    if (!acceptResolved && lastAcceptReport === null && r.meta.stage === "accept") {
      const rep = readYamlOptional(
        store.paths.runAcceptReportYaml(taskId, r.dirName),
        AcceptVerificationReportSchema,
      );
      if (rep) {
        if (rep.verdict === "pass" && rep.gate_ok) {
          acceptResolved = true;
        } else {
          lastAcceptReport = rep;
        }
      }
    }
    if (
      !reviewResolved &&
      reviewFindings.length === 0 &&
      r.meta.stage === "review" &&
      r.hasReceipt
    ) {
      const raw = readOptionalText(store.paths.receiptMd(taskId, r.dirName));
      if (raw) {
        const parsed = parseAndValidateReceipt("reviewer", raw);
        if (parsed.ok) {
          if (parsed.frontmatter.verdict === "changes_requested") {
            reviewFindings = [...(parsed.frontmatter.findings ?? [])];
          }
          reviewResolved = true;
        }
      }
    }
    if (gateChecked && (lastAcceptReport !== null || acceptResolved) && reviewResolved) {
      break;
    }
  }

  return {
    lastGate,
    lastAcceptReport,
    reviewFindings,
    hasReworkSignal: lastGate !== null || lastAcceptReport !== null || reviewFindings.length > 0,
  };
}

export function resolveImplementColdContextThreshold(input: {
  preservedForRework: boolean;
  lastGate: GateReport | null;
}): number {
  if (
    input.preservedForRework ||
    (input.lastGate !== null && isReceiptSchemaOnlyGateFailure(input.lastGate))
  ) {
    return DEFAULT_COLD_RESET_CONTEXT_PERCENT;
  }
  return WARM_CONTEXT_PERCENT_LIMIT;
}

export function decideWarmImplementPrompt(input: {
  store: KilnStore;
  card: TaskCard;
  runId: string;
  round: number;
  mcpEnabled: boolean;
  receiptPath?: string;
  warmEntry: WarmSessionEntry;
  preservedForRework: boolean;
  hasConsecutiveGateFailure: boolean;
  consecutiveAcceptFailures: number;
  reworkContext: LatestImplementReworkContext;
  previousFailureSummary: string | null;
  previousReviewSummary: string | null;
  previousAcceptSummary: string | null;
  deliverConflictNote?: string;
  probeCheckHint?: string | null;
  boardEntries: readonly TaskBoardEntry[];
}): ImplementSessionDecision {
  const {
    store,
    card,
    runId,
    round,
    mcpEnabled,
    receiptPath,
    warmEntry,
    preservedForRework,
    hasConsecutiveGateFailure,
    consecutiveAcceptFailures,
    reworkContext,
    previousFailureSummary,
    previousReviewSummary,
    previousAcceptSummary,
    deliverConflictNote,
    probeCheckHint,
    boardEntries,
  } = input;

  const coldContextThreshold = resolveImplementColdContextThreshold({
    preservedForRework,
    lastGate: reworkContext.lastGate,
  });

  const boardRefs: WarmReworkBoardRef[] = boardEntries.map((entry) => ({
    seq: entry.seq,
    stage: entry.stage,
    status: entry.status,
    summary: entry.summary,
    ...(entry.refs && entry.refs.length > 0 ? { refs: entry.refs } : {}),
  }));

  const decidedNotes = extractLatestImplementDecidedNotes(store, card.id);
  const decisionNotes: string[] = decidedNotes.slice(-3);
  if (probeCheckHint) {
    decisionNotes.push(probeCheckHint);
  }
  if (deliverConflictNote?.trim()) {
    decisionNotes.push(`合并冲突处理: ${deliverConflictNote.trim()}`);
  }
  const steerNotes = extractActiveSteerNotes(store.readStateEvents(card.id), card.contract_version);
  for (const note of steerNotes.slice(-3)) {
    decisionNotes.push(`纠偏指令 (${note.at}): ${note.message}`);
  }

  // Never let receipt-only repair swallow fresh human/advisor /decide(resume) instructions.
  const effectiveLastGate =
    decidedNotes.length > 0 &&
    reworkContext.lastGate !== null &&
    isReceiptSchemaOnlyGateFailure(reworkContext.lastGate)
      ? null
      : reworkContext.lastGate;

  return decideImplementSessionMode({
    round,
    hasWarmSession: true,
    warmSessionSupported: true,
    persistentContinuity: true,
    contextPercent: warmEntry.lastContextPercent,
    coldContextThreshold,
    reuseCount: warmEntry.reuseCount,
    hasConsecutiveGateFailure,
    consecutiveAcceptFailures,
    lastGate: effectiveLastGate,
    delta: {
      taskId: card.id,
      runId,
      contractVersion: card.contract_version,
      round,
      parentRunId: warmEntry.lastRunId,
      mcpEnabled,
      ...(receiptPath !== undefined ? { receiptPath } : {}),
      ...(boardRefs.length > 0 ? { boardRefs } : {}),
      ...(effectiveLastGate !== null ? { lastGate: effectiveLastGate } : {}),
      ...(reworkContext.lastAcceptReport !== null
        ? { lastAcceptReport: reworkContext.lastAcceptReport }
        : {}),
      ...(reworkContext.reviewFindings.length > 0
        ? { reviewFindings: reworkContext.reviewFindings }
        : {}),
      ...(previousFailureSummary ? { gateFailureSummary: previousFailureSummary } : {}),
      ...(previousAcceptSummary ? { acceptFailureSummary: previousAcceptSummary } : {}),
      ...(previousReviewSummary ? { reviewSummary: previousReviewSummary } : {}),
      ...(decisionNotes.length > 0 ? { decisionNotes } : {}),
    },
  });
}

function inspectRunBashTurnTelemetry(
  store: KilnStore,
  taskId: string,
  runDirName: string,
): { turns: number; bashRatio: number } {
  const eventsPath = store.paths.runEventsNdjson(taskId, runDirName);
  if (!fs.existsSync(eventsPath)) {
    return { turns: 0, bashRatio: 0 };
  }
  try {
    const events = readNdjsonValidated(eventsPath, RunEventSchema);
    let usageTurns = 0;
    let totalTools = 0;
    let bashTools = 0;
    for (const ev of events) {
      if (ev.kind === "usage") {
        usageTurns += 1;
      } else if (ev.kind === "tool" && ev.phase !== "end") {
        totalTools += 1;
        if (BASH_TOOL_NAME_RE.test(ev.name.trim())) {
          bashTools += 1;
        }
      }
    }
    return {
      turns: Math.max(totalTools, usageTurns),
      bashRatio: totalTools > 0 ? bashTools / totalTools : 0,
    };
  } catch {
    return { turns: 0, bashRatio: 0 };
  }
}

export function evaluateOrchestratorImplementEscalation(input: {
  store: KilnStore;
  card: TaskCard;
  currentWindowRuns: readonly ScannedWindowRun[];
  assignment: ResolvedRoleAssignment;
  rosterConfig: RosterConfig;
  agentCapabilitiesMap: ReadonlyMap<string, BackendCapabilities>;
  isCoolingDown?: (key: RateLimitKey) => boolean;
}): { escalatedAssignment: ResolvedRoleAssignment; reason: string } | null {
  const {
    store,
    card,
    currentWindowRuns,
    assignment,
    rosterConfig,
    agentCapabilitiesMap,
    isCoolingDown,
  } = input;
  const currentRoleId = assignment.rosterRoleId;
  if (!currentRoleId || assignment.escalatedFrom) {
    return null;
  }
  const currentEntry = rosterConfig.roster[currentRoleId];
  const escalationTarget = currentEntry?.escalation_target?.trim();
  if (!escalationTarget || escalationTarget === currentRoleId) {
    return null;
  }
  const targetEntry = rosterConfig.roster[escalationTarget];
  if (
    !targetEntry ||
    !targetEntry.enabled ||
    targetEntry.mode !== "agent" ||
    (!targetEntry.primary && (targetEntry.fallbacks?.length ?? 0) === 0)
  ) {
    return null;
  }

  let seenCandidateRun = false;
  let candidateFailedGates = 0;
  let failedCrossStageAfterCandidate = 0;
  let latestCandidateDirName: string | null = null;
  const observedChangedPaths = new Set<string>();

  for (const r of currentWindowRuns) {
    if (r.meta.stage === "implement") {
      const effectiveRole = r.meta.roster_role ?? "main_dev";
      if (effectiveRole !== currentRoleId) continue;
      seenCandidateRun = true;
      latestCandidateDirName = r.dirName;
      const gate = readYamlOptional(store.paths.gateYaml(card.id, r.dirName), GateReportSchema);
      if (gate && (!isGateReportPassed(gate) || gate.frozen_files_changed.length > 0)) {
        candidateFailedGates += 1;
      }
      if (r.hasReceipt) {
        const raw = readOptionalText(store.paths.receiptMd(card.id, r.dirName));
        if (raw) {
          const parsed = parseAndValidateReceipt("worker", raw);
          if (parsed.ok) {
            for (const p of parsed.frontmatter.changed_paths) {
              if (p.trim()) observedChangedPaths.add(p.trim());
            }
          }
        }
      }
    } else if (seenCandidateRun && r.meta.stage === "accept") {
      const rep = readYamlOptional(
        store.paths.runAcceptReportYaml(card.id, r.dirName),
        AcceptVerificationReportSchema,
      );
      if (rep && (!rep.gate_ok || rep.verdict !== "pass")) {
        failedCrossStageAfterCandidate += 1;
      }
    } else if (seenCandidateRun && r.meta.stage === "review" && r.hasReceipt) {
      const raw = readOptionalText(store.paths.receiptMd(card.id, r.dirName));
      if (raw) {
        const parsed = parseAndValidateReceipt("reviewer", raw);
        if (parsed.ok && parsed.frontmatter.verdict === "changes_requested") {
          failedCrossStageAfterCandidate += 1;
        }
      }
    }
  }

  const explicitScopeFiles = card.contract.scope.filter(
    (entry) => entry.trim().length > 0 && !GLOB_CHAR_RE.test(entry),
  ).length;
  const estimatedChangedFiles = Math.max(explicitScopeFiles, observedChangedPaths.size);
  const telemetry =
    latestCandidateDirName !== null
      ? inspectRunBashTurnTelemetry(store, card.id, latestCandidateDirName)
      : { turns: 0, bashRatio: 0 };

  const effectiveFailedImplementRounds =
    failedCrossStageAfterCandidate > 0
      ? failedCrossStageAfterCandidate
      : candidateFailedGates >= 2
        ? candidateFailedGates
        : 0;

  const decision = evaluateImplementTierEscalation({
    currentRoleId,
    escalationTarget,
    failedImplementRounds: effectiveFailedImplementRounds,
    ...(telemetry.turns > 0
      ? { lastRunTurns: telemetry.turns, lastRunBashRatio: telemetry.bashRatio }
      : {}),
    ...(estimatedChangedFiles > 0 ? { estimatedChangedFiles } : {}),
  });
  if (!decision.escalate || !decision.targetRoleId) {
    return null;
  }

  const escalatedAssignment = resolveRosterStageAssignment(rosterConfig, "implement", "worker", {
    rosterRoleId: decision.targetRoleId,
    escalateFromRole: currentRoleId,
    agentCapabilitiesMap,
    ...(isCoolingDown !== undefined ? { isCoolingDown } : {}),
  });
  if (!escalatedAssignment) {
    return null;
  }

  return {
    escalatedAssignment,
    reason: decision.reason ?? "tier_escalation",
  };
}

export interface MidFlightPartitionCheck {
  hardErrors: string[];
  scopeSubsetOk: boolean;
  topologicalOrder: string[];
  concurrentScopeConflicts: SubtaskScopeConflict[];
  serialOverlaps: SubtaskSerialOverlap[];
  waves: SubtaskExecutionWave[];
}

export function validateMidFlightSubtaskPartition(
  subtasks: readonly MidFlightSubtaskSpec[],
  parentScope: readonly string[],
): MidFlightPartitionCheck {
  const res = validateSubtaskScopePartition(subtasks, parentScope);
  const hardErrors: string[] = [];
  if (res.topologicalOrder.length === 0) {
    const nonScopeErrors = res.errors.filter((e) => !e.includes("is not a subset of parent scope"));
    hardErrors.push(...(nonScopeErrors.length > 0 ? nonScopeErrors : res.errors));
  }
  for (const conflict of res.concurrentScopeConflicts) {
    hardErrors.push(
      `并发兄弟子卡 "${conflict.tempIdA}" ([${conflict.scopeA.join(", ")}]) 与 "${conflict.tempIdB}" ([${conflict.scopeB.join(", ")}]) 的 contract.scope 重叠且无传递 depends_on_temp_ids 串行顺序`,
    );
  }
  return {
    hardErrors,
    scopeSubsetOk: res.outOfParentScopeTempIds.length === 0,
    topologicalOrder: res.topologicalOrder,
    concurrentScopeConflicts: res.concurrentScopeConflicts,
    serialOverlaps: res.serialOverlaps,
    waves: res.waves,
  };
}

export function computeAndRecordSubtaskWaves(input: {
  store: KilnStore;
  taskId: string;
  runId: string;
  rationale: string;
  subtasks: readonly MidFlightSubtaskSpec[];
  parentScope: readonly string[];
  tempToRealId: ReadonlyMap<string, string>;
}): { waves: SubtaskExecutionWave[]; waveSummaryLines: string[] } {
  const { store, taskId, runId, rationale, subtasks, parentScope, tempToRealId } = input;
  const partition = validateSubtaskScopePartition(subtasks, parentScope);
  const waves =
    partition.waves.length > 0 ? partition.waves : computeSubtaskExecutionWaves(subtasks);
  const waveSummaryLines = recordSubtaskWaveBoardEntry({
    store,
    taskId,
    runId,
    rationale,
    waves,
    tempToRealId,
    serialOverlaps: partition.serialOverlaps,
  });
  return { waves, waveSummaryLines };
}

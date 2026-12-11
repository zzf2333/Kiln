import {
  getWorkflowLoopPolicy,
  isGateReportPassed,
  type GateReport,
  type StageId,
  type TaskCard,
  type Track,
} from "@kiln/protocol";
import {
  checkCircuitBreaker,
  detectStreamingBreakerFailureReason,
  isCardTokenLimitExceeded,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  resolveEffectiveMaxRawTokens,
  resolveEffectiveMaxTotalImplementRounds,
  type CircuitBreakerReason,
  type CircuitBreakerResult,
  type StageCounters,
} from "./circuit-breaker.js";
import {
  canInvokeStuckAdvisor,
  handleExecutionFailure,
  isValidationResult,
  type ExecutionFailureDecision,
  type WorkerReceiptInput,
} from "./escalation-core.js";
import { getTaskPipelineStages, nextTaskStageAfter } from "./transitions.js";

export {
  checkCircuitBreaker,
  detectStreamingBreakerFailureReason,
  isCardTokenLimitExceeded,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  resolveEffectiveMaxRawTokens,
  resolveEffectiveMaxTotalImplementRounds,
  type CircuitBreakerReason,
  type CircuitBreakerResult,
  type StageCounters,
};
export {
  computeGateFailureFingerprint,
  computeReviewerFailureFingerprint,
  computeVerifierFailureFingerprint,
} from "./failure-fingerprints.js";
export {
  evaluateAdvisorAuthorityGuard,
  evaluateAdvisorContractAmendmentGuard,
  type AdvisorAuthorityBlockReason,
  type AdvisorAuthorityGuardResult,
  type AdvisorContractAmendmentGuardResult,
  type EvaluateAdvisorContractAmendmentGuardInput,
} from "./advisor-contract-amendment.js";
export {
  UnauthorizedAdvisorCallError,
  assertCanInvokeAdvisor,
  handleExecutionFailure,
  type ExecutionFailureDecision,
  type ExecutionFailureReason,
  type HandleExecutionFailureInput,
  type ReviewerReceiptInput,
  type WorkerReceiptInput,
} from "./escalation-core.js";
export {
  evaluateReviewerStageOutcome,
  evaluateVerifierFailureOutcome,
  type EvaluateReviewerStageOptions,
  type ReviewerStageDecision,
  type VerifierFailureDecision,
} from "./escalation-review.js";

export type WorkerStageEscalateReason = "frozen_files_changed" | "complexity_escalate";

export type WorkerStageDecision =
  | {
      action: "advance_stage";
      level: "none";
      gatePassed: true;
      ignoredSelfReportedPass: false;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      nextStage: StageId | null;
    }
  | {
      action: "retry_stage";
      level: "L0";
      stage: StageId;
      nextRetryCount: number;
      countAsFailure: true;
      incrementRetry: true;
      gatePassed: false;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      gatePassed: boolean;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "invoke_advisor";
      level: "L2";
      gatePassed: boolean;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      gatePassed: boolean;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
      breaker: CircuitBreakerResult;
    };

export interface EvaluateWorkerStageOptions {
  currentStage?: StageId;
  triageAttempted?: boolean;
  consecutiveSameFailureCount?: number;
  advisorAvailable?: boolean;
}

function mapFailureToWorkerDecision(
  failureDecision: Exclude<ExecutionFailureDecision, { action: "cooldown_requeue" }>,
  meta: {
    gatePassed: boolean;
    ignoredSelfReportedPass: boolean;
    escalateToL2: boolean;
    escalateReason?: WorkerStageEscalateReason;
    effectiveTrack: Track;
  },
): WorkerStageDecision {
  const base = {
    gatePassed: meta.gatePassed,
    ignoredSelfReportedPass: meta.ignoredSelfReportedPass,
    escalateToL2: meta.escalateToL2,
    ...(meta.escalateReason !== undefined ? { escalateReason: meta.escalateReason } : {}),
    effectiveTrack: meta.effectiveTrack,
    reason: failureDecision.reason,
  };
  if (failureDecision.action === "retry_stage") {
    return {
      ...base,
      action: "retry_stage",
      level: "L0",
      stage: failureDecision.stage,
      nextRetryCount: failureDecision.nextRetryCount,
      countAsFailure: true,
      incrementRetry: true,
      gatePassed: false,
    };
  }
  return failureDecision.action === "wait_human"
    ? { ...base, action: "wait_human", level: "L3", breaker: failureDecision.breaker }
    : { ...base, action: "invoke_triage", level: "L2", breaker: failureDecision.breaker };
}

/**
 * Evaluates a `worker` stage outcome strictly against kernel `gateReport` facts.
 * Never trusts self-reported `accept_result: "pass"` and escalates `L1 -> L2` when
 * frozen test files changed or the worker signals `complexity_escalate`.
 */
export function evaluateWorkerStageOutcome(
  card: TaskCard,
  receiptResult: WorkerReceiptInput,
  gateReport: GateReport,
  counters: StageCounters,
  options?: EvaluateWorkerStageOptions,
): WorkerStageDecision {
  getTaskPipelineStages(card, card.track);

  const currentStage = options?.currentStage ?? "implement";
  const frozenChanged = gateReport.frozen_files_changed.length > 0;
  const breaker = checkCircuitBreaker(counters, card.limits);

  if (isValidationResult(receiptResult) && !receiptResult.ok) {
    const escalateToL2 = card.track === "L1" && frozenChanged;
    const escalateReason: WorkerStageEscalateReason | undefined = escalateToL2
      ? "frozen_files_changed"
      : undefined;
    const effectiveTrack: Track = escalateToL2 ? "L2" : card.track;

    const failureDecision = handleExecutionFailure({
      stage: currentStage,
      failure: { kind: "schema_invalid", errors: receiptResult.errors },
      counters,
      limits: card.limits,
      triageAttempted: options?.triageAttempted,
    });
    if (failureDecision.action === "cooldown_requeue") {
      throw new Error("Unexpected cooldown_requeue for schema_invalid receipt");
    }
    return mapFailureToWorkerDecision(failureDecision, {
      gatePassed: false,
      ignoredSelfReportedPass: false,
      escalateToL2,
      escalateReason,
      effectiveTrack,
    });
  }

  const receipt = isValidationResult(receiptResult) ? receiptResult.frontmatter : receiptResult;

  const escalateToL2 = card.track === "L1" && (frozenChanged || receipt.complexity_escalate);
  const escalateReason: WorkerStageEscalateReason | undefined =
    card.track === "L1"
      ? frozenChanged
        ? "frozen_files_changed"
        : receipt.complexity_escalate
          ? "complexity_escalate"
          : undefined
      : undefined;
  const effectiveTrack: Track = escalateToL2 ? "L2" : card.track;

  const artifactsOk = gateReport.artifacts_ok !== false;
  const probesOk = gateReport.probes_ok !== false;
  const invariantsOk = gateReport.invariants_ok !== false;
  const gatePassed = isGateReportPassed(gateReport);

  if (receipt.outcome === "need_decision") {
    const escalateMeta = escalateReason !== undefined ? { escalateReason } : {};
    if (isCardTokenLimitExceeded(counters, card.limits) || options?.triageAttempted) {
      return {
        action: "wait_human",
        level: "L3",
        gatePassed,
        ignoredSelfReportedPass: false,
        escalateToL2,
        ...escalateMeta,
        effectiveTrack,
        reason: "worker_need_decision",
        breaker,
      };
    }
    return {
      action: "invoke_triage",
      level: "L2",
      gatePassed,
      ignoredSelfReportedPass: false,
      escalateToL2,
      ...escalateMeta,
      effectiveTrack,
      reason: "worker_need_decision",
      breaker,
    };
  }

  if (!gatePassed) {
    const ignoredSelfReportedPass = receipt.accept_result === "pass";
    const gateFailureReason = !gateReport.schema_ok
      ? "gate_schema_failed"
      : !gateReport.scope_ok
        ? `gate_scope_violation: ${gateReport.out_of_scope_paths.join(", ") || "out of scope"}`
        : !artifactsOk
          ? "gate_artifacts_failed"
          : !invariantsOk
            ? `gate_invariants_failed (${(gateReport.invariant_failures ?? []).slice(0, 2).join("; ") || "failed"})`
            : !probesOk
              ? `gate_frozen_probes_failed (${
                  (gateReport.probe_results ?? [])
                    .filter((p) => p.exit_code !== 0 || p.timed_out)
                    .map((p) => `${p.name}:exit=${p.exit_code}`)
                    .join(", ") || "probe_failed"
                })`
              : `gate_accept_cmd_failed (exit=${gateReport.accept_exit_code})`;

    if (isRawTokenLimitExceeded(counters, card.limits)) {
      return {
        action: "wait_human",
        level: "L3",
        gatePassed: false,
        ignoredSelfReportedPass,
        escalateToL2,
        ...(escalateReason !== undefined ? { escalateReason } : {}),
        effectiveTrack,
        reason: "max_raw_tokens_exceeded",
        breaker,
      };
    }
    if (currentStage === "implement" && isLifetimeImplementLimitExceeded(counters, card.limits)) {
      return {
        action: "wait_human",
        level: "L3",
        gatePassed: false,
        ignoredSelfReportedPass,
        escalateToL2,
        ...(escalateReason !== undefined ? { escalateReason } : {}),
        effectiveTrack,
        reason: "max_total_implement_rounds_exceeded",
        breaker,
      };
    }

    const loopPolicy = getWorkflowLoopPolicy(card);
    if (
      loopPolicy !== null &&
      (options?.consecutiveSameFailureCount ?? 0) >= loopPolicy.stuckThreshold &&
      !isCardTokenLimitExceeded(counters, card.limits)
    ) {
      const escalateMeta = escalateReason !== undefined ? { escalateReason } : {};
      const stuckReason = `stuck_same_failure (${gateFailureReason})`;
      const baseStuck = {
        gatePassed: false,
        ignoredSelfReportedPass,
        escalateToL2,
        ...escalateMeta,
        effectiveTrack,
        reason: stuckReason,
        breaker,
      } as const;
      if (canInvokeStuckAdvisor(card, counters, loopPolicy, options)) {
        return { action: "invoke_advisor", level: "L2", ...baseStuck };
      }
      if (!options?.triageAttempted) {
        return { action: "invoke_triage", level: "L2", ...baseStuck };
      }
      return { action: "wait_human", level: "L3", ...baseStuck };
    }

    const failureDecision = handleExecutionFailure({
      stage: currentStage,
      failure: { kind: "runtime_error", message: gateFailureReason },
      counters,
      limits: card.limits,
      triageAttempted: options?.triageAttempted,
    });
    if (failureDecision.action === "cooldown_requeue")
      throw new Error("Unexpected cooldown_requeue for gate failure");
    const mapped = mapFailureToWorkerDecision(failureDecision, {
      gatePassed: false,
      ignoredSelfReportedPass,
      escalateToL2,
      escalateReason,
      effectiveTrack,
    });
    return mapped.action === "wait_human" && mapped.reason === "max_tokens_exceeded"
      ? { ...mapped, reason: gateFailureReason }
      : mapped;
  }

  if (isCardTokenLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      gatePassed: true,
      ignoredSelfReportedPass: false,
      escalateToL2,
      ...(escalateReason !== undefined ? { escalateReason } : {}),
      effectiveTrack,
      reason: "max_tokens_exceeded",
      breaker,
    };
  }
  if (isRawTokenLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      gatePassed: true,
      ignoredSelfReportedPass: false,
      escalateToL2,
      ...(escalateReason !== undefined ? { escalateReason } : {}),
      effectiveTrack,
      reason: "max_raw_tokens_exceeded",
      breaker,
    };
  }

  const nextStage = nextTaskStageAfter(card, currentStage, effectiveTrack);

  return {
    action: "advance_stage",
    level: "none",
    gatePassed: true,
    ignoredSelfReportedPass: false,
    escalateToL2,
    ...(escalateReason !== undefined ? { escalateReason } : {}),
    effectiveTrack,
    nextStage,
  };
}

import {
  getWorkflowLoopPolicy,
  type StageId,
  type TaskCard,
  type Track,
  type VerifierReceiptFrontmatter,
} from "@kiln/protocol";
import {
  checkCircuitBreaker,
  isCardTokenLimitExceeded,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  type CircuitBreakerResult,
  type StageCounters,
} from "./circuit-breaker.js";
import {
  canInvokeStuckAdvisor,
  handleExecutionFailure,
  isValidationResult,
  type ReviewerReceiptInput,
} from "./escalation-core.js";
import { getTaskPipelineStages, nextTaskStageAfter } from "./transitions.js";

export type ReviewerStageDecision =
  | {
      action: "advance_stage";
      level: "none";
      passed: true;
      forgedPassIgnored: false;
      nextStage: StageId | null;
    }
  | {
      action: "rework_implement";
      level: "L1";
      passed: false;
      forgedPassIgnored: boolean;
      targetStage: "implement";
      nextReviewRound: number;
      reason: string;
    }
  | {
      action: "retry_stage";
      level: "L0";
      stage: "review";
      passed: false;
      forgedPassIgnored: false;
      nextRetryCount: number;
      reason: string;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      passed: boolean;
      forgedPassIgnored: boolean;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "invoke_advisor";
      level: "L2";
      passed: boolean;
      forgedPassIgnored: boolean;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      passed: boolean;
      forgedPassIgnored: boolean;
      reason: string;
      breaker: CircuitBreakerResult;
    };

export interface EvaluateReviewerStageOptions {
  triageAttempted?: boolean;
  consecutiveSameFailureCount?: number;
  advisorAvailable?: boolean;
}

function escalateReviewerThreshold(
  reason: string,
  forgedPassIgnored: boolean,
  loopPolicy: { maxRounds: number; stuckThreshold: number } | null,
  counters: StageCounters,
  card: TaskCard,
  breaker: CircuitBreakerResult,
  options?: EvaluateReviewerStageOptions,
): ReviewerStageDecision {
  if (
    canInvokeStuckAdvisor(card, counters, loopPolicy, {
      ...options,
      completedRounds: counters.reviewRounds + 1,
    })
  ) {
    return {
      action: "invoke_advisor",
      level: "L2",
      passed: false,
      forgedPassIgnored,
      reason,
      breaker,
    };
  }
  return options?.triageAttempted
    ? { action: "wait_human", level: "L3", passed: false, forgedPassIgnored, reason, breaker }
    : { action: "invoke_triage", level: "L2", passed: false, forgedPassIgnored, reason, breaker };
}

/** Evaluates `reviewer` outcome; any `p0 > 0 || p1 > 0` blocks advancement (`REVIEW.md §4`). */
export function evaluateReviewerStageOutcome(
  card: TaskCard,
  receiptResult: ReviewerReceiptInput,
  counters: StageCounters,
  options?: EvaluateReviewerStageOptions,
): ReviewerStageDecision {
  const pipeline = getTaskPipelineStages(card, card.track);
  const reviewTrack: Track =
    card.track === "L1" && !pipeline.includes("review") ? "L2" : card.track;
  const breaker = checkCircuitBreaker(counters, card.limits);

  if (isValidationResult(receiptResult) && !receiptResult.ok) {
    const failureDecision = handleExecutionFailure({
      stage: "review",
      failure: { kind: "schema_invalid", errors: receiptResult.errors },
      counters,
      limits: card.limits,
      triageAttempted: options?.triageAttempted,
    });
    if (failureDecision.action === "cooldown_requeue") {
      throw new Error("Unexpected cooldown_requeue for schema_invalid receipt");
    }
    if (failureDecision.action === "retry_stage") {
      return {
        action: "retry_stage",
        level: "L0",
        stage: "review",
        passed: false,
        forgedPassIgnored: false,
        nextRetryCount: failureDecision.nextRetryCount,
        reason: failureDecision.reason,
      };
    }
    return failureDecision.action === "wait_human"
      ? {
          action: "wait_human",
          level: "L3",
          passed: false,
          forgedPassIgnored: false,
          reason: failureDecision.reason,
          breaker: failureDecision.breaker,
        }
      : {
          action: "invoke_triage",
          level: "L2",
          passed: false,
          forgedPassIgnored: false,
          reason: failureDecision.reason,
          breaker: failureDecision.breaker,
        };
  }

  const receipt = isValidationResult(receiptResult) ? receiptResult.frontmatter : receiptResult;

  const hasBlockingIssues = receipt.p0 > 0 || receipt.p1 > 0;
  const forgedPassIgnored = receipt.verdict === "pass" && hasBlockingIssues;
  const effectivePassed = receipt.verdict === "pass" && !hasBlockingIssues;

  if (effectivePassed) {
    return {
      action: "advance_stage",
      level: "none",
      passed: true,
      forgedPassIgnored: false,
      nextStage: nextTaskStageAfter(card, "review", reviewTrack),
    };
  }

  if (isCardTokenLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: "max_tokens_exceeded",
      breaker,
    };
  }
  if (isRawTokenLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: "max_raw_tokens_exceeded",
      breaker,
    };
  }
  if (isLifetimeImplementLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: "max_total_implement_rounds_exceeded",
      breaker,
    };
  }

  const reworkReason = forgedPassIgnored
    ? `reviewer_pass_rejected_due_to_blocking_issues (p0=${receipt.p0}, p1=${receipt.p1})`
    : "reviewer_changes_requested";

  const loopPolicy = getWorkflowLoopPolicy(card);
  if (
    loopPolicy !== null &&
    (options?.consecutiveSameFailureCount ?? 0) >= loopPolicy.stuckThreshold
  ) {
    return escalateReviewerThreshold(
      `stuck_same_review_feedback (${reworkReason})`,
      forgedPassIgnored,
      loopPolicy,
      counters,
      card,
      breaker,
      options,
    );
  }

  const maxReworkRounds = loopPolicy
    ? Math.max(0, loopPolicy.maxRounds - 1)
    : card.limits.review_rounds;

  if (counters.reviewRounds < maxReworkRounds) {
    return {
      action: "rework_implement",
      level: "L1",
      passed: false,
      forgedPassIgnored,
      targetStage: "implement",
      nextReviewRound: counters.reviewRounds + 1,
      reason: reworkReason,
    };
  }

  return escalateReviewerThreshold(
    "review_rounds_exceeded",
    forgedPassIgnored,
    loopPolicy,
    counters,
    card,
    breaker,
    options,
  );
}

export type VerifierFailureDecision =
  | {
      action: "rework_implement";
      level: "L1";
      targetStage: "implement";
      nextAcceptRound: number;
      reason: string;
    }
  | {
      action: "invoke_advisor";
      level: "L2";
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      reason: string;
      breaker: CircuitBreakerResult;
    };

function escalateVerifierThreshold(
  reason: string,
  loopPolicy: { maxRounds: number; stuckThreshold: number } | null,
  counters: StageCounters,
  card: TaskCard,
  breaker: CircuitBreakerResult,
  options?: EvaluateReviewerStageOptions,
): VerifierFailureDecision {
  if (
    canInvokeStuckAdvisor(card, counters, loopPolicy, {
      ...options,
      completedRounds: (counters.acceptRounds ?? 0) + 1,
    })
  ) {
    return { action: "invoke_advisor", level: "L2", reason, breaker };
  }
  return options?.triageAttempted
    ? { action: "wait_human", level: "L3", reason, breaker }
    : { action: "invoke_triage", level: "L2", reason, breaker };
}

/**
 * Evaluates a failed `accept` (`verifier`) stage outcome, enforcing independent
 * `loop.max_rounds` rework bounds and `stuck_threshold` escalation.
 */
export function evaluateVerifierFailureOutcome(
  card: TaskCard,
  _receipt: VerifierReceiptFrontmatter,
  counters: StageCounters,
  options?: EvaluateReviewerStageOptions,
): VerifierFailureDecision {
  const breaker = checkCircuitBreaker(counters, card.limits);

  if (isCardTokenLimitExceeded(counters, card.limits)) {
    return { action: "wait_human", level: "L3", reason: "max_tokens_exceeded", breaker };
  }
  if (
    card.limits.max_cost_usd !== undefined &&
    counters.totalCostUsd !== undefined &&
    counters.totalCostUsd >= card.limits.max_cost_usd
  ) {
    return { action: "wait_human", level: "L3", reason: "max_cost_usd_exceeded", breaker };
  }
  if (isRawTokenLimitExceeded(counters, card.limits)) {
    return { action: "wait_human", level: "L3", reason: "max_raw_tokens_exceeded", breaker };
  }
  if (isLifetimeImplementLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      reason: "max_total_implement_rounds_exceeded",
      breaker,
    };
  }

  const loopPolicy = getWorkflowLoopPolicy(card);
  const stuckThreshold = loopPolicy?.stuckThreshold ?? 2;
  if ((options?.consecutiveSameFailureCount ?? 0) >= stuckThreshold) {
    return escalateVerifierThreshold(
      "stuck_same_accept_feedback",
      loopPolicy,
      counters,
      card,
      breaker,
      options,
    );
  }

  const acceptRounds = counters.acceptRounds ?? 0;
  const maxAcceptReworkRounds = loopPolicy
    ? Math.max(0, loopPolicy.maxRounds - 1)
    : card.limits.review_rounds;

  if (acceptRounds < maxAcceptReworkRounds) {
    return {
      action: "rework_implement",
      level: "L1",
      targetStage: "implement",
      nextAcceptRound: acceptRounds + 1,
      reason: "verifier_accept_failed",
    };
  }

  return escalateVerifierThreshold(
    "accept_rounds_exceeded",
    loopPolicy,
    counters,
    card,
    breaker,
    options,
  );
}

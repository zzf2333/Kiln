import type {
  CardLimits,
  ReceiptValidationResult,
  ReviewerReceiptFrontmatter,
  RoleId,
  StageId,
  TaskCard,
  WorkerReceiptFrontmatter,
} from "@kiln/protocol";
import {
  assertNonNegativeFinite,
  checkCircuitBreaker,
  detectStreamingBreakerFailureReason,
  isCardTokenLimitExceeded,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  type CircuitBreakerResult,
  type StageCounters,
} from "./circuit-breaker.js";

/**
 * Raised when a role other than `"kernel"` or `"triage"` attempts to invoke `advisor`.
 */
export class UnauthorizedAdvisorCallError extends Error {
  readonly caller: RoleId | "kernel";

  constructor(caller: RoleId | "kernel") {
    super(
      `Role "${caller}" is forbidden from invoking advisor; only "kernel" or "triage" may invoke advisor`,
    );
    this.name = "UnauthorizedAdvisorCallError";
    this.caller = caller;
  }
}

/**
 * Enforces `docs/workflow-and-protocol.md §5.2`: only `"kernel"` or `"triage"` may wake `advisor`.
 */
export function assertCanInvokeAdvisor(caller: RoleId | "kernel"): void {
  if (caller !== "kernel" && caller !== "triage") {
    throw new UnauthorizedAdvisorCallError(caller);
  }
}

export type ExecutionFailureReason =
  | { kind: "rate_limited"; retryAfterMs: number; message?: string }
  | { kind: "timeout"; message?: string }
  | { kind: "schema_invalid"; errors: readonly string[]; message?: string }
  | { kind: "runtime_error"; message: string };

export interface HandleExecutionFailureInput {
  stage: StageId;
  failure: ExecutionFailureReason;
  counters: StageCounters;
  limits: CardLimits;
  triageAttempted?: boolean;
}

export type ExecutionFailureDecision =
  | {
      action: "cooldown_requeue";
      level: "none";
      retryAfterMs: number;
      countAsFailure: false;
      incrementRetry: false;
      reason: string;
    }
  | {
      action: "retry_stage";
      level: "L0";
      stage: StageId;
      countAsFailure: true;
      incrementRetry: true;
      nextRetryCount: number;
      reason: string;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      countAsFailure: true;
      incrementRetry: false;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      countAsFailure: true;
      incrementRetry: false;
      reason: string;
      breaker: CircuitBreakerResult;
    };

function formatFailureMessage(
  failure: Exclude<ExecutionFailureReason, { kind: "rate_limited" }>,
): string {
  switch (failure.kind) {
    case "timeout":
      return failure.message ?? "stage_timeout";
    case "schema_invalid":
      return failure.message ?? (failure.errors.join("; ") || "receipt_schema_invalid");
    case "runtime_error":
      return failure.message;
  }
}

/** Routes failures through L0 retry -> L2 triage -> L3 human waiting (`rate_limited` cools down uncounted). */
export function handleExecutionFailure(
  input: HandleExecutionFailureInput,
): ExecutionFailureDecision {
  if (input.failure.kind === "rate_limited") {
    assertNonNegativeFinite(input.failure.retryAfterMs, "failure.retryAfterMs");
    return {
      action: "cooldown_requeue",
      level: "none",
      retryAfterMs: input.failure.retryAfterMs,
      countAsFailure: false,
      incrementRetry: false,
      reason: input.failure.message ?? "rate_limited",
    };
  }

  const breaker = checkCircuitBreaker(input.counters, input.limits);
  const failureMessage = formatFailureMessage(input.failure);

  if (isCardTokenLimitExceeded(input.counters, input.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: "max_tokens_exceeded",
      breaker,
    };
  }
  const streamBreaker =
    input.failure.kind === "runtime_error"
      ? detectStreamingBreakerFailureReason(input.failure.message)
      : null;
  if (streamBreaker !== null) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: streamBreaker,
      breaker,
    };
  }
  if (isRawTokenLimitExceeded(input.counters, input.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: "max_raw_tokens_exceeded",
      breaker,
    };
  }
  if (
    input.stage === "implement" &&
    isLifetimeImplementLimitExceeded(input.counters, input.limits)
  ) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: "max_total_implement_rounds_exceeded",
      breaker,
    };
  }

  if (input.counters.stageRetries < input.limits.retries_per_stage) {
    return {
      action: "retry_stage",
      level: "L0",
      stage: input.stage,
      countAsFailure: true,
      incrementRetry: true,
      nextRetryCount: input.counters.stageRetries + 1,
      reason: failureMessage,
    };
  }

  if (!input.triageAttempted) {
    return {
      action: "invoke_triage",
      level: "L2",
      countAsFailure: true,
      incrementRetry: false,
      reason: failureMessage,
      breaker,
    };
  }

  return {
    action: "wait_human",
    level: "L3",
    countAsFailure: true,
    incrementRetry: false,
    reason: failureMessage,
    breaker,
  };
}

export type WorkerReceiptInput =
  | ReceiptValidationResult<WorkerReceiptFrontmatter>
  | WorkerReceiptFrontmatter;

export type ReviewerReceiptInput =
  | ReceiptValidationResult<ReviewerReceiptFrontmatter>
  | ReviewerReceiptFrontmatter;

export function isValidationResult<T>(
  input: ReceiptValidationResult<T> | T,
): input is ReceiptValidationResult<T> {
  return typeof input === "object" && input !== null && "ok" in input;
}

export function canInvokeStuckAdvisor(
  card: TaskCard,
  counters: StageCounters,
  loopPolicy: { maxRounds: number; stuckThreshold: number } | null,
  options?: {
    consecutiveSameFailureCount?: number;
    advisorAvailable?: boolean;
    completedRounds?: number;
  },
): boolean {
  if (!options?.advisorAvailable || counters.advisorCalls >= card.limits.advisor_calls) {
    return false;
  }
  if (loopPolicy === null || counters.advisorCalls === 0) {
    return true;
  }
  if (
    (options.consecutiveSameFailureCount ?? 0) >=
    Math.max(loopPolicy.maxRounds, loopPolicy.stuckThreshold + 1)
  ) {
    return false;
  }
  return (options.completedRounds ?? 0) < loopPolicy.maxRounds;
}

import {
  DEFAULT_MAX_RAW_TOKENS,
  DEFAULT_MAX_TOTAL_IMPLEMENT_ROUNDS,
  type CardLimits,
} from "@kiln/protocol";

export interface StageCounters {
  stageRetries: number;
  reviewRounds: number;
  acceptRounds?: number;
  advisorCalls: number;
  totalTokens: number;
  totalRawTokens?: number;
  totalImplementRounds?: number;
  totalCostUsd?: number;
}

export type CircuitBreakerReason =
  | "retries_per_stage_exceeded"
  | "review_rounds_exceeded"
  | "advisor_calls_exceeded"
  | "max_tokens_exceeded"
  | "max_raw_tokens_exceeded"
  | "max_total_implement_rounds_exceeded"
  | "max_cost_usd_exceeded";

export interface CircuitBreakerResult {
  tripped: boolean;
  reasons: CircuitBreakerReason[];
  details: string[];
}

export function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number, got: ${value}`);
  }
}

export function resolveEffectiveMaxRawTokens(limits: CardLimits): number {
  return limits.max_raw_tokens ?? DEFAULT_MAX_RAW_TOKENS;
}

export function resolveEffectiveMaxTotalImplementRounds(limits: CardLimits): number {
  return limits.max_total_implement_rounds ?? DEFAULT_MAX_TOTAL_IMPLEMENT_ROUNDS;
}

export function isCardTokenLimitExceeded(counters: StageCounters, limits: CardLimits): boolean {
  return limits.max_tokens !== undefined && counters.totalTokens >= limits.max_tokens;
}

export function isRawTokenLimitExceeded(counters: StageCounters, limits: CardLimits): boolean {
  return (
    counters.totalRawTokens !== undefined &&
    counters.totalRawTokens >= resolveEffectiveMaxRawTokens(limits)
  );
}

export function isLifetimeImplementLimitExceeded(
  counters: StageCounters,
  limits: CardLimits,
): boolean {
  return (
    counters.totalImplementRounds !== undefined &&
    counters.totalImplementRounds >= resolveEffectiveMaxTotalImplementRounds(limits)
  );
}

export function detectStreamingBreakerFailureReason(
  message: string,
): "run_turns_exceeded" | "max_raw_tokens_exceeded" | null {
  const trimmed = message.trim();
  if (/^run_turns_exceeded\b/i.test(trimmed)) return "run_turns_exceeded";
  if (/^max_raw_tokens_exceeded\b/i.test(trimmed)) return "max_raw_tokens_exceeded";
  return null;
}

/**
 * Evaluates card circuit-breaker thresholds (`retries_per_stage`, `review_rounds`,
 * `advisor_calls`, `max_tokens`, `max_raw_tokens`, `max_total_implement_rounds`, `max_cost_usd`).
 */
export function checkCircuitBreaker(
  counters: StageCounters,
  limits: CardLimits,
): CircuitBreakerResult {
  assertNonNegativeFinite(counters.stageRetries, "counters.stageRetries");
  assertNonNegativeFinite(counters.reviewRounds, "counters.reviewRounds");
  if (counters.acceptRounds !== undefined) {
    assertNonNegativeFinite(counters.acceptRounds, "counters.acceptRounds");
  }
  assertNonNegativeFinite(counters.advisorCalls, "counters.advisorCalls");
  assertNonNegativeFinite(counters.totalTokens, "counters.totalTokens");
  if (counters.totalRawTokens !== undefined) {
    assertNonNegativeFinite(counters.totalRawTokens, "counters.totalRawTokens");
  }
  if (counters.totalImplementRounds !== undefined) {
    assertNonNegativeFinite(counters.totalImplementRounds, "counters.totalImplementRounds");
  }
  if (counters.totalCostUsd !== undefined) {
    assertNonNegativeFinite(counters.totalCostUsd, "counters.totalCostUsd");
  }

  const reasons: CircuitBreakerReason[] = [];
  const details: string[] = [];

  if (counters.stageRetries >= limits.retries_per_stage) {
    reasons.push("retries_per_stage_exceeded");
    details.push(
      `stageRetries (${counters.stageRetries}) >= retries_per_stage (${limits.retries_per_stage})`,
    );
  }
  if (counters.reviewRounds >= limits.review_rounds) {
    reasons.push("review_rounds_exceeded");
    details.push(
      `reviewRounds (${counters.reviewRounds}) >= review_rounds (${limits.review_rounds})`,
    );
  }
  if (counters.advisorCalls >= limits.advisor_calls) {
    reasons.push("advisor_calls_exceeded");
    details.push(
      `advisorCalls (${counters.advisorCalls}) >= advisor_calls (${limits.advisor_calls})`,
    );
  }
  if (isCardTokenLimitExceeded(counters, limits)) {
    reasons.push("max_tokens_exceeded");
    details.push(`totalTokens (${counters.totalTokens}) >= max_tokens (${limits.max_tokens})`);
  }
  if (isRawTokenLimitExceeded(counters, limits)) {
    const maxRaw = resolveEffectiveMaxRawTokens(limits);
    reasons.push("max_raw_tokens_exceeded");
    details.push(`totalRawTokens (${counters.totalRawTokens}) >= max_raw_tokens (${maxRaw})`);
  }
  if (isLifetimeImplementLimitExceeded(counters, limits)) {
    const maxImpl = resolveEffectiveMaxTotalImplementRounds(limits);
    reasons.push("max_total_implement_rounds_exceeded");
    details.push(
      `totalImplementRounds (${counters.totalImplementRounds}) >= max_total_implement_rounds (${maxImpl})`,
    );
  }
  if (
    limits.max_cost_usd !== undefined &&
    counters.totalCostUsd !== undefined &&
    counters.totalCostUsd >= limits.max_cost_usd
  ) {
    reasons.push("max_cost_usd_exceeded");
    details.push(
      `totalCostUsd ($${counters.totalCostUsd.toFixed(4)}) >= max_cost_usd ($${limits.max_cost_usd.toFixed(4)})`,
    );
  }

  return {
    tripped: reasons.length > 0,
    reasons,
    details,
  };
}

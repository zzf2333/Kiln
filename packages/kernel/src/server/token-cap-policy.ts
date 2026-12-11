import { DEFAULT_MAX_CARD_TOKENS, type CardLimits } from "@kiln/protocol";
import type { KilnStore } from "../store/index.js";

/** Resolves card limits from override, config, or defaults. `max_tokens` is only set when explicitly enabled. */
export function resolveCardLimits(store: KilnStore, override?: CardLimits): CardLimits {
  if (override !== undefined) {
    return override;
  }
  const configured = store.readConfig("limits");
  return {
    retries_per_stage: configured?.retries_per_stage ?? 2,
    review_rounds: configured?.review_rounds ?? 2,
    advisor_calls: configured?.advisor_calls ?? 3,
    ...(configured?.enforce_card_token_limit === true
      ? { max_tokens: configured.max_card_tokens ?? DEFAULT_MAX_CARD_TOKENS }
      : {}),
    ...(configured?.max_card_cost_usd !== undefined
      ? { max_cost_usd: configured.max_card_cost_usd }
      : {}),
  };
}

export const AUTO_BUMP_STEP_TOKENS = 250_000;
export const MAX_AUTO_BUMPED_TOKENS = 10_000_000;
export const MAX_EFFECTIVE_TOKEN_BUMP_STEP = 2_000_000;

/**
 * Resolves the effective-token soft cap for a sliced child task.
 * When the parent card has no soft cap (`undefined`), children remain unlimited.
 * When the user explicitly enabled a per-card token cap, children inherit that per-card cap
 * directly rather than being starved by dividing remaining tokens across slices.
 */
export function resolveChildCardMaxTokens(parentLimits: CardLimits): number | undefined {
  return parentLimits.max_tokens;
}

/**
 * Computes bounded additive effective-token headroom on explicit human resume so a single
 * approval covers at least the next implement/review cycle rather than tripping after 250k.
 */
export function computeEffectiveTokenBump(params: {
  currentLimit: number;
  lastRunEffectiveTokens?: number;
}): number {
  const { currentLimit, lastRunEffectiveTokens } = params;
  const baseRatio = Math.ceil(currentLimit * 0.35);
  const dynamicFromLastRun =
    lastRunEffectiveTokens !== undefined && lastRunEffectiveTokens > 0
      ? Math.ceil(lastRunEffectiveTokens * 2)
      : 0;
  return Math.min(
    MAX_EFFECTIVE_TOKEN_BUMP_STEP,
    Math.max(AUTO_BUMP_STEP_TOKENS, baseRatio, dynamicFromLastRun),
  );
}

/**
 * Resolves effective tokens (`max(0, input - cached_input) + output`) consumed by a single run
 * (or the latest run of `taskId` when `runId` is omitted).
 */
export function resolveLastRunEffectiveTokens(
  store: KilnStore,
  taskId: string,
  runId?: string,
): number | undefined {
  const turns = runId
    ? store.listUsageTurns({ taskId, runId })
    : (() => {
        const all = store.listUsageTurns({ taskId });
        const lastRunId = all[all.length - 1]?.run_id;
        return lastRunId ? all.filter((t) => t.run_id === lastRunId) : [];
      })();
  if (turns.length === 0) return undefined;
  let total = 0;
  for (const t of turns) {
    total += Math.max(0, t.input_tokens - t.cached_input_tokens) + t.output_tokens;
  }
  return total > 0 ? total : undefined;
}

/**
 * Computes the next `limits.max_tokens` after a human resumes a `max_tokens_exceeded` waiting card.
 * Always adds bounded headroom above `max(currentLimit, effectiveTokens)` so heavy single-run
 * overshoots cannot leave the card immediately over budget on the very next check.
 */
export function computeNextBumpedCardMaxTokens(params: {
  currentLimit: number;
  effectiveTokens: number;
  lastRunEffectiveTokens?: number;
}): number {
  const base = Math.max(params.currentLimit, params.effectiveTokens);
  const step = computeEffectiveTokenBump({
    currentLimit: params.currentLimit,
    ...(params.lastRunEffectiveTokens !== undefined
      ? { lastRunEffectiveTokens: params.lastRunEffectiveTokens }
      : {}),
  });
  return base + step;
}

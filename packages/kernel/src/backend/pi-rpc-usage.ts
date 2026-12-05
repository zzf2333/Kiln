import type { ProviderEntry } from "@kiln/protocol";
import { extractPiRawUsage } from "./pi-models.js";
import type { TurnEventQueue } from "./stdio-rpc.js";
import {
  DEFAULT_PROVIDER_USAGE_RULES,
  flushAccumulatedTurnUsage,
  normalizeProviderTurnUsage,
  resolveProviderUsageRule,
  type ProviderUsageNormalizerState,
} from "./usage-normalizer.js";

/**
 * Flushes accumulated Pi message usage into an incremental `usage` event with a unique per-flush turnId.
 */
export function flushPiTurnUsageEvent(params: {
  usageState: ProviderUsageNormalizerState;
  provider: ProviderEntry;
  model: string;
  turnId: string;
  usageSeq: number;
  queue: TurnEventQueue;
  at?: string;
}): number {
  const rule = resolveProviderUsageRule(
    params.provider.id,
    params.provider.usage_rule ?? DEFAULT_PROVIDER_USAGE_RULES.pi,
  );
  const candidateId =
    params.usageSeq === 0 ? params.turnId : `${params.turnId}-m${params.usageSeq}`;
  const flushed = flushAccumulatedTurnUsage(params.usageState, {
    provider: params.provider.id,
    model: params.model,
    agentId: params.provider.id,
    rule,
    candidateTurnIds: [candidateId],
  });
  if (!flushed) {
    return params.usageSeq;
  }
  params.queue.push({
    kind: "usage",
    at: params.at ?? new Date().toISOString(),
    ...flushed,
  });
  return params.usageSeq + 1;
}

/**
 * Emits fallback top-level `agent_end.usage` when no incremental `message_end` usage was flushed.
 */
export function emitPiFallbackUsageEvent(params: {
  usageState: ProviderUsageNormalizerState;
  provider: ProviderEntry;
  model: string;
  turnId: string;
  rawAgentUsage: unknown;
  queue: TurnEventQueue;
  at: string;
}): boolean {
  if (!params.rawAgentUsage || typeof params.rawAgentUsage !== "object") {
    return false;
  }
  const rule = resolveProviderUsageRule(
    params.provider.id,
    params.provider.usage_rule ?? DEFAULT_PROVIDER_USAGE_RULES.pi,
  );
  const fallbackUsage = normalizeProviderTurnUsage({
    provider: params.provider.id,
    model: params.model,
    agentId: params.provider.id,
    raw: extractPiRawUsage(params.rawAgentUsage),
    rule,
    state: params.usageState,
    candidateTurnIds: [params.turnId],
  });
  if (!fallbackUsage) {
    return false;
  }
  params.queue.push({ kind: "usage", at: params.at, ...fallbackUsage });
  return true;
}

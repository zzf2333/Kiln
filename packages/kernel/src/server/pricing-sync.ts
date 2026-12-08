import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  ModelPricingSchema,
  PricingConfigSchema,
  PricingSyncSourceSchema,
  SyncPricingResponseSchema,
  type ModelPricing,
  type PricingConfig,
  type PricingSyncSource,
  type SyncPricingRequest,
  type SyncPricingResponse,
} from "@kiln/protocol";
import type { BackendRegistry } from "../backend/index.js";
import { KilnStore, writeFileAtomic } from "../store/index.js";
import { BUILTIN_MODEL_PRICING, lookupModelPrice } from "./model-pricing-catalog.js";
import { readOptionalText } from "./pending-decisions.js";

export { BUILTIN_MODEL_PRICING, lookupModelPrice };

export const OPENROUTER_PRICING_URL = "https://openrouter.ai/api/v1/models";
export const DEFAULT_PRICING_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PRICING_FETCH_TIMEOUT_MS = 6_000;

const OFFICIAL_PROVIDER_PRIORITY = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "x-ai",
  "mistralai",
  "qwen",
  "z-ai",
  "moonshotai",
  "minimax",
] as const;

const PricingCatalogCacheSchema = z.object({
  schema_version: z.literal(1),
  source: PricingSyncSourceSchema,
  fetched_at: z.string().min(1),
  fetched_at_ms: z.number().finite().nonnegative(),
  catalog: z.record(z.string().min(1), ModelPricingSchema),
});

function roundPricePerMillion(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseNonNegativePerMillionPrice(value: unknown): number | undefined {
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    parsed = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }
  const perMillion = roundPricePerMillion(parsed * 1_000_000);
  return Number.isFinite(perMillion) && perMillion >= 0 ? perMillion : undefined;
}

function storeCatalogEntry(
  catalog: Record<string, ModelPricing>,
  rawKey: string,
  pricing: ModelPricing,
  overwriteBare: boolean,
): void {
  const key = rawKey.trim().toLowerCase();
  if (!key) return;
  if (overwriteBare || catalog[key] === undefined) {
    catalog[key] = pricing;
  }
}

function classifyOpenRouterEntry(rawId: string): {
  tier: 0 | 1 | 2 | 3;
  providerRank: number;
  slashIdx: number;
} {
  const lower = rawId.toLowerCase();
  const slashIdx = rawId.indexOf("/");
  const provider = slashIdx > 0 ? lower.slice(0, slashIdx).replace(/^~/, "") : "";
  if (lower.includes(":") || provider === "openrouter") {
    return { tier: 3, providerRank: Number.MAX_SAFE_INTEGER, slashIdx };
  }
  if (lower.startsWith("~")) {
    return { tier: 2, providerRank: Number.MAX_SAFE_INTEGER, slashIdx };
  }
  const officialIdx = OFFICIAL_PROVIDER_PRIORITY.indexOf(
    provider as (typeof OFFICIAL_PROVIDER_PRIORITY)[number],
  );
  if (officialIdx !== -1) {
    return { tier: 0, providerRank: officialIdx, slashIdx };
  }
  return { tier: 1, providerRank: Number.MAX_SAFE_INTEGER, slashIdx };
}

/**
 * Parses `https://openrouter.ai/api/v1/models` (`{ data: [...] }`), converting per-token USD
 * strings (`prompt`, `completion`, `input_cache_read`, `input_cache_write`) into $/1M tokens.
 * Prioritizes canonical official entries so `:batch` / `:free` / `:tee` / `~alias` never clobber bare keys.
 */
export function parseOpenRouterCatalog(raw: unknown): Record<string, ModelPricing> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const data = (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    return {};
  }

  const normalized: Array<{
    id: string;
    rec: Record<string, unknown>;
    tier: 0 | 1 | 2 | 3;
    providerRank: number;
    slashIdx: number;
  }> = [];

  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!rawId) continue;
    const rank = classifyOpenRouterEntry(rawId);
    normalized.push({ id: rawId, rec, ...rank });
  }

  normalized.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.providerRank !== b.providerRank) return a.providerRank - b.providerRank;
    return a.id.localeCompare(b.id);
  });

  const catalog: Record<string, ModelPricing> = {};
  for (const { id: rawId, rec, tier, slashIdx } of normalized) {
    const pricingObj = rec.pricing;
    if (!pricingObj || typeof pricingObj !== "object" || Array.isArray(pricingObj)) continue;
    const p = pricingObj as Record<string, unknown>;
    const promptPerMillion = parseNonNegativePerMillionPrice(p.prompt);
    const completionPerMillion = parseNonNegativePerMillionPrice(p.completion);
    if (promptPerMillion === undefined || completionPerMillion === undefined) continue;

    const cacheReadPerMillion =
      parseNonNegativePerMillionPrice(p.input_cache_read) ?? promptPerMillion;
    const cacheWritePerMillion = parseNonNegativePerMillionPrice(p.input_cache_write);
    const topCtx =
      rec.top_provider && typeof rec.top_provider === "object" && !Array.isArray(rec.top_provider)
        ? (rec.top_provider as Record<string, unknown>).context_length
        : undefined;
    const contextRaw = isPositiveFiniteInt(rec.context_length)
      ? rec.context_length
      : isPositiveFiniteInt(topCtx)
        ? topCtx
        : undefined;

    const pricing: ModelPricing = {
      in: promptPerMillion,
      cached: cacheReadPerMillion,
      ...(cacheWritePerMillion !== undefined ? { cache_write: cacheWritePerMillion } : {}),
      out: completionPerMillion,
      ...(contextRaw !== undefined ? { context_window: contextRaw } : {}),
    };

    storeCatalogEntry(catalog, rawId, pricing, true);
    if (tier <= 1) {
      if (slashIdx >= 0 && slashIdx + 1 < rawId.length) {
        storeCatalogEntry(catalog, rawId.slice(slashIdx + 1), pricing, false);
      }
      const slug = typeof rec.canonical_slug === "string" ? rec.canonical_slug.trim() : "";
      if (slug && !slug.includes(":") && !slug.startsWith("~")) {
        storeCatalogEntry(catalog, slug, pricing, false);
        const slugSlash = slug.indexOf("/");
        if (slugSlash >= 0 && slugSlash + 1 < slug.length) {
          storeCatalogEntry(catalog, slug.slice(slugSlash + 1), pricing, false);
        }
      }
    } else if (tier === 2) {
      const stripped = rawId.slice(1).trim();
      if (stripped) {
        storeCatalogEntry(catalog, stripped, pricing, false);
        const sIdx = stripped.indexOf("/");
        if (sIdx >= 0 && sIdx + 1 < stripped.length) {
          storeCatalogEntry(catalog, stripped.slice(sIdx + 1), pricing, false);
        }
      }
    }
  }

  return catalog;
}

/** Reads local routing prices from `~/.pi/agent/models.json`. */
export function loadLocalAgentPricingCatalog(homeDir = os.homedir()): Record<string, ModelPricing> {
  const piModelsPath = path.join(homeDir, ".pi", "agent", "models.json");
  const raw = readOptionalText(piModelsPath);
  if (raw === null) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }

  const providers = (parsed as { providers?: unknown }).providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    return {};
  }

  const catalog: Record<string, ModelPricing> = {};
  for (const [providerId, providerVal] of Object.entries(providers as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== "object" || Array.isArray(providerVal)) continue;
    const models = (providerVal as { models?: unknown }).models;
    if (!Array.isArray(models)) continue;

    for (const modelVal of models) {
      if (!modelVal || typeof modelVal !== "object" || Array.isArray(modelVal)) continue;
      const rec = modelVal as { id?: unknown; cost?: unknown };
      const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!rawId) continue;
      const cost = rec.cost;
      if (!cost || typeof cost !== "object" || Array.isArray(cost)) continue;
      const c = cost as Record<string, unknown>;
      if (!isNonNegativeFinite(c.input) || !isNonNegativeFinite(c.output)) continue;

      const cached = isNonNegativeFinite(c.cacheRead)
        ? c.cacheRead
        : isNonNegativeFinite(c.cache_read)
          ? c.cache_read
          : c.input;
      const cacheWrite = isNonNegativeFinite(c.cacheWrite)
        ? c.cacheWrite
        : isNonNegativeFinite(c.cache_write)
          ? c.cache_write
          : undefined;
      const contextWindow = isPositiveFiniteInt((rec as { contextWindow?: unknown }).contextWindow)
        ? Math.trunc((rec as { contextWindow: number }).contextWindow)
        : undefined;
      const pricing: ModelPricing = {
        in: roundPricePerMillion(c.input),
        cached: roundPricePerMillion(cached),
        ...(cacheWrite !== undefined ? { cache_write: roundPricePerMillion(cacheWrite) } : {}),
        out: roundPricePerMillion(c.output),
        ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
      };

      storeCatalogEntry(catalog, `${providerId}/${rawId}`, pricing, true);
      storeCatalogEntry(catalog, rawId, pricing, false);
    }
  }

  return catalog;
}

async function fetchJsonReadOnly(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return (await res.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

function readFreshDiskCache(
  cachePath: string,
  nowMs: number,
  ttlMs: number,
): { source: PricingSyncSource; fetchedAt: string; catalog: Record<string, ModelPricing> } | null {
  const raw = readOptionalText(cachePath);
  if (raw === null) return null;
  try {
    const parsed = PricingCatalogCacheSchema.parse(JSON.parse(raw) as unknown);
    if (parsed.source !== "openrouter") return null;
    if (nowMs - parsed.fetched_at_ms >= ttlMs) return null;
    return {
      source: parsed.source,
      fetchedAt: parsed.fetched_at,
      catalog: parsed.catalog,
    };
  } catch {
    return null;
  }
}

export interface SyncModelPricingOptions {
  store: KilnStore;
  backendRegistry?: BackendRegistry;
  request?: SyncPricingRequest;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
  discoveredModels?: readonly string[];
  homeDir?: string;
}

/**
 * Synchronizes `config/pricing.yaml` strictly for configured role models, historically billed
 * turns, and user custom overrides using local agent catalogs -> OpenRouter (`openrouter.ai`) ->
 * built-in offline baseline, pruning unused auto-synced entries cleanly.
 */
export async function syncModelPricing(
  options: SyncModelPricingOptions,
): Promise<SyncPricingResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PRICING_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PRICING_FETCH_TIMEOUT_MS;
  const nowMsFn = options.now ?? Date.now;
  const nowMs = nowMsFn();
  const force = options.request?.force === true;
  const restoreModel = options.request?.restore_model?.trim();

  // 1. Resolve catalog: fresh 24h OpenRouter disk cache -> OpenRouter API -> builtin offline snapshot
  let source: PricingSyncSource = "builtin";
  let fromCache = false;
  let syncedAt = new Date(nowMs).toISOString();
  let catalog: Record<string, ModelPricing> = {};
  let warning: string | undefined;

  const cached = force
    ? null
    : readFreshDiskCache(options.store.paths.pricingCacheFile, nowMs, cacheTtlMs);

  if (cached) {
    source = cached.source;
    syncedAt = cached.fetchedAt;
    catalog = cached.catalog;
    fromCache = true;
  } else {
    let fetchError: string | null = null;
    try {
      const openRouterRaw = await fetchJsonReadOnly(OPENROUTER_PRICING_URL, fetchImpl, timeoutMs);
      const parsed = parseOpenRouterCatalog(openRouterRaw);
      if (Object.keys(parsed).length === 0) {
        throw new Error("OpenRouter catalog returned zero pricing entries");
      }
      source = "openrouter";
      catalog = parsed;
    } catch (err) {
      fetchError = err instanceof Error ? err.message : String(err);
    }

    if (source !== "builtin") {
      const cachePayload = PricingCatalogCacheSchema.parse({
        schema_version: 1,
        source,
        fetched_at: syncedAt,
        fetched_at_ms: nowMs,
        catalog,
      });
      writeFileAtomic(options.store.paths.pricingCacheFile, `${JSON.stringify(cachePayload)}\n`);
    } else {
      catalog = { ...BUILTIN_MODEL_PRICING };
      warning = `OpenRouter 单价同步不可用，已使用内置离线基线（${fetchError ?? "unknown error"}）`;
    }
  }

  // 2. Collect target model IDs strictly from configured roles + historical turns + custom overrides (+ explicit callers)
  const targetModels = new Set<string>();
  const existingPricing = options.store.readConfig("pricing");
  const customSet = new Set(
    (existingPricing?.custom_models ?? [])
      .map((m) => m.trim())
      .filter((m) => m.length > 0 && m !== restoreModel),
  );
  for (const customModel of customSet) {
    targetModels.add(customModel);
  }

  const rosterConfig = options.store.readConfig("roster");
  if (rosterConfig) {
    for (const entry of Object.values(rosterConfig.roster)) {
      if (entry.primary?.model?.trim()) {
        targetModels.add(entry.primary.model.trim());
      }
      for (const fb of entry.fallbacks) {
        if (fb.model.trim()) {
          targetModels.add(fb.model.trim());
        }
      }
    }
  }

  const providersConfig = options.store.readConfig("providers");
  if (providersConfig) {
    for (const provider of providersConfig.providers) {
      for (const customModel of provider.custom_models) {
        if (customModel.trim()) {
          targetModels.add(customModel.trim());
        }
      }
    }
  }

  for (const turn of options.store.listUsageTurns()) {
    if (turn.model.trim()) {
      targetModels.add(turn.model.trim());
    }
  }

  if (options.discoveredModels) {
    for (const modelId of options.discoveredModels) {
      if (modelId.trim()) targetModels.add(modelId.trim());
    }
  }

  if (restoreModel) {
    targetModels.add(restoreModel);
  }

  // 3. Rebuild pricing.yaml cleanly (pruning stale unconfigured auto-synced entries) while protecting custom overrides
  const localAgentCatalog = loadLocalAgentPricingCatalog(options.homeDir);
  const nextModels: Record<string, ModelPricing> = {};
  const matchedModels: string[] = [];
  const unmatchedModels: string[] = [];
  const preservedOverrides: string[] = [];

  for (const modelId of Array.from(targetModels).sort()) {
    const existingEntry = existingPricing?.models[modelId];
    if (customSet.has(modelId) && existingEntry !== undefined) {
      nextModels[modelId] = existingEntry;
      preservedOverrides.push(modelId);
      continue;
    }

    const syncedPrice =
      lookupModelPrice(modelId, localAgentCatalog) ??
      lookupModelPrice(modelId, catalog) ??
      (source !== "builtin" ? lookupModelPrice(modelId, BUILTIN_MODEL_PRICING) : null);

    if (syncedPrice) {
      nextModels[modelId] = syncedPrice;
      matchedModels.push(modelId);
      customSet.delete(modelId);
    } else {
      if (existingEntry !== undefined) {
        nextModels[modelId] = existingEntry;
      }
      unmatchedModels.push(modelId);
    }
  }

  const nextCustomModels = Array.from(customSet).sort();
  const nextPricing: PricingConfig = PricingConfigSchema.parse({
    schema_version: 1,
    models: nextModels,
    ...(nextCustomModels.length > 0 ? { custom_models: nextCustomModels } : {}),
    sync: {
      source,
      synced_at: syncedAt,
    },
  });

  options.store.writeConfig("pricing", nextPricing);

  return SyncPricingResponseSchema.parse({
    ok: true,
    pricing: nextPricing,
    source,
    synced_at: syncedAt,
    from_cache: fromCache,
    matched_models: matchedModels,
    unmatched_models: unmatchedModels,
    preserved_overrides: preservedOverrides,
    ...(warning !== undefined ? { warning } : {}),
  });
}

export function isPricingSyncStale(
  pricing: PricingConfig | null,
  nowMs = Date.now(),
  ttlMs = DEFAULT_PRICING_CACHE_TTL_MS,
): boolean {
  if (!pricing?.sync?.synced_at) {
    return pricing === null;
  }
  if (pricing.sync.source === "models.dev" || pricing.sync.source === "litellm") {
    return true;
  }
  const parsedMs = Date.parse(pricing.sync.synced_at);
  if (!Number.isFinite(parsedMs)) {
    return true;
  }
  return nowMs - parsedMs >= ttlMs;
}

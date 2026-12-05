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

export const MODELS_DEV_PRICING_URL = "https://models.dev/api.json";
export const LITELLM_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const DEFAULT_PRICING_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PRICING_FETCH_TIMEOUT_MS = 6_000;

const OFFICIAL_PROVIDER_PRIORITY = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "alibaba",
  "qwen",
  "zhipuai",
  "zai",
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
  return typeof value === "number" && Number.isFinite(value) && value > 0;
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

/**
 * Parses `https://models.dev/api.json` where prices are already USD per 1M tokens.
 * Prioritizes official vendor providers over proxy aggregators when populating bare model keys.
 */
export function parseModelsDevCatalog(raw: unknown): Record<string, ModelPricing> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  const providers = raw as Record<string, unknown>;
  const providerEntries = Object.entries(providers).sort(([a], [b]) => {
    const rankA = OFFICIAL_PROVIDER_PRIORITY.indexOf(
      a.toLowerCase() as (typeof OFFICIAL_PROVIDER_PRIORITY)[number],
    );
    const rankB = OFFICIAL_PROVIDER_PRIORITY.indexOf(
      b.toLowerCase() as (typeof OFFICIAL_PROVIDER_PRIORITY)[number],
    );
    const effA = rankA === -1 ? Number.MAX_SAFE_INTEGER : rankA;
    const effB = rankB === -1 ? Number.MAX_SAFE_INTEGER : rankB;
    if (effA !== effB) return effA - effB;
    return a.localeCompare(b);
  });

  const catalog: Record<string, ModelPricing> = {};
  for (const [providerId, providerVal] of providerEntries) {
    if (!providerVal || typeof providerVal !== "object") continue;
    const modelsObj = (providerVal as { models?: unknown }).models;
    if (!modelsObj || typeof modelsObj !== "object" || Array.isArray(modelsObj)) continue;

    const isOfficial = OFFICIAL_PROVIDER_PRIORITY.includes(
      providerId.toLowerCase() as (typeof OFFICIAL_PROVIDER_PRIORITY)[number],
    );

    for (const [modelKey, modelVal] of Object.entries(modelsObj as Record<string, unknown>)) {
      if (!modelVal || typeof modelVal !== "object") continue;
      const cost = (modelVal as { cost?: unknown }).cost;
      if (!cost || typeof cost !== "object") continue;

      const c = cost as Record<string, unknown>;
      if (!isNonNegativeFinite(c.input) || !isNonNegativeFinite(c.output)) continue;
      const cached = isNonNegativeFinite(c.cache_read) ? c.cache_read : c.input;
      const limitObj = (modelVal as { limit?: unknown }).limit;
      const contextRaw =
        limitObj && typeof limitObj === "object" && !Array.isArray(limitObj)
          ? (limitObj as Record<string, unknown>).context
          : undefined;
      const pricing: ModelPricing = {
        in: roundPricePerMillion(c.input),
        cached: roundPricePerMillion(cached),
        ...(isNonNegativeFinite(c.cache_write)
          ? { cache_write: roundPricePerMillion(c.cache_write) }
          : {}),
        out: roundPricePerMillion(c.output),
        ...(isPositiveFiniteInt(contextRaw) ? { context_window: Math.trunc(contextRaw) } : {}),
      };

      const explicitId =
        typeof (modelVal as { id?: unknown }).id === "string"
          ? (modelVal as { id: string }).id.trim()
          : modelKey.trim();

      if (explicitId) {
        storeCatalogEntry(catalog, `${providerId}/${explicitId}`, pricing, true);
        storeCatalogEntry(
          catalog,
          explicitId,
          pricing,
          isOfficial && catalog[explicitId.toLowerCase()] === undefined,
        );
      }
      storeCatalogEntry(catalog, `${providerId}/${modelKey}`, pricing, true);
      storeCatalogEntry(catalog, modelKey, pricing, false);
    }
  }

  return catalog;
}

/**
 * Parses LiteLLM `model_prices_and_context_window.json`, converting per-token USD prices
 * (`input_cost_per_token`, `cache_read_input_token_cost`, `output_cost_per_token`) into $/1M tokens.
 */
export function parseLiteLlmCatalog(raw: unknown): Record<string, ModelPricing> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }

  const entries = Object.entries(raw as Record<string, unknown>).sort(([a], [b]) => {
    const hasSlashA = a.includes("/") ? 1 : 0;
    const hasSlashB = b.includes("/") ? 1 : 0;
    if (hasSlashA !== hasSlashB) return hasSlashA - hasSlashB;
    return a.localeCompare(b);
  });

  const catalog: Record<string, ModelPricing> = {};
  for (const [rawKey, entryVal] of entries) {
    if (rawKey === "sample_spec" || !entryVal || typeof entryVal !== "object") continue;
    const entry = entryVal as Record<string, unknown>;
    if (
      !isNonNegativeFinite(entry.input_cost_per_token) ||
      !isNonNegativeFinite(entry.output_cost_per_token)
    ) {
      continue;
    }
    const rawCache = isNonNegativeFinite(entry.cache_read_input_token_cost)
      ? entry.cache_read_input_token_cost
      : entry.input_cost_per_token;
    const rawCacheWrite = isNonNegativeFinite(entry.cache_creation_input_token_cost)
      ? roundPricePerMillion(entry.cache_creation_input_token_cost * 1_000_000)
      : undefined;
    const rawContext = isPositiveFiniteInt(entry.max_input_tokens)
      ? Math.trunc(entry.max_input_tokens)
      : isPositiveFiniteInt(entry.max_tokens)
        ? Math.trunc(entry.max_tokens)
        : undefined;

    const pricing: ModelPricing = {
      in: roundPricePerMillion(entry.input_cost_per_token * 1_000_000),
      cached: roundPricePerMillion(rawCache * 1_000_000),
      ...(rawCacheWrite !== undefined ? { cache_write: rawCacheWrite } : {}),
      out: roundPricePerMillion(entry.output_cost_per_token * 1_000_000),
      ...(rawContext !== undefined ? { context_window: rawContext } : {}),
    };

    storeCatalogEntry(catalog, rawKey, pricing, true);
    const slashIdx = rawKey.lastIndexOf("/");
    if (slashIdx >= 0 && slashIdx + 1 < rawKey.length) {
      const bare = rawKey.slice(slashIdx + 1);
      storeCatalogEntry(catalog, bare, pricing, false);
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
    if (parsed.source === "builtin") return null;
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
 * turns, and user custom overrides using local agent catalogs -> `models.dev` -> `litellm` ->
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

  // 1. Resolve catalog: fresh 24h disk cache -> models.dev -> litellm -> builtin offline snapshot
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
    const errors: string[] = [];

    try {
      const modelsDevRaw = await fetchJsonReadOnly(MODELS_DEV_PRICING_URL, fetchImpl, timeoutMs);
      const parsed = parseModelsDevCatalog(modelsDevRaw);
      if (Object.keys(parsed).length === 0) {
        throw new Error("models.dev catalog returned zero pricing entries");
      }
      source = "models.dev";
      catalog = parsed;
    } catch (err) {
      errors.push(`models.dev: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (source === "builtin") {
      try {
        const liteLlmRaw = await fetchJsonReadOnly(LITELLM_PRICING_URL, fetchImpl, timeoutMs);
        const parsed = parseLiteLlmCatalog(liteLlmRaw);
        if (Object.keys(parsed).length === 0) {
          throw new Error("LiteLLM catalog returned zero pricing entries");
        }
        source = "litellm";
        catalog = parsed;
      } catch (err) {
        errors.push(`litellm: ${err instanceof Error ? err.message : String(err)}`);
      }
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
      warning = `远程单价源不可用，已使用内置离线基线（${errors.join("; ")}）`;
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
  const parsedMs = Date.parse(pricing.sync.synced_at);
  if (!Number.isFinite(parsedMs)) {
    return true;
  }
  return nowMs - parsedMs >= ttlMs;
}

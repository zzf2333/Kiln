import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BackendRegistry, FakeBackend } from "../../backend/index.js";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";
import {
  BUILTIN_MODEL_PRICING,
  KilndServer,
  OPENROUTER_PRICING_URL,
  isPricingSyncStale,
  loadLocalAgentPricingCatalog,
  lookupModelPrice,
  parseOpenRouterCatalog,
  syncModelPricing,
} from "../index.js";

function jsonFetchRes(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("model pricing auto-sync (OpenRouter)", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  function makeTempDir(prefix = "kiln-pricing-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("parses OpenRouter models JSON, protects canonical prices from :batch/:free/meta-routers, and resolves aliases", () => {
    const catalog = parseOpenRouterCatalog({
      data: [
        // Listed first intentionally: :batch, :free, :tee, and negative sentinel must NEVER clobber canonical bare models
        {
          id: "google/gemini-4-neon:batch",
          context_length: 1048576,
          pricing: {
            prompt: "0.0000015",
            completion: "0.0000075",
            input_cache_read: "0.000000075",
          },
        },
        {
          id: "openrouter/auto",
          context_length: 2000000,
          pricing: { prompt: "-1", completion: "-1" },
        },
        {
          id: "openrouter/free",
          context_length: 200000,
          pricing: { prompt: "0", completion: "0" },
        },
        {
          id: "deepseek/deepseek-v4.1-flash:free",
          context_length: 1048576,
          pricing: { prompt: "0", completion: "0" },
        },
        {
          id: "~deepseek/deepseek-pro-latest",
          context_length: 1048576,
          pricing: { prompt: "0.0000003", completion: "0.0000044" },
        },
        // Official canonical entries
        {
          id: "google/gemini-4-neon",
          context_length: 1048576,
          pricing: {
            prompt: "0.000003",
            completion: "0.000015",
            input_cache_read: "0.00000015",
            input_cache_write: "0.00000375",
          },
        },
        {
          id: "google/gemini-4-carbon",
          context_length: 1048576,
          pricing: {
            prompt: "0.000004",
            completion: "0.00002",
            input_cache_read: "0.0000002",
          },
        },
        {
          id: "anthropic/claude-sonnet-4.6",
          canonical_slug: "anthropic/claude-sonnet-4-6",
          context_length: 1000000,
          pricing: {
            prompt: "0.000003",
            completion: "0.000015",
            input_cache_read: "0.0000003",
            input_cache_write: "0.00000375",
          },
        },
        {
          id: "openai/gpt-5.4",
          context_length: 400000,
          pricing: {
            prompt: "0.0000025",
            completion: "0.000015",
            input_cache_read: "0.00000025",
          },
        },
        {
          id: "reseller/claude-sonnet-4.6",
          pricing: { prompt: "0.000009", completion: "0.00009" },
        },
        {
          id: "openai/reasoning-no-cache",
          context_length: 0.5,
          pricing: { prompt: "0.000004", completion: "0.000012" },
        },
        {
          id: "bad/overflow-price",
          pricing: { prompt: "1e305", completion: "0.00001" },
        },
      ],
    });

    // Negative sentinel is ignored; exact :free / :batch keep their tagged pricing without polluting bare keys
    expect(catalog["openrouter/auto"]).toBeUndefined();
    expect(catalog["openrouter/free"]).toEqual({
      in: 0,
      cached: 0,
      out: 0,
      context_window: 200000,
    });
    expect(catalog.free).toBeUndefined();
    expect(catalog["google/gemini-4-neon:batch"]?.in).toBe(1.5);
    expect(catalog["deepseek/deepseek-v4.1-flash:free"]?.in).toBe(0);
    expect(lookupModelPrice("deepseek-v4.1-flash", catalog)).toBeNull();

    // Canonical official vendor beats :batch, ~alias, and third-party reseller on bare lookup
    expect(lookupModelPrice("claude-sonnet-4-6", catalog)).toEqual({
      in: 3,
      cached: 0.3,
      cache_write: 3.75,
      out: 15,
      context_window: 1000000,
    });
    expect(lookupModelPrice("anthropic/claude-sonnet-4-6", catalog)).toEqual({
      in: 3,
      cached: 0.3,
      cache_write: 3.75,
      out: 15,
      context_window: 1000000,
    });
    expect(lookupModelPrice("gpt-5.4-2026-03-01", catalog)).toEqual({
      in: 2.5,
      cached: 0.25,
      out: 15,
      context_window: 400000,
    });
    expect(lookupModelPrice("gemini-4-neon-high", catalog)).toEqual({
      in: 3,
      cached: 0.15,
      cache_write: 3.75,
      out: 15,
      context_window: 1048576,
    });
    expect(lookupModelPrice("gemini-4-carbon-high", catalog)).toEqual({
      in: 4,
      cached: 0.2,
      out: 20,
      context_window: 1048576,
    });
    expect(lookupModelPrice("gemini-pro-orchestrator-neon", catalog)).toEqual({
      in: 3,
      cached: 0.15,
      cache_write: 3.75,
      out: 15,
      context_window: 1048576,
    });
    // `~` prefix stripped fallback without clobbering canonical entries
    expect(lookupModelPrice("deepseek-pro-latest", catalog)).toEqual({
      in: 0.3,
      cached: 0.3,
      out: 4.4,
      context_window: 1048576,
    });
    // Missing input_cache_read conservatively defaults to prompt price; fractional 0.5 context_length is ignored; overflow pricing rejected
    expect(catalog["bad/overflow-price"]).toBeUndefined();
    expect(lookupModelPrice("reasoning-no-cache", catalog)).toEqual({
      in: 4,
      cached: 4,
      out: 12,
    });

    // Local ~/.pi/agent/models.json remains read-only supported for user custom routes
    const homeDir = makeTempDir("kiln-pi-home-");
    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            apiKey: "secret-should-not-matter",
            models: [
              {
                id: "group/work",
                cost: { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
              },
              { id: "group/breach" },
            ],
          },
        },
      }),
      "utf8",
    );
    const localCat = loadLocalAgentPricingCatalog(homeDir);
    expect(lookupModelPrice("magpie/group/work", localCat)).toEqual({
      in: 2,
      cached: 0.1,
      cache_write: 2.5,
      out: 10,
    });
    expect(lookupModelPrice("magpie/group/breach", localCat)).toBeNull();
  });

  it("syncs configured role, local agent, historical, and custom models via OpenRouter only, invalidates legacy caches, and protects overrides", async () => {
    const kilnHome = makeTempDir();
    const homeDir = makeTempDir("kiln-sync-home-");
    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            models: [{ id: "group/work", cost: { input: 2, cacheRead: 0.1, output: 10 } }],
          },
        },
      }),
      "utf8",
    );

    const server = new KilndServer({ kilnHome, extensionsHomeDir: homeDir, port: 0 });
    servers.push(server);
    const store = server.store;

    // Seed a legacy models.dev disk cache to verify automatic migration to OpenRouter on sync
    fs.mkdirSync(path.dirname(store.paths.pricingCacheFile), { recursive: true });
    fs.writeFileSync(
      store.paths.pricingCacheFile,
      JSON.stringify({
        schema_version: 1,
        source: "models.dev",
        fetched_at: "2026-11-21T09:50:00.000Z",
        fetched_at_ms: Date.parse("2026-11-21T09:50:00.000Z"),
        catalog: { "gpt-5.4": { in: 99, cached: 99, out: 99 } },
      }),
      "utf8",
    );

    store.sqlite.upsertUsageTurn({
      run_id: "run-hist-1",
      turn_id: "turn-hist-1",
      task_id: "t-hist",
      agent: "pi",
      model: "anthropic/claude-sonnet-4-5-20250929",
      input_tokens: 1_000,
      cached_input_tokens: 200,
      output_tokens: 500,
      recorded_at: "2026-11-21T08:00:00.000Z",
    });
    store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            agent: "antigravity",
            model: "gemini-pro-orchestrator-neon",
            allow_full_access_fallback: true,
          },
          worker: { agent: "pi", model: "magpie/group/work", allow_full_access_fallback: true },
          reviewer: {
            agent: "antigravity",
            model: "gemini-4-neon-high",
            allow_full_access_fallback: false,
          },
          verifier: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
          triage: {
            agent: "antigravity",
            model: "claude-opus-5-5-high",
            fallback: { agent: "codex", model: "gpt-6.2-astra" },
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    store.writeConfig("pricing", {
      schema_version: 1,
      models: {
        "gpt-5.4": { in: 9.9, cached: 0.9, out: 39 },
        "stale-unused-gpt": { in: 1, cached: 0.1, out: 5 },
      },
      custom_models: ["gpt-5.4"],
    });

    const registry = new BackendRegistry();
    registry.register(
      new FakeBackend({
        backendId: "fake",
        models: {
          codex: [
            { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: ["medium"] },
            { id: "unused-catalog-model", label: "Unused Catalog Model", thinkingOptions: [] },
          ],
          pi: [{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", thinkingOptions: [] }],
        },
      }),
    );

    const fetchedUrls: string[] = [];
    let currentNow = Date.parse("2026-11-21T10:00:00.000Z");

    // 1. Legacy models.dev cache is ignored -> fetches OpenRouter directly
    const r1 = await syncModelPricing({
      store,
      backendRegistry: registry,
      homeDir,
      now: () => currentNow,
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        fetchedUrls.push(u);
        return jsonFetchRes({
          data: [
            {
              id: "openai/gpt-5.4",
              pricing: {
                prompt: "0.0000025",
                completion: "0.000015",
                input_cache_read: "0.00000025",
              },
            },
            {
              id: "openai/gpt-6.2-astra",
              pricing: {
                prompt: "0.000008",
                completion: "0.00004",
                input_cache_read: "0.0000004",
              },
            },
            {
              id: "openai/unused-catalog-model",
              pricing: { prompt: "0.000077", completion: "0.000077" },
            },
            {
              id: "anthropic/claude-sonnet-4-5",
              pricing: {
                prompt: "0.000003",
                completion: "0.000015",
                input_cache_read: "0.0000003",
              },
            },
            {
              id: "anthropic/claude-opus-5.5",
              pricing: {
                prompt: "0.000004",
                completion: "0.00002",
                input_cache_read: "0.0000002",
              },
            },
            {
              id: "google/gemini-4-neon",
              pricing: {
                prompt: "0.000003",
                completion: "0.000015",
                input_cache_read: "0.00000015",
              },
            },
          ],
        });
      }) as typeof fetch,
    });

    expect(fetchedUrls).toEqual([OPENROUTER_PRICING_URL]);
    expect(r1.source).toBe("openrouter");
    expect(r1.from_cache).toBe(false);
    expect(r1.preserved_overrides).toEqual(["gpt-5.4"]);
    expect(r1.unmatched_models).toEqual([]);
    expect(Object.keys(r1.pricing.models).sort()).toEqual([
      "anthropic/claude-sonnet-4-5-20250929",
      "claude-opus-5-5-high",
      "gemini-4-neon-high",
      "gemini-pro-orchestrator-neon",
      "gpt-5.4",
      "gpt-6.2-astra",
      "magpie/group/work",
    ]);
    expect(r1.pricing.models["gpt-5.4"]).toEqual({ in: 9.9, cached: 0.9, out: 39 });
    expect(r1.pricing.models["claude-opus-5-5-high"]).toEqual({ in: 4, cached: 0.2, out: 20 });
    expect(r1.pricing.models["gemini-4-neon-high"]).toEqual({ in: 3, cached: 0.15, out: 15 });
    expect(r1.pricing.models["gemini-pro-orchestrator-neon"]).toEqual({
      in: 3,
      cached: 0.15,
      out: 15,
    });
    expect(r1.pricing.models["magpie/group/work"]).toEqual({ in: 2, cached: 0.1, out: 10 });
    expect(r1.pricing.models["gpt-6.2-astra"]).toEqual({ in: 8, cached: 0.4, out: 40 });
    expect(r1.pricing.models["stale-unused-gpt"]).toBeUndefined();
    expect(r1.pricing.models["unused-catalog-model"]).toBeUndefined();
    expect(r1.pricing.models["gemini-2.5-flash"]).toBeUndefined();
    expect(isPricingSyncStale(r1.pricing, currentNow + 60_000)).toBe(false);

    // 2. Restore custom override within 24h -> hits OpenRouter disk cache with zero network requests!
    currentNow += 60 * 60 * 1000;
    const r2 = await syncModelPricing({
      store,
      backendRegistry: registry,
      homeDir,
      now: () => currentNow,
      request: { restore_model: "gpt-5.4" },
      fetchImpl: (async () => {
        throw new Error("network should not be called while cache is fresh");
      }) as unknown as typeof fetch,
    });
    expect(r2.source).toBe("openrouter");
    expect(r2.from_cache).toBe(true);
    expect(r2.pricing.custom_models).toBeUndefined();
    expect(r2.pricing.models["gpt-5.4"]).toEqual({ in: 2.5, cached: 0.25, out: 15 });

    // 3. HTTP 200 empty or sentinel-only OpenRouter payload fails closed to builtin + warning; legacy sync metadata marks stale
    const rEmpty = await syncModelPricing({
      store,
      backendRegistry: registry,
      homeDir,
      now: () => currentNow + 1_000,
      request: { force: true },
      fetchImpl: (async () =>
        jsonFetchRes({
          data: [{ id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } }],
        })) as typeof fetch,
    });
    expect(rEmpty.source).toBe("builtin");
    expect(rEmpty.warning).toContain("OpenRouter");
    expect(
      isPricingSyncStale(
        {
          schema_version: 1,
          models: {},
          sync: { source: "models.dev", synced_at: new Date(currentNow).toISOString() },
        },
        currentNow + 1_000,
      ),
    ).toBe(true);

    // 4. OpenRouter offline with force: true -> falls back cleanly to built-in offline baseline + warning
    const r3 = await syncModelPricing({
      store,
      backendRegistry: registry,
      homeDir,
      now: () => currentNow + 2_000,
      request: { force: true },
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(r3.source).toBe("builtin");
    expect(r3.warning).toContain("OpenRouter");
    expect(r3.warning).toContain("内置离线基线");
    expect(r3.pricing.models["gpt-5.4"]).toEqual(BUILTIN_MODEL_PRICING["gpt-5.4"]);
    expect(r3.pricing.models["claude-opus-5-5-high"]).toEqual(
      BUILTIN_MODEL_PRICING["claude-opus-5-5"],
    );
    expect(r3.pricing.models["gemini-pro-orchestrator-neon"]).toEqual(
      BUILTIN_MODEL_PRICING["gemini-4-neon"],
    );
  });

  it("handles POST /api/settings/pricing/sync HTTP endpoint and auto-syncs on PUT /api/settings/roles when cache exists", async () => {
    const kilnHome = makeTempDir();
    const homeDir = makeTempDir("kiln-http-home-");
    const server = new KilndServer({
      kilnHome,
      extensionsHomeDir: homeDir,
      port: 0,
      pricingFetchImpl: (async () =>
        jsonFetchRes({
          data: [
            {
              id: "openai/gpt-5.4",
              pricing: {
                prompt: "0.0000025",
                completion: "0.000015",
                input_cache_read: "0.00000025",
              },
            },
            {
              id: "anthropic/claude-opus-5.5",
              pricing: {
                prompt: "0.000004",
                completion: "0.00002",
                input_cache_read: "0.0000002",
              },
            },
          ],
        })) as typeof fetch,
    });
    servers.push(server);

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          worker: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
        },
      }),
    );

    const syncRes = await server.app.request("http://127.0.0.1:4310/api/settings/pricing/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    expect(syncRes.status).toBe(200);
    const body = (await syncRes.json()) as {
      ok: boolean;
      source: string;
      pricing: { models: Record<string, unknown> };
    };
    expect(body.ok).toBe(true);
    expect(body.source).toBe("openrouter");
    expect(body.pricing.models["gpt-5.4"]).toEqual({ in: 2.5, cached: 0.25, out: 15 });

    const updateRolesRes = await server.app.request("http://127.0.0.1:4310/api/settings/roster", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        makeRosterFromLegacyRoles({
          schema_version: 1,
          heterogeneous_review: true,
          roles: {
            worker: {
              agent: "antigravity",
              model: "claude-opus-5-5-high",
              allow_full_access_fallback: false,
            },
          },
        }),
      ),
    });
    expect(updateRolesRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    const refreshedPricing = server.store.readConfig("pricing");
    expect(refreshedPricing?.models["claude-opus-5-5-high"]).toEqual({
      in: 4,
      cached: 0.2,
      out: 20,
    });
    expect(refreshedPricing?.models["gpt-5.4"]).toBeUndefined();
  });
});

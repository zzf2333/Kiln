// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultWorkflowTemplates, type PricingConfig } from "@kiln/protocol/web";
import type { BootstrapResponse } from "../api/types";
import { App } from "../app";
import { formatPricingSyncSource } from "../state/pricing";

class MockEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SettingsView OpenRouter single-source sync & manual custom model flow", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("formats pricing sources accurately and supports OpenRouter sync plus manual custom model entry", async () => {
    expect(formatPricingSyncSource("openrouter")).toBe("OpenRouter");
    expect(formatPricingSyncSource("models.dev")).toBe("models.dev");
    expect(formatPricingSyncSource("litellm")).toBe("LiteLLM");
    expect(formatPricingSyncSource("builtin")).toBe("内置离线基线");

    let savedPricing: PricingConfig = {
      schema_version: 1,
      models: {},
    };

    const boot: BootstrapResponse = {
      version: "0.0.11",
      tasks: [],
      pendingDecisions: [],
      drafts: [],
      spaces: {
        local: {
          schema_version: 1,
          id: "local",
          name: "本机与临时",
          default_branch: "main",
          copy_untracked: [],
          clone_deps: [],
          freeze_patterns: [],
        },
      },
      limits: {
        schema_version: 1,
        max_concurrent_slots: 5,
        p0_extra_slot: true,
        max_waiting_wip: 5,
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_card_tokens: 250_000,
      },
      pricing: savedPricing,
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        byAgent: {},
        byModel: {},
      },
      runningCount: 0,
      providers: [],
      agents: [],
      settings: {
        limits: null,
        pricing: savedPricing,
        workflows: {
          schema_version: 1,
          default_template_id: "standard_dev",
          heterogeneous_review: false,
          default_autonomy: "cruise",
          stage_bindings: {
            implement: { provider: "codex", model: "gpt-6.2-sol" },
          },
          stage_fallbacks: {},
          allow_full_access_fallback: {},
          verifier_capabilities: ["cli"],
          deliver_mode: "kernel",
          templates: createDefaultWorkflowTemplates(),
        },
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/auth/status") {
          return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
        }
        if (url === "/api/bootstrap") {
          return jsonResponse({
            ...boot,
            pricing: savedPricing,
            settings: { ...boot.settings, pricing: savedPricing },
          });
        }
        if (url === "/api/settings/pricing/sync" && init?.method === "POST") {
          savedPricing = {
            schema_version: 1,
            models: { "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10 } },
            sync: { source: "openrouter", synced_at: "2026-12-08T07:00:00.000Z" },
          };
          return jsonResponse({
            ok: true,
            pricing: savedPricing,
            source: "openrouter",
            synced_at: "2026-12-08T07:00:00.000Z",
            from_cache: false,
            matched_models: ["gpt-6.2-sol"],
            unmatched_models: [],
            preserved_overrides: [],
          });
        }
        if (url === "/api/settings/pricing" && init?.method === "PUT") {
          savedPricing = JSON.parse(String(init.body)) as PricingConfig;
          return jsonResponse({ ok: true, section: "pricing", data: savedPricing });
        }
        return jsonResponse({ ok: true });
      }),
    );

    window.location.hash = "#view=settings&tab=pricing";
    render(<App />);

    await screen.findByRole("button", { name: "立即同步单价" });
    expect(screen.getByText(/自动从 OpenRouter 同步，自定义模型可手动填写/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "立即同步单价" }));
    await waitFor(() => expect(screen.getByText("OpenRouter")).toBeTruthy());

    // Add a custom model manually and edit its rate
    fireEvent.change(screen.getByPlaceholderText(/新增模型标识/), {
      target: { value: "my-proxy/custom-v1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加模型" }));
    await waitFor(() => expect(screen.getByText("my-proxy/custom-v1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "保存单价表" }));
    await waitFor(() => expect(savedPricing.custom_models).toEqual(["my-proxy/custom-v1"]));
  });
});

// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultWorkflowTemplates } from "@kiln/protocol/web";
import type { BootstrapResponse } from "../api/types";
import { App } from "../app";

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

function makeUnificationBootstrap(): BootstrapResponse {
  return {
    version: "0.0.11",
    tasks: [],
    pendingDecisions: [],
    drafts: [],
    spaces: {
      demo: {
        schema_version: 1,
        id: "demo",
        name: "Demo Repo",
        repo_path: "/tmp/demo",
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        default_accept_cmd: "pnpm test",
        freeze_patterns: [],
      },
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
    pricing: {
      schema_version: 1,
      models: { "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10 } },
      sync: { source: "openrouter", synced_at: "2026-12-08T07:00:00.000Z" },
    },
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
      pricing: {
        schema_version: 1,
        models: { "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10 } },
        sync: { source: "openrouter", synced_at: "2026-12-08T07:00:00.000Z" },
      },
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
}

describe("V7 visual unification across LedgerView, SettingsView, and InboxView", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/auth/status") {
          return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
        }
        if (url === "/api/bootstrap") {
          return jsonResponse(makeUnificationBootstrap());
        }
        if (url === "/api/improvements/summary") {
          return jsonResponse({
            ok: true,
            proposals: [],
            policyHistory: [],
            analytics: {
              schema_version: 1,
              generated_at: "2026-12-08T07:00:00.000Z",
              overall: {
                task_count: 4,
                first_pass_rate: 0.5,
                avg_rework_rounds: 1.5,
                cache_hit_rate: 0.75,
                median_cost_usd: 1.25,
              },
              by_role_model: [
                {
                  roster_role: "main_dev",
                  agent: "pi",
                  model: "group/work",
                  run_count: 4,
                  pass_rate: 0.75,
                  escalation_rate: 0,
                  cache_hit_rate: 0.8,
                  avg_cost_usd: 0.5,
                },
              ],
              by_workflow_preset: [
                {
                  preset: "standard_dev",
                  metrics: {
                    task_count: 4,
                    first_pass_rate: 0.5,
                    avg_rework_rounds: 1.5,
                    cache_hit_rate: 0.75,
                    median_cost_usd: 1.25,
                  },
                },
              ],
            },
          });
        }
        return jsonResponse({ ok: true });
      }),
    );
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders V7 frames, cards, and clean copy across LedgerView, SettingsView, and InboxView", async () => {
    window.location.hash = "#view=ledger";
    const { container } = render(<App />);

    await waitFor(() => expect(container.querySelector(".v7-ledger-page")).not.toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: "编排效能与回滚" }));
    await waitFor(() => expect(container.querySelectorAll(".v7-table-frame")).toHaveLength(2));
    expect(container.querySelector(".analytics-table.is-preset-table")).not.toBeNull();

    window.location.hash = "#view=settings&tab=providers";
    await waitFor(() => expect(container.querySelector(".v7-settings-page")).not.toBeNull());
    expect(container.textContent).not.toContain("`custom_models`");

    fireEvent.click(screen.getByRole("tab", { name: "项目空间" }));
    await waitFor(() => expect(container.querySelector(".spaces-table")).not.toBeNull());
    expect(container.querySelector(".v7-settings-card")).not.toBeNull();
    expect(container.querySelector(".v7-table-frame .spaces-table")).not.toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "限额与熔断" }));
    await waitFor(() => expect(container.querySelectorAll(".v7-settings-card")).toHaveLength(3));

    fireEvent.click(screen.getByRole("tab", { name: "模型单价" }));
    await waitFor(() =>
      expect(container.querySelector(".v7-table-frame .pricing-table")).not.toBeNull(),
    );

    window.location.hash = "#view=inbox";
    await waitFor(() => expect(container.querySelector(".v7-inbox-page")).not.toBeNull());
  });
});

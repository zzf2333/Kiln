// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultWorkflowTemplates } from "@kiln/protocol/web";
import type { BootstrapResponse } from "../api/types";
import { App } from "../app";
import { formatBoardRef } from "../components/boardDigest";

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

function makeBoardBootstrap(): BootstrapResponse {
  return {
    version: "0.0.11",
    tasks: [
      {
        id: "t-done-sha",
        space: "kiln",
        parent_id: null,
        title: "v0.2.0 发版前置收口（变更日志、发版 CI 对齐、抖动测试与文档修复）",
        priority: "P1",
        effective_priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        status: "done",
        stage: null,
        round: null,
        active_run_id: null,
        contract_version: 1,
        depends_on: [],
        created_at: "2026-12-08T01:00:00.000Z",
        updated_at: "2026-12-08T02:00:00.000Z",
        tokens: {
          input_tokens: 1200,
          cached_input_tokens: 9600,
          output_tokens: 240,
          total_tokens: 11040,
        },
        cost_usd: 0.08,
        delivered_ref: "a6950f94e2a37627079666910123456789abcdef",
        done_digest: { gate_passed: true, evidence_count: 1, cache_saved_pct: 96 },
      },
    ],
    pendingDecisions: [],
    drafts: [],
    spaces: {
      kiln: {
        schema_version: 1,
        id: "kiln",
        name: "Kiln",
        repo_path: "/tmp/kiln",
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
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
    pricing: { schema_version: 1, models: {} },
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
      pricing: null,
      workflows: {
        schema_version: 1,
        default_template_id: "standard_dev",
        heterogeneous_review: false,
        default_autonomy: "cruise",
        stage_bindings: {},
        stage_fallbacks: {},
        allow_full_access_fallback: {},
        verifier_capabilities: ["cli"],
        deliver_mode: "kernel",
        templates: createDefaultWorkflowTemplates(),
      },
    },
  };
}

describe("BoardView V7 single-screen lanes and ref formatting", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/auth/status") {
          return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
        }
        if (url === "/api/bootstrap") {
          return jsonResponse(makeBoardBootstrap());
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

  it("formats long git SHAs while keeping named refs intact and renders 4 semantic board lanes", async () => {
    expect(formatBoardRef("a6950f94e2a37627079666910123456789abcdef")).toBe("a6950f94");
    expect(formatBoardRef("main@abc123")).toBe("main@abc123");
    expect(formatBoardRef("abc1234")).toBe("abc1234");

    window.location.hash = "#view=board";
    const { container } = render(<App />);

    await waitFor(() => {
      expect(container.querySelector('[data-col-status="done"]')).not.toBeNull();
    });

    const waitingCol = container.querySelector('[data-col-status="waiting"]')!;
    const activeCol = container.querySelector('[data-col-status="active"]')!;
    const externalCol = container.querySelector('[data-col-status="external"]')!;
    const doneCol = container.querySelector('[data-col-status="done"]')!;

    expect(waitingCol.getAttribute("data-col-has-items")).toBe("false");
    expect(activeCol.getAttribute("data-col-has-items")).toBe("false");
    expect(externalCol.getAttribute("data-col-has-items")).toBe("false");
    expect(doneCol.getAttribute("data-col-has-items")).toBe("true");

    const titleHeading = screen.getByRole("heading", {
      name: "v0.2.0 发版前置收口（变更日志、发版 CI 对齐、抖动测试与文档修复）",
    });
    expect(titleHeading.getAttribute("title")).toBe(
      "v0.2.0 发版前置收口（变更日志、发版 CI 对齐、抖动测试与文档修复）",
    );

    const shortRefEl = container.querySelector(
      '[title="a6950f94e2a37627079666910123456789abcdef"]',
    )!;
    expect(shortRefEl).not.toBeNull();
    expect(shortRefEl.textContent).toBe("a6950f94");
  });
});

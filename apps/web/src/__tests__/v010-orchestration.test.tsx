// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createDefaultWorkflowTemplates } from "@kiln/protocol/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BootstrapResponse,
  ProvidersConfig,
  RosterConfig,
  TaskDetailResponse,
  WorkflowsConfig,
} from "../api/types";
import { App } from "../app";
import { DetailActiveRunStage } from "../components/detail/DetailActiveRunStage";
import { applyQuickTierLineup } from "../components/WorkflowQuickTierBar";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

class MockEventSource {
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(readonly url: string) {}
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

function makeDefaultWorkflows(): WorkflowsConfig {
  return {
    schema_version: 1,
    default_template_id: "standard_dev",
    heterogeneous_review: true,
    stage_bindings: {},
    stage_fallbacks: {},
    allow_full_access_fallback: {},
    verifier_capabilities: ["cli"],
    deliver_mode: "kernel",
    templates: createDefaultWorkflowTemplates(),
  };
}

function makeProviders(): ProvidersConfig {
  return {
    schema_version: 1,
    providers: [
      {
        id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        enabled: true,
        command: "claude",
        args: ["-p"],
        env: {},
        custom_models: ["claude-opus-4-6"],
      },
      {
        id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        enabled: true,
        command: "codex",
        args: ["app-server"],
        env: {},
        custom_models: ["gpt-5.4"],
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        enabled: true,
        command: "gemini",
        args: ["--experimental-acp"],
        env: {},
        custom_models: ["gemini-2.5-flash"],
      },
    ],
  };
}

function makeBootstrap(workflows?: WorkflowsConfig): BootstrapResponse {
  const wf = workflows ?? makeDefaultWorkflows();
  const baseCaps = {
    interactiveChat: true,
    approvals: false,
    mcpInjection: true,
    usageCacheBreakdown: true,
    interrupt: true,
  };
  return {
    version: "0.0.9",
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
    ledgers: {},
    agents: [
      {
        id: "claude",
        label: "Claude Code",
        backendId: "composite",
        models: [{ id: "claude-opus-4-6", label: "Claude Opus 4.6" }],
        capabilities: baseCaps,
        modes: [{ id: "plan", label: "Plan" }],
      },
      {
        id: "codex",
        label: "Codex CLI",
        backendId: "composite",
        models: [{ id: "gpt-5.4", label: "GPT 5.4" }],
        capabilities: baseCaps,
        modes: [{ id: "read-only", label: "Read Only" }],
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        backendId: "composite",
        models: [{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" }],
        capabilities: baseCaps,
        modes: [{ id: "read-only", label: "Read Only" }],
      },
    ],
    backends: [{ backendId: "composite", connected: true }],
    providers: [
      {
        provider_id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        status: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
      },
      {
        provider_id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        status: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
      },
      {
        provider_id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        status: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
      },
    ],
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      byAgent: {},
      byModel: {},
      byAgentModel: {},
    },
    runningCount: 0,
    roles: { schema_version: 1, heterogeneous_review: true, roles: {} },
    limits: {
      schema_version: 1,
      max_concurrent_slots: 4,
      p0_extra_slot: true,
      max_waiting_wip: 6,
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_card_tokens: 2_000_000,
      stall_timeout_sec: 180,
    },
    pricing: { schema_version: 1, models: {} },
    settings: {
      roles: { schema_version: 1, heterogeneous_review: true, roles: {} },
      providers: makeProviders(),
      roster: {
        schema_version: 2,
        heterogeneous_review: true,
        pm_policy: {
          enabled: true,
          allow_auto_tester: true,
          prefer_unthrottled: true,
          require_review_for_core: true,
        },
        roster: {},
      } as unknown as RosterConfig,
      workflows: wf,
      limits: {
        schema_version: 1,
        max_concurrent_slots: 4,
        p0_extra_slot: true,
        max_waiting_wip: 6,
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_card_tokens: 2_000_000,
        stall_timeout_sec: 180,
      },
      pricing: { schema_version: 1, models: {} },
    },
  };
}

describe("v0.0.10 WorkflowQuickTierBar & Slice 1 UI", () => {
  beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("fetch", vi.fn());
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("applyQuickTierLineup maps Flagship/Primary/Fast to all stages and protects heterogeneous review fallback", () => {
    const base = makeDefaultWorkflows();
    const mapped = applyQuickTierLineup(base, {
      flagship: { provider: "claude", model: "claude-opus-4-6" },
      primary: { provider: "codex", model: "gpt-5.4" },
      fast: { provider: "gemini", model: "gemini-2.5-flash" },
    });

    expect(mapped.stage_bindings.plan).toEqual({
      provider: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    });
    expect(mapped.stage_bindings.advisor?.provider).toBe("claude");
    expect(mapped.stage_bindings.review?.provider).toBe("claude");
    expect(mapped.stage_bindings.implement).toEqual({
      provider: "codex",
      model: "gpt-5.4",
      effort: "medium",
    });
    expect(mapped.stage_bindings.accept?.provider).toBe("codex");
    expect(mapped.stage_bindings.research).toEqual({
      provider: "gemini",
      model: "gemini-2.5-flash",
      effort: "low",
    });
    expect(mapped.stage_bindings.triage?.provider).toBe("gemini");
    expect(mapped.stage_bindings.retro?.provider).toBe("gemini");

    const samePrimaryMapped = applyQuickTierLineup(base, {
      flagship: { provider: "codex", model: "gpt-5.4" },
      primary: { provider: "codex", model: "gpt-5.4" },
      fast: { provider: "gemini", model: "gemini-2.5-flash" },
    });
    expect(samePrimaryMapped.stage_fallbacks.review?.[0]).toEqual({
      provider: "gemini",
      model: "gemini-2.5-flash",
      effort: "high",
    });
  });

  it("renders WorkflowQuickTierBar atop WorkflowView and fills vertical pipeline nodes cleanly", async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    fetchMock.mockImplementation(async (url) => {
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(makeBootstrap());
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=workflow";
    const { container } = render(<App />);

    await waitFor(() => {
      expect(container.querySelector('[data-wf-quick-tier-bar="true"]')).toBeTruthy();
    });

    const bar = container.querySelector('[data-wf-quick-tier-bar="true"]') as HTMLElement;
    const selectOption = async (comboLabel: string, value: string) => {
      fireEvent.click(within(bar).getByLabelText(comboLabel));
      const listbox = await screen.findByRole("listbox", { name: comboLabel });
      const opt = within(listbox)
        .getAllByRole("option")
        .find((el) => el.getAttribute("data-value") === value);
      if (!opt) throw new Error(`Missing option ${value}`);
      fireEvent.click(opt);
    };

    await selectOption("旗舰脑模型", "claude:::claude-opus-4-6");
    await selectOption("主力手模型", "codex:::gpt-5.4");
    await selectOption("快手模型", "gemini:::gemini-2.5-flash");

    fireEvent.click(within(bar).getByRole("button", { name: "一键填满流程" }));

    await waitFor(() => {
      const implementNode = container.querySelector('[data-wf-node="implement"]');
      const advisorNode = container.querySelector('[data-wf-node="advisor"]');
      expect(implementNode?.textContent).toContain("gpt-5.4");
      expect(advisorNode?.textContent).toContain("claude-opus-4-6");
    });
  });

  it("CommandPalette (Cmd+K) dispatches express task via Cmd+Enter and falls back to IntakeView on 409 clarify", async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const expressBodies: unknown[] = [];
    let callCount = 0;

    fetchMock.mockImplementation(async (url, init) => {
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(makeBootstrap());
      }
      if (url === "/api/tasks/express" && init?.method === "POST") {
        expressBodies.push(JSON.parse(String(init.body)));
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({
            ok: true,
            card: { id: "t-exp-1", title: "极速修复按钮", space: "demo", autonomy: "overnight" },
            state: { status: "queued", stage: "implement" },
          });
        }
        return jsonResponse(
          {
            error: "express_requires_clarification",
            reason: "ambiguous_or_missing_space",
            message: "请确认目标项目空间",
          },
          409,
        );
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=board";
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "总览" })).toBeTruthy();
    });

    // Open CommandPalette with Cmd+K
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    const paletteInput = await screen.findByPlaceholderText(/极速直发/);
    fireEvent.change(paletteInput, { target: { value: "极速修复按钮" } });

    const expressBar = document.querySelector('[data-palette-express="true"]') as HTMLElement;
    expect(expressBar).toBeTruthy();
    fireEvent.click(within(expressBar).getByRole("radio", { name: "夜航" }));
    fireEvent.keyDown(paletteInput, { key: "Enter", metaKey: true });

    await waitFor(() => {
      expect(expressBodies).toHaveLength(1);
    });
    expect(expressBodies[0]).toMatchObject({
      prompt: "极速修复按钮",
      preset: "quick",
      autonomy: "overnight",
    });

    // 409 express_requires_clarification falls back to IntakeView with prompt prefilled
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    const input2 = await screen.findByPlaceholderText(/极速直发/);
    fireEvent.change(input2, { target: { value: "跨模块权限重构需求" } });
    fireEvent.click(screen.getByRole("button", { name: /作为极速任务直发/ }));

    await waitFor(() => {
      expect(window.location.hash).toContain("view=intake");
    });
    await waitFor(() => {
      const intakeBox = document.querySelector("textarea") as HTMLTextAreaElement | null;
      expect(intakeBox?.value).toContain("跨模块权限重构需求");
    });
  });

  it("renders DoneCardDigestRow on BoardView done cards and Instant Steer controls in DetailActiveRunStage", async () => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const base = makeBootstrap();
    base.tasks = [
      {
        id: "t-done-1",
        space: "local",
        parent_id: null,
        title: "已验收交付卡片",
        priority: "P1",
        effective_priority: "P1",
        track: "L2",
        workspace_mode: "scratch_dir",
        status: "done",
        stage: null,
        round: null,
        active_run_id: null,
        contract_version: 1,
        depends_on: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        tokens: {
          input_tokens: 1000,
          cached_input_tokens: 450,
          output_tokens: 120,
          total_tokens: 1570,
        },
        cost_usd: 0.02,
        delivered_ref: "main@abc123",
        done_digest: { gate_passed: true, evidence_count: 3, cache_saved_pct: 42 },
      },
    ];
    fetchMock.mockImplementation(async (url) => {
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(base);
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=board";
    const { container } = render(<App />);
    await waitFor(() => {
      expect(container.querySelector('[data-done-digest="true"]')).toBeTruthy();
    });
    const digest = container.querySelector('[data-done-digest="true"]')!;
    expect(digest.textContent).toContain("门禁通过");
    expect(digest.textContent).toContain("验收截图 3 张");
    expect(digest.textContent).toContain("42%");
    expect(container.textContent).toContain("main@abc123");

    cleanup();
    const steerCalls: Array<{ message: string; interrupt: boolean }> = [];
    const cardDetail: TaskDetailResponse = {
      card: {
        schema_version: 1,
        id: "t-live-1",
        title: "Live Task",
        space: "local",
        priority: "P1",
        track: "L1",
        workspace_mode: "scratch_dir",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "g",
          end: "e",
          accept_cmd: "echo ok",
          accept_files_hash: "pending",
          scope: ["."],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100000 },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      state: {
        status: "running",
        stage: "implement",
        round: 1,
        activeRunId: "run-1",
        contractVersion: 1,
        priority: "P1",
        effectivePriority: "P1",
        track: "L1",
        updatedAt: new Date().toISOString(),
      },
      pendingDecision: null,
      ledgerProposals: [],
      usageTurns: [],
      usage: {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        byAgent: {},
        byModel: {},
      },
      brief: "# b",
      plan: "",
      research: "",
      decisions: "",
      runs: [
        {
          dirName: "001-implement",
          meta: {
            schema_version: 1,
            run_id: "run-1",
            task_id: "t-live-1",
            contract_version: 1,
            stage: "implement",
            round: 1,
            role: "worker",
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            session_ref: { backendId: "fake", sessionId: "s-1" },
            started_at: new Date().toISOString(),
          },
          events: [],
          eventsCount: 0,
          handoff: null,
          receipt: null,
          gate: null,
        },
      ],
    };
    const normRuns = normalizeTaskRuns(cardDetail, Date.now());
    render(
      <DetailActiveRunStage
        detail={cardDetail}
        normalizedRuns={normRuns}
        selectedIdx={0}
        selectedRun={normRuns[0]}
        authMode="local"
        rosterNames={{}}
        showHandoff={false}
        showRawEvents={false}
        onToggleRawEvents={() => {}}
        onSelectRun={() => {}}
        onOpenRunTui={() => {}}
        onQuickSteer={async (message, interrupt) => {
          steerCalls.push({ message, interrupt });
          return true;
        }}
      />,
    );

    const input = screen.getByLabelText("中途纠偏指令");
    fireEvent.change(input, { target: { value: "即时切入测试" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    await waitFor(() => {
      expect(steerCalls).toEqual([{ message: "即时切入测试", interrupt: true }]);
    });

    fireEvent.change(input, { target: { value: "按钮点击切入" } });
    fireEvent.click(screen.getByRole("button", { name: "即时切入" }));
    await waitFor(() => {
      expect(steerCalls).toHaveLength(2);
      expect(steerCalls[1]).toEqual({ message: "按钮点击切入", interrupt: true });
    });
  });
});

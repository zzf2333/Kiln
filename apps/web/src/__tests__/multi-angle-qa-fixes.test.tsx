// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_ROSTER_ROLE_IDS,
  buildWorkflowPreset,
  createDefaultWorkflowTemplates,
  type BuiltinRosterRoleId,
  type ProvidersConfig,
  type RosterEntry,
} from "@kiln/protocol/web";
import type { BootstrapResponse, TaskDetailResponse } from "../api/types";
import { App } from "../app";
import { DecisionBox } from "../components/DecisionBox";
import { KilnWebStore, StoreContext } from "../state/store";

type MockFetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeProvidersConfig(): ProvidersConfig {
  return {
    schema_version: 1,
    providers: [
      {
        id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        enabled: true,
        command: "codex",
        args: ["app-server"],
        env: {},
        custom_models: [],
      },
      {
        id: "pi",
        label: "Pi Coding Agent",
        adapter: "pi_rpc",
        enabled: true,
        command: "pi",
        args: ["--mode", "rpc"],
        env: {},
        custom_models: [],
      },
    ],
  };
}

function makeReadyRoster(): Record<string, RosterEntry> {
  const out: Record<string, RosterEntry> = {};
  for (const id of BUILTIN_ROSTER_ROLE_IDS as readonly BuiltinRosterRoleId[]) {
    out[id] = {
      group: id === "pm" || id === "main_dev" || id === "reviewer" ? "core" : "specialist",
      name: id,
      stage:
        id === "pm"
          ? "intake"
          : id === "main_dev" || id === "fast_fix"
            ? "implement"
            : id === "reviewer"
              ? "review"
              : "implement",
      secondary_stages: [],
      perm: id === "reviewer" ? "read_only" : "workspace_write",
      enabled: id === "pm" || id === "main_dev" || id === "reviewer",
      traits: id,
      mode: "agent",
      ...(id === "pm" || id === "main_dev" || id === "reviewer"
        ? { primary: { provider: "codex", model: "gpt-5.4" } }
        : {}),
      fallbacks: [],
      allow_full_access_fallback: false,
      builtin: true,
    };
  }
  return out;
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  const provCfg = makeProvidersConfig();
  return {
    version: "0.0.8",
    tasks: [],
    pendingDecisions: [],
    drafts: [],
    spaces: {
      demo: {
        schema_version: 1,
        id: "demo",
        name: "demo",
        repo_path: "/tmp/demo",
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
    roles: {
      schema_version: 1,
      heterogeneous_review: false,
      roles: {
        intake: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
        worker: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
        reviewer: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
      },
    },
    roster: {
      schema_version: 2,
      heterogeneous_review: false,
      pm_orchestration: {
        enabled: true,
        allow_auto_tester: true,
        prefer_unthrottled: true,
        require_review_for_core: true,
      },
      roster: makeReadyRoster(),
    },
    workflows: {
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      stage_bindings: {
        intake: { provider: "codex", model: "gpt-5.4" },
        implement: { provider: "codex", model: "gpt-5.4" },
        review: { provider: "codex", model: "gpt-5.4" },
      },
      stage_fallbacks: {},
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli"],
      deliver_mode: "kernel",
      templates: createDefaultWorkflowTemplates(),
    },
    settings: {
      roles: { schema_version: 1, heterogeneous_review: false, roles: {} },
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
      providers: provCfg,
    },
    providers: [
      {
        provider_id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        status: "ready",
        cooldown_until: null,
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
      {
        provider_id: "pi",
        label: "Pi Coding Agent",
        adapter: "pi_rpc",
        status: "unavailable",
        cooldown_until: null,
        detail: "Pi 本地推理服务未启动或无法连接 (127.0.0.1:59123)",
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
    ],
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
    agents: [
      {
        id: "codex",
        label: "Codex CLI",
        modes: [],
        capabilities: {
          interactiveChat: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
        },
      },
    ],
    backends: [],
    ...overrides,
  };
}

describe("MULTI-ANGLE QA UI fixes", () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  const sseListeners = new Map<string, Array<(ev: MessageEvent<string>) => void>>();

  class MockEventSource {
    onmessage: ((ev: MessageEvent<string>) => void) | null = null;
    onerror: (() => void) | null = null;
    onopen: (() => void) | null = null;
    addEventListener(type: string, cb: (ev: MessageEvent<string>) => void): void {
      const list = sseListeners.get(type) ?? [];
      list.push(cb);
      sseListeners.set(type, list);
    }
    removeEventListener(type: string, cb: (ev: MessageEvent<string>) => void): void {
      const list = sseListeners.get(type) ?? [];
      sseListeners.set(
        type,
        list.filter((fn) => fn !== cb),
      );
    }
    close(): void {}
  }

  function emitSse(type: string, payload: unknown): void {
    const ev = { data: JSON.stringify(payload) } as MessageEvent<string>;
    for (const cb of sseListeners.get(type) ?? []) {
      cb(ev);
    }
  }

  function installMockFetch(handler: MockFetchHandler): void {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (rawUrl === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true });
      }
      return await handler(rawUrl, init);
    }) as unknown as typeof fetch;
  }

  beforeEach(() => {
    window.location.hash = "";
    window.localStorage.clear();
    sseListeners.clear();
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
    vi.restoreAllMocks();
  });

  it("renders '尚未开放' instead of 'M2+', warms weak-accept grep commands, forwards require_review, and refreshes spaces/remote_devices via catalog.changed SSE", async () => {
    let boot = makeBootstrap();
    let remoteDevices: Array<{
      id: string;
      label: string;
      created_at: string;
      last_seen_at: string;
    }> = [];
    let committedBody: Record<string, unknown> | null = null;

    installMockFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      if (url === "/api/bootstrap" && method === "GET") return jsonResponse(boot);
      if (url.startsWith("/api/agents"))
        return jsonResponse({ ok: true, agents: boot.agents, backends: [] });
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url === "/api/settings/providers")
        return jsonResponse({ ok: true, data: boot.settings?.providers });
      if (url === "/api/settings/workflows")
        return jsonResponse({ ok: true, data: boot.workflows });
      if (url === "/api/settings/roster") return jsonResponse({ ok: true, data: boot.roster });
      if (url === "/api/settings/remote") {
        return jsonResponse({
          ok: true,
          remote: {
            schema_version: 1,
            enabled: false,
            remote_port: 4311,
            keep_awake_on_ac: false,
            notifications: {
              enabled: false,
              channel: "webhook",
              url: "",
              priorities: ["P0", "P1"],
            },
          },
          runtime: { listening: false, port: null, baseUrl: null },
          activeDeviceCount: remoteDevices.length,
        });
      }
      if (url === "/api/remote/devices") {
        return jsonResponse({ ok: true, devices: remoteDevices });
      }
      if (url === "/api/remote/tailscale") {
        return jsonResponse({ ok: true, installed: false, running: false, url: null });
      }
      if (url.startsWith("/api/chat/commands")) {
        return jsonResponse({ ok: true, commands: [], mcpServers: [] });
      }
      if (url === "/api/drafts" && method === "POST") {
        return jsonResponse(
          {
            ok: true,
            draft: {
              id: "d-req-1",
              title: "README 任务",
              space: "demo",
              priority: "P2",
              track: "L2",
              workspace_mode: "git_worktree",
              depends_on: [],
              workflow: buildWorkflowPreset("standard_dev"),
              contract: {
                goal: "README",
                end: "done",
                accept_cmd: "grep -q hi README.md",
                scope: ["README.md"],
                require_review: true,
              },
              created_at: "2026-11-29T02:00:00Z",
              updated_at: "2026-11-29T02:00:00Z",
            },
          },
          201,
        );
      }
      if (url.startsWith("/api/drafts/") && url.endsWith("/commit") && method === "POST") {
        committedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse(
          {
            ok: true,
            card: {
              id: "t-req-1",
              title: "README 任务",
              space: "demo",
              priority: "P2",
              track: "L2",
              workspace_mode: "git_worktree",
              depends_on: [],
              workflow: buildWorkflowPreset("standard_dev"),
              contract_version: 1,
              contract: committedBody.contract,
              limits: boot.limits,
              created_at: "2026-11-29T02:00:00Z",
              updated_at: "2026-11-29T02:00:00Z",
            },
            state: {
              status: "queued",
              stage: "implement",
              round: 1,
              activeRunId: null,
              priority: "P2",
              effectivePriority: "P2",
              contractVersion: 1,
              updatedAt: "2026-11-29T02:00:00Z",
            },
          },
          201,
        );
      }
      return jsonResponse({ ok: true });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getAllByText("尚未开放").length).toBe(2);
    });
    expect(screen.queryByText("M2+")).toBeNull();

    // Verify catalog.changed(remote_devices) auto-refreshes paired device list in RemoteSettingsPanel
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "远程访问" }));
    await waitFor(() => {
      expect(screen.queryByText("iPhone 实测设备")).toBeNull();
    });
    remoteDevices = [
      {
        id: "dev-99",
        label: "iPhone 实测设备",
        created_at: "2026-11-29T03:00:00Z",
        last_seen_at: "2026-11-29T03:00:00Z",
      },
    ];
    emitSse("catalog.changed", {
      seq: 1,
      type: "catalog.changed",
      scope: "remote_devices",
      at: "2026-11-29T03:00:01Z",
    });
    await waitFor(() => {
      expect(screen.getByText("iPhone 实测设备")).toBeTruthy();
    });

    // Verify catalog.changed(spaces) auto-updates sidebar spaces without page reload
    boot = makeBootstrap({
      spaces: {
        ...boot.spaces,
        cli_proj: {
          schema_version: 1,
          id: "cli_proj",
          name: "cli_proj",
          repo_path: "/tmp/cli_proj",
          default_branch: "main",
          copy_untracked: [],
          clone_deps: [],
          freeze_patterns: [],
        },
      },
    });
    emitSse("catalog.changed", {
      seq: 2,
      type: "catalog.changed",
      scope: "spaces",
      at: "2026-11-29T03:00:02Z",
    });
    await waitFor(() => {
      expect(screen.getByText("cli_proj")).toBeTruthy();
    });

    // Verify IntakeView weak acceptance warning & require_review forwarding
    fireEvent.click(screen.getAllByRole("button", { name: /新需求/ })[0]!);
    fireEvent.click(screen.getByRole("tab", { name: /立项设置/ }));
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "README 任务" } });
    fireEvent.click(screen.getByRole("button", { name: "手动编辑" }));
    fireEvent.change(screen.getByLabelText("交付终点"), { target: { value: "补充说明" } });
    fireEvent.change(screen.getByLabelText("验收命令"), {
      target: { value: "grep -q hi README.md" },
    });
    fireEvent.change(screen.getByLabelText("可改范围"), { target: { value: "README.md" } });
    await waitFor(() => {
      expect(document.querySelector('[data-weak-accept-warn="true"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByLabelText("必经独立内容审查"));
    fireEvent.click(screen.getByRole("button", { name: "＋ 创建新任务" }));
    await waitFor(() => {
      expect(committedBody).toBeTruthy();
    });
    expect((committedBody!.contract as { require_review?: boolean }).require_review).toBe(true);
  });

  it("renders honest gate vs self-reported receipt labels in DetailView, skipped fast-forward chip, and localized DecisionBox", async () => {
    const now = "2026-11-29T03:00:00Z";
    const taskDetail: TaskDetailResponse = {
      card: {
        schema_version: 1,
        id: "t-detail-1",
        title: "文档交付核查",
        space: "demo",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: buildWorkflowPreset("standard_dev"),
        contract_version: 1,
        contract: {
          goal: "文档交付",
          end: "README 完成",
          accept_cmd: "grep -q '从这里开始' README.md",
          accept_files_hash: "pending",
          scope: ["README.md"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          require_review: false,
          external_actions: "ask",
        },
        limits: {
          retries_per_stage: 2,
          review_rounds: 2,
          advisor_calls: 1,
          max_tokens: 250000,
        },
        created_at: now,
        updated_at: now,
      },
      state: {
        status: "done",
        stage: "deliver",
        round: 1,
        activeRunId: null,
        priority: "P2",
        effectivePriority: "P2",
        track: "L2",
        contractVersion: 1,
        updatedAt: now,
      },
      stateEvents: [
        { type: "queued", at: now },
        {
          type: "stage_fast_forwarded",
          at: now,
          contract_version: 1,
          skipped_stage: "review",
          skipped_step_index: 2,
          to_stage: "deliver",
          to_step_index: 4,
          reason: "docs_only",
          changed_paths: ["README.md"],
        },
        { type: "done", at: now, deliver_ref: "abc1234" },
      ],
      decisions: "",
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
      brief: "# Brief",
      retro: {
        report: {
          schema_version: 1,
          task_id: "t-detail-1",
          space: "demo",
          terminal_status: "done",
          mode: "deterministic",
          high_signal: false,
          signals: [],
          metrics: {
            total_runs: 1,
            rework_rounds: 0,
            retries_count: 0,
            review_rejections: 0,
            accept_failures: 0,
            escalations_count: 0,
            track_escalated_to_l2: false,
            steer_count: 0,
            contract_updates: 0,
            dispatch_failures: 2,
            human_decisions: 2,
            first_pass: false,
            cache_hit_rate: 0.4,
            total_cost_usd: 0,
          },
          attributions: [],
          summary: "执行阶段一次通过（1 次运行），期间曾经历 2 次启动前派发阻断与 2 次人工恢复。",
          proposal_ids: [],
          generated_at: now,
        },
        markdown: "# RETRO",
      },
      runs: [
        {
          dirName: "001-implement-r1-v1-run1",
          meta: {
            schema_version: 1,
            run_id: "run-1",
            task_id: "t-detail-1",
            stage: "implement",
            round: 1,
            role: "worker",
            contract_version: 1,
            backend_id: "composite",
            agent: "pi",
            model: "local/qwen3-4b",
            session_ref: { backendId: "composite", sessionId: "s-1" },
            started_at: now,
          },
          handoff: null,
          receipt: `---\nrun_id: run-1\ncontract_version: 1\noutcome: completed\n---\n## 改动说明\n补充说明`,
          gate: {
            schema_version: 1,
            run_id: "run-1",
            contract_version: 1,
            schema_ok: true,
            scope_ok: true,
            artifacts_ok: true,
            out_of_scope_paths: [],
            frozen_files_changed: [],
            accept_exit_code: 0,
            accept_duration_ms: 12,
            accept_cmd: "grep -q '从这里开始' README.md",
            accept_output: "",
            escalated_to_l2: false,
            checked_at: now,
          },
          events: [],
          eventsCount: 0,
        },
      ],
    };

    const boot = makeBootstrap({
      tasks: [
        {
          id: "t-detail-1",
          space: "demo",
          parent_id: null,
          title: "文档交付核查",
          priority: "P2",
          effective_priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("standard_dev"),
          status: "done",
          stage: "deliver",
          round: 1,
          active_run_id: null,
          contract_version: 1,
          depends_on: [],
          created_at: now,
          updated_at: now,
          tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          cost_usd: 0,
          summary: "文档交付",
        },
      ],
    });

    installMockFetch(async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url.startsWith("/api/tasks/t-detail-1")) return jsonResponse(taskDetail);
      if (url.startsWith("/api/agents"))
        return jsonResponse({ ok: true, agents: boot.agents, backends: [] });
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      return jsonResponse({ ok: true });
    });

    window.location.hash = "";
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("文档交付核查")).toBeTruthy();
    });
    fireEvent.click(screen.getByText("文档交付核查"));
    await waitFor(() => {
      expect(screen.getByText("Kiln 门禁执行记录（内核隔离实测 · GATE.yaml）")).toBeTruthy();
    });
    expect(screen.getByText("已跳过：独立审查 + 真实验收")).toBeTruthy();
    expect(screen.getByText("（内核实测标准输出为空，命令静默退出 0）")).toBeTruthy();
    expect(screen.getByText("阶段回执（Agent 自报 · RECEIPT.md）")).toBeTruthy();
    expect(screen.getByText("启动前派发阻断")).toBeTruthy();

    // Verify DecisionBox localization + switch provider action on missing reviewer receipt
    cleanup();
    const boxStore = new KilnWebStore();
    render(
      <StoreContext.Provider value={boxStore}>
        <DecisionBox
          decision={{
            id: "dec-pi",
            task_id: "t-detail-1",
            contract_version: 1,
            reason: "Missing reviewer RECEIPT.md",
            category: "stage_failure_escalation",
            question: "任务未能产出合规回执（Missing reviewer RECEIPT.md）。",
            options: [
              {
                id: "opt-retry-stage",
                label: "切换底座后重试「独立审查」",
                action: "resume",
                target_stage: "review",
                recommended: false,
              },
              {
                id: "opt-ext",
                label: "转交外部",
                action: "return_external",
                recommended: false,
              },
            ],
            created_at: now,
          }}
          onSubmit={async () => true}
        />
      </StoreContext.Provider>,
    );
    expect(screen.getByText(/阶段异常升级/)).toBeTruthy();
    expect(screen.getByText(/独立审查阶段未产出合规回执/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "前往工作流切换底座" })).toBeTruthy();
    expect(screen.getByText("return_external")).toBeTruthy();
  });
});

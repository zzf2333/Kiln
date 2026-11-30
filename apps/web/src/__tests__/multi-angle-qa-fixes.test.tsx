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
      expect(screen.getAllByRole("button", { name: "总览" }).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("尚未开放")).toBeNull();
    expect(screen.queryByText("执行台")).toBeNull();
    expect(screen.queryByText("动态")).toBeNull();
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

  it("Items 05 & 15: IntakeView uses radiogroup for Agent vs Human accept mode with 0 selects and shows duplicate GitHub issue guard", async () => {
    const now = "2026-11-29T10:00:00.000Z";
    const dupDraft = {
      schema_version: 1 as const,
      id: "draft-gh-1",
      space: "demo",
      title: "Issue #15 Existing",
      priority: "P2" as const,
      track: "L2" as const,
      workspace_mode: "git_worktree" as const,
      depends_on: [],
      workflow: buildWorkflowPreset("full_delivery"),
      contract: {
        goal: "Fix gh duplicate",
        end: "done",
        accept_cmd: "pnpm test",
        scope: ["apps/web"],
        non_goals: [],
        require_review: true,
        human_accept: false,
        accept_files_hash: "pending-v1",
        external_actions: "ask" as const,
        deliver: { mode: "merge_main" as const, cmd: null },
      },
      open_questions: [],
      created_at: now,
      updated_at: now,
      github_issue: {
        repo: "acme/demo",
        number: 15,
        url: "https://github.com/acme/demo/issues/15",
        title: "Existing",
      },
      brief_markdown: "# Brief",
    };

    const boot = makeBootstrap({ drafts: [dupDraft] });
    const importBodies: unknown[] = [];

    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/github/import-issue") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { force_new?: boolean };
        importBodies.push(parsed);
        return jsonResponse({
          ok: true,
          duplicate: parsed.force_new ? false : true,
          draft: parsed.force_new ? { ...dupDraft, id: "draft-gh-2", title: "New Copy" } : dupDraft,
          issue: {
            repo: "acme/demo",
            number: 15,
            title: "Existing",
            body: "body",
            url: "https://github.com/acme/demo/issues/15",
            labels: [],
            author: "alice",
          },
        });
      }
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=intake";
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("从 GitHub Issue 导入")).toBeTruthy();
    });

    // 0 native <select> in .converse & acceptance mode radiogroup switches cleanly
    expect(document.querySelectorAll(".converse select").length).toBe(0);
    fireEvent.click(screen.getByRole("tab", { name: /立项设置/ }));
    const toggleAcceptBtn = await screen.findByRole("button", { name: "独立验收" });
    if (toggleAcceptBtn.getAttribute("aria-pressed") !== "true") {
      fireEvent.click(toggleAcceptBtn);
    }
    await waitFor(() => {
      expect(document.querySelector('[data-intake-accept-summary="true"]')).toBeTruthy();
    });
    expect(document.querySelectorAll(".converse select").length).toBe(0);
    expect(screen.getByRole("radiogroup", { name: "独立验收方式" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "人工审批验收" }));
    expect(document.querySelector('[data-intake-accept-summary="true"]')?.textContent).toContain(
      "人工审批验收",
    );

    // Duplicate GitHub issue prompts user instead of silent overwrite
    fireEvent.click(screen.getByRole("button", { name: "从 GitHub Issue 导入" }));
    const ghInput = screen.getByLabelText("GitHub Issue 编号或链接");
    fireEvent.change(ghInput, { target: { value: "#15" } });
    fireEvent.click(screen.getByRole("button", { name: "导入" }));

    await waitFor(() => {
      expect(document.querySelector('[data-gh-duplicate-prompt="true"]')).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "直接打开已有草稿" })).toBeTruthy();
    const forceBtn = screen.getByRole("button", { name: "仍另建新草稿" });
    fireEvent.click(forceBtn);
    await waitFor(() => {
      expect(importBodies).toHaveLength(2);
    });
    expect(importBodies[1]).toMatchObject({ force_new: true });
  });

  it("Items 01 & 08: WorkflowView shows 0 个可用, flags auth_required stage bindings, and batch-binds unbound stages when 1 provider is ready", async () => {
    const base = makeBootstrap();
    // Case A: 0 ready providers + stage bound to auth_required provider
    const zeroReadyBoot: BootstrapResponse = {
      ...base,
      providers: [
        {
          provider_id: "codex",
          label: "Codex CLI",
          adapter: "codex_app_server",
          status: "auth_required",
          version: "0.170.0",
        },
      ],
      workflows: {
        ...base.workflows!,
        stage_bindings: {
          intake: { provider: "codex", model: "gpt-5.4" },
          implement: { provider: "codex", model: "gpt-5.4" },
        },
      },
    };

    installMockFetch(async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(zeroReadyBoot);
      if (url === "/api/providers")
        return jsonResponse({ ok: true, providers: zeroReadyBoot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: [] });
      if (url === "/api/settings/providers")
        return jsonResponse({ ok: true, config: makeProvidersConfig() });
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=lineup";
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/订阅池 \(0 个可用/)).toBeTruthy();
    });
    expect(document.querySelector('[data-binding-unavailable="codex"]')?.textContent).toContain(
      "不可派发（需登录）",
    );

    // Case B: single ready provider -> batch-bind button & preview preserving existing custom binding
    cleanup();
    const singleReadyBoot: BootstrapResponse = {
      ...base,
      providers: [
        {
          provider_id: "pi",
          label: "Pi Coding Agent",
          adapter: "pi_rpc",
          status: "ready",
          version: "1.6.1",
        },
      ],
      agents: [
        {
          id: "pi",
          label: "Pi",
          modes: [],
          models: ["local/qwen3-4b"],
          capabilities: {
            interactiveChat: true,
            approvals: false,
            mcpInjection: false,
            usageCacheBreakdown: true,
            interrupt: true,
          },
        },
      ],
      workflows: {
        ...base.workflows!,
        stage_bindings: {
          implement: { provider: "codex", model: "gpt-custom" },
        },
      },
    };
    let savedWorkflowsPayload: unknown = null;
    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(singleReadyBoot);
      if (url === "/api/providers")
        return jsonResponse({ ok: true, providers: singleReadyBoot.providers });
      if (url.startsWith("/api/agents"))
        return jsonResponse({ ok: true, agents: singleReadyBoot.agents });
      if (url === "/api/settings/providers")
        return jsonResponse({ ok: true, config: makeProvidersConfig() });
      if (url === "/api/settings/workflows" && init?.method === "PUT") {
        savedWorkflowsPayload = JSON.parse(String(init.body));
        return jsonResponse({ ok: true, config: savedWorkflowsPayload });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=lineup";
    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-batch-bind-btn="true"]')).toBeTruthy();
    });
    fireEvent.click(document.querySelector('[data-batch-bind-btn="true"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-batch-bind-preview="true"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "确认绑定并保存" }));
    await waitFor(() => {
      expect(savedWorkflowsPayload).toBeTruthy();
    });
    const saved = savedWorkflowsPayload as {
      stage_bindings: Record<string, { provider: string; model: string }>;
    };
    expect(saved.stage_bindings.implement).toEqual({ provider: "codex", model: "gpt-custom" });
    expect(saved.stage_bindings.intake?.provider).toBe("pi");
    expect(saved.stage_bindings.accept?.provider).toBe("pi");
  });

  it("Items 07, 09, 11 (BUG-008): DetailView shows accept matrix, observed tool trace (0 writes + repeated failure warning), and DecisionBox patches accept_cmd with auto hash", async () => {
    const now = "2026-11-29T10:00:00.000Z";
    const taskDetail: TaskDetailResponse = {
      card: {
        schema_version: 1,
        id: "t-bug008-ui",
        space: "demo",
        parent: null,
        title: "核查 tool trace 与 accept 命令修复",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("full_delivery"),
        contract_version: 1,
        depends_on: [],
        created_at: now,
        updated_at: now,
        contract: {
          goal: "Fix accept_cmd",
          end: "passes",
          accept_cmd: 'node -e "unclosed',
          scope: ["README.md"],
          non_goals: [],
          require_review: true,
          human_accept: false,
          accept_files_hash: "abc",
          external_actions: "ask",
          deliver: { mode: "merge_main", cmd: null },
        },
        limits: {
          retries_per_stage: 2,
          review_rounds: 2,
          advisor_calls: 1,
          max_tokens: 250000,
        },
      },
      state: {
        status: "done",
        stage: "accept",
        round: 1,
        activeRunId: null,
        priority: "P2",
        effectivePriority: "P2",
        track: "L2",
        contractVersion: 1,
        updatedAt: now,
      },
      brief: "# Brief",
      decisions: "",
      stateEvents: [],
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
      runs: [
        {
          dirName: "01-implement",
          meta: {
            schema_version: 1,
            run_id: "run-impl",
            task_id: "t-bug008-ui",
            stage: "implement",
            round: 1,
            role: "worker",
            contract_version: 1,
            agent: "pi",
            model: "local/qwen3-4b",
            backend_id: "pi",
            session_ref: { backendId: "pi", sessionId: "s-impl" },
            cwd: "/tmp/demo",
            started_at: now,
          },
          handoff: null,
          gate: null,
          receipt: "---\nrole: worker\n---\n自称已修改 README.md",
          events: [
            { kind: "tool", at: now, name: "edit", target: "README.md", phase: "start" },
            {
              kind: "tool",
              at: now,
              name: "edit",
              target: "README.md",
              phase: "end",
              isError: true,
              detail: "No match 1",
            },
            {
              kind: "tool",
              at: now,
              name: "edit",
              target: "README.md",
              phase: "end",
              isError: true,
              detail: "No match 2",
            },
            {
              kind: "tool",
              at: now,
              name: "edit",
              target: "README.md",
              phase: "end",
              isError: true,
              detail: "No match 3",
            },
          ],
          eventsCount: 4,
        },
        {
          dirName: "02-accept",
          meta: {
            schema_version: 1,
            run_id: "run-acc",
            task_id: "t-bug008-ui",
            stage: "accept",
            round: 1,
            role: "verifier",
            contract_version: 1,
            agent: "codex",
            model: "gpt-5.4",
            backend_id: "codex",
            session_ref: { backendId: "codex", sessionId: "s-acc" },
            cwd: "/tmp/demo",
            started_at: now,
          },
          handoff: null,
          gate: null,
          receipt: null,
          acceptReport: {
            schema_version: 1,
            run_id: "run-acc",
            contract_version: 1,
            checked_at: now,
            entry_kind: "cli_binary",
            verdict: "fail",
            gate_ok: false,
            rejection_reasons: [],
            services: [],
            traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
            evidence_files: [],
            scenarios: [],
            command_error: {
              command: 'node -e "unclosed',
              exit_code: 2,
              detail: "SyntaxError: unterminated string",
            },
          },
          events: [{ kind: "tool", at: now, name: "kiln.wb_submit_receipt", phase: "start" }],
          eventsCount: 1,
        },
        {
          dirName: "03-implement-mixed",
          meta: {
            schema_version: 1,
            run_id: "run-mixed",
            task_id: "t-bug008-ui",
            stage: "implement",
            round: 2,
            role: "worker",
            contract_version: 1,
            agent: "codex",
            model: "gpt-5.4",
            backend_id: "codex",
            session_ref: { backendId: "codex", sessionId: "s-mixed" },
            cwd: "/tmp/demo",
            started_at: now,
          },
          handoff: null,
          gate: null,
          receipt: "---\nrole: worker\n---\n已通过",
          events: [
            {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: "cmd1",
              phase: "end",
              isError: true,
              exitCode: 1,
              detail: "e1",
            },
            {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: "cmd2",
              phase: "end",
              isError: true,
              exitCode: 1,
              detail: "e2",
            },
            {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: "cmd-ok",
              phase: "end",
              isError: false,
              exitCode: 0,
            },
            {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: "cmd3",
              phase: "end",
              isError: true,
              exitCode: 1,
              detail: "e3",
            },
          ],
          eventsCount: 4,
        },
      ],
    };

    const boot = makeBootstrap({
      tasks: [
        {
          id: "t-bug008-ui",
          space: "demo",
          parent_id: null,
          title: "核查 tool trace 与 accept 命令修复",
          priority: "P2",
          effective_priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("full_delivery"),
          status: "done",
          stage: "accept",
          round: 1,
          active_run_id: null,
          contract_version: 1,
          depends_on: [],
          created_at: now,
          updated_at: now,
          tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          cost_usd: 0,
        },
      ],
    });

    installMockFetch(async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url.startsWith("/api/tasks/t-bug008-ui")) return jsonResponse(taskDetail);
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=detail&task=t-bug008-ui";
    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-accept-matrix="true"]')).toBeTruthy();
    });
    expect(document.querySelector('[data-accept-command-error="true"]')?.textContent).toContain(
      "SyntaxError: unterminated string",
    );

    fireEvent.click(document.querySelectorAll("button.run")[2]!);
    await waitFor(() => {
      expect(document.querySelector('[data-observed-tool-trace="true"]')?.textContent).toContain(
        "工具执行失败 3 次",
      );
    });
    expect(document.querySelector('[data-repeated-tool-failure="true"]')).toBeNull();

    fireEvent.click(document.querySelectorAll("button.run")[1]!);
    await waitFor(() => {
      expect(document.querySelector('[data-accept-command-error="true"]')?.textContent).toContain(
        "SyntaxError: unterminated string",
      );
    });
    expect(document.querySelector('[data-observed-tool-trace="true"]')?.textContent).toContain(
      "仅调用 MCP 工具，未执行本机 Shell 命令",
    );

    fireEvent.click(document.querySelectorAll("button.run")[0]!);
    await waitFor(() => {
      expect(document.querySelector('[data-repeated-tool-failure="true"]')).toBeTruthy();
    });
    expect(document.querySelector('[data-observed-tool-trace="true"]')?.textContent).toContain(
      "实际写入文件 0 个",
    );
    expect(document.querySelector('[data-observed-tool-trace="true"]')?.textContent).toContain(
      "工具执行失败 3 次",
    );

    // DecisionBox accept_cmd inline fix submits contract_update with accept_files_hash: "auto"
    cleanup();
    const submittedPayloads: unknown[] = [];
    const decStore = new KilnWebStore();
    render(
      <StoreContext.Provider value={decStore}>
        <DecisionBox
          currentAcceptCmd='node -e "unclosed'
          decision={{
            id: "dec-accept-cmd",
            task_id: "t-bug008-ui",
            contract_version: 1,
            reason: "accept_command_execution_error",
            category: "stage_failure_escalation",
            question: "验收命令存在语法/启动异常，请修正后重试 accept。",
            options: [
              {
                id: "opt-fix-cmd",
                label: "更新验收命令并重跑",
                action: "resume",
                target_stage: "accept",
                recommended: true,
              },
            ],
            created_at: now,
          }}
          onSubmit={async (payload) => {
            submittedPayloads.push(payload);
            return true;
          }}
        />
      </StoreContext.Provider>,
    );

    const cmdInput = document.querySelector(
      '[data-decision-accept-cmd="true"]',
    ) as HTMLInputElement;
    expect(cmdInput).toBeTruthy();
    fireEvent.change(cmdInput, { target: { value: 'node -e "console.log(42)"' } });
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    await waitFor(() => {
      expect(submittedPayloads).toHaveLength(1);
    });
    expect(submittedPayloads[0]).toMatchObject({
      action: "resume",
      contract_update: {
        contract_patch: { accept_cmd: 'node -e "console.log(42)"' },
        affected_stages: ["accept"],
        accept_files_hash: "auto",
      },
    });
  });

  it("Items 14, 17, 18: ViewFrame preserves reconnect failure details, SpaceModal retains path + shows tech details, CommandPalette marks unlaunched views", async () => {
    // Item 14, 17, 18 via full <App /> public flows (no private setState calls)
    const boot = makeBootstrap();
    let failReconnect = false;
    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") {
        if (failReconnect) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return jsonResponse(boot);
      }
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/spaces/discover") return jsonResponse({ ok: true, repos: [] });
      if (url.startsWith("/api/spaces") && (init?.method === "PUT" || init?.method === "POST")) {
        return jsonResponse(
          {
            error: "invalid_repo_path",
            message: "目录不是有效 Git 仓库",
            raw_message: "fatal: not a git repository (or any of the parent directories): .git",
          },
          400,
        );
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=settings&tab=spaces";
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "+ 添加项目空间" })).toBeTruthy();
    });

    // Item 14: offline -> online with failing /api/bootstrap keeps offline banner visible with reconnect error
    failReconnect = true;
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    await waitFor(() => {
      expect(document.querySelector('[data-offline-banner="true"]')?.textContent).toContain(
        "重连后服务器仍不可达",
      );
    });
    failReconnect = false;

    // GA-005: CommandPalette hides unreleased 执行台 & 动态 placeholders cleanly
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "命令面板" })).toBeTruthy();
    });
    expect(screen.queryByText("执行台")).toBeNull();
    expect(screen.queryByText("动态")).toBeNull();
    expect(screen.queryByText("尚未开放")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    // Item 17: SpaceModal retains repoPath and renders [data-space-tech-details] on save error
    fireEvent.click(screen.getByRole("button", { name: "+ 添加项目空间" }));
    await waitFor(() => {
      expect(screen.getByLabelText("仓库路径")).toBeTruthy();
    });
    const pathInput = screen.getByLabelText("仓库路径") as HTMLInputElement;
    const idInput = screen.getByLabelText("空间标识") as HTMLInputElement;
    const nameInput = screen.getByLabelText("显示名称") as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: "/tmp/not-a-git-repo" } });
    fireEvent.change(idInput, { target: { value: "bad-space" } });
    fireEvent.change(nameInput, { target: { value: "Bad Space" } });
    fireEvent.click(screen.getByRole("button", { name: "保存空间" }));

    await waitFor(() => {
      expect(document.querySelector('[data-space-tech-details="true"]')).toBeTruthy();
    });
    expect((screen.getByLabelText("仓库路径") as HTMLInputElement).value).toBe(
      "/tmp/not-a-git-repo",
    );
    expect(document.querySelector('[data-space-tech-details="true"]')?.textContent).toContain(
      "spaces/bad-space.yaml",
    );
    expect(screen.getByRole("button", { name: "聚焦修改路径" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "改去本机临时任务" })).toBeTruthy();
  });

  it("Decisions 1A & 3B: WorkflowView removes misleading accept copy and single-provider batch init preserves custom bindings, skips incompatible intake, and disables heterogeneous_review", async () => {
    const boot = makeBootstrap();
    boot.providers = [
      {
        provider_id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        status: "ready",
        cooldown_until: null,
        detail: "ready",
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
        detail: "not installed",
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
    ];
    boot.agents = [
      {
        id: "codex",
        label: "Codex CLI",
        modes: [],
        models: [{ id: "gpt-5.4", label: "gpt-5.4" }],
        capabilities: {
          interactiveChat: false,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
        },
      },
    ];
    boot.workflows = {
      ...boot.workflows!,
      heterogeneous_review: true,
      stage_bindings: {
        implement: { provider: "pi", model: "custom-pi", effort: "high" },
      },
    };
    let savedWorkflows: unknown = null;
    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/settings/workflows" && init?.method === "PUT") {
        savedWorkflows = JSON.parse(String(init.body));
        return jsonResponse({ ok: true, saved: true, settings: savedWorkflows });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=lineup";
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/独立验收按模板与任务开关启用/)).toBeTruthy();
    });
    expect(screen.queryByText(/真实验收必经/)).toBeNull();

    const batchBtn = document.querySelector('[data-batch-bind-btn="true"]') as HTMLButtonElement;
    expect(batchBtn).toBeTruthy();
    fireEvent.click(batchBtn);
    await waitFor(() => {
      expect(document.querySelector('[data-batch-bind-preview="true"]')).toBeTruthy();
    });
    expect(document.querySelector('[data-batch-bind-skipped="true"]')?.textContent).toContain(
      "立项与讨论（不支持交互式立项对话）",
    );
    expect(document.querySelector('[data-batch-bind-hetero="true"]')?.textContent).toContain(
      "异构审查强制避让",
    );

    fireEvent.click(screen.getByRole("button", { name: "确认绑定并保存" }));
    await waitFor(() => {
      expect(savedWorkflows).toBeTruthy();
    });
    const wf = savedWorkflows as {
      heterogeneous_review: boolean;
      stage_bindings: Record<string, { provider: string; model: string }>;
    };
    expect(wf.heterogeneous_review).toBe(false);
    expect(wf.stage_bindings.intake).toBeUndefined();
    expect(wf.stage_bindings.implement).toMatchObject({ provider: "pi", model: "custom-pi" });
    expect(wf.stage_bindings.review).toMatchObject({ provider: "codex", model: "gpt-5.4" });
  });

  it("Decision 3B: SettingsView providers tab offers one-click single-provider workflow initialization", async () => {
    const boot = makeBootstrap();
    boot.settings!.providers = {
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
          custom_models: ["gpt-5.4"],
        },
        {
          id: "pi",
          label: "Pi Coding Agent",
          adapter: "pi_rpc",
          enabled: false,
          command: "pi",
          args: ["--mode", "rpc"],
          env: {},
          custom_models: [],
        },
      ],
    };
    boot.providers = [
      {
        provider_id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        status: "ready",
        cooldown_until: null,
        detail: "ready",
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
        detail: "disabled",
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
    ];
    boot.agents = [
      {
        id: "codex",
        label: "Codex CLI",
        modes: [],
        models: [{ id: "gpt-5.4", label: "gpt-5.4" }],
        capabilities: {
          interactiveChat: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
        },
      },
    ];
    boot.workflows = {
      ...boot.workflows!,
      heterogeneous_review: true,
      stage_bindings: {},
    };
    let savedWorkflows: unknown = null;
    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/settings/workflows" && init?.method === "PUT") {
        savedWorkflows = JSON.parse(String(init.body));
        return jsonResponse({ ok: true, saved: true, settings: savedWorkflows });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=settings&tab=providers";
    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-single-provider-init-guide="true"]')).toBeTruthy();
    });
    const initBtn = document.querySelector(
      '[data-init-single-provider-workflow="true"]',
    ) as HTMLButtonElement;
    expect(initBtn).toBeTruthy();
    fireEvent.click(initBtn);

    await waitFor(() => {
      expect(savedWorkflows).toBeTruthy();
    });
    const wf = savedWorkflows as {
      heterogeneous_review: boolean;
      stage_bindings: Record<string, { provider: string; model: string }>;
    };
    expect(wf.heterogeneous_review).toBe(false);
    expect(wf.stage_bindings.implement).toMatchObject({ provider: "codex", model: "gpt-5.4" });
    expect(wf.stage_bindings.review).toMatchObject({ provider: "codex", model: "gpt-5.4" });
  });

  it("Decision 4B: DecisionBox shows workflow switch button on write-tool empty-spin circuit breaker escalations", async () => {
    const store = new KilnWebStore();
    const openSpy = vi.spyOn(store, "openConfigForBlockedTask");
    const now = new Date().toISOString();

    render(
      <StoreContext.Provider value={store}>
        <DecisionBox
          decision={{
            id: "dec-write-spin",
            task_id: "t-write-spin",
            contract_version: 1,
            category: "stage_failure_escalation",
            question:
              "开发实施失败：写入工具 edit 连续失败 8 次且实际成功写入为 0。内核已主动中止空转止损；建议先读取目标文件最新内容再修改，或切换模型底座。",
            reason: "写入工具 edit 连续失败 8 次",
            options: [
              { id: "opt-retry", label: "重跑开发实施", action: "resume", recommended: true },
              { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
            ],
            created_at: now,
          }}
          onSubmit={async () => true}
        />
      </StoreContext.Provider>,
    );

    const switchBtn = screen.getByRole("button", { name: "前往工作流切换底座" });
    expect(switchBtn).toBeTruthy();
    fireEvent.click(switchBtn);
    expect(openSpy).toHaveBeenCalledWith("t-write-spin", {
      view: "lineup",
      label: "前往工作流切换底座",
    });
  });

  it("608b878 regression (08): SettingsView single-provider init repairs cold-start pi/default bindings while keeping valid custom models", async () => {
    const boot = makeBootstrap();
    boot.settings!.providers = {
      schema_version: 1,
      providers: [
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
        {
          id: "codex",
          label: "Codex CLI",
          adapter: "codex_app_server",
          enabled: false,
          command: "codex",
          args: ["app-server"],
          env: {},
          custom_models: [],
        },
      ],
    };
    boot.providers = [
      {
        provider_id: "pi",
        label: "Pi Coding Agent",
        adapter: "pi_rpc",
        status: "ready",
        cooldown_until: null,
        detail: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
      {
        provider_id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        status: "unavailable",
        cooldown_until: null,
        detail: "disabled",
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
    ];
    boot.agents = [
      {
        id: "pi",
        label: "Pi Coding Agent",
        modes: [],
        models: [{ id: "local-qa/qa-qwen3-4b", label: "qa-qwen3-4b" }],
        capabilities: {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: true,
        },
      },
    ];
    // Cold-start leftover `pi/default` on intake/implement/review/accept plus one valid custom codex/gpt-5.4 on advisor
    boot.workflows = {
      ...boot.workflows!,
      heterogeneous_review: true,
      stage_bindings: {
        intake: { provider: "pi", model: "default" },
        implement: { provider: "pi", model: "default" },
        review: { provider: "pi", model: "default" },
        accept: { provider: "pi", model: "default" },
        advisor: { provider: "codex", model: "gpt-5.4" },
      },
    };
    let savedWorkflows: unknown = null;
    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/settings/workflows" && init?.method === "PUT") {
        savedWorkflows = JSON.parse(String(init.body));
        return jsonResponse({ ok: true, saved: true, settings: savedWorkflows });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=settings&tab=providers";
    render(<App />);
    await waitFor(() => {
      expect(
        document.querySelector('[data-single-provider-init-guide="true"]')?.textContent,
      ).toContain("修复 4 个失效默认绑定");
    });
    fireEvent.click(document.querySelector('[data-init-single-provider-workflow="true"]')!);

    await waitFor(() => {
      expect(savedWorkflows).toBeTruthy();
    });
    const wf = savedWorkflows as {
      heterogeneous_review: boolean;
      stage_bindings: Record<string, { provider: string; model: string }>;
    };
    expect(wf.heterogeneous_review).toBe(false);
    expect(wf.stage_bindings.intake).toMatchObject({
      provider: "pi",
      model: "local-qa/qa-qwen3-4b",
    });
    expect(wf.stage_bindings.research).toMatchObject({
      provider: "pi",
      model: "local-qa/qa-qwen3-4b",
    });
    expect(wf.stage_bindings.plan).toMatchObject({ provider: "pi", model: "local-qa/qa-qwen3-4b" });
    expect(wf.stage_bindings.implement).toMatchObject({
      provider: "pi",
      model: "local-qa/qa-qwen3-4b",
    });
    expect(wf.stage_bindings.review).toMatchObject({
      provider: "pi",
      model: "local-qa/qa-qwen3-4b",
    });
    expect(wf.stage_bindings.accept).toMatchObject({
      provider: "pi",
      model: "local-qa/qa-qwen3-4b",
    });
    expect(wf.stage_bindings.advisor).toMatchObject({ provider: "codex", model: "gpt-5.4" });
  });

  it("608b878 regression (03/17): DecisionBox translates Model not found errors into Chinese, blocks invalid retry, and unlocks 恢复原卡 after binding a real model", async () => {
    const boot = makeBootstrap();
    boot.providers = [
      {
        provider_id: "pi",
        label: "Pi Coding Agent",
        adapter: "pi_rpc",
        status: "ready",
        cooldown_until: null,
        detail: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
        local_window_tokens: 0,
      },
    ];
    boot.agents = [
      {
        id: "pi",
        label: "Pi Coding Agent",
        modes: [],
        models: [{ id: "local-qa/qa-qwen3-4b", label: "qa-qwen3-4b" }],
        capabilities: {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
        },
      },
    ];
    boot.workflows = {
      ...boot.workflows!,
      heterogeneous_review: false,
      stage_bindings: {
        implement: { provider: "pi", model: "default" },
      },
    };
    boot.tasks = [
      {
        id: "t-201",
        space: "demo",
        parent_id: null,
        title: "Legacy default model task",
        priority: "P2",
        effective_priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("standard_dev"),
        status: "waiting",
        stage: "implement",
        round: null,
        active_run_id: null,
        contract_version: 1,
        depends_on: [],
        created_at: "2026-11-29T08:00:00Z",
        updated_at: "2026-11-29T08:00:00Z",
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
        summary: "Legacy default model task",
        waiting_reason: "Model not found",
      },
    ];
    const now = new Date().toISOString();
    const rawEnglishDecision = {
      id: "dec-model-missing",
      task_id: "t-201",
      contract_version: 1,
      category: "stage_failure_escalation",
      reason: 'StdioRpcProcess exited (code=1, signal=null): Error: Model "default" not found.',
      question:
        '任务 "t-201" 在「实施」阶段多次失败待人工处理（StdioRpcProcess exited (code=1, signal=null): Error: Model "default" not found. Use --list-models to see available models.）',
      options: [
        {
          id: "opt-retry",
          label: "重试「实施」阶段",
          action: "resume" as const,
          target_stage: "implement" as const,
          recommended: true,
        },
        { id: "opt-cancel", label: "取消任务", action: "cancel" as const, recommended: false },
      ],
      created_at: now,
    };
    boot.pendingDecisions = [rawEnglishDecision];

    installMockFetch(async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=inbox";
    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-decision-config-guide="needs_config"]')).toBeTruthy();
    });
    expect(screen.getByText(/所绑定的模型不存在或不可用/)).toBeTruthy();
    expect(document.querySelector(".decision-q")?.textContent).toContain(
      "当前阶段绑定的模型 default 不存在或底座尚未配置可用模型",
    );
    expect(screen.getByRole("button", { name: "前往工作流选择可用模型" })).toBeTruthy();
    const submitBtn = screen.getByRole("button", { name: "确认执行" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Fix model binding to real model -> re-render unlocks 「恢复原卡」
    cleanup();
    boot.workflows = {
      ...boot.workflows!,
      stage_bindings: {
        implement: { provider: "pi", model: "local-qa/qa-qwen3-4b" },
      },
    };
    window.location.hash = "#view=inbox";
    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-decision-config-guide="ready"]')).toBeTruthy();
    });
    const resumeBtn = screen.getByRole("button", { name: "恢复原卡" }) as HTMLButtonElement;
    expect(resumeBtn.disabled).toBe(false);
  });

  it("renders Chinese category/reason, folded details, and quarantine recovery default for gate_failure_escalation scope blocks", async () => {
    const submitted: Array<Record<string, unknown>> = [];
    const boot = makeBootstrap();
    boot.tasks = [
      {
        id: "t-101",
        space: "demo",
        parent_id: null,
        title: "QA 新用户首单自动交付",
        priority: "P2",
        effective_priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("standard_dev"),
        status: "waiting",
        stage: "implement",
        round: null,
        active_run_id: null,
        contract_version: 1,
        depends_on: [],
        created_at: "2026-11-29T08:00:00Z",
        updated_at: "2026-11-29T08:00:00Z",
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
        summary: "QA 新用户首单自动交付",
        waiting_reason: "gate_scope_violation",
      },
    ];
    boot.pendingDecisions = [
      {
        id: "dec-oos-1",
        task_id: "t-101",
        contract_version: 1,
        category: "gate_failure_escalation",
        reason: "stuck_same_failure (gate_scope_violation: notes.txt, README.md)",
        question:
          '任务 "QA 新用户首单自动交付" 因工作区存在范围外改动/残留文件（notes.txt、README.md，允许范围：app.sh）被 0-Token 范围门禁连续拦截。',
        options: [
          {
            id: "opt-quarantine-oos-and-resume",
            label: "隔离清理越界残留并继续实施（保留备份证据）",
            action: "resume",
            target_stage: "implement",
            recommended: true,
          },
          {
            id: "opt-retry-implement",
            label: "保留当前工作区直接退回实施修复",
            action: "resume",
            target_stage: "implement",
            recommended: false,
          },
          {
            id: "opt-cancel",
            label: "取消任务",
            action: "cancel",
            recommended: false,
          },
        ],
        created_at: new Date().toISOString(),
      },
    ];

    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/tasks/t-101/decide" && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=inbox";
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/门禁拦截待决/)).toBeTruthy();
    });
    expect(screen.getByText(/工作区存在越界文件改动/)).toBeTruthy();
    expect(screen.getByText("展开技术详情")).toBeTruthy();

    const radio = screen.getByRole("radio", {
      name: /隔离清理越界残留并继续实施/,
    }) as HTMLInputElement;
    expect(radio.checked).toBe(true);

    const confirmBtn = screen.getByRole("button", { name: "确认执行" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect(submitted[0]).toMatchObject({
      decision_id: "dec-oos-1",
      option_id: "opt-quarantine-oos-and-resume",
      action: "resume",
    });
  });

  it("renders Chinese guardrail summary, pre-selects opt-restore-reviewed-and-accept, and folds raw tokens for read_only_guardrail_escalation", async () => {
    const boot = makeBootstrap();
    const submitted: Array<Record<string, unknown>> = [];
    boot.tasks = [
      {
        id: "t-ro-mut",
        space: "demo",
        parent_id: null,
        title: "只读阶段防篡改",
        priority: "P1",
        effective_priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("standard_dev"),
        status: "waiting",
        stage: "accept",
        round: null,
        active_run_id: null,
        contract_version: 1,
        depends_on: [],
        created_at: "2026-11-29T08:00:00Z",
        updated_at: "2026-11-29T08:00:00Z",
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
        summary: "验收阶段修改了 app.sh",
        waiting_reason: "read_only_workspace_mutation",
      },
    ];
    boot.pendingDecisions = [
      {
        id: "dec-ro-1",
        task_id: "t-ro-mut",
        contract_version: 1,
        category: "read_only_guardrail_escalation",
        reason: "read_only_workspace_mutation",
        question:
          "真实验收在只读阶段修改了任务工作区文件（已拦截 read_only_workspace_mutation / verifier_workspace_mutation：app.sh），已自动留证至隔离目录。请选择恢复已审查基线并重跑验收，或退回实施处理：",
        options: [
          {
            id: "opt-restore-reviewed-and-accept",
            label: "恢复已审查工作区并重新验收",
            action: "resume",
            target_stage: "accept",
            recommended: true,
          },
          {
            id: "opt-rework",
            label: "保留改动并退回实施重新修复与验证",
            action: "resume",
            target_stage: "implement",
            recommended: false,
          },
          {
            id: "opt-cancel",
            label: "取消任务",
            action: "cancel",
            recommended: false,
          },
        ],
        created_at: new Date().toISOString(),
      },
    ];

    installMockFetch(async (url, init) => {
      if (url === "/api/bootstrap") return jsonResponse(boot);
      if (url === "/api/providers") return jsonResponse({ ok: true, providers: boot.providers });
      if (url.startsWith("/api/agents")) return jsonResponse({ ok: true, agents: boot.agents });
      if (url === "/api/tasks/t-ro-mut/decide" && init?.method === "POST") {
        submitted.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=inbox";
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/只读护栏拦截/)).toBeTruthy();
    });
    expect(screen.getByText(/只读阶段检测到工作区文件改动/)).toBeTruthy();
    expect(screen.getByText(/已审查的工作区文件（app.sh）/)).toBeTruthy();
    expect(screen.getByText("展开技术详情")).toBeTruthy();

    const radio = screen.getByRole("radio", {
      name: /恢复已审查工作区并重新验收/,
    }) as HTMLInputElement;
    expect(radio.checked).toBe(true);

    const confirmBtn = screen.getByRole("button", { name: "确认执行" }) as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    expect(submitted[0]).toMatchObject({
      decision_id: "dec-ro-1",
      option_id: "opt-restore-reviewed-and-accept",
      action: "resume",
    });
  });
});

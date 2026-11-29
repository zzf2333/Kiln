// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_ROSTER_ROLE_IDS,
  buildWorkflowPreset,
  createDefaultWorkflowTemplates,
  type BuiltinRosterRoleId,
  type ProvidersConfig,
  type RosterEntry,
} from "@kiln/protocol/web";
import type { BootstrapResponse } from "../api/types";
import { App } from "../app";
import { diagnoseDispatchErrorCard, type ReadinessStateSlice } from "../state/readiness";

type MockFetchHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeColdStartProvidersConfig(): ProvidersConfig {
  return {
    schema_version: 1,
    providers: [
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
      {
        id: "agy",
        label: "Antigravity CLI",
        adapter: "acp",
        enabled: false,
        command: "agy",
        args: ["acp"],
        env: {},
        custom_models: [],
      },
      {
        id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        enabled: false,
        command: "claude",
        args: ["-p"],
        env: {},
        custom_models: [],
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        enabled: false,
        command: "gemini",
        args: ["--experimental-acp"],
        env: {},
        custom_models: [],
      },
      {
        id: "opencode",
        label: "OpenCode",
        adapter: "acp",
        enabled: false,
        command: "opencode",
        args: ["acp"],
        env: {},
        custom_models: [],
      },
      {
        id: "paseo",
        label: "Paseo (Legacy Bridge)",
        adapter: "paseo",
        enabled: false,
        args: [],
        env: {},
        custom_models: [],
      },
    ],
  };
}

function makeEmptyRoster(): Record<BuiltinRosterRoleId, RosterEntry> {
  const out = {} as Record<BuiltinRosterRoleId, RosterEntry>;
  for (const id of BUILTIN_ROSTER_ROLE_IDS) {
    out[id] = {
      group: "core",
      enabled: false,
      name: id,
      stage:
        id === "pm"
          ? "intake"
          : id === "reviewer"
            ? "review"
            : id === "verifier"
              ? "accept"
              : "implement",
      secondary_stages: [],
      perm:
        id === "pm"
          ? "read_only_draft"
          : id === "reviewer"
            ? "read_only"
            : id === "verifier"
              ? "accept_entry"
              : "workspace_write",
      traits: id,
      mode: "agent",
      fallbacks: [],
      allow_full_access_fallback: false,
      builtin: true,
    };
  }
  return out;
}

function makeColdStartBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  const providersCfg = makeColdStartProvidersConfig();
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
        repo_path: "/tmp/demo-repo",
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
      roles: {},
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
      roster: makeEmptyRoster(),
    },
    workflows: {
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      stage_bindings: {},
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
      providers: {
        ...providersCfg,
        providers: providersCfg.providers.map((p) => ({ ...p, enabled: false })),
      },
    },
    providers: providersCfg.providers.map((p) => ({
      provider_id: p.id,
      label: p.label,
      adapter: p.adapter,
      status: "unavailable" as const,
      cooldown_until: null,
      detail: `Command "${p.command ?? p.id}" not found on PATH`,
      native_quota: null,
      local_window_cost_usd: 0,
      local_window_tokens: 0,
    })),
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
    agents: [],
    backends: [],
    ...overrides,
  };
}

describe("New user zero-CLI onboarding, intake guidance, and blocked-card recovery UI", () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;

  beforeEach(() => {
    window.location.hash = "";
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
    vi.restoreAllMocks();
  });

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

  it("shows 0 available agents on empty board & statusbar, preserves draft text across settings jump, and prevents retry loop until provider is ready", async () => {
    let bootstrapData = makeColdStartBootstrap();
    const fetchCalls: Array<{ url: string; method: string; body?: string }> = [];

    installMockFetch(async (url, init) => {
      const method = init?.method ?? "GET";
      fetchCalls.push({
        url,
        method,
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });

      if (url === "/api/bootstrap" && method === "GET") {
        return jsonResponse(bootstrapData);
      }
      if (url === "/api/agents" || url.startsWith("/api/agents?")) {
        return jsonResponse({ ok: true, agents: bootstrapData.agents ?? [], backends: [] });
      }
      if (url === "/api/providers" && method === "GET") {
        return jsonResponse({ ok: true, providers: bootstrapData.providers ?? [] });
      }
      if (url === "/api/settings/providers" && method === "GET") {
        return jsonResponse({ ok: true, data: bootstrapData.settings?.providers });
      }
      if (url === "/api/settings/workflows" && method === "GET") {
        return jsonResponse({ ok: true, data: bootstrapData.workflows });
      }
      if (url === "/api/settings/roster" && method === "GET") {
        return jsonResponse({ ok: true, data: bootstrapData.roster });
      }
      if (url.startsWith("/api/chat/commands")) {
        return jsonResponse({ ok: true, commands: [], mcpServers: [] });
      }
      if (url === "/api/drafts" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse(
          {
            ok: true,
            draft: {
              id: "d-101",
              title: String(body.title ?? "README"),
              space: "demo",
              priority: "P2",
              track: "L2",
              workspace_mode: "git_worktree",
              depends_on: [],
              workflow: body.workflow ?? buildWorkflowPreset("standard_dev"),
              contract: {
                goal: String((body.contract as { goal?: string } | undefined)?.goal ?? "README"),
                end: String((body.contract as { end?: string } | undefined)?.end ?? "done"),
                accept_cmd: String(
                  (body.contract as { accept_cmd?: string } | undefined)?.accept_cmd ??
                    "test -f README.md",
                ),
                scope: (body.contract as { scope?: string[] } | undefined)?.scope ?? ["README.md"],
              },
              created_at: "2026-11-29T02:00:00Z",
              updated_at: "2026-11-29T02:00:00Z",
            },
          },
          201,
        );
      }
      if (url === "/api/drafts/d-101/chat" && method === "POST") {
        return jsonResponse(
          {
            error: "backend_unavailable",
            reason: "no_cli",
            message: "尚未检测到可用的本机 Agent CLI，请先安装并登录。",
          },
          409,
        );
      }
      if (url === "/api/drafts/d-101/commit" && method === "POST") {
        const waitingTask = {
          id: "t-101",
          space: "demo",
          parent_id: null,
          title: "在 README 加入说明",
          priority: "P2" as const,
          effective_priority: "P2" as const,
          track: "L2" as const,
          workspace_mode: "git_worktree" as const,
          workflow: buildWorkflowPreset("standard_dev"),
          status: "waiting" as const,
          stage: "implement" as const,
          round: null,
          active_run_id: null,
          contract_version: 1,
          depends_on: [],
          created_at: "2026-11-29T02:10:00Z",
          updated_at: "2026-11-29T02:10:00Z",
          tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          cost_usd: 0,
          summary: "在 README 加入说明",
          waiting_reason: "缺少可用执行角色",
        };
        const waitingDecision = {
          id: "dec-101",
          task_id: "t-101",
          contract_version: 1,
          reason: "dispatch_error",
          category: "dispatch_error",
          question:
            '任务 "t-101" 在「实施」阶段缺少可用执行角色（当前没有就绪的 Agent 底座）。请先到「设置 → Providers 订阅底座」安装或启用 CLI 并测试连通，配置就绪后再恢复原卡。',
          options: [
            {
              id: "opt-retry",
              label: "补齐配置后恢复推进",
              action: "resume" as const,
              target_stage: "implement" as const,
              recommended: false,
            },
            {
              id: "opt-cancel",
              label: "取消任务",
              action: "cancel" as const,
              recommended: false,
            },
          ],
          created_at: "2026-11-29T02:10:00Z",
        };
        bootstrapData = makeColdStartBootstrap({
          tasks: [waitingTask],
          pendingDecisions: [waitingDecision],
        });
        return jsonResponse(
          {
            ok: true,
            card: {
              schema_version: 1,
              id: "t-101",
              title: "在 README 加入说明",
              space: "demo",
              priority: "P2",
              track: "L2",
              workspace_mode: "git_worktree",
              parent: null,
              depends_on: [],
              workflow: buildWorkflowPreset("standard_dev"),
              contract_version: 1,
              contract: {
                goal: "在 README 加入说明",
                end: "README 补充说明",
                accept_cmd: "test -f README.md",
                accept_files_hash: "pending",
                scope: ["README.md"],
                deliver: { mode: "merge_main", cmd: null },
              },
              limits: { max_tokens: 250_000 },
              created_at: "2026-11-29T02:10:00Z",
              updated_at: "2026-11-29T02:10:00Z",
            },
            state: { status: "waiting", stage: "implement", contractVersion: 1 },
          },
          201,
        );
      }
      if (url === "/api/providers/detect" && method === "POST") {
        const providersCfg = bootstrapData.settings!.providers!;
        const nextProvidersCfg = {
          ...providersCfg,
          providers: providersCfg.providers.map((p) =>
            p.id === "codex" ? { ...p, enabled: true } : p,
          ),
        };
        const nextStatuses = bootstrapData.providers!.map((p) =>
          p.provider_id === "codex"
            ? { ...p, status: "ready" as const, version: "0.99.0", detail: undefined }
            : p,
        );
        const seededWorkflows = {
          ...bootstrapData.workflows!,
          stage_bindings: {
            intake: { provider: "codex", model: "gpt-5.4" },
            implement: { provider: "codex", model: "gpt-5.4" },
            review: { provider: "codex", model: "gpt-5.4" },
            accept: { provider: "codex", model: "gpt-5.4" },
            advisor: { provider: "codex", model: "gpt-5.4" },
          },
        };
        bootstrapData = {
          ...bootstrapData,
          workflows: seededWorkflows,
          providers: nextStatuses,
          settings: {
            ...bootstrapData.settings!,
            providers: nextProvidersCfg,
            workflows: seededWorkflows,
          },
          agents: [
            {
              id: "codex",
              label: "Codex CLI",
              capabilities: {
                interactiveChat: true,
                approvals: true,
                mcpInjection: true,
                usageCacheBreakdown: true,
                interrupt: true,
              },
              models: [{ id: "gpt-5.4", thinkingOptions: [] }],
            },
          ],
        };
        return jsonResponse({
          ok: true,
          data: nextProvidersCfg,
          providers: nextStatuses,
          seededWorkflows,
        });
      }
      if (url === "/api/tasks/t-101/decide" && method === "POST") {
        bootstrapData = {
          ...bootstrapData,
          pendingDecisions: [],
          tasks: bootstrapData.tasks.map((t) =>
            t.id === "t-101" ? { ...t, status: "queued" as const } : t,
          ),
        };
        return jsonResponse({ ok: true, taskId: "t-101", state: { status: "queued" } });
      }
      if (url === "/api/tasks/t-101" && method === "GET") {
        const task = bootstrapData.tasks[0]!;
        return jsonResponse({
          card: {
            schema_version: 1,
            id: "t-101",
            title: task.title,
            space: "demo",
            priority: "P2",
            track: "L2",
            workspace_mode: "git_worktree",
            parent: null,
            depends_on: [],
            workflow: task.workflow,
            contract_version: 1,
            contract: {
              goal: task.title,
              end: "README 补充说明",
              accept_cmd: "test -f README.md",
              accept_files_hash: "pending",
              scope: ["README.md"],
              deliver: { mode: "merge_main", cmd: null },
            },
            limits: { max_tokens: 250_000 },
            created_at: task.created_at,
            updated_at: task.updated_at,
          },
          state: {
            status: task.status,
            stage: task.stage,
            round: null,
            activeRunId: null,
            priority: "P2",
            effectivePriority: "P2",
            track: "L2",
            contractVersion: 1,
            updatedAt: task.updated_at,
          },
          brief: "# Brief",
          decisions: "",
          pendingDecision: bootstrapData.pendingDecisions[0] ?? null,
          ledgerProposals: [],
          runs: [],
          usageTurns: [],
          usage: bootstrapData.usage,
        });
      }
      return jsonResponse({ ok: true });
    });

    render(<App />);

    // 1. Empty board must show 0 available agents banner & statusbar "0 可用 · 去接入" (never "7 订阅")
    await waitFor(() => {
      expect(screen.getByText("当前可用 Agent：0 个")).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "0 可用 · 去接入" })).toBeTruthy();
    expect(screen.queryByText("7 订阅")).toBeNull();

    // 2. Open "新需求": pre-send guidance clearly explains missing CLI, and composer text survives navigation to Settings
    fireEvent.click(screen.getAllByRole("button", { name: /新需求/ })[0]!);
    await waitFor(() => {
      expect(screen.getByText("还没有接入可用的 Agent CLI")).toBeTruthy();
    });

    const composer = screen.getByPlaceholderText(/描述「demo」需求/) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "请在 README.md 补一句入门说明" } });
    fireEvent.click(screen.getAllByRole("button", { name: "前往接入 Agent 底座" })[0]!);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    });
    const intakeDock = document.querySelector('[data-intake-dock="true"]');
    expect(intakeDock).toBeTruthy();
    fireEvent.click(within(intakeDock as HTMLElement).getByRole("button", { name: /继续对话/ }));

    await waitFor(() => {
      const restored = screen.getByPlaceholderText(/描述「demo」需求/) as HTMLTextAreaElement;
      expect(restored.value).toBe("请在 README.md 补一句入门说明");
    });

    // 3. Even if user submits chat while unconfigured, error bubble preserves message & provides direct jump + retry button
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => {
      expect(screen.getByText(/尚未检测到可用的本机 Agent CLI/)).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "重新发送原消息" })).toBeTruthy();

    // 4. Manual 8/8 fill shows missing-execution warning above Create Task, still allows creating card
    fireEvent.click(screen.getByRole("tab", { name: /立项设置/ }));
    fireEvent.change(screen.getByLabelText("标题"), { target: { value: "在 README 加入说明" } });
    fireEvent.click(screen.getByRole("button", { name: "手动编辑" }));
    fireEvent.change(screen.getByLabelText("交付终点"), { target: { value: "README 补充说明" } });
    fireEvent.change(screen.getByLabelText("验收命令"), { target: { value: "test -f README.md" } });
    fireEvent.change(screen.getByLabelText("可改范围"), { target: { value: "README.md" } });

    await waitFor(() => {
      expect(document.querySelector('[data-exec-readiness="no_cli"]')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "＋ 创建新任务" }));

    // 5. Board shows waiting card with "待配执行环境" & settings jump button — NOT blind "采纳推荐" loop
    await waitFor(() => {
      expect(screen.getByText("在 README 加入说明")).toBeTruthy();
      expect(screen.getByText("待配执行环境")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "采纳推荐" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "前往接入 Agent 底座" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    });

    // 6. Detecting ready CLI auto-seeds workflow and flips return dock to "恢复推进原卡"
    fireEvent.click(screen.getByRole("button", { name: /重新探测/ }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /恢复推进原卡/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /恢复推进原卡/ }));
    await waitFor(() => {
      expect(
        fetchCalls.some((c) => c.url === "/api/tasks/t-101/decide" && c.method === "POST"),
      ).toBe(true);
    });
  });

  it("blocks review heterogeneous conflict resume card until conflict is resolved and allows dismissing 1-task return dock", async () => {
    const baseBoot = makeColdStartBootstrap({
      providers: makeColdStartProvidersConfig().providers.map((p) => ({
        provider_id: p.id,
        label: p.label,
        adapter: p.adapter,
        status:
          p.id === "codex" || p.id === "claude" ? ("ready" as const) : ("unavailable" as const),
      })),
    });
    const baseRoster = baseBoot.roster!;
    const baseWorkflows = baseBoot.workflows!;

    const conflictSlice: ReadinessStateSlice = {
      authMode: "local",
      bootstrapLoaded: true,
      roles: {
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          worker: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
          reviewer: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
        },
      },
      roster: {
        ...baseRoster,
        heterogeneous_review: true,
        roster: {
          ...baseRoster.roster,
          main_dev: {
            ...baseRoster.roster.main_dev!,
            enabled: true,
            primary: { provider: "codex", model: "gpt-5.4" },
          },
          reviewer: {
            ...baseRoster.roster.reviewer!,
            enabled: true,
            primary: { provider: "codex", model: "gpt-5.4" },
            fallbacks: [],
          },
        },
      },
      workflows: {
        ...baseWorkflows,
        heterogeneous_review: true,
        stage_bindings: {
          implement: { provider: "codex", model: "gpt-5.4" },
          review: { provider: "codex", model: "gpt-5.4" },
        },
      },
      providerStatuses: baseBoot.providers ?? [],
      agents: [
        {
          id: "codex",
          label: "Codex CLI",
          modes: [],
          capabilities: {
            interactiveChat: true,
            approvals: false,
            mcpInjection: true,
            usageCacheBreakdown: false,
            interrupt: false,
          },
        },
        {
          id: "claude",
          label: "Claude Code",
          modes: [],
          capabilities: {
            interactiveChat: true,
            approvals: false,
            mcpInjection: true,
            usageCacheBreakdown: false,
            interrupt: false,
          },
        },
      ],
    };

    const reviewDecision = {
      id: "dec-rev-1",
      task_id: "t-201",
      contract_version: 1,
      reason: "dispatch_error",
      category: "dispatch_error",
      question: "异构审查模型冲突",
      options: [
        {
          id: "opt-retry",
          label: "补齐配置后恢复推进",
          action: "resume" as const,
          target_stage: "review" as const,
          recommended: false,
        },
      ],
      created_at: "2026-11-29T02:10:00Z",
    };

    const conflictDiag = diagnoseDispatchErrorCard(
      conflictSlice,
      { stage: "review", track: "L2", workflow: buildWorkflowPreset("standard_dev") },
      reviewDecision,
    );
    expect(conflictDiag.kind).toBe("needs_config");
    if (conflictDiag.kind === "needs_config") {
      expect(conflictDiag.primaryAction.label).toBe("前往工作流调整审查");
    }

    // Resolving review binding to distinct provider flips diagnosis to ready_to_resume
    const resolvedSlice: ReadinessStateSlice = {
      ...conflictSlice,
      workflows: {
        ...conflictSlice.workflows,
        stage_bindings: {
          implement: { provider: "codex", model: "gpt-5.4" },
          review: { provider: "claude", model: "claude-sonnet-4-6" },
        },
      },
    };
    const resolvedDiag = diagnoseDispatchErrorCard(
      resolvedSlice,
      { stage: "review", track: "L2", workflow: buildWorkflowPreset("standard_dev") },
      reviewDecision,
    );
    expect(resolvedDiag.kind).toBe("ready_to_resume");

    // 1-task return dock can be cleanly dismissed even when returnToTaskId was null, and onboarding tip stays only in Providers tab
    const singleWaitingBoot = makeColdStartBootstrap({
      tasks: [
        {
          id: "t-301",
          space: "demo",
          parent_id: null,
          title: "单卡待配测试",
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
          created_at: "2026-11-29T02:10:00Z",
          updated_at: "2026-11-29T02:10:00Z",
          tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          cost_usd: 0,
          summary: "单卡待配测试",
          waiting_reason: "缺少可用执行角色",
        },
      ],
      pendingDecisions: [
        {
          id: "dec-301",
          task_id: "t-301",
          contract_version: 1,
          reason: "dispatch_error",
          category: "dispatch_error",
          question: "缺少可用执行角色",
          options: [
            {
              id: "opt-retry",
              label: "补齐配置后恢复推进",
              action: "resume",
              target_stage: "implement",
              recommended: false,
            },
          ],
          created_at: "2026-11-29T02:10:00Z",
        },
      ],
    });

    installMockFetch(async (url) => {
      if (url === "/api/bootstrap") return jsonResponse(singleWaitingBoot);
      if (url.startsWith("/api/agents"))
        return jsonResponse({ ok: true, agents: [], backends: [] });
      if (url === "/api/providers")
        return jsonResponse({ ok: true, providers: singleWaitingBoot.providers ?? [] });
      if (url === "/api/settings/providers")
        return jsonResponse({ ok: true, data: singleWaitingBoot.settings?.providers });
      if (url === "/api/settings/workflows")
        return jsonResponse({ ok: true, data: singleWaitingBoot.workflows });
      if (url === "/api/settings/roster")
        return jsonResponse({ ok: true, data: singleWaitingBoot.roster });
      return jsonResponse({ ok: true });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "0 可用 · 去接入" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "0 可用 · 去接入" }));

    await waitFor(() => {
      expect(document.querySelector('[data-task-return-dock="true"]')).toBeTruthy();
      expect(document.querySelector('[data-providers-onboarding-tip="true"]')).toBeTruthy();
    });

    // Dismissing return dock must hide it cleanly
    fireEvent.click(screen.getByRole("button", { name: "收起待恢复任务提示" }));
    await waitFor(() => {
      expect(document.querySelector('[data-task-return-dock="true"]')).toBeNull();
    });

    // Switching to Spaces tab must NOT show provider onboarding tip
    fireEvent.click(screen.getByRole("tab", { name: "项目空间" }));
    await waitFor(() => {
      expect(document.querySelector('[data-providers-onboarding-tip="true"]')).toBeNull();
    });
  });
});

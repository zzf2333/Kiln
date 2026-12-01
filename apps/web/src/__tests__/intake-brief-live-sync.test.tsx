// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_ROSTER_ROLE_IDS,
  createDefaultWorkflowTemplates,
  type BuiltinRosterRoleId,
  type RosterEntry,
} from "@kiln/protocol/web";
import type { BootstrapResponse } from "../api/types";
import { KilnWebStore, StoreContext } from "../state/store";
import { IntakeView } from "../views/IntakeView";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeRoster(): Record<string, RosterEntry> {
  const out: Record<string, RosterEntry> = {};
  for (const id of BUILTIN_ROSTER_ROLE_IDS as readonly BuiltinRosterRoleId[]) {
    out[id] = {
      group:
        id === "pm" || id === "main_dev" || id === "reviewer" || id === "verifier"
          ? "core"
          : "specialist",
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
      perm: id === "reviewer" || id === "verifier" ? "read_only" : "workspace_write",
      enabled: true,
      traits: id,
      mode: "agent",
      primary: { provider: "codex", model: "gpt-5.4" },
      fallbacks: [],
      allow_full_access_fallback: false,
      builtin: true,
    };
  }
  return out;
}

describe("Intake live SSE draft_updated sync & contract.goal preservation", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("updates right-hand BRIEF.md preview immediately on SSE intake.progress(draft_updated) while turn is still streaming, and does not overwrite PM contract.goal with temporary first-line title", async () => {
    const now = "2026-12-01T06:00:00.000Z";
    const bootstrapData = {
      version: "0.0.9",
      instanceId: "inst-live-1",
      tasks: [],
      pendingDecisions: [],
      drafts: [],
      spaces: {
        local: {
          schema_version: 1,
          id: "local",
          name: "Local",
          default_branch: "main",
          copy_untracked: [],
          clone_deps: [],
          freeze_patterns: [],
        },
        kiln: {
          schema_version: 1,
          id: "kiln",
          name: "Kiln",
          repo_path: "/Users/me/Kiln",
          default_branch: "main",
          default_accept_cmd: "pnpm test",
          copy_untracked: [],
          clone_deps: [],
          freeze_patterns: [],
        },
      },
      roles: {
        schema_version: 1,
        heterogeneous_review: false,
        roles: { intake: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false } },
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
        roster: makeRoster(),
      },
      workflows: {
        schema_version: 1,
        default_template_id: "standard_dev",
        heterogeneous_review: false,
        stage_bindings: { intake: { provider: "codex", model: "gpt-5.4", effort: "medium" } },
        stage_fallbacks: {},
        allow_full_access_fallback: {},
        verifier_capabilities: ["cli"],
        deliver_mode: "kernel",
        templates: createDefaultWorkflowTemplates(),
      },
      providers: [
        {
          provider_id: "codex",
          label: "Codex CLI",
          adapter: "codex_app_server",
          status: "ready",
          cooldown_until: null,
          local_window_cost_usd: 0,
          local_window_tokens: 0,
        },
      ],
      limits: {
        schema_version: 1,
        max_concurrent_slots: 2,
        p0_extra_slot: true,
        max_waiting_wip: 3,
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
          label: "Codex",
          capabilities: {
            interactiveChat: true,
            approvals: true,
            mcpInjection: true,
            usageCacheBreakdown: true,
            interrupt: true,
          },
          modes: [],
          models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }],
        },
      ],
      backends: [
        { id: "codex", backendId: "codex", connected: true, status: "connected", detail: "ok" },
      ],
      providerUsage: [],
    } as unknown as BootstrapResponse;

    const upsertPayloads: Array<Record<string, unknown>> = [];
    let resolveChat1: ((res: Response) => void) | null = null;

    fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url === "/api/bootstrap") return jsonResponse(bootstrapData);
      if (url.startsWith("/api/chat/commands")) {
        return jsonResponse({
          ok: true,
          role: "intake",
          agent: "codex",
          model: "gpt-5.4",
          commands: [],
          mcpServers: [],
        });
      }
      if (url === "/api/drafts" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        upsertPayloads.push(body);
        return jsonResponse({
          ok: true,
          draft: {
            schema_version: 1,
            id: "d-live-1",
            title: String(body.title ?? ""),
            space: "kiln",
            priority: "P2",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            contract: (body.contract as Record<string, unknown>) ?? {},
            created_at: now,
            updated_at: now,
          },
        });
      }
      if (url === "/api/drafts/d-live-1/chat" && method === "POST") {
        if (!resolveChat1) {
          return await new Promise<Response>((resolve) => {
            resolveChat1 = resolve;
          });
        }
        return jsonResponse({
          ok: true,
          messages: [{ who: "agent", name: "intake", text: "第二轮已确认。" }],
          brief_markdown: "## 1. 目标与用户场景\n实时同步完成。",
          draft: {
            schema_version: 1,
            id: "d-live-1",
            title: "PM 精炼标题",
            space: "kiln",
            priority: "P1",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            contract: {
              goal: "PM 独立完整目标描述（不同于标题）",
              end: "全仓检查通过",
              accept_cmd: "pnpm test",
              scope: ["packages/**"],
            },
            created_at: now,
            updated_at: now,
          },
        });
      }
      return jsonResponse({ ok: true });
    });

    const store = new KilnWebStore();
    await act(async () => {
      await store.bootstrap();
      store.updateIntakeForm({ mode: "project", space: "kiln", workspace_mode: "git_worktree" });
    });

    render(
      <StoreContext.Provider value={store}>
        <IntakeView />
      </StoreContext.Provider>,
    );

    const chatInput = document.getElementById("chatIn") as HTMLTextAreaElement;
    fireEvent.change(chatInput, {
      target: { value: "我输入了一段很长的口语描述希望立项助手帮我写定稿方案" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(resolveChat1).not.toBeNull();
    });

    // While chat HTTP request is STILL pending, SSE emits intake.progress(draft_updated) with brief_markdown!
    act(() => {
      (store as unknown as { handleSseEvent: (ev: unknown) => void }).handleSseEvent({
        seq: 1,
        type: "intake.progress",
        draftId: "d-live-1",
        kind: "draft_updated",
        toolName: "wb_plan",
        text: "已同步《产品方案》与立项草稿",
        brief_markdown: "## 1. 目标与用户场景\n实时同步完成。",
        draft: {
          schema_version: 1,
          id: "d-live-1",
          title: "PM 精炼标题",
          space: "kiln",
          priority: "P1",
          track: "L2",
          workspace_mode: "git_worktree",
          depends_on: [],
          open_questions: [],
          contract: {
            goal: "PM 独立完整目标描述（不同于标题）",
            end: "全仓检查通过",
            accept_cmd: "pnpm test",
            scope: ["packages/**"],
          },
          created_at: now,
          updated_at: now,
        },
        at: now,
      });
    });

    // Right-hand BRIEF.md preview immediately renders BEFORE resolveChat1 resolves!
    const preview = document.querySelector('[data-brief-preview="true"]');
    expect(preview?.textContent).toContain("1. 目标与用户场景");
    expect(preview?.textContent).toContain("实时同步完成。");

    // Finish Turn 1
    await act(async () => {
      resolveChat1!(
        jsonResponse({
          ok: true,
          messages: [{ who: "agent", name: "intake", text: "已同步右侧产品方案，请确认。" }],
          brief_markdown: "## 1. 目标与用户场景\n实时同步完成。",
          draft: {
            schema_version: 1,
            id: "d-live-1",
            title: "PM 精炼标题",
            space: "kiln",
            priority: "P1",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            open_questions: [],
            contract: {
              goal: "PM 独立完整目标描述（不同于标题）",
              end: "全仓检查通过",
              accept_cmd: "pnpm test",
              scope: ["packages/**"],
            },
            created_at: now,
            updated_at: now,
          },
        }),
      );
    });

    // Send Turn 2 message -> pre-sync POST /api/drafts MUST NOT overwrite PM's contract.goal with title!
    fireEvent.change(chatInput, { target: { value: "确认无误" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      expect(upsertPayloads.length).toBeGreaterThanOrEqual(2);
    });
    const turn2Contract = upsertPayloads[1]?.contract as { goal?: string } | undefined;
    expect(turn2Contract?.goal).toBe("PM 独立完整目标描述（不同于标题）");
  });

  it("ignores foreign SSE draft_updated when intakeDraftId is null, and drops stale in-flight chat replies after switching/resetting drafts", async () => {
    const now = "2026-12-01T07:00:00.000Z";
    const bootstrapData = {
      version: "0.0.9",
      instanceId: "inst-race-1",
      tasks: [],
      pendingDecisions: [],
      drafts: [],
      spaces: {
        local: {
          schema_version: 1,
          id: "local",
          name: "Local",
          default_branch: "main",
          copy_untracked: [],
          clone_deps: [],
          freeze_patterns: [],
        },
        kiln: {
          schema_version: 1,
          id: "kiln",
          name: "Kiln",
          repo_path: "/Users/me/Kiln",
          default_branch: "main",
          default_accept_cmd: "pnpm test",
          copy_untracked: [],
          clone_deps: [],
          freeze_patterns: [],
        },
      },
      roles: {
        schema_version: 1,
        heterogeneous_review: false,
        roles: { intake: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false } },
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
        roster: makeRoster(),
      },
      workflows: {
        schema_version: 1,
        default_template_id: "standard_dev",
        heterogeneous_review: false,
        stage_bindings: { intake: { provider: "codex", model: "gpt-5.4", effort: "medium" } },
        stage_fallbacks: {},
        allow_full_access_fallback: {},
        verifier_capabilities: ["cli"],
        deliver_mode: "kernel",
        templates: createDefaultWorkflowTemplates(),
      },
      providers: [
        {
          provider_id: "codex",
          label: "Codex CLI",
          adapter: "codex_app_server",
          status: "ready",
          cooldown_until: null,
          local_window_cost_usd: 0,
          local_window_tokens: 0,
        },
      ],
      limits: {
        schema_version: 1,
        max_concurrent_slots: 2,
        p0_extra_slot: true,
        max_waiting_wip: 3,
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
          label: "Codex",
          capabilities: {
            interactiveChat: true,
            approvals: true,
            mcpInjection: true,
            usageCacheBreakdown: true,
            interrupt: true,
          },
          modes: [],
          models: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }],
        },
      ],
      backends: [
        { id: "codex", backendId: "codex", connected: true, status: "connected", detail: "ok" },
      ],
      providerUsage: [],
    } as unknown as BootstrapResponse;

    let resolveStaleChat: ((res: Response) => void) | null = null;
    fetchMock.mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url === "/api/bootstrap") return jsonResponse(bootstrapData);
      if (url === "/api/drafts" && method === "POST") {
        return jsonResponse({
          ok: true,
          draft: {
            schema_version: 1,
            id: "d-old",
            title: "旧草稿",
            space: "kiln",
            priority: "P2",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            contract: {},
            created_at: now,
            updated_at: now,
          },
        });
      }
      if (url === "/api/drafts/d-old/chat" && method === "POST") {
        return await new Promise<Response>((resolve) => {
          resolveStaleChat = resolve;
        });
      }
      if (url === "/api/drafts/d-new/chat" && method === "GET") {
        return jsonResponse({
          ok: true,
          messages: [{ who: "agent", name: "intake", text: "新草稿欢迎语" }],
        });
      }
      return jsonResponse({ ok: true });
    });

    const store = new KilnWebStore();
    await act(async () => {
      await store.bootstrap();
      store.updateIntakeForm({ mode: "project", space: "kiln", workspace_mode: "git_worktree" });
    });

    // 1. Blank session (`intakeDraftId === null`) must ignore foreign SSE draft_updated!
    expect(store.getState().intakeDraftId).toBeNull();
    act(() => {
      (store as unknown as { handleSseEvent: (ev: unknown) => void }).handleSseEvent({
        seq: 1,
        type: "intake.progress",
        draftId: "d-foreign",
        kind: "draft_updated",
        toolName: "wb_plan",
        text: "无关草稿同步",
        brief_markdown: "## 污染方案",
        at: now,
      });
    });
    expect(store.getState().intakeForm.brief_markdown).toBe("");

    // 2. Start in-flight chat on d-old, then switch to d-new BEFORE d-old resolves
    let chatPromise!: Promise<void>;
    act(() => {
      chatPromise = store.sendIntakeChat("旧草稿提问");
    });
    await waitFor(() => {
      expect(resolveStaleChat).not.toBeNull();
    });

    await act(async () => {
      await store.loadDraftIntoIntake({
        schema_version: 1,
        id: "d-new",
        title: "新草稿标题",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        depends_on: [],
        contract: {},
        brief_markdown: "## 新草稿方案",
        created_at: now,
        updated_at: now,
      });
    });
    expect(store.getState().intakeDraftId).toBe("d-new");

    await act(async () => {
      resolveStaleChat!(
        jsonResponse({
          ok: true,
          messages: [{ who: "agent", name: "intake", text: "旧草稿迟到回复" }],
          brief_markdown: "## 旧草稿迟到方案",
          draft: {
            schema_version: 1,
            id: "d-old",
            title: "旧草稿迟到标题",
            space: "kiln",
            priority: "P2",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            contract: {},
            created_at: now,
            updated_at: now,
          },
        }),
      );
      await chatPromise;
    });

    expect(store.getState().intakeDraftId).toBe("d-new");
    expect(store.getState().intakeForm.title).toBe("新草稿标题");
    expect(store.getState().intakeForm.brief_markdown).toBe("## 新草稿方案");
    expect(store.getState().intakeMessages.some((m) => m.text.includes("旧草稿迟到回复"))).toBe(
      false,
    );
  });
});

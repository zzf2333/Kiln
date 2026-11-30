// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_ROSTER_ROLE_IDS,
  createDefaultWorkflowTemplates,
  type BuiltinRosterRoleId,
  type ProvidersConfig,
  type RosterEntry,
} from "@kiln/protocol/web";
import { subscribeSseEvents } from "../api/client";
import type { BootstrapResponse } from "../api/types";
import { CommandPalette } from "../components/CommandPalette";
import { RemoteSettingsPanel } from "../components/RemoteSettingsPanel";
import { ReviewChecklistPanel } from "../components/ReviewChecklistPanel";
import { fmtResetLocalExact } from "../state/format";
import { KilnWebStore, StoreContext } from "../state/store";
import { IntakeView } from "../views/IntakeView";
import { DetailView } from "../views/DetailView";
import { UsageView } from "../views/UsageView";
import { WorkflowView } from "../views/WorkflowView";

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

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  const provCfg: ProvidersConfig = {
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
    ],
  };
  return {
    version: "0.0.8",
    instanceId: "inst-default-1",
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
        default_accept_cmd: "npm test",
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
        verifier: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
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
      roster: makeRoster(),
    },
    workflows: {
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      stage_bindings: {
        intake: { provider: "codex", model: "gpt-5.4", effort: "medium" },
        implement: { provider: "codex", model: "gpt-5.4", effort: "medium" },
        review: { provider: "codex", model: "gpt-5.4", effort: "medium" },
        accept: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      },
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
        native_quota: {
          source: "codex_rate_limit",
          used_percent: 11,
          window_duration_mins: 10080,
          resets_at: "2026-12-03T01:47:47.000Z",
        },
        local_window_cost_usd: 0.48,
        local_window_tokens: 949667,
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
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 200,
      totalTokens: 1200,
      costUsd: 0.48,
      byAgent: {
        codex: {
          inputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 200,
          totalTokens: 1200,
          costUsd: 0.48,
        },
      },
      byModel: {},
    },
    runningCount: 0,
    agents: [
      {
        id: "codex",
        label: "Codex CLI",
        modes: [],
        models: [{ id: "gpt-5.4", label: "gpt-5.4", thinkingOptions: [] }],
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
    settings: {
      roles: {
        schema_version: 1,
        heterogeneous_review: false,
        roles: {
          intake: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
          worker: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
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
      providers: provCfg,
    },
    ...overrides,
  };
}

describe("Full Real Audit UI & Store Fixes", () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;

  beforeEach(() => {
    window.localStorage.clear();
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
  });

  it("BUG-006: recreates EventSource after CLOSED with backoff and clears offline banner on reopen", async () => {
    vi.useFakeTimers();
    const instances: Array<{
      readyState: number;
      closed: boolean;
      onopen: (() => void) | null;
      onerror: (() => void) | null;
      emitOpen: () => void;
      emitClosedError: () => void;
    }> = [];

    class FakeEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 0;
      closed = false;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: MessageEvent<string>) => void) | null = null;
      addEventListener(): void {}
      removeEventListener(): void {}
      close(): void {
        this.closed = true;
        this.readyState = 2;
      }
      emitOpen(): void {
        this.readyState = 1;
        this.onopen?.();
      }
      emitClosedError(): void {
        this.readyState = 2;
        this.onerror?.();
      }
      constructor(_url: string) {
        instances.push(this);
      }
    }

    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;

    const statuses: string[] = [];
    const unsubscribe = subscribeSseEvents({
      onEvent: () => {},
      onStatusChange: (s) => statuses.push(s),
    });

    expect(instances).toHaveLength(1);
    instances[0]!.emitOpen();
    expect(statuses).toEqual(["connected"]);

    // Simulate permanent EventSource closure (readyState = CLOSED = 2)
    instances[0]!.emitClosedError();
    expect(statuses).toEqual(["connected", "reconnecting"]);
    expect(instances[0]!.closed).toBe(true);

    // Advance 1000ms backoff -> second EventSource created automatically
    vi.advanceTimersByTime(1000);
    expect(instances).toHaveLength(2);
    instances[1]!.emitOpen();
    expect(statuses).toEqual(["connected", "reconnecting", "connected"]);

    unsubscribe();

    // Also verify KilnWebStore clears networkOffline immediately upon SSE "connected"
    let bootCount = 0;
    let resolveBoot2!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        bootCount += 1;
        if (bootCount === 1) return jsonResponse(makeBootstrap());
        return await new Promise<Response>((resolve) => {
          resolveBoot2 = resolve;
        });
      }
      return jsonResponse({});
    });

    const store = new KilnWebStore();
    const stopStore = store.start();
    await vi.waitFor(() => expect(store.getState().bootstrapLoaded).toBe(true));

    const latestEs = instances[instances.length - 1]!;
    latestEs.emitClosedError();
    expect(store.getState().networkOffline).toBe(true);

    vi.advanceTimersByTime(1000);
    const reopenedEs = instances[instances.length - 1]!;
    reopenedEs.emitOpen();
    expect(store.getState().networkOffline).toBe(false);
    expect(store.getState().sseStatus).toBe("connected");

    resolveBoot2(jsonResponse(makeBootstrap()));
    stopStore();
  });

  it("BUG-002: CommandPalette ignores Cmd+Shift+K and Ctrl+Alt+K while opening on plain Cmd/Ctrl+K", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(makeBootstrap());
      }
      return jsonResponse({});
    });

    const store = new KilnWebStore();
    render(
      <StoreContext.Provider value={store}>
        <CommandPalette />
      </StoreContext.Provider>,
    );

    fireEvent.keyDown(document, { key: "k", metaKey: true, shiftKey: true });
    expect(store.getState().paletteOpen).toBe(false);

    fireEvent.keyDown(document, { key: "K", ctrlKey: true, altKey: true });
    expect(store.getState().paletteOpen).toBe(false);

    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(store.getState().paletteOpen).toBe(true);
  });

  it("BUG-004: isolates ACTIVE_INTAKE_LOCAL_KEY per instanceId so blank KILN_HOME never inherits ghost drafts", async () => {
    let activeBoot = makeBootstrap({
      instanceId: "aaaaaaaaaaaa",
      drafts: [],
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(activeBoot);
      }
      return jsonResponse({});
    });

    // Instance A writes an unsent local intake draft
    const storeA = new KilnWebStore();
    await storeA.bootstrap();
    storeA.updateIntakeForm({ title: "Instance A Ghost Draft", space: "qa_removed" });
    storeA.setIntakeComposerText("A unfinished message");
    expect(window.localStorage.getItem("kiln.activeIntakeLocalDraft:aaaaaaaaaaaa")).not.toBeNull();

    // Blank Instance B with same origin port but different instanceId must NOT restore Instance A's draft
    activeBoot = makeBootstrap({
      instanceId: "bbbbbbbbbbbb",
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
    });
    const storeB = new KilnWebStore();
    await storeB.bootstrap();
    expect(storeB.getState().intakeActiveOpen).toBe(false);
    expect(storeB.getState().intakeForm.title).toBe("");
    expect(storeB.getState().intakeComposerText).toBe("");

    // Switching back to Instance A restores Instance A's snapshot
    activeBoot = makeBootstrap({ instanceId: "aaaaaaaaaaaa", drafts: [] });
    const storeA2 = new KilnWebStore();
    await storeA2.bootstrap();
    expect(storeA2.getState().intakeActiveOpen).toBe(true);
    expect(storeA2.getState().intakeForm.title).toBe("Instance A Ghost Draft");
  });

  it("BUG-003 & BUG-005 & BUG-009: formats Codex resetAt, preserves builtin workflow preset, exposes :4390 port, and keeps .chip-tab CSS non-native", async () => {
    let savedWorkflowsBody: {
      templates: Array<{ id: string; blueprint: { preset: string } }>;
    } | null = null;
    let savedRemotePayload: unknown = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(makeBootstrap());
      }
      if (url === "/api/settings/workflows" && method === "PUT") {
        savedWorkflowsBody = JSON.parse(String(init?.body ?? "{}")) as {
          templates: Array<{ id: string; blueprint: { preset: string } }>;
        };
        return jsonResponse({ ok: true, section: "workflows", data: savedWorkflowsBody });
      }
      if (url === "/api/settings/remote" && method === "GET") {
        return jsonResponse({
          ok: true,
          localPort: 4390,
          activeDeviceCount: 0,
          runtime: { listening: false, port: null, baseUrl: null },
          remote: {
            schema_version: 1,
            enabled: false,
            remote_port: 4391,
            keep_awake_on_ac: true,
            notifications: {
              enabled: false,
              channel: "webhook",
              url: "",
              priorities: ["P0", "P1"],
            },
          },
        });
      }
      if (url === "/api/settings/remote" && method === "PUT") {
        savedRemotePayload = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({ ok: true, localPort: 4390, data: savedRemotePayload });
      }
      if (url === "/api/remote/devices") {
        return jsonResponse({ ok: true, devices: [] });
      }
      if (url === "/api/remote/tailscale") {
        return jsonResponse({
          ok: true,
          installed: false,
          running: false,
          backendState: null,
          dnsName: null,
          magicDnsUrl: null,
          serveActive: false,
          serveConfiguredForPort: false,
          serveTargets: [],
          remotePort: 4391,
          recommendedCommand: "tailscale serve --bg http://127.0.0.1:4391",
          detail:
            "未检测到可用的 Tailscale 客户端（安装并启动 Tailscale 后可执行上方命令开启转发）",
        });
      }
      return jsonResponse({});
    });

    // 1. BUG-005a: UsageView formats quota.resetAt with fmtResetLocalExact
    const store = new KilnWebStore();
    await store.bootstrap();
    const { unmount: unmountUsage } = render(
      <StoreContext.Provider value={store}>
        <UsageView />
      </StoreContext.Provider>,
    );
    const expectedLocalReset = fmtResetLocalExact("2026-12-03T01:47:47.000Z");
    expect(screen.getByText(new RegExp(`7天窗口 · ${expectedLocalReset} 重置`))).toBeTruthy();
    expect(screen.queryByText(/2026-12-03T01:47:47\.000Z/)).toBeNull();
    unmountUsage();

    // 2. BUG-005b: WorkflowView toggles preserve builtin standard_dev preset
    const { unmount: unmountWf } = render(
      <StoreContext.Provider value={store}>
        <WorkflowView />
      </StoreContext.Provider>,
    );
    const researchToggle = screen.getByRole("button", { name: "前置调研" });
    fireEvent.click(researchToggle);
    fireEvent.click(researchToggle);
    fireEvent.click(screen.getByRole("button", { name: /保存工作流/ }));
    await waitFor(() => expect(savedWorkflowsBody).not.toBeNull());
    expect(
      savedWorkflowsBody!.templates.find((t) => t.id === "standard_dev")?.blueprint.preset,
    ).toBe("standard_dev");
    unmountWf();

    // 3. BUG-009b: RemoteSettingsPanel shows :4390 and blocks remote port == 4390
    const { unmount: unmountRemote } = render(
      <StoreContext.Provider value={store}>
        <RemoteSettingsPanel />
      </StoreContext.Provider>,
    );
    await waitFor(() => expect(screen.getByText(/与本机 :4390 隔离/)).toBeTruthy());
    expect(screen.getByText(/切勿指向 :4390/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("远程监听端口"), { target: { value: "4390" } });
    fireEvent.click(screen.getAllByRole("button", { name: "保存远程设置" })[0]!);
    expect(screen.getByText(/远程端口不可与本机端口 4390 冲突/)).toBeTruthy();
    expect(savedRemotePayload).toBeNull();
    unmountRemote();
  });

  it("BUG-007 & BUG-008: IntakeView keeps accept enabled on standard_dev, syncs /split Markdown slices, and shows passed checklist copy", async () => {
    let submittedTaskBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(makeBootstrap());
      }
      if (url === "/api/drafts" && method === "POST") {
        return jsonResponse({
          draft: {
            id: "d-split-sync",
            title: "Split Sync",
            space: "demo",
            priority: "P2",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            open_questions: [],
            contract: {
              goal: "Split Sync",
              end: "Done",
              accept_cmd: "npm test",
              scope: ["README.md", "src/math.mjs", "test/math.test.mjs"],
              non_goals: [],
              deliver: { mode: "merge_main", cmd: null },
              human_accept: false,
              external_actions: "ask",
            },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        });
      }
      if (url === "/api/drafts/d-split-sync/chat" && method === "POST") {
        return jsonResponse({
          reply: {
            who: "agent",
            name: "intake",
            text: [
              "| 切片 | 独立交付物 | 依赖关系 | 推荐蓝图 |",
              "| --- | --- | --- | --- |",
              "| MVP 1 (slice-1) | 在 `README.md` 末尾追加 QA 测试说明 | 无 | `quick` |",
              "| MVP 2 (slice-2) | 在 `src/math.mjs` 新增 subtract 及 `test/math.test.mjs` 单测 | 依赖 `slice-1` | `standard_dev` |",
            ].join("\n"),
          },
        });
      }
      if (url === "/api/drafts/d-split-sync/commit" && method === "POST") {
        submittedTaskBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return jsonResponse({
          card: {
            id: "t-std-accept",
            title: "Std Dev Accept Task",
            space: "demo",
            priority: "P2",
            track: "L2",
            workspace_mode: "git_worktree",
            depends_on: [],
            workflow: submittedTaskBody.workflow,
            contract: { goal: "Std Dev Accept Task", end: "Done" },
          },
          state: { status: "queued", stage: "implement" },
        });
      }
      return jsonResponse({});
    });

    const store = new KilnWebStore();
    await store.bootstrap();

    const { unmount: unmountIntake } = render(
      <StoreContext.Provider value={store}>
        <IntakeView />
      </StoreContext.Provider>,
    );

    // Switch right tab to 立项设置 to access workflow preset radio & split controls
    fireEvent.click(screen.getByRole("tab", { name: /立项设置/ }));

    // BUG-008: select quick first, then click 标准开发 radio -> 独立验收 must remain ON and workflow contains stage: accept
    fireEvent.click(screen.getByRole("radio", { name: "快速通道" }));
    fireEvent.click(screen.getByRole("radio", { name: "标准开发" }));
    const acceptChip = screen.getByRole("button", { name: "独立验收" });
    expect(acceptChip.getAttribute("aria-pressed")).toBe("true");

    // BUG-007a: send /split returning Markdown slice table -> auto-syncs DAG preview AND clicking 拆分为多卡 DAG syncs when cleared
    await act(async () => {
      await store.sendIntakeChat("/split");
    });
    fireEvent.click(screen.getByRole("tab", { name: /立项设置/ }));
    const autoSyncedDag = await screen.findByLabelText("多卡拆片 DAG 预览");
    expect(
      (within(autoSyncedDag).getByLabelText("切片 slice-1 标题") as HTMLInputElement).value,
    ).toContain("README.md");
    expect(
      (within(autoSyncedDag).getByLabelText("切片 slice-2 标题") as HTMLInputElement).value,
    ).toContain("src/math.mjs");

    fireEvent.click(within(autoSyncedDag).getByRole("button", { name: "返回单卡" }));
    fireEvent.click(screen.getByRole("button", { name: "拆分为多卡 DAG" }));
    const dagPanel = await screen.findByLabelText("多卡拆片 DAG 预览");
    expect(
      (within(dagPanel).getByLabelText("切片 slice-1 标题") as HTMLInputElement).value,
    ).toContain("README.md");
    expect(
      (within(dagPanel).getByLabelText("切片 slice-2 标题") as HTMLInputElement).value,
    ).toContain("src/math.mjs");
    expect(store.getState().intakeForm.split_cards[0]!.contract.scope).toEqual(["README.md"]);
    expect(store.getState().intakeForm.split_cards[1]!.contract.scope).toEqual([
      "src/math.mjs",
      "test/math.test.mjs",
    ]);
    expect(store.getState().intakeForm.split_cards[1]!.depends_on_temp_ids).toEqual(["slice-1"]);

    // Return to single card & commit standard_dev task -> verify workflow contains stage: accept
    fireEvent.click(within(dagPanel).getByRole("button", { name: "返回单卡" }));
    act(() => {
      store.updateIntakeForm({
        title: "Std Dev Accept Task",
        end: "合入 main",
        accept_cmd: "npm test",
        scope: "src/**",
        brief_markdown: "# Brief\n\nTarget",
      });
    });
    const createBtn = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "＋ 创建新任务" }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
      return btn;
    });
    fireEvent.click(createBtn);
    await waitFor(() => expect(submittedTaskBody).not.toBeNull());
    const wfSteps = (submittedTaskBody!.workflow as { steps: Array<{ stage?: string }> }).steps;
    expect(wfSteps.some((s) => s.stage === "accept")).toBe(true);
    unmountIntake();

    // BUG-007b: ReviewChecklistPanel with all passed accept items on done task shows passed copy without defect prompts
    render(
      <ReviewChecklistPanel
        taskId="t-101"
        taskStatus="done"
        taskStage="deliver"
        items={[
          {
            id: "004-accept:sc-1",
            run_dir: "004-accept",
            source: "accept",
            severity: "pass",
            title: "场景 1：常规乘法",
          },
          {
            id: "004-accept:sc-2",
            run_dir: "004-accept",
            source: "accept",
            severity: "pass",
            title: "场景 2：空数组异常",
          },
        ]}
        onResolved={() => {}}
      />,
    );
    expect(screen.getByText("验收场景明细（全部通过 · 2）")).toBeTruthy();
    expect(screen.getByText("所有真实验收场景均已核验通过")).toBeTruthy();
    expect(screen.queryByText(/缺陷清单/)).toBeNull();
    expect(screen.queryByRole("button", { name: "打回修复" })).toBeNull();
  });

  it("GA-003/004/005: warns & auto-pairs dual synthesis fallback, links research toggle to roster.researcher, and exposes scratch reveal, handoff download, and B18 skipped gates", async () => {
    let workflowsConfig = {
      schema_version: 1 as const,
      default_template_id: "standard_dev",
      heterogeneous_review: true,
      stage_bindings: {
        intake: { provider: "codex", model: "gpt-5.4" },
        plan: { provider: "codex", model: "gpt-5.4" },
        implement: { provider: "codex", model: "gpt-5.4" },
        review: { provider: "pi", model: "sonnet-4-6" },
        accept: { provider: "codex", model: "gpt-5.4" },
      } as Record<string, { provider: string; model: string }>,
      stage_fallbacks: {} as Record<string, Array<{ provider: string; model: string }>>,
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli" as const],
      deliver_mode: "kernel" as const,
      templates: createDefaultWorkflowTemplates(),
    };
    const roster = makeRoster();
    roster.architect = {
      ...roster.architect!,
      enabled: true,
      primary: { provider: "codex", model: "gpt-5.4" },
      fallbacks: [],
    };
    roster.advisor = {
      ...roster.advisor!,
      enabled: false,
      primary: undefined,
      fallbacks: [],
    };
    roster.researcher = { ...roster.researcher!, enabled: false, primary: undefined };

    let savedWorkflowPayload: Record<string, unknown> | null = null;
    const revealedPaths: string[] = [];
    const copiedTexts: string[] = [];
    const writeTextMock = vi.fn(async (txt: string) => {
      copiedTexts.push(txt);
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: writeTextMock },
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        const boot = makeBootstrap({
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
                readOnlySandbox: true,
              },
              modes: [
                { id: "read_only", label: "Read Only" },
                { id: "workspace_write", label: "Workspace Write" },
              ],
              models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
            },
            {
              id: "pi",
              label: "Pi",
              capabilities: {
                interactiveChat: true,
                approvals: true,
                mcpInjection: false,
                usageCacheBreakdown: true,
                interrupt: true,
                readOnlySandbox: true,
              },
              modes: [
                { id: "read_only", label: "Read Only" },
                { id: "workspace_write", label: "Workspace Write" },
              ],
              models: [{ id: "sonnet-4-6", label: "Sonnet 4.6" }],
            },
          ],
          providers: [
            {
              provider_id: "codex",
              label: "Codex",
              adapter: "codex_app_server",
              status: "ready",
            },
            {
              provider_id: "pi",
              label: "Pi",
              adapter: "pi_rpc",
              status: "ready",
            },
          ],
        });
        boot.workflows = workflowsConfig as unknown as BootstrapResponse["workflows"];
        boot.roster!.roster = roster;
        return jsonResponse(boot);
      }
      if (url === "/api/settings/workflows" && method === "PUT") {
        savedWorkflowPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        workflowsConfig = savedWorkflowPayload as typeof workflowsConfig;
        const advisorFbs = workflowsConfig.stage_fallbacks.advisor ?? [];
        if (workflowsConfig.stage_bindings.advisor) {
          roster.advisor = {
            ...roster.advisor!,
            enabled: true,
            primary: workflowsConfig.stage_bindings.advisor,
            fallbacks: advisorFbs,
          };
        }
        if (workflowsConfig.stage_bindings.research) {
          roster.researcher = {
            ...roster.researcher!,
            enabled: true,
            primary: workflowsConfig.stage_bindings.research,
          };
        }
        return jsonResponse({
          ok: true,
          section: "workflows",
          data: workflowsConfig,
          roster: { schema_version: 2, heterogeneous_review: true, roster },
        });
      }
      if (url === "/api/system/reveal-path" && method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { path: string };
        revealedPaths.push(parsed.path);
        return jsonResponse({ ok: true, path: parsed.path });
      }
      if (url === "/api/tasks/t-ga-detail") {
        return jsonResponse({
          card: {
            schema_version: 1,
            id: "t-ga-detail",
            title: "GA Scratch & B18 Task",
            space: "local",
            priority: "P2",
            effective_priority: "P2",
            track: "L2",
            workspace_mode: "scratch_dir",
            depends_on: [],
            contract_version: 1,
            limits: {
              retries_per_stage: 2,
              review_rounds: 3,
              advisor_calls: 1,
              max_tokens: 5_000_000,
            },
            workflow: {
              preset: "standard_dev",
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
                { kind: "agent", stage: "accept", role: "verifier", fresh_context: true },
                { kind: "command", stage: "deliver", mode: "manual" },
              ],
            },
            contract: {
              goal: "Generate output",
              end: "Done",
              accept_cmd: "echo ok",
              accept_files_hash: "pending",
              scope: ["README.md"],
              non_goals: [],
              deliver: { mode: "manual" },
              human_accept: false,
              external_actions: "ask",
            },
            created_at: "2026-11-30T00:00:00Z",
            updated_at: "2026-11-30T00:01:00Z",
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
            updatedAt: "2026-11-30T00:01:00Z",
          },
          brief: "# Brief\n\nDocs update",
          decisions: "",
          pendingDecision: null,
          ledgerProposals: [],
          scratchWorkspace: {
            dir: "/tmp/kiln-home/workspaces/t-ga-detail",
            files: ["README.md"],
          },
          runs: [
            {
              dirName: "001-implement",
              meta: {
                schema_version: 1,
                run_id: "run-1",
                task_id: "t-ga-detail",
                stage: "implement",
                round: 1,
                contract_version: 1,
                role: "worker",
                agent: "codex",
                model: "gpt-5.4",
                started_at: "2026-11-30T00:00:10Z",
              },
              handoff: "# Handoff Body",
              receipt: null,
              gate: {
                schema_version: 1,
                run_id: "run-1",
                contract_version: 1,
                accept_exit_code: 0,
                schema_ok: true,
                scope_ok: true,
                artifacts_ok: true,
                frozen_files_changed: [],
                out_of_scope_paths: [],
                checked_at: "2026-11-30T00:00:20Z",
              },
              events: [],
              eventsCount: 0,
            },
          ],
          usageTurns: [],
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            costUsd: 0,
            cacheNetSavedUsd: 0,
            unknownPricingModels: [],
            byAgent: {},
            byModel: {},
          },
          stateEvents: [
            {
              type: "running",
              at: "2026-11-30T00:00:10Z",
              run_id: "run-1",
              stage: "implement",
              round: 1,
              contract_version: 1,
            },
            {
              type: "stage_fast_forwarded",
              at: "2026-11-30T00:00:25Z",
              contract_version: 1,
              skipped_stage: "review",
              to_stage: "deliver",
              reason: "docs_only",
              changed_paths: ["README.md"],
            },
          ],
          steers: [],
          chatMessages: [],
        });
      }
      return jsonResponse({});
    });

    const store = new KilnWebStore();
    await store.bootstrap();

    // 1. GA-003: Dual synthesis without Brain B displays inline warning & one-click auto-pair resolves it
    const { unmount: unmountIntake } = render(
      <StoreContext.Provider value={store}>
        <IntakeView />
      </StoreContext.Provider>,
    );
    fireEvent.click(screen.getByRole("tab", { name: /立项设置/ }));
    fireEvent.click(screen.getByRole("button", { name: "顾问方案" }));
    fireEvent.click(screen.getByRole("button", { name: "双脑博弈方案" }));
    expect(document.querySelector('[data-dual-synthesis-warning="true"]')?.textContent).toContain(
      "尚未配置异构备选模型",
    );
    fireEvent.click(screen.getByRole("button", { name: "一键配齐异构备选" }));
    await waitFor(() => {
      expect(document.querySelector('[data-dual-synthesis-warning="true"]')).toBeNull();
    });
    expect(
      (savedWorkflowPayload!.stage_bindings as Record<string, { provider: string; model: string }>)
        .advisor,
    ).toEqual({ provider: "codex", model: "gpt-5.4" });
    expect(store.getState().roster.roster.advisor?.enabled).toBe(true);
    expect(
      (savedWorkflowPayload!.stage_fallbacks as Record<string, Array<{ provider: string }>>)
        .advisor,
    ).toEqual([{ provider: "pi", model: "sonnet-4-6" }]);
    unmountIntake();

    // 2. GA-004: Toggling 前置调研 in WorkflowView populates stage_bindings.research & saves into roster.researcher.enabled=true
    const { unmount: unmountWf } = render(
      <StoreContext.Provider value={store}>
        <WorkflowView />
      </StoreContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "前置调研" }));
    const saveWfBtn = await waitFor(() => {
      const b = screen.getByRole("button", { name: /保存/ }) as HTMLButtonElement;
      expect(b.disabled).toBe(false);
      return b;
    });
    fireEvent.click(saveWfBtn);
    await waitFor(() => {
      expect(
        (savedWorkflowPayload!.stage_bindings as Record<string, unknown>).research,
      ).toBeTruthy();
    });
    expect(store.getState().roster.roster.researcher?.enabled).toBe(true);
    unmountWf();

    // 3. GA-005: DetailView scratch_dir reveal/copy, 复制交接包 + 下载 .md, and B18 已跳过 gates
    await act(async () => {
      store.openTask("t-ga-detail");
    });
    render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "复制交接包" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "下载交接包 Markdown" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "导出交接包" })).toBeNull();

    const scratchBar = await screen.findByLabelText("临时沙盒产物目录");
    fireEvent.click(within(scratchBar).getByRole("button", { name: "打开目录" }));
    await waitFor(() => {
      expect(revealedPaths).toContain("/tmp/kiln-home/workspaces/t-ga-detail");
    });
    fireEvent.click(within(scratchBar).getByRole("button", { name: "README.md" }));
    await waitFor(() => {
      expect(revealedPaths).toContain("/tmp/kiln-home/workspaces/t-ga-detail/README.md");
    });
    fireEvent.click(within(scratchBar).getByRole("button", { name: "复制路径" }));
    await waitFor(() => {
      expect(copiedTexts).toContain("/tmp/kiln-home/workspaces/t-ga-detail");
    });

    const gatesPanel = screen.getByLabelText("防跑偏门禁状态");
    expect(gatesPanel.textContent).toContain("快进已跳过");
    const matrix = screen.getByLabelText("验真与验收矩阵");
    expect(matrix.textContent).not.toContain("待执行");
    expect(matrix.textContent).toContain("已跳过");
  });
});

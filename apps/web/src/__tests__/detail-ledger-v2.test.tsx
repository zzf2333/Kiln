// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWorkflowPreset } from "@kiln/protocol/web";
import type { TaskDetailResponse } from "../api/types";
import { KilnWebStore, StoreContext } from "../state/store";
import { DetailView } from "../views/DetailView";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("DetailView V2 Scheme B (narrow-left flow rail + wide precision ledger)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders narrow-left flow rail + live execution panel when running, folds long Markdown by default, and switches step inspection", async () => {
    const now = "2026-12-01T12:00:00.000Z";
    const steerCalls: Array<{ message: string; interrupt: boolean }> = [];

    const detail: TaskDetailResponse = {
      card: {
        schema_version: 1,
        id: "t-ledger-b",
        title: "Obsidian 插件健康度审查与推荐报告",
        space: "local",
        priority: "P2",
        track: "L2",
        workspace_mode: "host_scoped",
        parent: null,
        depends_on: [],
        workflow: buildWorkflowPreset("standard_dev", { includeResearch: true, includePlan: true }),
        contract_version: 1,
        contract: {
          goal: "只读扫描 Obsidian 插件并输出中文审查报告",
          end: "生成 REPORT.md",
          accept_cmd: "test -s REPORT.md",
          accept_files_hash: "sha256:ok",
          scope: ["/Users/demo/Obsidian-Audit/**"],
          non_goals: ["不改动原 Vault"],
          deliver: { mode: "manual", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: {
          retries_per_stage: 2,
          review_rounds: 2,
          advisor_calls: 1,
          max_tokens: 300_000,
        },
        created_at: now,
        updated_at: now,
      },
      state: {
        status: "running",
        stage: "implement",
        round: 1,
        activeRunId: "run-impl-1",
        priority: "P2",
        effectivePriority: "P2",
        track: "L2",
        contractVersion: 1,
        updatedAt: now,
      },
      brief: "# 立项方案\n\n目标路径 `/Users/demo/Obsidian-Audit/REPORT.md`",
      research:
        "## 调研结论\n\n| 分级 | 数量 |\n| --- | --- |\n| 活跃 | 7 |\n\n参考 [DetailView.tsx](file:///Users/demo/apps/web/src/views/DetailView.tsx)",
      plan: "## 实施方案\n\n- [x] 采用单向数据流与左窄右宽台账布局",
      decisions: "",
      pendingDecision: null,
      ledgerProposals: [],
      stateEvents: [{ type: "queued", at: now }],
      runs: [
        {
          dirName: "001-research",
          status: "done",
          startedAt: "2026-12-01T11:55:00.000Z",
          endedAt: "2026-12-01T11:57:00.000Z",
          meta: {
            schema_version: 1,
            run_id: "run-res-1",
            task_id: "t-ledger-b",
            stage: "research",
            round: 1,
            role: "advisor",
            contract_version: 1,
            backend_id: "pi_rpc",
            agent: "pi",
            model: "advisor-model",
            session_ref: { backendId: "pi_rpc", sessionId: "s-res" },
            started_at: "2026-12-01T11:55:00.000Z",
          },
          ioSummary: {
            inputTitle: "盘点本机有效 Vault 与插件目录",
            inputRef: null,
            outputVerdict: "已裁决",
            outputSummary: "确认 12 款插件全部启用，零僵尸目录",
            changedPaths: [],
            gatePassed: null,
            totalTokens: 28_400,
            costUsd: 0,
          },
          handoff: null,
          receipt: "---\nrole: advisor\n---\n## 调研回执正文\n\n已完成 Vault 盘点。",
          gate: null,
          events: [
            { kind: "tool", at: now, name: "read_file", target: "obsidian.json", phase: "end" },
          ],
          eventsCount: 1,
        },
        {
          dirName: "002-implement",
          status: "active",
          startedAt: "2026-12-01T11:58:00.000Z",
          meta: {
            schema_version: 1,
            run_id: "run-impl-1",
            task_id: "t-ledger-b",
            stage: "implement",
            round: 1,
            role: "worker",
            contract_version: 1,
            backend_id: "codex_app_server",
            agent: "codex",
            model: "gpt-5.4",
            session_ref: { backendId: "codex_app_server", sessionId: "s-impl" },
            started_at: "2026-12-01T11:58:00.000Z",
          },
          session: {
            backendId: "codex_app_server",
            sessionId: "s-impl",
            providerSessionId: "01a23152-69c",
            providerSessionPath: null,
            displaySessionId: "01a23152-69c",
            tuiSupported: true,
            tuiCommandPreview: "codex resume 01a23152-69c",
            tuiUnavailableReason: null,
            cwd: "/tmp/staged-audit",
          },
          ioSummary: {
            inputTitle: "联网核验上游仓库活跃度并生成报告",
            inputRef: null,
            outputVerdict: "进行中",
            outputSummary: "正在生成 REPORT.md 与脱敏 JSON",
            changedPaths: ["REPORT.md"],
            gatePassed: null,
            totalTokens: 64_000,
            costUsd: 0.35,
          },
          handoff: "# Handoff Context\n\n严格只读原库。",
          receipt: null,
          gate: null,
          events: [
            { kind: "tool", at: now, name: "read_file", target: "RESEARCH.md", phase: "end" },
            {
              kind: "tool",
              at: now,
              name: "bash",
              target: "pnpm typecheck",
              phase: "start",
            },
          ],
          eventsCount: 2,
        },
      ],
      usageTurns: [],
      usage: {
        inputTokens: 92_400,
        cachedInputTokens: 50_000,
        outputTokens: 12_000,
        totalTokens: 104_400,
        costUsd: 0.35,
        byAgent: {},
        byModel: {},
      },
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url === "/api/bootstrap") {
        return jsonResponse({
          auth_mode: "local",
          spaces: [
            {
              id: "local",
              name: "本机与临时",
              kind: "local",
              default_workspace_mode: "host_scoped",
            },
          ],
          tasks: [
            {
              id: "t-ledger-b",
              space: "local",
              parent_id: null,
              title: detail.card.title,
              priority: "P2",
              effective_priority: "P2",
              track: "L2",
              workspace_mode: "host_scoped",
              status: "running",
              stage: "implement",
              round: 1,
              active_run_id: "run-impl-1",
              contract_version: 1,
              depends_on: [],
              created_at: now,
              updated_at: now,
              tokens: {
                input_tokens: 92_400,
                cached_input_tokens: 50_000,
                output_tokens: 12_000,
                total_tokens: 104_400,
              },
              cost_usd: 0.35,
            },
          ],
          drafts: [],
          inbox: [],
          roster: { schema_version: 2, heterogeneous_review: true, roster: {} },
          providers: { schema_version: 1, providers: [] },
          limits: {
            schema_version: 1,
            max_parallel_runs: 2,
            max_waiting_wip: 5,
            max_daily_tokens: 0,
            max_daily_cost_usd: 0,
            billing_mode: "subscription",
            auto_retro_high_signal: false,
            stall_timeout_sec: 600,
          },
          pricing: { schema_version: 1, models: {} },
          agents: [],
          usage: {
            today: {
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              byAgent: {},
              byModel: {},
            },
            grand: {
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              byAgent: {},
              byModel: {},
            },
          },
          quotas: [],
        });
      }
      if (url === "/api/tasks/t-ledger-b") {
        return jsonResponse(detail);
      }
      if (url === "/api/tasks/t-ledger-b/steer" && init?.method === "POST") {
        steerCalls.push(
          JSON.parse(String(init.body ?? "{}")) as { message: string; interrupt: boolean },
        );
        return jsonResponse({ ok: true, interrupted: false });
      }
      return jsonResponse({ ok: true, runs: [] });
    });

    const store = new KilnWebStore();
    store.getState().authMode = "local";
    store.getState().spaces = {
      local: {
        id: "local",
        name: "本机与临时",
        kind: "local",
        default_workspace_mode: "host_scoped",
      } as never,
    };

    await act(async () => {
      store.openTask("t-ledger-b");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-ledger-b"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    // 1. Scheme B skeleton: narrow-left flow rail + wide main stage
    expect(container.querySelector('[data-detail-layout="narrow-left-ledger"]')).toBeTruthy();
    const flowRail = screen.getByLabelText("实况执行流程轨");
    const mainStage = screen.getByLabelText("步骤台账工作台");
    expect(flowRail).toBeTruthy();
    expect(mainStage).toBeTruthy();

    // 2. Active run displays Live Execution Stream panel + inline quick steer
    const livePanel = container.querySelector('[data-live-execution-panel="true"]');
    expect(livePanel).toBeTruthy();
    expect(livePanel?.textContent).toContain("实时执行动态");
    expect(livePanel?.textContent).toContain("pnpm typecheck");

    const quickSteerInput = within(livePanel as HTMLElement).getByLabelText("中途纠偏指令");
    fireEvent.change(quickSteerInput, { target: { value: "优先检查归档仓库标记" } });
    fireEvent.click(within(livePanel as HTMLElement).getByRole("button", { name: "发送纠偏" }));
    await waitFor(() => {
      expect(steerCalls).toEqual([{ message: "优先检查归档仓库标记", interrupt: false }]);
    });

    // 3. Long Markdown docs (RESEARCH.md / PLAN.md) are folded (<details open=false>) by default
    //    with zero nested maxHeight scroll traps, and expand cleanly via MarkdownContent
    const researchFold = container.querySelector(
      'details[data-doc-fold="research"]',
    ) as HTMLDetailsElement | null;
    const planFold = container.querySelector(
      'details[data-doc-fold="plan"]',
    ) as HTMLDetailsElement | null;
    expect(researchFold).toBeTruthy();
    expect(planFold).toBeTruthy();
    expect(researchFold?.open).toBe(false);
    expect(planFold?.open).toBe(false);

    fireEvent.click(within(researchFold!).getByText("技术调研报告（RESEARCH.md）"));
    expect(researchFold?.open).toBe(true);
    // Universal MarkdownContent renders table & file path pill inside expanded sheet
    expect(researchFold?.querySelector("table.md-table")).toBeTruthy();
    expect(researchFold?.querySelector(".md-file-pill")).toBeTruthy();

    // 4. Clicking step #1 in the left flow rail switches the right main stage to inspect step #1
    expect(mainStage.querySelector(".ledger-spec-v")?.textContent).toContain(
      "联网核验上游仓库活跃度并生成报告",
    );
    const runButtons = within(flowRail)
      .getAllByRole("button")
      .filter((b) => b.classList.contains("run"));
    expect(runButtons.length).toBe(2);
    fireEvent.click(runButtons[0]!);

    await waitFor(() => {
      expect(mainStage.querySelector(".ledger-spec-v")?.textContent).toContain(
        "盘点本机有效 Vault 与插件目录",
      );
    });
    const receiptFold = container.querySelector(
      'details[data-doc-fold="receipt"]',
    ) as HTMLDetailsElement | null;
    expect(receiptFold).toBeTruthy();
    expect(receiptFold?.open).toBe(false);
  });

  it("enforces valid flow-rail DOM, button stations, LedgerFold chevron with rightMeta, live error rows, Enter quick-steer, and resets local state on task switch", async () => {
    const now = "2026-12-01T12:00:00.000Z";
    const steerCalls: Array<{ message: string; interrupt: boolean }> = [];

    const makeDetail = (id: string, title: string, serviceLogSeed: string): TaskDetailResponse => ({
      card: {
        schema_version: 1,
        id,
        title,
        space: "local",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: buildWorkflowPreset("standard_dev", {
          includeResearch: true,
          includePlan: false,
        }),
        contract_version: 1,
        contract: {
          goal: `目标：${title}`,
          end: "完成验收",
          accept_cmd: "pnpm test",
          accept_files_hash: "sha256:ok",
          scope: ["apps/web/**"],
          non_goals: [],
          deliver: { mode: "manual", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: {
          retries_per_stage: 2,
          review_rounds: 2,
          advisor_calls: 1,
          max_tokens: 300_000,
        },
        created_at: now,
        updated_at: now,
      },
      state: {
        status: "running",
        stage: "implement",
        round: 1,
        activeRunId: `run-impl-${id}`,
        priority: "P2",
        effectivePriority: "P2",
        track: "L2",
        contractVersion: 1,
        updatedAt: now,
      },
      brief: `# ${title}`,
      research: "## 调研\n\n完成",
      plan: "",
      decisions: "",
      pendingDecision: null,
      ledgerProposals: [],
      stateEvents: [{ type: "queued", at: now }],
      activeAcceptEnv: {
        entryKind: "http_server",
        services: [
          {
            name: serviceLogSeed,
            port: 4399,
            status: "ready",
            url: "http://127.0.0.1:4399",
          },
        ],
        traffic: {
          observed: false,
          total_requests: 0,
          unique_paths: [],
          error_responses: [],
        },
      },
      runs: [
        {
          dirName: "001-research",
          status: "done",
          startedAt: "2026-12-01T11:55:00.000Z",
          endedAt: "2026-12-01T11:56:00.000Z",
          meta: {
            schema_version: 1,
            run_id: `run-res-${id}`,
            task_id: id,
            stage: "research",
            round: 1,
            role: "advisor",
            contract_version: 1,
            backend_id: "pi_rpc",
            agent: "pi",
            model: "advisor-model",
            session_ref: { backendId: "pi_rpc", sessionId: `s-res-${id}` },
            started_at: "2026-12-01T11:55:00.000Z",
          },
          ioSummary: {
            inputTitle: `${id} 调研输入`,
            inputRef: null,
            outputVerdict: "已裁决",
            outputSummary: `${id} 调研完成`,
            changedPaths: [],
            gatePassed: null,
            totalTokens: 1000,
            costUsd: 0.01,
          },
          handoff: null,
          receipt: "## 调研回执",
          gate: null,
          events: [],
          eventsCount: 0,
        },
        {
          dirName: "002-implement",
          status: "active",
          startedAt: "2026-12-01T11:58:00.000Z",
          meta: {
            schema_version: 1,
            run_id: `run-impl-${id}`,
            task_id: id,
            stage: "implement",
            round: 1,
            role: "worker",
            contract_version: 1,
            backend_id: "codex_app_server",
            agent: "codex",
            model: "gpt-5.4",
            session_ref: { backendId: "codex_app_server", sessionId: `s-impl-${id}` },
            started_at: "2026-12-01T11:58:00.000Z",
          },
          ioSummary: {
            inputTitle: `${id} 实施输入`,
            inputRef: null,
            outputVerdict: "进行中",
            outputSummary: `${id} 正在实施`,
            changedPaths: [],
            gatePassed: null,
            totalTokens: 2000,
            costUsd: 0.02,
          },
          handoff: null,
          receipt: null,
          gate: null,
          events: [
            {
              kind: "tool",
              at: now,
              name: "bash",
              target: "pnpm test",
              phase: "end",
              isError: true,
              detail: "exit 1",
            },
            {
              kind: "tool",
              at: now,
              name: "read_file",
              target: "README.md",
              phase: "start",
            },
          ],
          eventsCount: 2,
        },
        {
          dirName: "003-accept",
          status: "done",
          startedAt: "2026-12-01T11:59:00.000Z",
          endedAt: "2026-12-01T11:59:30.000Z",
          meta: {
            schema_version: 1,
            run_id: `run-acc-${id}`,
            task_id: id,
            stage: "accept",
            round: 1,
            role: "verifier",
            contract_version: 1,
            backend_id: "pi_rpc",
            agent: "pi",
            model: "verifier-model",
            session_ref: { backendId: "pi_rpc", sessionId: `s-acc-${id}` },
            started_at: "2026-12-01T11:59:00.000Z",
          },
          handoff: null,
          receipt: "## 验收通过",
          gate: null,
          events: [],
          eventsCount: 0,
        },
      ],
      usageTurns: [],
      usage: {
        inputTokens: 3000,
        cachedInputTokens: 0,
        outputTokens: 500,
        totalTokens: 3500,
        costUsd: 0.03,
        byAgent: {},
        byModel: {},
      },
    });

    const detailA = makeDetail("t-task-a", "任务 A", "svc-a");
    const detailB = makeDetail("t-task-b", "任务 B", "svc-b");

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url === "/api/bootstrap") {
        return jsonResponse({
          auth_mode: "local",
          spaces: [
            {
              id: "local",
              name: "本机与临时",
              kind: "local",
              default_workspace_mode: "git_worktree",
            },
          ],
          tasks: [
            {
              id: "t-task-a",
              space: "local",
              parent_id: null,
              title: "任务 A",
              priority: "P2",
              effective_priority: "P2",
              track: "L2",
              workspace_mode: "git_worktree",
              status: "running",
              stage: "implement",
              round: 1,
              active_run_id: "run-impl-t-task-a",
              contract_version: 1,
              depends_on: [],
              created_at: now,
              updated_at: now,
              tokens: {
                input_tokens: 3000,
                cached_input_tokens: 0,
                output_tokens: 500,
                total_tokens: 3500,
              },
              cost_usd: 0.03,
            },
            {
              id: "t-task-b",
              space: "local",
              parent_id: null,
              title: "任务 B",
              priority: "P2",
              effective_priority: "P2",
              track: "L2",
              workspace_mode: "git_worktree",
              status: "running",
              stage: "implement",
              round: 1,
              active_run_id: "run-impl-t-task-b",
              contract_version: 1,
              depends_on: [],
              created_at: now,
              updated_at: now,
              tokens: {
                input_tokens: 3000,
                cached_input_tokens: 0,
                output_tokens: 500,
                total_tokens: 3500,
              },
              cost_usd: 0.03,
            },
          ],
          drafts: [],
          inbox: [],
          roster: { schema_version: 2, heterogeneous_review: true, roster: {} },
          providers: { schema_version: 1, providers: [] },
          limits: {
            schema_version: 1,
            max_parallel_runs: 2,
            max_waiting_wip: 5,
            max_daily_tokens: 0,
            max_daily_cost_usd: 0,
            billing_mode: "subscription",
            auto_retro_high_signal: false,
            stall_timeout_sec: 600,
          },
          pricing: { schema_version: 1, models: {} },
          agents: [],
          usage: {
            today: {
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              byAgent: {},
              byModel: {},
            },
            grand: {
              inputTokens: 0,
              cachedInputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              byAgent: {},
              byModel: {},
            },
          },
          quotas: [],
        });
      }
      if (url === "/api/tasks/t-task-a") return jsonResponse(detailA);
      if (url === "/api/tasks/t-task-b") return jsonResponse(detailB);
      if (url === "/api/tasks/t-task-a/steer" && init?.method === "POST") {
        steerCalls.push(
          JSON.parse(String(init.body ?? "{}")) as { message: string; interrupt: boolean },
        );
        return jsonResponse({ ok: true, interrupted: false });
      }
      if (url === "/api/tasks/t-task-a/runs/003-accept/accept-logs/svc-a") {
        return new Response("SERVICE_A_LOG_LINE", { status: 200 });
      }
      return jsonResponse({ ok: true, runs: [] });
    });

    const store = new KilnWebStore();
    store.getState().authMode = "local";
    store.getState().spaces = {
      local: {
        id: "local",
        name: "本机与临时",
        kind: "local",
        default_workspace_mode: "git_worktree",
      } as never,
    };

    await act(async () => {
      store.openTask("t-task-a");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-task-a"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    // 1. Valid DOM nesting in flow rail: no <ol> containing <div>, no <li> inside <div>
    const flowRail = screen.getByLabelText("实况执行流程轨");
    expect(flowRail.querySelector("ol.flow-stations")).toBeNull();
    expect(flowRail.querySelector(".flow-stations li")).toBeNull();

    // Clickable stations must be native <button type="button" class="station ...">
    const researchStationBtn = Array.from(flowRail.querySelectorAll("button.station")).find((el) =>
      el.textContent?.includes("调研"),
    ) as HTMLButtonElement | undefined;
    expect(researchStationBtn).toBeTruthy();
    expect(researchStationBtn?.type).toBe("button");
    expect(researchStationBtn?.className).toBe("station done");

    // 2. Clicking a station switches inspected run in main stage
    const mainStage = screen.getByLabelText("步骤台账工作台");
    expect(mainStage.querySelector(".ledger-spec-v")?.textContent).toContain("t-task-a 实施输入");
    fireEvent.click(researchStationBtn!);
    await waitFor(() => {
      expect(mainStage.querySelector(".ledger-spec-v")?.textContent).toContain("t-task-a 调研输入");
    });

    // Switch back to active implement run
    const implStationBtn = Array.from(flowRail.querySelectorAll("button.station")).find((el) =>
      el.textContent?.includes("实施"),
    ) as HTMLButtonElement | undefined;
    expect(implStationBtn).toBeTruthy();
    fireEvent.click(implStationBtn!);
    await waitFor(() => {
      expect(container.querySelector('[data-live-execution-panel="true"]')).toBeTruthy();
    });

    // 3. Errored tool step in live panel has .is-error (not .is-done)
    const livePanel = container.querySelector('[data-live-execution-panel="true"]')!;
    const erroredRow = Array.from(livePanel.querySelectorAll(".ledger-live-row")).find((row) =>
      row.textContent?.includes("pnpm test"),
    );
    expect(erroredRow).toBeTruthy();
    expect(erroredRow?.classList.contains("is-error")).toBe(true);
    expect(erroredRow?.classList.contains("is-done")).toBe(false);

    // 4. LedgerFold with rightMeta still renders expand/collapse chevron
    const contractFold = container.querySelector(
      'details[data-doc-fold="contract"]',
    ) as HTMLDetailsElement | null;
    expect(contractFold).toBeTruthy();
    expect(contractFold?.querySelector(".ledger-fold-chevron")?.textContent).toBe("▾");
    fireEvent.click(contractFold!.querySelector("summary")!);
    expect(contractFold?.querySelector(".ledger-fold-chevron")?.textContent).toBe("▴");

    // 5. Shift+Enter submits queued quick-steer; typing draft then switching tasks clears both quick-steer and acceptLogPreview
    const quickSteerInput = within(livePanel as HTMLElement).getByLabelText(
      "中途纠偏指令",
    ) as HTMLInputElement;
    fireEvent.change(quickSteerInput, { target: { value: "回车提交测试" } });
    fireEvent.keyDown(quickSteerInput, { key: "Enter", shiftKey: true });
    await waitFor(() => {
      expect(steerCalls).toEqual([{ message: "回车提交测试", interrupt: false }]);
    });

    fireEvent.change(quickSteerInput, { target: { value: "未发送草稿" } });
    expect(quickSteerInput.value).toBe("未发送草稿");

    fireEvent.click(
      within(screen.getByLabelText("被测服务状态")).getByRole("button", { name: "日志" }),
    );
    await waitFor(() => {
      expect(screen.getByText("SERVICE_A_LOG_LINE")).toBeTruthy();
    });

    await act(async () => {
      store.openTask("t-task-b");
    });
    await waitFor(() => {
      expect(container.querySelector(".d-head-compact h1")?.textContent).toBe("任务 B");
    });

    expect(screen.queryByText("SERVICE_A_LOG_LINE")).toBeNull();
    const nextLivePanel = container.querySelector('[data-live-execution-panel="true"]')!;
    const nextQuickSteerInput = within(nextLivePanel as HTMLElement).getByLabelText(
      "中途纠偏指令",
    ) as HTMLInputElement;
    expect(nextQuickSteerInput.value).toBe("");
  });
});

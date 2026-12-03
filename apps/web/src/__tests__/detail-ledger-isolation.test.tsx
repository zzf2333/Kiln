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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("DetailView V2 task isolation, async race guards, and accept matrix", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("isolates LedgerFold across tasks, enforces artifacts_ok in accept matrix, blocks cross-task async races, and keeps failed final live step as error", async () => {
    const now = "2026-12-01T12:00:00.000Z";
    const logDeferred = deferred<Response>();
    const prDeferred = deferred<Response>();
    const retroDeferred = deferred<Response>();

    const makeBaseCard = (id: string, title: string) => ({
      schema_version: 1 as const,
      id,
      title,
      space: "local",
      priority: "P2" as const,
      track: "L2" as const,
      workspace_mode: "git_worktree" as const,
      parent: null,
      depends_on: [],
      workflow: buildWorkflowPreset("standard_dev", { includeResearch: true, includePlan: false }),
      contract_version: 1,
      contract: {
        goal: `目标：${title}`,
        end: "完成验收",
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:ok",
        scope: ["apps/web/**"],
        non_goals: [],
        deliver: { mode: "manual" as const, cmd: null },
        human_accept: true,
        external_actions: "ask" as const,
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_tokens: 300_000,
      },
      created_at: now,
      updated_at: now,
    });

    const detailWithRun: TaskDetailResponse = {
      card: makeBaseCard("t-no-runs", "带轮次任务"),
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
      brief: "# 任务说明",
      research: "## 调研详情",
      plan: "",
      decisions: "",
      pendingDecision: null,
      ledgerProposals: [],
      stateEvents: [{ type: "queued", at: now }],
      activeAcceptEnv: {
        entryKind: "http_server",
        services: [{ name: "svc-race", port: 4399, status: "ready" }],
        traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
      },
      runs: [
        {
          dirName: "001-accept",
          status: "done",
          startedAt: now,
          meta: {
            schema_version: 1,
            run_id: "run-acc-a",
            task_id: "t-no-runs",
            stage: "accept",
            round: 1,
            role: "verifier",
            contract_version: 1,
            backend_id: "pi_rpc",
            agent: "pi",
            model: "verifier-model",
            session_ref: { backendId: "pi_rpc", sessionId: "s-acc-a" },
            started_at: now,
          },
          handoff: null,
          receipt: "## 验收记录",
          gate: null,
          events: [],
          eventsCount: 0,
        },
        {
          dirName: "002-implement",
          status: "active",
          startedAt: now,
          meta: {
            schema_version: 1,
            run_id: "run-race-a",
            task_id: "t-no-runs",
            stage: "implement",
            round: 1,
            role: "worker",
            contract_version: 1,
            backend_id: "codex_app_server",
            agent: "codex",
            model: "gpt-5.4",
            session_ref: { backendId: "codex_app_server", sessionId: "s-race-a" },
            started_at: now,
          },
          handoff: null,
          receipt: null,
          gate: {
            schema_version: 1,
            run_id: "run-race-a",
            contract_version: 1,
            schema_ok: true,
            scope_ok: true,
            artifacts_ok: false,
            out_of_scope_paths: [],
            frozen_files_changed: [],
            escalated_to_l2: false,
            accept_cmd: "pnpm test",
            accept_exit_code: 0,
            accept_duration_ms: 100,
            accept_output: "",
            checked_at: now,
          },
          events: [
            {
              kind: "tool",
              at: now,
              name: "bash",
              target: "pnpm test",
              phase: "end",
              isError: true,
              detail: "missing artifact",
            },
          ],
          eventsCount: 1,
        },
      ],
      usageTurns: [],
      usage: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalTokens: 150,
        costUsd: 0.01,
        byAgent: {},
        byModel: {},
      },
    };

    const detailFreshZeroRuns: TaskDetailResponse = {
      ...detailWithRun,
      card: makeBaseCard("t-zero-runs", "纯零轮次任务"),
      state: { ...detailWithRun.state, status: "done", stage: "deliver" },
      brief: "# 零轮次 BRIEF",
      runs: [],
      activeAcceptEnv: null,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url === "/api/tasks/t-no-runs") return jsonResponse(detailWithRun);
      if (url === "/api/tasks/t-zero-runs") return jsonResponse(detailFreshZeroRuns);
      if (url === "/api/tasks/t-no-runs/runs/001-accept/accept-logs/svc-race") {
        return await logDeferred.promise;
      }
      if (url === "/api/tasks/t-no-runs/pr-feedback") {
        return await prDeferred.promise;
      }
      if (url === "/api/tasks/t-no-runs/retro") {
        return await retroDeferred.promise;
      }
      return jsonResponse({ ok: true });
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
      store.openTask("t-no-runs");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-no-runs"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    // 1. Accept matrix must NOT mark artifacts_ok === false with exit 0 as "通过" or .is-ok
    const matrix = container.querySelector('[data-accept-matrix="true"]')!;
    expect(matrix.textContent).not.toContain("通过");
    expect(matrix.querySelector(".ledger-matrix-cell .chip.is-ok")).toBeNull();

    // 2. Final failed tool step must stay error (not active flame / shimmer)
    const liveRow = container.querySelector('[data-live-execution-panel="true"] .ledger-live-row')!;
    expect(liveRow.classList.contains("is-error")).toBe(true);
    expect(liveRow.querySelector(".kiln-step-flame-svg")).toBeNull();
    expect(liveRow.querySelector(".ledger-live-cmd.is-shimmer")).toBeNull();

    // 3. t-no-runs has 1 run -> BRIEF.md starts closed; user manually opens RESEARCH.md
    const briefFoldA = container.querySelector(
      'details[data-doc-fold="brief"]',
    ) as HTMLDetailsElement;
    const researchFoldA = container.querySelector(
      'details[data-doc-fold="research"]',
    ) as HTMLDetailsElement;
    expect(briefFoldA.open).toBe(false);
    fireEvent.click(within(researchFoldA).getByText("技术调研报告（RESEARCH.md）"));
    expect(researchFoldA.open).toBe(true);

    // 4. Fire in-flight requests on t-no-runs, then switch to t-zero-runs before they settle
    fireEvent.click(
      within(screen.getByLabelText("被测服务状态")).getByRole("button", { name: "日志" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "检查 PR 状态与评论" }));
    fireEvent.click(screen.getByRole("button", { name: "刷新确定性复盘（0 Token）" }));

    await act(async () => {
      store.openTask("t-zero-runs");
    });
    await waitFor(() => {
      expect(container.querySelector(".d-head-compact h1")?.textContent).toBe("纯零轮次任务");
    });

    // 5. LedgerFold isolation: t-zero-runs has 0 runs -> BRIEF.md MUST open by default, RESEARCH.md MUST reset to closed
    const briefFoldB = container.querySelector(
      'details[data-doc-fold="brief"]',
    ) as HTMLDetailsElement;
    const researchFoldB = container.querySelector(
      'details[data-doc-fold="research"]',
    ) as HTMLDetailsElement;
    expect(briefFoldB.open).toBe(true);
    expect(researchFoldB.open).toBe(false);

    // Retro button on t-zero-runs must NOT be stuck disabled from t-no-runs
    const retroBtnB = screen.getByRole("button", {
      name: "刷新确定性复盘（0 Token）",
    }) as HTMLButtonElement;
    expect(retroBtnB.disabled).toBe(false);

    // Resolve/reject stale t-no-runs requests after switch -> t-zero-runs must stay clean
    await act(async () => {
      logDeferred.resolve(new Response("STALE_TASK_A_LOG", { status: 200 }));
      prDeferred.resolve(
        jsonResponse({
          ok: true,
          feedback: {
            repo: "owner/repo",
            number: 99,
            title: "STALE_PR_99",
            url: "https://github.com/owner/repo/pull/99",
            state: "OPEN",
            head_branch: "feat/a",
            base_branch: "main",
            checks: [],
            comments: [],
          },
        }),
      );
      retroDeferred.resolve(jsonResponse({ error: "STALE_RETRO_ERR" }, 500));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText("STALE_TASK_A_LOG")).toBeNull();
    expect(screen.queryByText("STALE_PR_99")).toBeNull();
    expect(screen.queryByText("STALE_RETRO_ERR")).toBeNull();
  });

  it("guards same-task multi-service log race and supports keyboard selection in mini Gantt", async () => {
    const now = "2026-12-01T12:00:00.000Z";
    const logSvc1 = deferred<Response>();
    const logSvc2 = deferred<Response>();

    const detail: TaskDetailResponse = {
      card: {
        schema_version: 1,
        id: "t-svc-race",
        title: "多服务日志竞态测试",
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
          goal: "验证日志竞态与甘特键盘交互",
          end: "完成",
          accept_cmd: "pnpm test",
          accept_files_hash: "sha256:ok",
          scope: ["apps/web/**"],
          non_goals: [],
          deliver: { mode: "manual", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 300_000 },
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
      brief: "# 多服务日志测试",
      research: "",
      plan: "",
      decisions: "",
      pendingDecision: null,
      ledgerProposals: [],
      stateEvents: [],
      activeAcceptEnv: {
        entryKind: "http_server",
        services: [
          { name: "svc-one", port: 4391, status: "ready" },
          { name: "svc-two", port: 4392, status: "ready" },
        ],
        traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
      },
      runs: [
        {
          dirName: "001-research",
          status: "done",
          startedAt: "2026-12-01T11:55:00.000Z",
          endedAt: "2026-12-01T11:56:00.000Z",
          meta: {
            schema_version: 1,
            run_id: "run-r1",
            task_id: "t-svc-race",
            stage: "research",
            round: 1,
            role: "advisor",
            contract_version: 1,
            backend_id: "pi_rpc",
            agent: "pi",
            model: "m1",
            session_ref: { backendId: "pi_rpc", sessionId: "s1" },
            started_at: "2026-12-01T11:55:00.000Z",
          },
          ioSummary: {
            inputTitle: "步骤一输入",
            inputRef: null,
            outputVerdict: "完成",
            outputSummary: "步骤一完成",
            changedPaths: [],
            gatePassed: null,
            totalTokens: 100,
            costUsd: 0,
          },
          handoff: null,
          receipt: "## 调研",
          gate: null,
          events: [],
          eventsCount: 0,
        },
        {
          dirName: "002-accept",
          status: "done",
          startedAt: "2026-12-01T11:59:59.000Z",
          endedAt: "2026-12-01T12:00:00.000Z",
          meta: {
            schema_version: 1,
            run_id: "run-a2",
            task_id: "t-svc-race",
            stage: "accept",
            round: 1,
            role: "verifier",
            contract_version: 1,
            backend_id: "pi_rpc",
            agent: "pi",
            model: "m2",
            session_ref: { backendId: "pi_rpc", sessionId: "s2" },
            started_at: "2026-12-01T11:59:59.000Z",
          },
          ioSummary: {
            inputTitle: "步骤二输入",
            inputRef: null,
            outputVerdict: "通过",
            outputSummary: "步骤二完成",
            changedPaths: [],
            gatePassed: true,
            totalTokens: 100,
            costUsd: 0,
          },
          handoff: null,
          receipt: "## 验收",
          gate: null,
          events: [],
          eventsCount: 0,
        },
      ],
      usageTurns: [],
      usage: {
        inputTokens: 200,
        cachedInputTokens: 0,
        outputTokens: 50,
        totalTokens: 250,
        costUsd: 0,
        byAgent: {},
        byModel: {},
      },
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url === "/api/tasks/t-svc-race") return jsonResponse(detail);
      if (url === "/api/tasks/t-svc-race/runs/002-accept/accept-logs/svc-one") {
        return await logSvc1.promise;
      }
      if (url === "/api/tasks/t-svc-race/runs/002-accept/accept-logs/svc-two") {
        return await logSvc2.promise;
      }
      return jsonResponse({ ok: true });
    });

    const store = new KilnWebStore();
    store.getState().authMode = "local";
    store.getState().spaces = {
      local: {
        id: "local",
        name: "本机",
        kind: "local",
        default_workspace_mode: "git_worktree",
      } as never,
    };

    await act(async () => {
      store.openTask("t-svc-race");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-svc-race"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    const svcSection = screen.getByLabelText("被测服务状态");
    const logButtons = within(svcSection).getAllByRole("button", { name: "日志" });
    fireEvent.click(logButtons[0]!);
    fireEvent.click(logButtons[1]!);

    await act(async () => {
      logSvc2.resolve(new Response("LATEST_SVC_TWO_LOG", { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText("LATEST_SVC_TWO_LOG")).toBeTruthy();
    });

    await act(async () => {
      logSvc1.resolve(new Response("STALE_SVC_ONE_LOG", { status: 200 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("STALE_SVC_ONE_LOG")).toBeNull();
    expect(screen.getByText("LATEST_SVC_TWO_LOG")).toBeTruthy();

    // Mini Gantt bar keyboard Enter selection + clamped width (left + width <= 100%)
    const ganttBar1 = screen.getByRole("button", { name: "查看第 1 次执行（调研）" });
    const ganttBar2 = screen.getByRole("button", { name: "查看第 2 次执行（验收）" });
    const left2 = Number.parseFloat((ganttBar2 as HTMLElement).style.left);
    const width2 = Number.parseFloat((ganttBar2 as HTMLElement).style.width);
    expect(left2 + width2).toBeLessThanOrEqual(100.001);

    fireEvent.keyDown(ganttBar1, { key: "Enter" });
    await waitFor(() => {
      expect(container.querySelector(".ledger-spec-v")?.textContent).toContain("步骤一输入");
    });
  });
});

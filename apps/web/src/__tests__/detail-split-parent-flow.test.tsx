// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkflowPreset,
  type PendingDecision,
  type PricingConfig,
  type StageId,
} from "@kiln/protocol/web";
import type { TaskDetailResponse, TaskRunDetail } from "../api/types";
import { KilnWebStore, StoreContext } from "../state/store";
import { DetailView } from "../views/DetailView";

function makeRun(opts: {
  dirName?: string;
  stage: StageId;
  status: "active" | "done";
  round?: number;
  agent?: string;
  model?: string;
  inputTitle?: string;
}): TaskRunDetail {
  const dirName = opts.dirName ?? `r-${opts.stage}-${opts.round ?? 1}`;
  const startedAt = "2026-12-07T08:00:00.000Z";
  return {
    dirName,
    status: opts.status,
    startedAt,
    endedAt: opts.status === "active" ? null : "2026-12-07T08:01:00.000Z",
    meta: {
      schema_version: 1,
      run_id: dirName,
      task_id: "t-split",
      stage: opts.stage,
      round: opts.round ?? 1,
      role: "worker",
      contract_version: 1,
      backend_id: "pi_rpc",
      agent: opts.agent ?? "codex",
      model: opts.model ?? "gpt-5",
      session_ref: { backendId: "pi_rpc", sessionId: "s-1" },
      started_at: startedAt,
    },
    handoff: null,
    receipt: opts.status === "active" ? null : "verdict: pass",
    gate: null,
    events: [],
    eventsCount: 0,
    ioSummary: opts.inputTitle
      ? {
          inputTitle: opts.inputTitle,
          inputRef: null,
          outputVerdict: "通过",
          outputSummary: "ok",
          changedPaths: [],
          gatePassed: null,
          totalTokens: 120,
          costUsd: 0,
        }
      : undefined,
  };
}

function makeDetail(params: {
  id: string;
  title: string;
  parent?: string | null;
  status?: TaskDetailResponse["state"]["status"];
  stage?: StageId;
  parallelVerify?: boolean;
  runs?: TaskRunDetail[];
  costUsd?: number;
}): TaskDetailResponse {
  const bp = buildWorkflowPreset("standard_dev", { includePlan: true });
  const workflow = params.parallelVerify
    ? {
        ...bp,
        steps: bp.steps.map((s) => (s.kind === "loop" ? { ...s, parallel_verify: true } : s)),
      }
    : undefined;
  return {
    card: {
      schema_version: 1,
      id: params.id,
      title: params.title,
      space: "proj-a",
      parent: params.parent ?? null,
      workspace_mode: "git_worktree",
      track: "L2",
      contract_version: 1,
      priority: "P1",
      created_at: "2026-12-07T08:00:00.000Z",
      updated_at: "2026-12-07T08:02:00.000Z",
      workflow,
      contract: {
        goal: "2D 闭环电路图谱",
        end: "验收通过",
        scope: ["apps/web/src/views/DetailView.tsx"],
        non_goals: [],
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:abc",
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
        risk_tier: "medium",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 200_000 },
    },
    state: {
      status: params.status ?? "running",
      stage: params.stage ?? "implement",
      round: 1,
      priority: "P1",
      effectivePriority: "P1",
      track: "L2",
      contractVersion: 1,
      updatedAt: "2026-12-07T08:02:00.000Z",
      activeRunId: null,
    },
    brief: "# Brief",
    plan: "# Plan",
    research: null,
    decisions: "",
    ledgerProposals: [],
    runs: params.runs ?? [],
    usage: {
      inputTokens: 1200,
      outputTokens: 600,
      cachedInputTokens: 400,
      costUsd: params.costUsd ?? 0.08,
      byStage: {},
      byModel: {},
    },
    usageTurns: [],
    pendingDecision: null,
    steers: [],
  } as unknown as TaskDetailResponse;
}

function mockDetailFetch(detailsById: Record<string, TaskDetailResponse>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : String(input);
    const hit = Object.entries(detailsById).find(([id]) => url === `/api/tasks/${id}`);
    return new Response(JSON.stringify(hit ? hit[1] : { ok: true, runs: [] }), { status: 200 });
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DetailView split-parent rollup, 03 实施 native slice ledger, and waiting-child alerts", () => {
  it("integrates split parent rollup header, 03 实施 flow submodule, native slice ledger output block, stage sync, and child breadcrumb return", async () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const pricing: PricingConfig = {
      schema_version: 1,
      models: { "gpt-5.4": { in: 2, cached: 0.5, out: 10 } },
    };
    const parentDetail = makeDetail({
      id: "t-split-e2e",
      title: "裂变父需求全链路集成",
      status: "queued",
      stage: "verify",
      parallelVerify: true,
      costUsd: 0.12,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "plan", status: "done", inputTitle: "父需求拆解方案" }),
      ],
    });
    const childWave1Detail = makeDetail({
      id: "t-e2e-w1",
      parent: "t-split-e2e",
      title: "基础令牌与原语",
      status: "done",
      stage: "deliver",
      costUsd: 0.25,
    });
    const childWave2aDetail = makeDetail({
      id: "t-c-wave2a",
      parent: "t-split-e2e",
      title: "并行图表 A",
      status: "running",
      stage: "implement",
      costUsd: 0.05,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "implement", status: "active", inputTitle: "子切片图表 A 实施" }),
      ],
    });
    const childWave2bDetail = makeDetail({
      id: "t-c-wave2b",
      parent: "t-split-e2e",
      title: "并行图表 B",
      status: "queued",
      stage: "implement",
      costUsd: 0,
    });

    vi.stubGlobal(
      "fetch",
      mockDetailFetch({
        "t-split-e2e": parentDetail,
        "t-c-wave2a": childWave2aDetail,
      }),
    );

    const store = new KilnWebStore();
    store.getState().authMode = "local";
    store.getState().pricing = pricing;
    store.getState().spaces = {
      "proj-a": {
        id: "proj-a",
        name: "窑炉主仓",
        kind: "project",
        repoPath: "/tmp/proj-a",
      } as never,
    };
    store.getState().ratesByTask = { "t-c-wave2a": 165 };
    store.getState().tasks = [
      {
        ...parentDetail.card,
        parent_id: null,
        status: "queued",
        stage: "verify",
        round: 1,
        active_run_id: null,
        effective_priority: "P1",
        depends_on: [],
        tokens: {
          input_tokens: 1200,
          cached_input_tokens: 400,
          output_tokens: 600,
          total_tokens: 1800,
        },
        cost_usd: 0.12,
      },
      {
        ...childWave1Detail.card,
        parent_id: "t-split-e2e",
        status: "done",
        stage: "deliver",
        round: 1,
        active_run_id: null,
        effective_priority: "P2",
        depends_on: [],
        agent: "pi",
        model: "claude-sonnet-4",
        tokens: {
          input_tokens: 12_000,
          cached_input_tokens: 4_000,
          output_tokens: 6_000,
          total_tokens: 18_000,
        },
        cost_usd: 0.25,
      },
      {
        ...childWave2aDetail.card,
        parent_id: "t-split-e2e",
        status: "running",
        stage: "implement",
        round: 1,
        active_run_id: "r-c-2a",
        effective_priority: "P2",
        depends_on: ["t-e2e-w1"],
        agent: "codex",
        model: "gpt-5.4",
        tokens: {
          input_tokens: 100_000,
          cached_input_tokens: 0,
          output_tokens: 20_000,
          total_tokens: 120_000,
        },
        tokens_by_model: {
          "gpt-5.4": {
            inputTokens: 100_000,
            cachedInputTokens: 0,
            outputTokens: 20_000,
            totalTokens: 120_000,
            costUsd: 0.05,
          },
        },
        cost_usd: 0.05,
      },
      {
        ...childWave2bDetail.card,
        parent_id: "t-split-e2e",
        status: "queued",
        stage: null,
        round: null,
        active_run_id: null,
        effective_priority: "P2",
        depends_on: ["t-e2e-w1"],
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
      },
    ];

    await act(async () => {
      store.openTask("t-split-e2e");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-split-e2e"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    const headTitle = container.querySelector(".d-title") as HTMLElement;
    expect(within(headTitle).getByText("进行中").className).toContain("chip-live");
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000);

    const headKpis = container.querySelector(".d-head-kpis") as HTMLElement;
    const costSpan = Array.from(headKpis.querySelectorAll("span")).find((el) =>
      el.textContent?.includes("花费"),
    );
    expect(costSpan?.textContent).toContain("$0.77");
    expect(costSpan?.getAttribute("title")).toBe("父卡 $0.12 + 3 张子切片 $0.65");

    const flowRail = screen.getByLabelText("实况执行流程轨");
    expect(flowRail.querySelector(".kinetic-head-stat")?.textContent).toContain("165 tok/s");

    const implModule = flowRail.querySelector(
      '[data-kinetic-id="implement"].k-impl-module',
    ) as HTMLElement;
    expect(implModule.querySelectorAll(".k-sub-mini-track").length).toBe(3);
    const modFoot = implModule.querySelector(".k-impl-mod-foot") as HTMLElement;
    expect(modFoot.textContent).toContain("方案裂变");
    expect(modFoot.textContent).toContain("当前 W2/2");
    expect(modFoot.textContent).toContain("合入父树 (1/3) → 唤醒 G1 验真");
    const mergeBar = within(modFoot).getByRole("progressbar", { name: "子卡合入父工作树进度" });
    expect(mergeBar.getAttribute("aria-valuenow")).toBe("1");
    expect(mergeBar.getAttribute("aria-valuemax")).toBe("3");

    const implRow = container.querySelector(
      '[data-stage-ledger="true"] .stage-row[data-stage-id="implement"]',
    ) as HTMLElement;
    expect(implRow.getAttribute("data-open")).toBe("true");
    expect(implRow.querySelector(".tele-strip")).toBeTruthy();
    expect(implRow.querySelector(".goal-band")).toBeTruthy();
    expect(implRow.querySelector('[data-subtask-slices-console="true"]')).toBeTruthy();
    expect(implRow.querySelectorAll(".slice-wave-subhead").length).toBe(1);
    expect(implRow.querySelectorAll(".slice-item").length).toBe(3);
    expect(implRow.textContent).toContain("实时 165 tok/s");
    expect(implRow.textContent).toContain("并行 x2 并发");
    expect(implRow.textContent).not.toContain("尚未进入该阶段");

    const planBtn = Array.from(flowRail.querySelectorAll("button.station")).find((el) =>
      el.textContent?.includes("方案"),
    ) as HTMLButtonElement;
    fireEvent.click(planBtn);
    await waitFor(() => {
      expect(
        container
          .querySelector('[data-stage-ledger="true"] .stage-row[data-stage-id="plan"]')
          ?.getAttribute("data-open"),
      ).toBe("true");
      expect(implRow.getAttribute("data-open")).toBe("false");
    });

    fireEvent.click(implModule.querySelector("button.k-impl-mod-head-btn") as HTMLButtonElement);
    await waitFor(() => {
      expect(implRow.getAttribute("data-open")).toBe("true");
      expect(implRow.querySelector('[data-subtask-slices-console="true"]')).toBeTruthy();
    });

    const bareChildBtn = screen.getByRole("button", { name: "t-c-wave2a" });
    expect(flowRail.contains(bareChildBtn)).toBe(true);
    const ledgerSliceBtn = screen.getByRole("button", { name: "查看子卡 t-c-wave2a 详情" });
    expect(ledgerSliceBtn.textContent).toContain("详情");

    fireEvent.click(ledgerSliceBtn);
    await waitFor(() => {
      expect(container.querySelector(".d-title h1")?.textContent).toBe("并行图表 A");
    });

    const crumbs = container.querySelector(".crumbs") as HTMLElement;
    const parentCrumbBtn = within(crumbs).getByRole("button", {
      name: "返回父需求 裂变父需求全链路集成",
    });
    fireEvent.click(parentCrumbBtn);
    await waitFor(() => {
      expect(container.querySelector(".d-title h1")?.textContent).toBe("裂变父需求全链路集成");
    });
  });

  it("surfaces waiting child DecisionBox in parent DetailActionAlertsBand and omits wave subheaders for serial single-item waves", async () => {
    const parentDetail = makeDetail({
      id: "t-split-wait",
      title: "裂变父需求待决直达",
      status: "queued",
      stage: "verify",
      parallelVerify: true,
      costUsd: 0.1,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "plan", status: "done" }),
      ],
    });
    const childDecision: PendingDecision = {
      id: "dec-child-2",
      task_id: "t-wait-c2",
      contract_version: 1,
      category: "gate_failure_escalation",
      reason: "gate_scope_violation",
      question: "子切片触及范围外共享文件，是否允许扩展范围？",
      created_at: "2026-12-07T08:10:00.000Z",
      options: [
        {
          id: "opt-allow",
          label: "放行并继续验真",
          action: "resume",
          target_stage: "verify",
          recommended: true,
        },
        { id: "opt-cancel", label: "取消子切片", action: "cancel", recommended: false },
      ],
    };

    vi.stubGlobal("fetch", mockDetailFetch({ "t-split-wait": parentDetail }));
    const store = new KilnWebStore();
    store.getState().authMode = "local";
    store.getState().pendingDecisions = [childDecision];
    store.getState().tasks = [
      {
        ...parentDetail.card,
        parent_id: null,
        status: "queued",
        stage: "verify",
        round: 1,
        active_run_id: null,
        effective_priority: "P1",
        depends_on: [],
        tokens: {
          input_tokens: 1200,
          cached_input_tokens: 400,
          output_tokens: 600,
          total_tokens: 1800,
        },
        cost_usd: 0.1,
      },
      {
        ...makeDetail({ id: "t-wait-c1", parent: "t-split-wait", title: "已完成切片一" }).card,
        parent_id: "t-split-wait",
        status: "done",
        stage: "deliver",
        round: 1,
        active_run_id: null,
        effective_priority: "P2",
        depends_on: [],
        tokens: {
          input_tokens: 8000,
          cached_input_tokens: 0,
          output_tokens: 2000,
          total_tokens: 10000,
        },
        cost_usd: 0.2,
      },
      {
        ...makeDetail({ id: "t-wait-c2", parent: "t-split-wait", title: "待决切片二" }).card,
        parent_id: "t-split-wait",
        status: "waiting",
        stage: "verify",
        round: 1,
        active_run_id: null,
        effective_priority: "P1",
        depends_on: ["t-wait-c1"],
        waiting_reason: "gate_scope_violation",
        tokens: {
          input_tokens: 9000,
          cached_input_tokens: 0,
          output_tokens: 3000,
          total_tokens: 12000,
        },
        cost_usd: 0.3,
      },
    ];

    const submitSpy = vi.spyOn(store, "submitDecision").mockResolvedValue(true);
    const openSpy = vi.spyOn(store, "openTask");

    await act(async () => {
      store.openTask("t-split-wait");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-split-wait"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    const headTitle = container.querySelector(".d-title") as HTMLElement;
    expect(within(headTitle).getByText("等你决定").className).toContain("chip-ask");
    expect((container.querySelector(".d-head-kpis") as HTMLElement).textContent).toContain("$0.60");

    // Pure serial single-item waves omit redundant .slice-wave-subhead banners
    const outputSection = screen.getByLabelText("实施切片产出");
    expect(outputSection.querySelectorAll(".slice-wave-subhead").length).toBe(0);
    expect(outputSection.querySelectorAll(".slice-item").length).toBe(2);

    const alertsBand = container.querySelector(".detail-alerts-band") as HTMLElement;
    const childDecisionCard = alertsBand.querySelector(
      '[data-child-decision-id="t-wait-c2"]',
    ) as HTMLElement;
    expect(childDecisionCard.textContent).toContain("子切片待决");
    expect(childDecisionCard.textContent).toContain("待决切片二");

    fireEvent.click(within(childDecisionCard).getByRole("button", { name: "确认执行" }));
    await waitFor(() => {
      expect(submitSpy).toHaveBeenCalledWith(
        "t-wait-c2",
        expect.objectContaining({
          decision_id: "dec-child-2",
          option_id: "opt-allow",
          action: "resume",
        }),
      );
    });

    fireEvent.click(within(childDecisionCard).getByRole("button", { name: "查看子切片详情" }));
    expect(openSpy).toHaveBeenCalledWith("t-wait-c2");
  });
});

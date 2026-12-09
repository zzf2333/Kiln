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
  startedAt?: string;
  endedAt?: string | null;
  agent?: string;
  model?: string;
  inputTitle?: string;
  returned?: boolean;
  events?: TaskRunDetail["events"];
}): TaskRunDetail {
  const dirName = opts.dirName ?? `r-${opts.stage}-${opts.round ?? 1}`;
  const startedAt = opts.startedAt ?? "2026-12-07T08:00:00.000Z";
  const endedAt = opts.status === "active" ? null : (opts.endedAt ?? "2026-12-07T08:01:00.000Z");
  const events = opts.events ?? [];
  return {
    dirName,
    status: opts.status,
    startedAt,
    endedAt,
    meta: {
      schema_version: 1,
      run_id: dirName,
      task_id: "t-kin",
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
    receipt: opts.status === "active" ? null : opts.returned ? "verdict: fail" : "verdict: pass",
    gate: null,
    events,
    eventsCount: events.length,
    ioSummary: opts.inputTitle
      ? {
          inputTitle: opts.inputTitle,
          inputRef: null,
          outputVerdict: opts.returned ? "退回" : "通过",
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
  id?: string;
  title?: string;
  parent?: string | null;
  status?: TaskDetailResponse["state"]["status"];
  stage?: StageId;
  parallelVerify?: boolean;
  runs?: TaskRunDetail[];
  pendingDecision?: TaskDetailResponse["pendingDecision"];
  costUsd?: number;
}): TaskDetailResponse {
  const id = params.id ?? "t-kin-1";
  const status = params.status ?? "running";
  const stage = params.stage ?? "implement";
  const workflow = params.parallelVerify
    ? (() => {
        const bp = buildWorkflowPreset("standard_dev", { includePlan: true });
        return {
          ...bp,
          steps: bp.steps.map((s) => (s.kind === "loop" ? { ...s, parallel_verify: true } : s)),
        };
      })()
    : undefined;
  return {
    card: {
      schema_version: 1,
      id,
      title: params.title ?? "闭环流转引擎测试任务",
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
      status,
      stage,
      round: 1,
      priority: "P1",
      effectivePriority: "P1",
      track: "L2",
      contractVersion: 1,
      updatedAt: "2026-12-07T08:02:00.000Z",
      activeRunId: null,
    },
    brief: "# Brief\n验证闭环流水线",
    plan: "# Plan\n1. 构建模型",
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
    pendingDecision: params.pendingDecision ?? null,
    steers: [],
  } as unknown as TaskDetailResponse;
}

function mockDetailFetch(detailsById: Record<string, TaskDetailResponse>) {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : String(input);
    const hit = Object.entries(detailsById).find(([id]) => url === `/api/tasks/${id}`);
    return ok(hit ? hit[1] : { ok: true, runs: [] });
  });
}

function openDetailViewFor(detailsById: Record<string, TaskDetailResponse>, initialId: string) {
  vi.stubGlobal("fetch", mockDetailFetch(detailsById));
  const store = new KilnWebStore();
  store.getState().authMode = "local";
  return {
    store,
    async mount() {
      await act(async () => {
        store.openTask(initialId);
      });
      await waitFor(() => {
        expect(store.getState().taskDetails[initialId]).toBeTruthy();
      });
      return render(
        <StoreContext.Provider value={store}>
          <DetailView />
        </StoreContext.Provider>,
      );
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DetailView kinetic flowchart & drawer behavior", () => {
  it("collapses detail drawer by default, opens on station click, resets on task switch, and keeps DecisionBox outside", async () => {
    const taskA = makeDetail({
      id: "t-kin-a",
      title: "任务 A 并行流水线",
      status: "running",
      stage: "implement",
      parallelVerify: true,
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({
          dirName: "002-plan",
          stage: "plan",
          status: "done",
          inputTitle: "任务 A 方案输入",
        }),
        makeRun({
          dirName: "003-implement",
          stage: "implement",
          status: "active",
          inputTitle: "任务 A 实施输入",
        }),
      ],
    });
    const taskB = makeDetail({
      id: "t-kin-b",
      title: "任务 B 待裁决任务",
      status: "waiting",
      stage: "review",
      parallelVerify: true,
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-implement", stage: "implement", status: "done" }),
      ],
      pendingDecision: {
        id: "dec-1",
        task_id: "t-kin-b",
        stage: "review",
        category: "need_decision",
        reason: "修改了高风险安全路径",
        question: "确认放行？",
        context: "安全路径待裁决",
        created_at: "2026-12-07T08:08:00.000Z",
        options: [{ id: "opt-resume", action: "resume", label: "确认放行", recommended: true }],
      } as never,
    });

    const harness = openDetailViewFor({ "t-kin-a": taskA, "t-kin-b": taskB }, "t-kin-a");
    const { store } = harness;
    const { container } = await harness.mount();

    const stageLedger = container.querySelector('[data-stage-ledger="true"]') as HTMLElement | null;
    expect(stageLedger).toBeTruthy();

    const flowRail = screen.getByLabelText("实况执行流程轨");
    const stationCount = flowRail.querySelectorAll(
      ".kinetic-row-main [data-node-kind], .kinetic-stations [data-node-kind]",
    ).length;
    const ledgerRows = container.querySelectorAll('[data-stage-ledger="true"] .stage-row');
    expect(ledgerRows.length).toBe(stationCount);
    expect(
      container.querySelectorAll('[data-stage-ledger="true"] .stage-row[data-open="true"]').length,
    ).toBe(1);

    const timelineStrip = flowRail.querySelector(".kinetic-runs-strip") as HTMLElement | null;
    expect(timelineStrip?.getAttribute("data-open")).toBe("false");

    const intakeStation = flowRail.querySelector('[data-kinetic-id="intake"]');
    const deliverStation = flowRail.querySelector('[data-kinetic-id="deliver"]');
    expect(intakeStation?.querySelector(".k-pin.in")).toBeNull();
    expect(deliverStation?.querySelector(".k-pin.out")).toBeNull();

    const planBtn = Array.from(flowRail.querySelectorAll("button.station")).find((el) =>
      el.textContent?.includes("方案"),
    ) as HTMLButtonElement | undefined;
    expect(planBtn).toBeTruthy();
    expect(planBtn?.className).toBe("station done");
    fireEvent.click(planBtn!);

    await waitFor(() => {
      const openRows = container.querySelectorAll(
        '[data-stage-ledger="true"] .stage-row[data-open="true"]',
      );
      expect(openRows.length).toBe(1);
      expect(openRows[0]?.getAttribute("data-stage-id")).toBe("plan");
      expect(screen.getByLabelText("步骤台账工作台").textContent).toContain("任务 A 方案输入");
    });

    fireEvent.click(screen.getByRole("button", { name: "收起当前阶段" }));
    expect(
      container.querySelectorAll('[data-stage-ledger="true"] .stage-row[data-open="true"]').length,
    ).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "展开核心阶段" }));
    expect(
      container.querySelectorAll('[data-stage-ledger="true"] .stage-row[data-open="true"]').length,
    ).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "展开轮次时间轴" }));
    expect(timelineStrip?.getAttribute("data-open")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "收起时间轴" }));
    expect(timelineStrip?.getAttribute("data-open")).toBe("false");

    await act(async () => {
      store.openTask("t-kin-b");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-kin-b"]).toBeTruthy();
    });

    const ledgerB = container.querySelector('[data-stage-ledger="true"]') as HTMLElement | null;
    expect(ledgerB?.querySelectorAll('.stage-row[data-open="true"]').length).toBe(1);
    const alertsBand = container.querySelector(".detail-alerts-band");
    expect(alertsBand?.textContent).toContain("修改了高风险安全路径");
    expect(ledgerB?.contains(alertsBand)).toBe(false);

    await act(async () => {
      store.openTask("t-kin-a");
    });
    await waitFor(() => {
      expect(
        container
          .querySelectorAll('[data-stage-ledger="true"] .stage-row[data-open="true"]')[0]
          ?.getAttribute("data-stage-id"),
      ).toBe("implement");
    });
  });

  it("renders crisp SVG wire paths, supports >2x DPR canvas buffer, and redraws under reduced motion", async () => {
    const noop = vi.fn();
    const clearSpy = vi.fn();
    const mockCtx = {
      save: noop,
      restore: noop,
      scale: noop,
      clearRect: clearSpy,
      createRadialGradient: () => ({ addColorStop: noop }),
      beginPath: noop,
      arc: noop,
      fill: noop,
      moveTo: noop,
      lineTo: noop,
      stroke: noop,
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return this.classList.contains("kinetic-canvas") ? mockCtx : null;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("kinetic-stage") ? 960 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("kinetic-stage") ? 280 : 0;
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const id = this.getAttribute("data-kinetic-id");
      const x = id === "intake" ? 20 : id === "implement" ? 220 : 0;
      const isStage = this.classList.contains("kinetic-stage");
      const w = isStage ? 960 : 120;
      const h = isStage ? 280 : 60;
      return {
        left: x,
        right: x + w,
        top: 40,
        bottom: 40 + h,
        width: w,
        height: h,
        x,
        y: 40,
        toJSON: () => ({}),
      } as DOMRect;
    });
    const origDpr = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
    Object.defineProperty(window, "devicePixelRatio", { value: 2.5, configurable: true });
    document.documentElement.setAttribute("data-reduced-motion", "true");
    try {
      const taskA = makeDetail({
        id: "t-kin-canvas",
        status: "running",
        stage: "implement",
        runs: [
          makeRun({ stage: "intake", status: "done" }),
          makeRun({ stage: "implement", status: "active" }),
        ],
      });
      const { container } = await openDetailViewFor(
        { "t-kin-canvas": taskA },
        "t-kin-canvas",
      ).mount();
      const wires = Array.from(
        container.querySelectorAll("svg.kinetic-wires-svg path.k-wire-path"),
      );
      expect(wires.length).toBeGreaterThan(0);
      expect(
        wires.some(
          (w) =>
            w.getAttribute("data-state") === "active" && /^M\s/.test(w.getAttribute("d") ?? ""),
        ),
      ).toBe(true);
      expect(wires.some((w) => w.getAttribute("data-state") === "idle")).toBe(true);

      const canvas = container.querySelector("canvas.kinetic-canvas") as HTMLCanvasElement | null;
      expect(canvas?.width).toBe(2400);
      expect(canvas?.height).toBe(700);
      expect(
        container.querySelector(".kinetic-ticker-msg")?.classList.contains("is-heat-text"),
      ).toBe(false);
      const callsBefore = clearSpy.mock.calls.length;
      expect(callsBefore).toBeGreaterThan(0);
      await act(async () => {
        document.documentElement.setAttribute("data-theme", "light");
      });
      await waitFor(() => {
        expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBefore);
      });
    } finally {
      if (origDpr) Object.defineProperty(window, "devicePixelRatio", origDpr);
      else Reflect.deleteProperty(window, "devicePixelRatio");
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.removeAttribute("data-reduced-motion");
    }
  });

  it("renders split child topological waves inside 03 实施 station without duplicating the detached child list", async () => {
    const parentDetail = makeDetail({
      id: "t-split-parent",
      title: "父任务裂变流程图展示",
      status: "queued",
      stage: "verify",
      parallelVerify: true,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "plan", status: "done" }),
      ],
    });
    const childDetails = [
      makeDetail({ id: "t-c-wave1", title: "基础令牌与原语", status: "done", stage: "deliver" }),
      makeDetail({ id: "t-c-wave2a", title: "并行图表 A", status: "running", stage: "implement" }),
      makeDetail({ id: "t-c-wave2b", title: "并行图表 B", status: "queued", stage: "implement" }),
    ];

    vi.stubGlobal("fetch", mockDetailFetch({ "t-split-parent": parentDetail }));
    const store = new KilnWebStore();
    store.getState().authMode = "local";
    store.getState().tasks = [
      {
        ...parentDetail.card,
        parent_id: null,
        status: "queued",
        stage: "verify",
        round: null,
        active_run_id: null,
        effective_priority: "P1",
        depends_on: [],
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
      },
      {
        ...childDetails[0]!.card,
        parent_id: "t-split-parent",
        status: "done",
        stage: "deliver",
        round: 1,
        active_run_id: null,
        effective_priority: "P2",
        depends_on: [],
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
      },
      {
        ...childDetails[1]!.card,
        parent_id: "t-split-parent",
        status: "running",
        stage: "implement",
        round: 1,
        active_run_id: "r-c-1",
        effective_priority: "P2",
        depends_on: ["t-c-wave1"],
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
      },
      {
        ...childDetails[2]!.card,
        parent_id: "t-split-parent",
        status: "queued",
        stage: null,
        round: null,
        active_run_id: null,
        effective_priority: "P2",
        depends_on: ["t-c-wave1"],
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0,
      },
    ];
    const openSpy = vi.spyOn(store, "openTask");

    await act(async () => {
      store.openTask("t-split-parent");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-split-parent"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    const implModule = container.querySelector('[data-kinetic-id="implement"].k-impl-module');
    expect(implModule).toBeTruthy();
    expect(implModule?.classList.contains("live")).toBe(true);
    expect(implModule?.textContent).toContain("混合 2 波 · 3 卡");
    expect(implModule?.textContent).toContain("W1");
    expect(implModule?.textContent).toContain("W2");
    expect(implModule?.textContent).toContain("并行 x2");
    expect(implModule?.textContent).toContain("已合入");
    expect(implModule?.textContent).toContain("实施中");

    // Detached "并行裂变子卡" bar should NOT duplicate the embedded 03 实施 module
    expect(screen.queryByRole("region", { name: "并行裂变子卡" })).toBeNull();

    // Clicking a child card inside 03 实施 navigates directly to that child task
    fireEvent.click(screen.getByRole("button", { name: "t-c-wave2a" }));
    expect(openSpy).toHaveBeenCalledWith("t-c-wave2a");
  });

  it("integrates split parent rollup header, 03 实施 flow submodule, default-open slice ledger, stage sync, and child breadcrumb return", async () => {
    const setIntervalSpy = vi.spyOn(window, "setInterval");
    const pricing: PricingConfig = {
      schema_version: 1,
      models: {
        "gpt-5.4": { in: 2, cached: 0.5, out: 10 },
      },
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
    store.getState().ratesByTask = {
      "t-c-wave2a": 165,
    };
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

    // 1. Topbar effective status chip ("进行中" rolled up from running child) + ticking timer + rolled-up cost KPI
    const headTitle = container.querySelector(".d-title") as HTMLElement;
    expect(within(headTitle).getByText("进行中").className).toContain("chip-live");
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000);

    const headKpis = container.querySelector(".d-head-kpis") as HTMLElement;
    const costSpan = Array.from(headKpis.querySelectorAll("span")).find((el) =>
      el.textContent?.includes("花费"),
    );
    expect(costSpan?.textContent).toContain("$0.77");
    expect(costSpan?.getAttribute("title")).toBe("父卡 $0.12 + 3 张子切片 $0.65");

    // 2. 03 实施 flow rail embedded module: 4-seg miniSteps, parent-child handoff bar, and child rate rollup
    const flowRail = screen.getByLabelText("实况执行流程轨");
    expect(flowRail.querySelector(".kinetic-head-stat")?.textContent).toContain("165 tok/s");

    const implModule = flowRail.querySelector(
      '[data-kinetic-id="implement"].k-impl-module',
    ) as HTMLElement;
    expect(implModule).toBeTruthy();
    const miniTracks = implModule.querySelectorAll(".k-sub-mini-track");
    expect(miniTracks.length).toBe(3);
    for (const track of Array.from(miniTracks)) {
      expect(track.querySelectorAll(".k-sub-mini-seg").length).toBe(4);
    }
    expect(implModule.textContent).toContain("165 tok/s");
    const modFoot = implModule.querySelector(".k-impl-mod-foot") as HTMLElement;
    expect(modFoot.textContent).toContain("方案裂变");
    expect(modFoot.textContent).toContain("当前 W2/2");
    expect(modFoot.textContent).toContain("合入父树 (1/3) → 唤醒 G1 验真");
    const mergeBar = within(modFoot).getByRole("progressbar", { name: "子卡合入父工作树进度" });
    expect(mergeBar.getAttribute("aria-valuenow")).toBe("1");
    expect(mergeBar.getAttribute("aria-valuemax")).toBe("3");

    // 3. 03 实施 stage ledger auto-expands, renders .slice-tele-strip + wave rows, syncs with flow rail clicks, and avoids button name conflict
    const implRow = container.querySelector(
      '[data-stage-ledger="true"] .stage-row[data-stage-id="implement"]',
    ) as HTMLElement;
    expect(implRow.getAttribute("data-open")).toBe("true");
    expect(implRow.querySelector(".slice-tele-strip")).toBeTruthy();
    expect(implRow.querySelectorAll(".slice-wave-group").length).toBe(2);
    expect(implRow.querySelectorAll(".slice-row").length).toBe(3);
    expect(implRow.textContent).toContain("实时 165 tok/s");
    expect(implRow.textContent).toContain("并行 x2 并发");
    expect(implRow.textContent).not.toContain("尚未进入该阶段");

    // Click flow rail "02 方案" -> opens plan; click "03 实施" header -> re-opens implement smoothly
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

    const implHeadBtn = implModule.querySelector("button.k-impl-mod-head-btn") as HTMLButtonElement;
    fireEvent.click(implHeadBtn);
    await waitFor(() => {
      expect(implRow.getAttribute("data-open")).toBe("true");
      expect(implRow.querySelector(".slice-tele-strip")).toBeTruthy();
    });

    // Flow rail bare ID button and ledger "查看切片详情" button coexist without conflict
    const bareChildBtn = screen.getByRole("button", { name: "t-c-wave2a" });
    expect(flowRail.contains(bareChildBtn)).toBe(true);
    const ledgerSliceBtn = screen.getByRole("button", { name: "查看子卡 t-c-wave2a 详情" });
    expect(ledgerSliceBtn.textContent).toContain("查看切片详情");

    // 4. Click "查看切片详情" to open child task, then click breadcrumb parent button to return
    fireEvent.click(ledgerSliceBtn);
    await waitFor(() => {
      expect(container.querySelector(".d-title h1")?.textContent).toBe("并行图表 A");
    });

    const crumbs = container.querySelector(".crumbs") as HTMLElement;
    expect(crumbs.textContent).toContain("总览");
    expect(crumbs.textContent).toContain("窑炉主仓");
    expect(crumbs.textContent).toContain("t-c-wave2a");
    const parentCrumbBtn = within(crumbs).getByRole("button", {
      name: "返回父需求 裂变父需求全链路集成",
    });
    expect(parentCrumbBtn.textContent).toBe("裂变父需求全链路集成");

    fireEvent.click(parentCrumbBtn);
    await waitFor(() => {
      expect(container.querySelector(".d-title h1")?.textContent).toBe("裂变父需求全链路集成");
    });
  });

  it("surfaces waiting child DecisionBox in parent DetailActionAlertsBand and updates parent header chip to 等你决定", async () => {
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

    // Header chip reflects rolled-up waiting status ("等你决定") & rolled-up cost ($0.60)
    const headTitle = container.querySelector(".d-title") as HTMLElement;
    expect(within(headTitle).getByText("等你决定").className).toContain("chip-ask");
    const headKpis = container.querySelector(".d-head-kpis") as HTMLElement;
    expect(headKpis.textContent).toContain("$0.60");

    // Parent DetailActionAlertsBand directly mounts waiting child's DecisionBox
    const alertsBand = container.querySelector(".detail-alerts-band") as HTMLElement;
    const childDecisionCard = alertsBand.querySelector(
      '[data-child-decision-id="t-wait-c2"]',
    ) as HTMLElement;
    expect(childDecisionCard).toBeTruthy();
    expect(childDecisionCard.textContent).toContain("子切片待决");
    expect(childDecisionCard.textContent).toContain("t-wait-c2");
    expect(childDecisionCard.textContent).toContain("待决切片二");
    expect(childDecisionCard.textContent).toContain("子切片触及范围外共享文件，是否允许扩展范围？");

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

    // Even if parent status itself is "running" while a child is "waiting", header chip rolls up to "等你决定"
    cleanup();
    const runningParentDetail = makeDetail({
      id: "t-split-wait-run",
      title: "运行态父卡遇子卡待决",
      status: "running",
      stage: "verify",
      parallelVerify: true,
      costUsd: 0.1,
    });
    vi.stubGlobal("fetch", mockDetailFetch({ "t-split-wait-run": runningParentDetail }));
    const storeRun = new KilnWebStore();
    storeRun.getState().authMode = "local";
    storeRun.getState().pendingDecisions = [{ ...childDecision, task_id: "t-wait-c2-run" }];
    storeRun.getState().tasks = [
      {
        ...runningParentDetail.card,
        parent_id: null,
        status: "running",
        stage: "verify",
        round: 1,
        active_run_id: "r-parent-1",
        effective_priority: "P1",
        depends_on: [],
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0.1,
      },
      {
        ...makeDetail({ id: "t-wait-c2-run", parent: "t-split-wait-run", title: "待决子卡" }).card,
        parent_id: "t-split-wait-run",
        status: "waiting",
        stage: "verify",
        round: 1,
        active_run_id: null,
        effective_priority: "P1",
        depends_on: [],
        waiting_reason: "gate_scope_violation",
        tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        cost_usd: 0.2,
      },
    ];
    await act(async () => {
      storeRun.openTask("t-split-wait-run");
    });
    await waitFor(() => {
      expect(storeRun.getState().taskDetails["t-split-wait-run"]).toBeTruthy();
    });
    const { container: runContainer } = render(
      <StoreContext.Provider value={storeRun}>
        <DetailView />
      </StoreContext.Provider>,
    );
    const runHeadTitle = runContainer.querySelector(".d-title") as HTMLElement;
    expect(within(runHeadTitle).getByText("等你决定").className).toContain("chip-ask");
  });
});

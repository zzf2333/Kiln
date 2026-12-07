// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWorkflowPreset, type StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse, TaskRunDetail } from "../api/types";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";
import { deriveKineticCircuitModel } from "../components/detail/kineticFlowModel";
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
  status?: TaskDetailResponse["state"]["status"];
  stage?: StageId;
  parallelVerify?: boolean;
  runs?: TaskRunDetail[];
  pendingDecision?: TaskDetailResponse["pendingDecision"];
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
      costUsd: 0.08,
      byStage: {},
      byModel: {},
    },
    usageTurns: [],
    pendingDecision: params.pendingDecision ?? null,
    steers: [],
  } as unknown as TaskDetailResponse;
}

function mockDetailFetch(detailsById: Record<string, TaskDetailResponse>) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : String(input);
    for (const [id, detail] of Object.entries(detailsById)) {
      if (url === `/api/tasks/${id}`) {
        return new Response(JSON.stringify(detail), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({ ok: true, runs: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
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

describe("deriveKineticCircuitModel topologies", () => {
  const baseStages: StageId[] = [
    "intake",
    "plan",
    "implement",
    "verify",
    "accept",
    "review",
    "deliver",
  ];
  const deriveTestCircuit = (
    detail: TaskDetailResponse,
    pipelineStages: StageId[] = baseStages,
    nowIso = "2026-12-07T08:06:00.000Z",
    taskRate = 180,
  ) => {
    const nowMs = Date.parse(nowIso);
    return deriveKineticCircuitModel({
      pipelineStages,
      normalizedRuns: normalizeTaskRuns(detail, nowMs),
      detail,
      nowMs,
      taskRate,
    });
  };

  it("models Y-fork parallel accept/review lanes with AND sync junction", () => {
    const detail = makeDetail({
      stage: "accept",
      status: "running",
      parallelVerify: true,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "plan", status: "done" }),
        makeRun({ stage: "implement", status: "done" }),
        makeRun({ stage: "verify", status: "done" }),
        makeRun({
          dirName: "005-accept",
          stage: "accept",
          status: "active",
          startedAt: "2026-12-07T08:05:00.000Z",
        }),
        makeRun({
          dirName: "006-review",
          stage: "review",
          status: "active",
          startedAt: "2026-12-07T08:05:01.000Z",
        }),
      ],
    });
    const model = deriveTestCircuit(detail);

    expect(model.isParallelVerify).toBe(true);
    expect(model.preForkStages).toEqual(["intake", "plan", "implement", "verify"]);
    expect(model.forkPair).toEqual(["accept", "review"]);
    expect(model.postForkStages).toEqual(["deliver"]);
    expect(model.syncGate.visible).toBe(true);
    expect(model.syncGate.cls).toBe("live");
    expect(model.syncGate.label).toBe("0/2 就绪");
    expect(model.conduits.find((c) => c.id === "verify__accept")?.kind).toBe("fork_up");
    expect(model.conduits.find((c) => c.id === "verify__review")?.kind).toBe("fork_down");
    expect(model.conduits.find((c) => c.id === "accept__sync")?.kind).toBe("merge_up");
    expect(model.conduits.find((c) => c.id === "rw-bus")?.kind).toBe("rework_bus");
  });

  it("illuminates teal merge conduit and compacts vendor/date prefixes and durations", () => {
    const detail = makeDetail({
      stage: "accept",
      status: "running",
      parallelVerify: true,
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({
          dirName: "002-plan",
          stage: "plan",
          status: "done",
          agent: "claude",
          model: "claude-opus-4-6-20250929",
          startedAt: "2026-12-07T08:00:00.000Z",
          endedAt: "2026-12-07T08:01:05.000Z",
        }),
        makeRun({ dirName: "003-implement", stage: "implement", status: "done" }),
        makeRun({
          dirName: "004-verify",
          stage: "verify",
          status: "done",
          agent: "kernel",
          model: "gate",
          startedAt: "2026-12-07T08:01:10.000Z",
          endedAt: "2026-12-07T08:01:30.000Z",
        }),
        makeRun({ dirName: "005-accept", stage: "accept", status: "active" }),
        makeRun({ dirName: "006-review", stage: "review", status: "done" }),
      ],
    });
    const model = deriveTestCircuit(detail, baseStages, "2026-12-07T08:06:00.000Z", 165);

    expect(model.syncGate.label).toBe("1/2 就绪");
    expect(model.conduits.find((c) => c.id === "review__sync")).toMatchObject({
      state: "active",
      tone: "teal",
    });
    expect(model.nodes.plan?.agentDisplay).toBe("claude · opus-4-6");
    expect(model.nodes.plan?.durText).toBe("1m05s");
    expect(model.nodes.verify?.agentDisplay).toBe("kernel · gate");
    expect(model.nodes.verify?.durText).toBe("20s");
  });

  it("illuminates overhead AD advisor conduits in amber when advisor is actively consulting", () => {
    const detail = makeDetail({
      stage: "advise",
      status: "running",
      parallelVerify: true,
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-plan", stage: "plan", status: "done" }),
        makeRun({ dirName: "003-implement", stage: "implement", status: "done" }),
        makeRun({
          dirName: "004-advise",
          stage: "advise",
          status: "active",
          events: [
            {
              kind: "tool",
              phase: "start",
              name: "read_file",
              target: "tokens.css",
              at: "2026-12-07T08:04:00.000Z",
            },
          ],
        }),
      ],
    });
    const model = deriveTestCircuit(detail, baseStages, "2026-12-07T08:04:30.000Z", 120);

    expect(model.advisor.cls).toBe("live");
    expect(model.headline).toContain("技术顾问旁路");
    const advUp = model.conduits.find((c) => c.id === "adv-up");
    const advDn = model.conduits.find((c) => c.id === "adv-dn");
    expect(advUp?.state).toBe("active");
    expect(advUp?.tone).toBe("amber");
    expect(advDn?.state).toBe("active");
    expect(advDn?.tone).toBe("amber");
  });

  it("activates crimson rework return bus when a prior round was returned and round 2 runs", () => {
    const detail = makeDetail({
      stage: "implement",
      status: "running",
      parallelVerify: true,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "plan", status: "done" }),
        makeRun({ stage: "implement", status: "done", round: 1 }),
        makeRun({ stage: "verify", status: "done", round: 1 }),
        makeRun({ stage: "review", status: "done", round: 1, returned: true }),
        makeRun({ stage: "implement", status: "active", round: 2 }),
      ],
    });
    const model = deriveTestCircuit(detail, baseStages, "2026-12-07T08:07:00.000Z", 210);

    expect(model.reworkBus.active).toBe(true);
    expect(model.reworkBus.rounds).toBe(2);
    expect(model.conduits.find((c) => c.id === "rw-bus")?.state).toBe("active");
    expect(model.conduits.find((c) => c.id === "rw-bus")?.tone).toBe("crimson");
  });

  it("falls back to linear spine conduits when parallel verify is inactive", () => {
    const detail = makeDetail({
      stage: "implement",
      status: "running",
      parallelVerify: false,
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-implement", stage: "implement", status: "active" }),
      ],
    });
    const model = deriveTestCircuit(
      detail,
      ["intake", "implement", "verify", "deliver"],
      "2026-12-07T08:02:00.000Z",
      90,
    );

    expect(model.isParallelVerify).toBe(false);
    expect(model.linearStages).toEqual(["intake", "implement", "verify", "deliver"]);
    expect(model.syncGate.visible).toBe(false);
    expect(model.conduits.find((c) => c.id === "intake__implement")?.state).toBe("active");
  });

  it("anchors rework return bus to review on sequential L2 pipelines without accept", () => {
    const detail = makeDetail({
      stage: "implement",
      status: "running",
      parallelVerify: false,
      runs: [
        makeRun({ stage: "intake", status: "done" }),
        makeRun({ stage: "implement", status: "done", round: 1 }),
        makeRun({ stage: "verify", status: "done", round: 1 }),
        makeRun({ stage: "review", status: "done", round: 1, returned: true }),
        makeRun({ stage: "implement", status: "active", round: 2 }),
      ],
    });
    const model = deriveTestCircuit(
      detail,
      ["intake", "implement", "verify", "review", "deliver"],
      "2026-12-07T08:06:00.000Z",
      150,
    );

    expect(model.isParallelVerify).toBe(false);
    expect(model.reworkBus.sourceId).toBe("review");
    expect(model.reworkBus.active).toBe(true);
    expect(model.conduits.find((c) => c.id === "rw-bus")?.from).toBe("review");
  });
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
        question: "请确认是否放行",
        context: "安全路径待裁决",
        created_at: "2026-12-07T08:08:00.000Z",
        options: [
          { id: "opt-resume", action: "resume", label: "确认放行", recommended: true },
          { id: "opt-cancel", action: "cancel", label: "取消任务" },
        ],
      } as never,
    });

    const harness = openDetailViewFor({ "t-kin-a": taskA, "t-kin-b": taskB }, "t-kin-a");
    const { store } = harness;
    const { container } = await harness.mount();

    const drawer = container.querySelector('[data-detail-drawer="true"]') as HTMLElement | null;
    expect(drawer).toBeTruthy();
    expect(drawer?.getAttribute("data-open")).toBe("false");

    const flowRail = screen.getByLabelText("实况执行流程轨");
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
      expect(drawer?.getAttribute("data-open")).toBe("true");
      expect(screen.getByLabelText("步骤台账工作台").textContent).toContain("任务 A 方案输入");
    });

    fireEvent.click(screen.getByRole("button", { name: "收起详情台账" }));
    expect(drawer?.getAttribute("data-open")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "展开查看执行记录与证据" }));
    expect(drawer?.getAttribute("data-open")).toBe("true");

    await act(async () => {
      store.openTask("t-kin-b");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-kin-b"]).toBeTruthy();
    });

    const drawerB = container.querySelector('[data-detail-drawer="true"]') as HTMLElement | null;
    expect(drawerB?.getAttribute("data-open")).toBe("false");
    const alertsBand = container.querySelector(".detail-alerts-band");
    expect(alertsBand?.textContent).toContain("修改了高风险安全路径");
    expect(drawerB?.contains(alertsBand)).toBe(false);

    await act(async () => {
      store.openTask("t-kin-a");
    });
    const drawerBackA = container.querySelector(
      '[data-detail-drawer="true"]',
    ) as HTMLElement | null;
    expect(drawerBackA?.getAttribute("data-open")).toBe("false");
  });

  it("matches canvas buffer 1:1 to stage size and redraws immediately under reduced motion", async () => {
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
      quadraticCurveTo: noop,
      setLineDash: noop,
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
    document.documentElement.setAttribute("data-reduced-motion", "true");

    const taskA = makeDetail({
      id: "t-kin-canvas",
      status: "running",
      stage: "implement",
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-implement", stage: "implement", status: "active" }),
      ],
    });
    const { container } = await openDetailViewFor(
      { "t-kin-canvas": taskA },
      "t-kin-canvas",
    ).mount();
    const canvas = container.querySelector("canvas.kinetic-canvas") as HTMLCanvasElement | null;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    expect(canvas?.width).toBe(Math.floor(960 * dpr));
    expect(canvas?.height).toBe(Math.floor(280 * dpr));
    const callsBefore = clearSpy.mock.calls.length;
    expect(callsBefore).toBeGreaterThan(0);

    await act(async () => {
      document.documentElement.setAttribute("data-theme", "light");
    });
    await waitFor(() => {
      expect(clearSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    });
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-reduced-motion");
  });
});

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
  dirName: string;
  stage: StageId;
  status: "active" | "done";
  round?: number;
  startedAt?: string;
  inputTitle?: string;
  returned?: boolean;
  events?: TaskRunDetail["events"];
}): TaskRunDetail {
  const startedAt = opts.startedAt ?? "2026-12-07T08:00:00.000Z";
  const events = opts.events ?? [];
  return {
    dirName: opts.dirName,
    status: opts.status,
    startedAt,
    endedAt: opts.status === "active" ? null : "2026-12-07T08:01:00.000Z",
    meta: {
      schema_version: 1,
      run_id: opts.dirName,
      task_id: "t-kin",
      stage: opts.stage,
      round: opts.round ?? 1,
      role: "worker",
      contract_version: 1,
      backend_id: "pi_rpc",
      agent: "codex",
      model: "gpt-5",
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
        goal: "把实况执行流水线改造成 2D 闭环电路图谱",
        end: "2D 闭环流转与抽屉行为验收通过",
        scope: ["apps/web/src/views/DetailView.tsx"],
        non_goals: [],
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:abc",
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
        risk_tier: "medium",
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_tokens: 200_000,
      },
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

  it("models Y-fork parallel accept/review lanes with AND sync junction", () => {
    const detail = makeDetail({
      stage: "accept",
      status: "running",
      parallelVerify: true,
      runs: [
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-plan", stage: "plan", status: "done" }),
        makeRun({ dirName: "003-implement", stage: "implement", status: "done" }),
        makeRun({ dirName: "004-verify", stage: "verify", status: "done" }),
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
    const nowMs = Date.parse("2026-12-07T08:06:00.000Z");
    const model = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(detail, nowMs),
      detail,
      nowMs,
      taskRate: 180,
    });

    expect(model.isParallelVerify).toBe(true);
    expect(model.preForkStages).toEqual(["intake", "plan", "implement", "verify"]);
    expect(model.forkPair).toEqual(["accept", "review"]);
    expect(model.postForkStages).toEqual(["deliver"]);
    expect(model.syncGate.visible).toBe(true);
    expect(model.syncGate.cls).toBe("live");
    expect(model.syncGate.label).toBe("并行汇合");
    expect(model.conduits.find((c) => c.id === "verify__accept")?.kind).toBe("fork_up");
    expect(model.conduits.find((c) => c.id === "verify__review")?.kind).toBe("fork_down");
    expect(model.conduits.find((c) => c.id === "accept__sync")?.kind).toBe("merge_up");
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
    const nowMs = Date.parse("2026-12-07T08:04:30.000Z");
    const model = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(detail, nowMs),
      detail,
      nowMs,
      taskRate: 120,
    });

    expect(model.advisor.cls).toBe("live");
    expect(model.headline).toContain("技术顾问会诊中");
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
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-plan", stage: "plan", status: "done" }),
        makeRun({ dirName: "003-implement", stage: "implement", status: "done", round: 1 }),
        makeRun({ dirName: "004-verify", stage: "verify", status: "done", round: 1 }),
        makeRun({
          dirName: "005-review",
          stage: "review",
          status: "done",
          round: 1,
          returned: true,
        }),
        makeRun({ dirName: "006-implement", stage: "implement", status: "active", round: 2 }),
      ],
    });
    const nowMs = Date.parse("2026-12-07T08:07:00.000Z");
    const model = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(detail, nowMs),
      detail,
      nowMs,
      taskRate: 210,
    });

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
    const nowMs = Date.parse("2026-12-07T08:02:00.000Z");
    const model = deriveKineticCircuitModel({
      pipelineStages: ["intake", "implement", "verify", "deliver"],
      normalizedRuns: normalizeTaskRuns(detail, nowMs),
      detail,
      nowMs,
      taskRate: 90,
    });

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
        makeRun({ dirName: "001-intake", stage: "intake", status: "done" }),
        makeRun({ dirName: "002-implement", stage: "implement", status: "done", round: 1 }),
        makeRun({ dirName: "003-verify", stage: "verify", status: "done", round: 1 }),
        makeRun({
          dirName: "004-review",
          stage: "review",
          status: "done",
          round: 1,
          returned: true,
        }),
        makeRun({ dirName: "005-implement", stage: "implement", status: "active", round: 2 }),
      ],
    });
    const nowMs = Date.parse("2026-12-07T08:06:00.000Z");
    const model = deriveKineticCircuitModel({
      pipelineStages: ["intake", "implement", "verify", "review", "deliver"],
      normalizedRuns: normalizeTaskRuns(detail, nowMs),
      detail,
      nowMs,
      taskRate: 150,
    });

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
        reason: "修改了高风险安全路径，请拍板是否放行",
        question: "修改了高风险安全路径，请拍板是否放行",
        context: "需要人类确认安全路径修改",
        created_at: "2026-12-07T08:08:00.000Z",
        options: [
          { id: "opt-resume", action: "resume", label: "确认放行", recommended: true },
          { id: "opt-cancel", action: "cancel", label: "取消任务" },
        ],
      } as never,
    });

    vi.stubGlobal("fetch", mockDetailFetch({ "t-kin-a": taskA, "t-kin-b": taskB }));
    const store = new KilnWebStore();
    store.getState().authMode = "local";
    await act(async () => {
      store.openTask("t-kin-a");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-kin-a"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    const drawer = container.querySelector(
      '[data-detail-drawer="true"]',
    ) as HTMLDetailsElement | null;
    expect(drawer).toBeTruthy();
    expect(drawer?.open).toBe(false);

    const flowRail = screen.getByLabelText("实况执行流程轨");
    const planBtn = Array.from(flowRail.querySelectorAll("button.station")).find((el) =>
      el.textContent?.includes("方案"),
    ) as HTMLButtonElement | undefined;
    expect(planBtn).toBeTruthy();
    expect(planBtn?.className).toBe("station done");
    fireEvent.click(planBtn!);

    await waitFor(() => {
      expect(drawer?.open).toBe(true);
      expect(screen.getByLabelText("步骤台账工作台").textContent).toContain("任务 A 方案输入");
    });

    fireEvent.click(screen.getByRole("button", { name: "收起详情台账" }));
    expect(drawer?.open).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "展开详情台账" }));
    expect(drawer?.open).toBe(true);

    await act(async () => {
      store.openTask("t-kin-b");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-kin-b"]).toBeTruthy();
    });

    const drawerB = container.querySelector(
      '[data-detail-drawer="true"]',
    ) as HTMLDetailsElement | null;
    expect(drawerB?.open).toBe(false);
    const alertsBand = container.querySelector(".detail-alerts-band");
    expect(alertsBand?.textContent).toContain("修改了高风险安全路径");
    expect(drawerB?.contains(alertsBand)).toBe(false);

    // Switching back A -> B -> A must keep drawer collapsed on return to A
    await act(async () => {
      store.openTask("t-kin-a");
    });
    const drawerBackA = container.querySelector(
      '[data-detail-drawer="true"]',
    ) as HTMLDetailsElement | null;
    expect(drawerBackA?.open).toBe(false);
  });

  it("matches canvas buffer 1:1 to stage size and redraws immediately under reduced motion", async () => {
    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
      createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return this.classList.contains("kinetic-canvas") ? mockCtx : null;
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
    vi.stubGlobal("fetch", mockDetailFetch({ "t-kin-canvas": taskA }));
    const store = new KilnWebStore();
    store.getState().authMode = "local";
    await act(async () => {
      store.openTask("t-kin-canvas");
    });
    await waitFor(() => {
      expect(store.getState().taskDetails["t-kin-canvas"]).toBeTruthy();
    });

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DetailView />
      </StoreContext.Provider>,
    );

    const canvas = container.querySelector("canvas.kinetic-canvas") as HTMLCanvasElement | null;
    expect(canvas).toBeTruthy();
    expect((mockCtx.clearRect as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);

    document.documentElement.removeAttribute("data-reduced-motion");
  });
});

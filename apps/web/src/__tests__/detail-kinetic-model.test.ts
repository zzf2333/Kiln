// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { buildWorkflowPreset, type StageId } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse, TaskRunDetail } from "../api/types";
import { normalizeTaskRuns } from "../components/detail/detailHelpers";
import { buildRoundedSvgPath } from "../components/detail/kineticFlowCanvas";
import { deriveKineticCircuitModel } from "../components/detail/kineticFlowModel";

function mkRun(opts: {
  dirName?: string;
  stage: StageId;
  status: "active" | "done";
  round?: number;
  startedAt?: string;
  endedAt?: string | null;
  agent?: string;
  model?: string;
  returned?: boolean;
  events?: TaskRunDetail["events"];
}): TaskRunDetail {
  const dirName = opts.dirName ?? `r-${opts.stage}-${opts.round ?? 1}`;
  const startedAt = opts.startedAt ?? "2026-12-07T08:00:00.000Z";
  return {
    dirName,
    status: opts.status,
    startedAt,
    endedAt: opts.status === "active" ? null : (opts.endedAt ?? "2026-12-07T08:01:00.000Z"),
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
    events: opts.events ?? [],
    eventsCount: (opts.events ?? []).length,
  };
}

function mkChildTask(opts: {
  id: string;
  title: string;
  status: BootstrapTask["status"];
  stage?: StageId | null;
  dependsOn?: string[];
  createdAt?: string;
}): BootstrapTask {
  return {
    id: opts.id,
    space: "proj-a",
    parent_id: "t-kin-model",
    title: opts.title,
    priority: "P2",
    effective_priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    status: opts.status,
    stage: opts.stage ?? null,
    round: opts.status === "queued" ? null : 1,
    active_run_id: null,
    contract_version: 1,
    depends_on: opts.dependsOn ?? [],
    created_at: opts.createdAt ?? "2026-12-07T08:01:00.000Z",
    updated_at: "2026-12-07T08:02:00.000Z",
    tokens: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    cost_usd: 0,
  };
}

function mkDetail(params: {
  status?: TaskDetailResponse["state"]["status"];
  stage?: StageId;
  parallelVerify?: boolean;
  runs?: TaskRunDetail[];
  stateEvents?: TaskDetailResponse["stateEvents"];
}): TaskDetailResponse {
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
      id: "t-kin-model",
      title: "拓扑单元测试",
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
    brief: "",
    plan: "",
    research: null,
    decisions: "",
    ledgerProposals: [],
    runs: params.runs ?? [],
    stateEvents: params.stateEvents,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
      byStage: {},
      byModel: {},
    },
    usageTurns: [],
    pendingDecision: null,
    steers: [],
  } as unknown as TaskDetailResponse;
}

describe("deriveKineticCircuitModel & buildRoundedSvgPath", () => {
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
    const detail = mkDetail({
      stage: "accept",
      status: "running",
      parallelVerify: true,
      runs: [
        mkRun({ stage: "intake", status: "done" }),
        mkRun({ stage: "plan", status: "done" }),
        mkRun({ stage: "implement", status: "done" }),
        mkRun({ stage: "verify", status: "done" }),
        mkRun({ stage: "accept", status: "active", startedAt: "2026-12-07T08:05:00.000Z" }),
        mkRun({ stage: "review", status: "active", startedAt: "2026-12-07T08:05:01.000Z" }),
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
    const detail = mkDetail({
      stage: "accept",
      status: "running",
      parallelVerify: true,
      runs: [
        mkRun({ stage: "intake", status: "done" }),
        mkRun({
          stage: "plan",
          status: "done",
          agent: "claude",
          model: "claude-opus-4-6-20250929",
          startedAt: "2026-12-07T08:00:00.000Z",
          endedAt: "2026-12-07T08:01:05.000Z",
        }),
        mkRun({ stage: "implement", status: "done" }),
        mkRun({
          stage: "verify",
          status: "done",
          agent: "kernel",
          model: "gate",
          startedAt: "2026-12-07T08:01:10.000Z",
          endedAt: "2026-12-07T08:01:30.000Z",
        }),
        mkRun({ stage: "accept", status: "active" }),
        mkRun({ stage: "review", status: "done" }),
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
    const detail = mkDetail({
      stage: "advise",
      status: "running",
      parallelVerify: true,
      runs: [
        mkRun({ stage: "intake", status: "done" }),
        mkRun({ stage: "plan", status: "done" }),
        mkRun({ stage: "implement", status: "done" }),
        mkRun({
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
    expect(model.conduits.find((c) => c.id === "adv-up")).toMatchObject({
      state: "active",
      tone: "amber",
    });
    expect(model.conduits.find((c) => c.id === "adv-dn")).toMatchObject({
      state: "active",
      tone: "amber",
    });
  });

  it("activates crimson rework return bus when a prior round was returned and round 2 runs", () => {
    const detail = mkDetail({
      stage: "implement",
      status: "running",
      parallelVerify: true,
      runs: [
        mkRun({ stage: "intake", status: "done" }),
        mkRun({ stage: "plan", status: "done" }),
        mkRun({ stage: "implement", status: "done", round: 1 }),
        mkRun({ stage: "verify", status: "done", round: 1 }),
        mkRun({ stage: "review", status: "done", round: 1, returned: true }),
        mkRun({ stage: "implement", status: "active", round: 2 }),
      ],
    });
    const model = deriveTestCircuit(detail, baseStages, "2026-12-07T08:07:00.000Z", 210);

    expect(model.reworkBus.active).toBe(true);
    expect(model.reworkBus.rounds).toBe(2);
    expect(model.conduits.find((c) => c.id === "rw-bus")).toMatchObject({
      state: "active",
      tone: "crimson",
    });
  });

  it("falls back to linear spine and anchors rework bus to review without accept", () => {
    const detail = mkDetail({
      stage: "implement",
      status: "running",
      parallelVerify: false,
      runs: [
        mkRun({ stage: "intake", status: "done" }),
        mkRun({ stage: "implement", status: "done", round: 1 }),
        mkRun({ stage: "verify", status: "done", round: 1 }),
        mkRun({ stage: "review", status: "done", round: 1, returned: true }),
        mkRun({ stage: "implement", status: "active", round: 2 }),
      ],
    });
    const model = deriveTestCircuit(
      detail,
      ["intake", "implement", "verify", "review", "deliver"],
      "2026-12-07T08:06:00.000Z",
      150,
    );

    expect(model.isParallelVerify).toBe(false);
    expect(model.syncGate.visible).toBe(false);
    expect(model.reworkBus.sourceId).toBe("review");
    expect(model.conduits.find((c) => c.id === "rw-bus")?.from).toBe("review");
  });

  it("builds orthogonal SVG path with rounded quadratic corners", () => {
    expect(buildRoundedSvgPath([{ x: 0, y: 0 }])).toBe("");
    const d = buildRoundedSvgPath(
      [
        { x: 100, y: 40 },
        { x: 100, y: 80 },
        { x: 200, y: 80 },
      ],
      10,
    );
    expect(d).toBe("M 100 40 L 100 70 Q 100 80 110 80 L 200 80");
  });

  it("derives serial topological waves inside 03 实施 for dependent split child tasks (mirroring t-106)", () => {
    const detail = mkDetail({
      stage: "verify",
      status: "queued",
      parallelVerify: true,
      runs: [mkRun({ stage: "intake", status: "done" }), mkRun({ stage: "plan", status: "done" })],
      stateEvents: [
        {
          type: "subtasks_spawned",
          at: "2026-12-07T08:01:00.000Z",
          run_id: "r-plan-1",
          contract_version: 1,
          child_task_ids: ["t-6e3c", "t-9003", "t-e9e0", "t-3f1e"],
          base_ref_sha: "abc",
          resume_stage: "verify",
          resume_step_index: 3,
        },
      ],
    });
    // Deliberately pass hash-sorted order out of topological sequence to verify topological ordering
    const children: BootstrapTask[] = [
      mkChildTask({
        id: "t-3f1e",
        title: "演示页与文档",
        status: "queued",
        dependsOn: ["t-e9e0"],
      }),
      mkChildTask({
        id: "t-6e3c",
        title: "主题令牌与非图表组件",
        status: "running",
        stage: "implement",
      }),
      mkChildTask({
        id: "t-9003",
        title: "RgbaCanvas 与基础图表",
        status: "queued",
        dependsOn: ["t-6e3c"],
      }),
      mkChildTask({
        id: "t-e9e0",
        title: "三大图表与不变量",
        status: "queued",
        dependsOn: ["t-9003"],
      }),
    ];

    const model = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(detail, Date.parse("2026-12-07T08:05:00.000Z")),
      detail,
      childTasks: children,
      nowMs: Date.parse("2026-12-07T08:05:00.000Z"),
      taskRate: 120,
    });

    expect(model.implementSubmodule).toBeTruthy();
    expect(model.implementSubmodule!.topologyMode).toBe("serial");
    expect(model.implementSubmodule!.modeBadge).toBe("串行 4 波");
    expect(model.implementSubmodule!.waves.map((w) => w.items.map((it) => it.task.id))).toEqual([
      ["t-6e3c"],
      ["t-9003"],
      ["t-e9e0"],
      ["t-3f1e"],
    ]);
    expect(model.implementSubmodule!.waves[0]!.items[0]!.stageLabel).toBe("实施中");
    expect(model.implementSubmodule!.waves[1]!.items[0]!.stageLabel).toBe("等 W1");
    expect(model.implementSubmodule!.waves[2]!.items[0]!.stageLabel).toBe("等 W2");
    expect(model.implementSubmodule!.waves[3]!.items[0]!.stageLabel).toBe("等 W3");

    expect(model.nodes.implement!.cls).toBe("live");
    expect(model.nodes.implement!.sub).toBe("实施 0/4");
    expect(model.conduits.find((c) => c.id === "plan__implement")).toMatchObject({
      state: "active",
      tone: "copper",
    });
    expect(model.headline).toContain("第 1/4 波「t-6e3c」正在实施中 (0/4 完成)");
    expect(model.dockTicker).toMatchObject({ badge: "实施 · W1", tone: "live" });
    expect(model.stageMinWidthPx).toBeGreaterThan(1150);
  });

  it("derives parallel, mixed DAG, blocked, and all-done states for 03 实施 submodule", () => {
    const baseDetail = mkDetail({
      stage: "verify",
      status: "queued",
      parallelVerify: true,
      runs: [mkRun({ stage: "intake", status: "done" }), mkRun({ stage: "plan", status: "done" })],
    });

    // 1) Pure parallel (2 independent slices)
    const parallelChildren = [
      mkChildTask({ id: "t-p1", title: "切片 A", status: "running", stage: "implement" }),
      mkChildTask({ id: "t-p2", title: "切片 B", status: "running", stage: "review" }),
    ];
    const parModel = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(baseDetail, Date.parse("2026-12-07T08:05:00.000Z")),
      detail: baseDetail,
      childTasks: parallelChildren,
      nowMs: Date.parse("2026-12-07T08:05:00.000Z"),
      taskRate: 150,
    });
    expect(parModel.implementSubmodule!.topologyMode).toBe("parallel");
    expect(parModel.implementSubmodule!.modeBadge).toBe("并行 2 路");
    expect(parModel.implementSubmodule!.waves).toHaveLength(1);
    expect(parModel.implementSubmodule!.waves[0]!.mode).toBe("parallel");
    expect(parModel.headline).toContain("第 1/1 波 2 张子卡并发推进 (0/2 完成)");

    // 2) Mixed DAG (W1 -> [W2 parallel] -> W3), with one child waiting
    const mixedChildren = [
      mkChildTask({ id: "t-m1", title: "底座", status: "done" }),
      mkChildTask({ id: "t-m2", title: "前端", status: "waiting", dependsOn: ["t-m1"] }),
      mkChildTask({
        id: "t-m3",
        title: "后端",
        status: "running",
        stage: "implement",
        dependsOn: ["t-m1"],
      }),
      mkChildTask({ id: "t-m4", title: "总装", status: "queued", dependsOn: ["t-m2", "t-m3"] }),
    ];
    const mixModel = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(baseDetail, Date.parse("2026-12-07T08:05:00.000Z")),
      detail: baseDetail,
      childTasks: mixedChildren,
      nowMs: Date.parse("2026-12-07T08:05:00.000Z"),
      taskRate: 0,
    });
    expect(mixModel.implementSubmodule!.topologyMode).toBe("mixed");
    expect(mixModel.implementSubmodule!.modeBadge).toBe("混合 3 波 · 4 卡");
    expect(mixModel.nodes.implement!.cls).toBe("blocked");
    expect(mixModel.nodes.implement!.sub).toBe("待决 1/4");
    expect(mixModel.implementSubmodule!.waves[2]!.items[0]!.stageLabel).toBe("等 W2");

    // 3) All done -> 03 实施 turns done (4/4 已合入)
    const doneChildren = mixedChildren.map((c) => ({ ...c, status: "done" as const }));
    const doneModel = deriveKineticCircuitModel({
      pipelineStages: baseStages,
      normalizedRuns: normalizeTaskRuns(
        { ...baseDetail, state: { ...baseDetail.state, status: "running", stage: "verify" } },
        Date.parse("2026-12-07T08:05:00.000Z"),
      ),
      detail: baseDetail,
      childTasks: doneChildren,
      nowMs: Date.parse("2026-12-07T08:05:00.000Z"),
      taskRate: 0,
    });
    expect(doneModel.nodes.implement!.cls).toBe("done");
    expect(doneModel.nodes.implement!.sub).toBe("4/4 已合入");
  });
});

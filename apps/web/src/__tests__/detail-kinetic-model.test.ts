// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { buildWorkflowPreset, type StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse, TaskRunDetail } from "../api/types";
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

function mkDetail(params: {
  status?: TaskDetailResponse["state"]["status"];
  stage?: StageId;
  parallelVerify?: boolean;
  runs?: TaskRunDetail[];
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
});

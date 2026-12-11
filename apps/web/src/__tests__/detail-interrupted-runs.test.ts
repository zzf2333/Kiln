// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { buildWorkflowPreset, type StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse, TaskRunDetail } from "../api/types";
import { normalizeTaskRuns, verdictMeta } from "../components/detail/detailHelpers";
import { deriveKineticCircuitModel } from "../components/detail/kineticFlowModel";
import { deriveStageLedgerModel } from "../components/detail/stageLedgerModel";

const NOW = Date.parse("2026-12-09T07:10:00.000Z");

function mkRun(opts: {
  dirName: string;
  stage: StageId;
  round: number;
  role?: "worker" | "verifier" | "reviewer" | "advisor";
  receipt?: string | null;
  acceptReport?: TaskRunDetail["acceptReport"];
  gate?: TaskRunDetail["gate"];
  events?: TaskRunDetail["events"];
  startedAt: string;
  endedAt: string;
}): TaskRunDetail {
  return {
    dirName: opts.dirName,
    status: "done",
    startedAt: opts.startedAt,
    endedAt: opts.endedAt,
    meta: {
      schema_version: 1,
      run_id: `run-t106-${opts.dirName}`,
      task_id: "t-106",
      stage: opts.stage,
      round: opts.round,
      role: opts.role ?? "verifier",
      contract_version: 1,
      backend_id: "composite",
      agent: "agy",
      model: "gemini-pro",
      session_ref: { backendId: "composite", sessionId: `s-${opts.dirName}` },
      started_at: opts.startedAt,
    },
    handoff: null,
    receipt: opts.receipt ?? null,
    gate: opts.gate ?? null,
    ...(opts.acceptReport !== undefined ? { acceptReport: opts.acceptReport } : {}),
    events: opts.events ?? [],
    eventsCount: (opts.events ?? []).length,
  };
}

function mkBaseDetail(runs: TaskRunDetail[]): TaskDetailResponse {
  const bp = buildWorkflowPreset("full_delivery", { includePlan: true });
  return {
    card: {
      schema_version: 1,
      id: "t-106",
      title: "t-106 真实路径回归",
      space: "ink-hud",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      contract_version: 1,
      workflow: bp,
      contract: {
        goal: "Verify interrupted vs returned classification",
        end: "All assertions pass",
        accept_cmd: "pnpm test",
        accept_files_hash: "sha256:abc",
        scope: ["src/**"],
        non_goals: [],
        deliver: { mode: "merge_main", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 3,
        max_tokens: 5_000_000,
        max_raw_tokens: 50_000_000,
      },
      created_at: "2026-12-09T04:15:00.000Z",
      updated_at: "2026-12-09T07:05:00.000Z",
    },
    state: {
      status: "done",
      stage: "deliver",
      round: 4,
      activeRunId: null,
      priority: "P2",
      effectivePriority: "P2",
      track: "L2",
      contractVersion: 1,
      updatedAt: "2026-12-09T07:05:00.000Z",
    },
    brief: "# Brief",
    plan: "# Plan",
    decisions: "",
    pendingDecision: null,
    ledgerProposals: [],
    runs,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      byAgent: {},
      byModel: {},
    },
    usageTurns: [],
    steers: [],
  } as unknown as TaskDetailResponse;
}

describe("Web detail classification for budget/turn breaker interruptions", () => {
  const pipelineStages: StageId[] = [
    "intake",
    "plan",
    "implement",
    "verify",
    "accept",
    "review",
    "deliver",
  ];

  it("classifies un-salvaged t-106 raw-token breaker stops as interrupted (not returned)", () => {
    const runs: TaskRunDetail[] = [
      mkRun({
        dirName: "001-plan",
        stage: "plan",
        round: 1,
        role: "advisor",
        receipt: "---\nverdict: pass\n---\n",
        startedAt: "2026-12-09T04:15:00.000Z",
        endedAt: "2026-12-09T04:28:00.000Z",
      }),
      mkRun({
        dirName: "003-accept",
        stage: "accept",
        round: 1,
        receipt: "---\nverdict: fail\npassed_scenarios: 3\nfailed_scenarios: 3\n---\n",
        acceptReport: {
          schema_version: 1,
          run_id: "run-t106-003-accept",
          contract_version: 1,
          checked_at: "2026-12-09T06:19:00.000Z",
          entry_kind: "none",
          entry_mode: "cli",
          verdict: "fail",
          gate_ok: true,
          rejection_reasons: [],
          evidence_files: [],
          services: [],
          traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
          scenarios: [],
          console_errors_count: 0,
        },
        startedAt: "2026-12-09T06:09:00.000Z",
        endedAt: "2026-12-09T06:19:00.000Z",
      }),
      mkRun({
        dirName: "004-implement",
        stage: "implement",
        round: 1,
        role: "worker",
        receipt: "---\noutcome: completed\n---\n",
        gate: {
          schema_version: 1,
          run_id: "run-t106-004-implement",
          contract_version: 1,
          schema_ok: true,
          scope_ok: true,
          artifacts_ok: true,
          out_of_scope_paths: [],
          frozen_files_changed: [],
          accept_exit_code: 0,
          accept_duration_ms: 1000,
          escalated_to_l2: false,
          checked_at: "2026-12-09T06:31:00.000Z",
        },
        startedAt: "2026-12-09T06:19:38.000Z",
        endedAt: "2026-12-09T06:31:58.000Z",
      }),
      mkRun({
        dirName: "005-accept",
        stage: "accept",
        round: 2,
        receipt: "---\nverdict: pass\npassed_scenarios: 7\nfailed_scenarios: 0\n---\n",
        events: [
          {
            kind: "exit",
            at: "2026-12-09T06:42:10.407Z",
            reason: "failed",
            detail: "max_raw_tokens_exceeded: 累计原始 Token 达到上限",
          },
        ],
        startedAt: "2026-12-09T06:31:58.000Z",
        endedAt: "2026-12-09T06:42:10.407Z",
      }),
      mkRun({
        dirName: "006-accept",
        stage: "accept",
        round: 3,
        receipt: "---\nverdict: pass\npassed_scenarios: 7\nfailed_scenarios: 0\n---\n",
        events: [
          {
            kind: "exit",
            at: "2026-12-09T06:55:02.920Z",
            reason: "failed",
            detail: "max_raw_tokens_exceeded: 累计原始 Token 达到上限",
          },
        ],
        startedAt: "2026-12-09T06:44:40.000Z",
        endedAt: "2026-12-09T06:55:02.920Z",
      }),
      mkRun({
        dirName: "007-accept",
        stage: "accept",
        round: 4,
        receipt: "---\nverdict: pass\npassed_scenarios: 6\nfailed_scenarios: 0\n---\n",
        acceptReport: {
          schema_version: 1,
          run_id: "run-t106-007-accept",
          contract_version: 1,
          checked_at: "2026-12-09T07:03:00.000Z",
          entry_kind: "none",
          entry_mode: "cli",
          verdict: "pass",
          gate_ok: true,
          rejection_reasons: [],
          evidence_files: [],
          services: [],
          traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
          scenarios: [],
          console_errors_count: 0,
        },
        startedAt: "2026-12-09T06:56:19.000Z",
        endedAt: "2026-12-09T07:03:04.000Z",
      }),
    ];

    const detail = mkBaseDetail(runs);
    const normalized = normalizeTaskRuns(detail, NOW);

    expect(normalized[1]?.visualState).toBe("returned");
    expect(normalized[3]?.visualState).toBe("interrupted");
    expect(normalized[4]?.visualState).toBe("interrupted");
    expect(normalized[5]?.visualState).toBe("done");
    expect(verdictMeta("interrupted", "accept")).toEqual(["熔断中断", "ask"]);

    const circuit = deriveKineticCircuitModel({
      pipelineStages,
      normalizedRuns: normalized,
      detail,
      nowMs: NOW,
      taskRate: 0,
    });
    expect(circuit.reworkBus.returnedCount).toBe(1);
    expect(circuit.reworkBus.rounds).toBe(2);
    expect(circuit.reworkBus.badgeText).toBe("自动纠偏回路 · 第 2 轮 (1 次退回)");

    const ledger = deriveStageLedgerModel({
      pipelineStages,
      normalizedRuns: normalized,
      detail,
      nowMs: NOW,
      pricing: null,
      rosterNames: {},
    });
    const acceptGroup = ledger.groups.find((g) => g.stageId === "accept")!;
    expect(acceptGroup.rejects).toBe(1);
    expect(acceptGroup.statusText).toBe("1 次退回后通过");
    expect(acceptGroup.items[1]?.statusText).toBe("预算熔断");
    expect(acceptGroup.items[2]?.statusText).toBe("预算熔断");
  });

  it("marks salvaged accept pass runs as done and distinguishes run_turns_exceeded stops", () => {
    const detail = mkBaseDetail([
      mkRun({
        dirName: "001-implement",
        stage: "implement",
        round: 1,
        role: "worker",
        events: [
          {
            kind: "exit",
            at: "2026-12-09T06:10:00.000Z",
            reason: "failed",
            detail: "run_turns_exceeded: 单次运行回合数超过上限",
          },
        ],
        startedAt: "2026-12-09T06:00:00.000Z",
        endedAt: "2026-12-09T06:10:00.000Z",
      }),
      mkRun({
        dirName: "002-accept",
        stage: "accept",
        round: 1,
        role: "verifier",
        receipt: "---\nverdict: pass\n---\n",
        acceptReport: {
          schema_version: 1,
          run_id: "run-t106-002-accept",
          contract_version: 1,
          checked_at: "2026-12-09T06:20:00.000Z",
          entry_kind: "none",
          entry_mode: "cli",
          verdict: "pass",
          gate_ok: true,
          rejection_reasons: [],
          evidence_files: [],
          services: [],
          traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
          scenarios: [],
          console_errors_count: 0,
        },
        events: [
          {
            kind: "exit",
            at: "2026-12-09T06:20:00.000Z",
            reason: "failed",
            detail: "max_raw_tokens_exceeded: hit cap at end",
          },
        ],
        startedAt: "2026-12-09T06:12:00.000Z",
        endedAt: "2026-12-09T06:20:00.000Z",
      }),
    ]);

    const normalized = normalizeTaskRuns(detail, NOW);
    expect(normalized[0]?.visualState).toBe("interrupted");
    expect(normalized[1]?.visualState).toBe("done");

    const ledger = deriveStageLedgerModel({
      pipelineStages,
      normalizedRuns: normalized,
      detail,
      nowMs: NOW,
      pricing: null,
      rosterNames: {},
    });
    expect(ledger.groups.find((g) => g.stageId === "implement")?.items[0]?.statusText).toBe(
      "回合熔断",
    );
    expect(ledger.groups.find((g) => g.stageId === "accept")?.items[0]?.tone).toBe("done");
  });

  it("P1-3a: inspects final exit event after nudge/steer continuations", () => {
    const detail = mkBaseDetail([
      mkRun({
        dirName: "001-accept",
        stage: "accept",
        round: 1,
        role: "verifier",
        events: [
          { kind: "exit", at: "2026-12-09T06:05:00.000Z", reason: "completed" },
          {
            kind: "exit",
            at: "2026-12-09T06:06:00.000Z",
            reason: "failed",
            detail: "max_raw_tokens_exceeded: 累计原始 Token 达到上限",
          },
        ],
        startedAt: "2026-12-09T06:00:00.000Z",
        endedAt: "2026-12-09T06:06:00.000Z",
      }),
      mkRun({
        dirName: "002-implement",
        stage: "implement",
        round: 1,
        role: "worker",
        events: [
          { kind: "exit", at: "2026-12-09T06:08:00.000Z", reason: "completed" },
          {
            kind: "exit",
            at: "2026-12-09T06:09:00.000Z",
            reason: "failed",
            detail: "process crashed with exit code 1",
          },
        ],
        startedAt: "2026-12-09T06:07:00.000Z",
        endedAt: "2026-12-09T06:09:00.000Z",
      }),
    ]);

    const normalized = normalizeTaskRuns(detail, NOW);
    expect(normalized[0]?.visualState).toBe("interrupted");
    expect(normalized[1]?.visualState).toBe("returned");
  });

  it("P1-3b: treats forged pass review receipts as returned and ignores markdown body text", () => {
    const forgedReceipt = [
      "---",
      'run_id: "run-t106-001-review"',
      "contract_version: 1",
      'reviewed_ref: "abc"',
      "verdict: pass",
      "p0: 1",
      "p1: 0",
      "p2: 0",
      "---",
      "## 结论",
      "阻塞项未解决",
    ].join("\n");
    const cleanPassMentioningFailInBody = [
      "---",
      'run_id: "run-t106-002-review"',
      "contract_version: 1",
      'reviewed_ref: "def"',
      "verdict: pass",
      "p0: 0",
      "p1: 0",
      "p2: 0",
      "---",
      "## 结论",
      "已验证旧例中 `verdict: fail` 示例问题均已清零。",
    ].join("\n");

    const detail = mkBaseDetail([
      mkRun({
        dirName: "001-review",
        stage: "review",
        round: 1,
        role: "reviewer",
        receipt: forgedReceipt,
        events: [
          {
            kind: "exit",
            at: "2026-12-09T06:15:00.000Z",
            reason: "failed",
            detail: "max_raw_tokens_exceeded: hit cap",
          },
        ],
        startedAt: "2026-12-09T06:10:00.000Z",
        endedAt: "2026-12-09T06:15:00.000Z",
      }),
      mkRun({
        dirName: "002-review",
        stage: "review",
        round: 2,
        role: "reviewer",
        receipt: cleanPassMentioningFailInBody,
        startedAt: "2026-12-09T06:16:00.000Z",
        endedAt: "2026-12-09T06:20:00.000Z",
      }),
    ]);

    const normalized = normalizeTaskRuns(detail, NOW);
    expect(normalized[0]?.visualState).toBe("returned");
    expect(normalized[1]?.visualState).toBe("done");

    const ledger = deriveStageLedgerModel({
      pipelineStages,
      normalizedRuns: normalized,
      detail,
      nowMs: NOW,
      pricing: null,
      rosterNames: {},
    });
    const reviewGroup = ledger.groups.find((g) => g.stageId === "review")!;
    expect(reviewGroup.items[0]?.statusText).toBe("打回 (1 P0 / 0 P1)");
    expect(reviewGroup.items[1]?.tone).toBe("done");
  });
});

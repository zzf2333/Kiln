import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PendingDecisionSchema, TaskCardSchema, type TaskCard } from "@kiln/protocol";
import {
  checkCircuitBreaker,
  evaluateReviewerStageOutcome,
  evaluateWorkerStageOutcome,
  isCardTokenLimitExceeded,
  TaskStateMachine,
} from "../../state/index.js";
import { KilnStore } from "../../store/index.js";
import {
  buildParallelStageEscalationDecision,
  buildStandaloneReviewEscalationDecision,
} from "../advisor-sovereignty-decisions.js";
import { applyConvergenceLimitOverrideOnResume } from "../convergence-guards.js";
import {
  computeEffectiveTokenBump,
  computeNextBumpedCardMaxTokens,
  resolveCardLimits,
  resolveChildCardMaxTokens,
} from "../token-cap-policy.js";

const tempDirs: string[] = [];

function makeStore(prefix: string): KilnStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return new KilnStore({ kilnHome: dir });
}

function makeCard(overrides?: Partial<TaskCard>): TaskCard {
  return TaskCardSchema.parse({
    schema_version: 1,
    id: "t-slice-1",
    title: "重构量化图表子切片",
    space: "ink-hud",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: "t-parent",
    depends_on: [],
    workflow: {
      schema_version: 1,
      preset: "custom",
      steps: [
        {
          kind: "loop",
          max_rounds: 2,
          stuck_threshold: 2,
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
          ],
        },
        {
          kind: "command",
          stage: "deliver",
          apply_staged: false,
          run_deliver_cmd: false,
          verify_sha256: false,
          final_accept_gate: false,
        },
      ],
    },
    contract_version: 1,
    contract: {
      goal: "goal",
      end: "end",
      accept_cmd: "pnpm test",
      accept_files_hash: "sha256:abc",
      scope: ["src/**"],
      deliver: { mode: "merge_parent", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 3,
    },
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
    ...overrides,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("opt-in card token cap & advisor escalation flow", () => {
  it("keeps max_tokens unset by default and only enables it when enforce_card_token_limit is true", () => {
    const store = makeStore("kiln-tok-cap-default-");
    expect(resolveCardLimits(store).max_tokens).toBeUndefined();

    // Legacy limits.yaml with max_card_tokens persisted but enforce_card_token_limit omitted stays unlimited
    store.writeConfig("limits", {
      schema_version: 1,
      max_concurrent_slots: 5,
      p0_extra_slot: true,
      max_waiting_wip: 5,
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 3,
      max_card_tokens: 2_000_000,
    });
    expect(resolveCardLimits(store).max_tokens).toBeUndefined();

    // Explicit opt-in enables max_tokens
    store.writeConfig("limits", {
      schema_version: 1,
      max_concurrent_slots: 5,
      p0_extra_slot: true,
      max_waiting_wip: 5,
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 3,
      enforce_card_token_limit: true,
      max_card_tokens: 3_500_000,
    });
    expect(resolveCardLimits(store).max_tokens).toBe(3_500_000);
  });

  it("never starves sliced child tasks: unlimited stays unlimited, opt-in inherits parent cap directly", () => {
    const unlimited = makeCard();
    expect(resolveChildCardMaxTokens(unlimited.limits)).toBeUndefined();

    const optedIn = makeCard({
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 3, max_tokens: 4_000_000 },
    });
    expect(resolveChildCardMaxTokens(optedIn.limits)).toBe(4_000_000);
  });

  it("routes failed review to rework and then advisor without max_tokens_exceeded when max_tokens is unset", () => {
    const card = makeCard();
    const countersRound1 = {
      stageRetries: 0,
      reviewRounds: 0,
      advisorCalls: 0,
      totalTokens: 12_000_000,
    };
    expect(isCardTokenLimitExceeded(countersRound1, card.limits)).toBe(false);
    expect(checkCircuitBreaker(countersRound1, card.limits).reasons).not.toContain(
      "max_tokens_exceeded",
    );

    const reviewReceipt = {
      run_id: "r-rev-1",
      contract_version: 1,
      reviewed_ref: "abc123",
      verdict: "changes_requested" as const,
      p0: 0,
      p1: 2,
      p2: 1,
    };

    const d1 = evaluateReviewerStageOutcome(card, reviewReceipt, countersRound1, {
      advisorAvailable: true,
      consecutiveSameFailureCount: 1,
    });
    expect(d1.action).toBe("rework_implement");

    // On round 2 (max_rounds = 2 => maxReworkRounds = 1), invokes advisor instead of human waiting!
    const d2 = evaluateReviewerStageOutcome(
      card,
      reviewReceipt,
      { ...countersRound1, reviewRounds: 1 },
      { advisorAvailable: true, consecutiveSameFailureCount: 1 },
    );
    expect(d2.action).toBe("invoke_advisor");
    if (d2.action === "invoke_advisor") {
      expect(d2.reason).toBe("review_rounds_exceeded");
    }

    // Gate pass on worker also advances cleanly without max_tokens_exceeded
    const workerDecision = evaluateWorkerStageOutcome(
      card,
      {
        run_id: "r-impl-1",
        contract_version: 1,
        outcome: "completed",
        input_ref: "abc",
        output_ref: "def",
        changed_paths: ["src/a.ts"],
        accept_result: "pass",
        is_bugfix: false,
        complexity_escalate: false,
      },
      {
        schema_version: 1,
        run_id: "r-impl-1",
        contract_version: 1,
        schema_ok: true,
        scope_ok: true,
        artifacts_ok: true,
        out_of_scope_paths: [],
        frozen_files_changed: [],
        accept_cmd: "pnpm test",
        accept_exit_code: 0,
        accept_duration_ms: 100,
        escalated_to_l2: false,
        checked_at: "2026-12-10T00:00:00.000Z",
      },
      countersRound1,
      { advisorAvailable: true },
    );
    expect(workerDecision.action).toBe("advance_stage");
  });

  it("dynamically bumps max_tokens above current overshoot using 2x last run effective tokens even past 10M", () => {
    expect(
      computeEffectiveTokenBump({ currentLimit: 854_251, lastRunEffectiveTokens: 450_000 }),
    ).toBe(900_000);

    expect(
      computeNextBumpedCardMaxTokens({
        currentLimit: 12_000_000,
        effectiveTokens: 12_400_000,
        lastRunEffectiveTokens: 450_000,
      }),
    ).toBe(14_400_000);

    const store = makeStore("kiln-tok-cap-bump-");
    const sm = new TaskStateMachine(store);
    const card = makeCard({
      id: "t-bump",
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 3, max_tokens: 854_251 },
    });
    sm.createTask(card, "# brief");
    store.recordChatUsage(
      { runId: "r-rev-heavy", taskId: "t-bump", stage: "review" },
      {
        kind: "usage",
        at: "2026-12-10T01:00:00.000Z",
        turnId: "t1",
        agent: "agy",
        model: "gemini-pro",
        inputTokens: 3_780_000,
        cachedInputTokens: 3_350_000,
        outputTokens: 50_000,
        reasoningTokens: 0,
      },
    );
    store.recordChatUsage(
      { runId: "r-impl-prev", taskId: "t-bump", stage: "implement" },
      {
        kind: "usage",
        at: "2026-12-10T00:30:00.000Z",
        turnId: "t0",
        agent: "pi",
        model: "hydrogen",
        inputTokens: 500_000,
        cachedInputTokens: 0,
        outputTokens: 20_000,
        reasoningTokens: 0,
      },
    );

    const pending = PendingDecisionSchema.parse({
      id: "dec-bump-1",
      task_id: "t-bump",
      run_id: "r-rev-heavy",
      contract_version: 1,
      reason: "max_tokens_exceeded",
      category: "review_escalation",
      question: "触及单卡 Token 软上限",
      options: [
        {
          id: "opt-rework",
          label: "退回实施继续修复",
          action: "resume",
          target_stage: "implement",
        },
      ],
      created_at: "2026-12-10T01:01:00.000Z",
    });

    applyConvergenceLimitOverrideOnResume({
      store,
      taskId: "t-bump",
      pending,
      selectedOption: pending.options[0]!,
    });

    const updated = store.readTaskCard("t-bump");
    // total effective = 480_000 + 520_000 = 1_000_000; last run = 480_000 => step = 960_000 => 1_960_000
    expect(updated.limits.max_tokens).toBe(1_960_000);
  });

  it("renders accurate token-cap copy instead of misleading review-rounds-exceeded copy", () => {
    const standalone = buildStandaloneReviewEscalationDecision({
      taskId: "t-1",
      runId: "r-1",
      contractVersion: 1,
      title: "子切片",
      workspaceMode: "git_worktree",
      reason: "max_tokens_exceeded",
      proceedStage: "deliver",
      totalTokens: 1_647_937,
      maxTokens: 1_448_044,
    });
    expect(standalone.question).toContain("自定义单卡 Token 软上限");
    expect(standalone.question).toContain("1,647,937");
    expect(standalone.question).toContain("1,448,044");
    expect(standalone.question).not.toContain("代码审查达到最大轮次上限");

    const parallel = buildParallelStageEscalationDecision({
      taskId: "t-1",
      runId: "r-1",
      contractVersion: 1,
      reason: "max_tokens_exceeded",
      stage: "review",
      title: "子切片",
      totalTokens: 1_647_937,
      maxTokens: 1_448_044,
    });
    expect(parallel.question).toContain("自定义单卡 Token 软上限");
    expect(parallel.question).toContain("1,647,937");
  });
});

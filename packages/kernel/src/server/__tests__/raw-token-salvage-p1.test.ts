import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcceptVerificationReportSchema,
  PendingDecisionSchema,
  RunMetaSchema,
  buildCustomWorkflow,
  resolveParallelVerifyPair,
  resolveWorkflowStepAt,
  type PendingDecision,
  type StageId,
  type TaskCard,
} from "@kiln/protocol";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";
import { KilnScheduler } from "../../scheduler/index.js";
import { KilnStore, readYamlOptional } from "../../store/index.js";
import {
  MAX_AUTO_BUMPED_RAW_TOKENS,
  applyConvergenceLimitOverrideOnResume,
  computeTaskStageCounters,
} from "../convergence-guards.js";
import type { KilndServer } from "../index.js";
import {
  resolveParallelAcceptAndReviewOutcome,
  type ParallelVerifyResolveHost,
} from "../parallel-verify-resolve.js";
import { buildGatePassedTokenCapOptions } from "../raw-token-salvage.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import { RunRuntimeTracker } from "../run-runtime-tracker.js";
import {
  createDemoConvergenceServer,
  initGitRepo,
  makeConvergenceCard,
  makeMockPiBackend,
  makeValidWorkerReceipt,
  postTaskDecide,
  waitUntil,
} from "./convergence-invariants-helpers.js";

function makeFullParallelCard(id: string): TaskCard {
  const wf = buildCustomWorkflow({
    preset: "full_delivery",
    includePlan: false,
    includeReview: true,
    includeAccept: true,
    deliverApproval: false,
    hostTwoPhase: false,
    hasDeliverCmd: false,
  });
  return makeConvergenceCard(id, {
    workflow: {
      ...wf,
      steps: wf.steps.map((s) =>
        s.kind === "loop"
          ? {
              ...s,
              parallel_verify: true,
              steps: s.steps.map((inner) =>
                inner.kind === "agent" && inner.stage === "review"
                  ? { ...inner, on_fail: "continue" as const }
                  : inner,
              ),
            }
          : s,
      ),
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 0,
      max_tokens: 5_000_000,
      max_raw_tokens: 5_000_000,
    },
  });
}

function makeVerifierReceipt(runId: string, verifiedRef: string, verdict: "pass" | "fail"): string {
  return [
    "---",
    `run_id: "${runId}"`,
    "contract_version: 1",
    `verified_ref: "${verifiedRef}"`,
    `verdict: ${verdict}`,
    "entry_mode: cli",
    `passed_scenarios: ${verdict === "pass" ? 1 : 0}`,
    `failed_scenarios: ${verdict === "fail" ? 1 : 0}`,
    "console_errors_count: 0",
    "evidence_files: []",
    "scenarios:",
    "  - name: Check",
    `    status: ${verdict}`,
    "    note: check",
    "---",
    "## 验收场景明细",
    verdict,
    "",
  ].join("\n");
}

function makeParallelFixture(params: { root: string; repoPath: string; baseSha: string }) {
  const store = new KilnStore({ kilnHome: path.join(params.root, "kiln-home") });
  store.writeSpace({
    schema_version: 1,
    id: "demo",
    name: "Demo",
    repo_path: params.repoPath,
    default_branch: "main",
    copy_untracked: [],
    clone_deps: [],
    freeze_patterns: [],
  });
  const card = makeFullParallelCard("t-pv-p1");
  store.createTask(card, "# Parallel P1");
  const acceptStepIndex = resolveWorkflowStepAt(card, null, "accept", "L2")!.stepIndex;
  const pair = resolveParallelVerifyPair(card, acceptStepIndex, "L2")!;
  const now = new Date().toISOString();
  const acceptMeta = RunMetaSchema.parse({
    schema_version: 1,
    run_id: "run-t-pv-p1-accept-r1-v1",
    task_id: card.id,
    stage: "accept",
    step_index: pair.acceptStepIndex,
    round: 1,
    role: "verifier",
    contract_version: 1,
    backend_id: "mock",
    agent: "agy",
    model: "gemini",
    session_ref: { backendId: "mock", sessionId: "sa" },
    cwd: params.repoPath,
    input_ref: params.baseSha,
    started_at: now,
  });
  const reviewMeta = RunMetaSchema.parse({
    schema_version: 1,
    run_id: "run-t-pv-p1-review-r1-v1",
    task_id: card.id,
    stage: "review",
    step_index: pair.reviewStepIndex,
    round: 1,
    role: "reviewer",
    contract_version: 1,
    backend_id: "mock",
    agent: "agy",
    model: "claude",
    session_ref: { backendId: "mock", sessionId: "sr" },
    cwd: params.repoPath,
    input_ref: params.baseSha,
    started_at: now,
  });
  store.persistRunBeforeDispatch(acceptMeta, "001-accept", "# HA\n");
  store.persistRunBeforeDispatch(reviewMeta, "002-review", "# HR\n");
  store.recordRunEvent(card.id, "002-review", {
    kind: "usage",
    at: now,
    turnId: "t-pv-1",
    agent: "agy",
    model: "claude",
    inputTokens: 5_200_000,
    cachedInputTokens: 5_000_000,
    outputTokens: 20_000,
  });
  const evidenceDir = store.paths.runEvidenceDir(card.id, "001-accept");
  fs.mkdirSync(evidenceDir, { recursive: true });
  return { store, card, pair, acceptMeta, reviewMeta, evidenceDir };
}

function makeResolveHost(params: {
  store: KilnStore;
  card: TaskCard;
  onAdvance?: (stage: StageId) => void;
  onWaiting?: (dec: PendingDecision) => void;
  onExitFailure?: () => void;
}): ParallelVerifyResolveHost {
  const { store, card } = params;
  return {
    store,
    runRuntime: new RunRuntimeTracker(),
    ensureAndCheckAcceptBaseline: async () => ({ mutated: false, baseline: null }),
    detectAdvisorWorkspaceMutation: async () => false,
    blockVerifierWorkspaceMutation: async () => false,
    tryMaterializeReadOnlyReceiptFromMessages: () => null,
    readReceiptAndCommitLease: async () => ({
      ok: true,
      rawReceipt: fs.readFileSync(store.paths.receiptMd(card.id, "001-accept"), "utf8"),
    }),
    syncCaffeinate: () => {},
    detectVerifierCommandExecutionError: async () => null,
    computeStageCounters: (taskId, c, stage, rid) =>
      computeTaskStageCounters({
        store,
        taskId,
        card: c,
        currentStage: stage,
        currentRunId: rid,
        windowRuns: [],
        segmentRuns: [],
        lifetimeRuns: [],
      }),
    computeConsecutiveSameVerifierFailureCount: () => 1,
    computeConsecutiveSameReviewerFailureCount: () => 1,
    isExplicitRosterRoleEnabled: () => false,
    isAdvisorConfigured: () => false,
    canInvokeAdvisorForTask: () => false,
    hasPriorReviewerAdviseInCycle: () => false,
    resolveImplementReworkStepIndex: (_t, _c, d) => d,
    advanceToNextStage: async (_t, st) => {
      params.onAdvance?.(st);
      return true;
    },
    transitionTaskToWaiting: (_t, dec) => {
      params.onWaiting?.(dec);
      return true;
    },
    applyStageFailure: async () => {},
    handleStageExitFailure: async () => {
      params.onExitFailure?.();
    },
    writeAdvisorRequest: () => {},
    scheduler: new KilnScheduler({ store, onDispatch: async () => {} }),
    rateLimitCooldownMs: 1000,
  };
}

describe("P1 regressions for raw token cap & parallel verify resolve", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];
  const stores: KilnStore[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop().catch(() => {});
    for (const st of stores.splice(0)) st.close();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function mkTemp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("P1-1a: gatePassedTokenCap discloses bump in labels and bumps max_raw_tokens on opt-retry-implement", async () => {
    const root = mkTemp("kiln-p1-1a-");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const v = 1;\n" });
    let workerCalls = 0;
    let server!: KilndServer;

    const backend = makeMockPiBackend({
      backendId: "mock-p1-1a",
      async *events(sessionRef) {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string; cwd: string };
        const runDir = fs
          .readdirSync(server.store.paths.runsDir(meta.taskId))
          .find((d) =>
            fs
              .readFileSync(
                path.join(server.store.paths.runsDir(meta.taskId), d, "RUN.yaml"),
                "utf8",
              )
              .includes(meta.runId),
          )!;
        const runMeta = readYamlOptional(
          server.store.paths.runYaml(meta.taskId, runDir),
          RunMetaSchema,
        )!;
        if (runMeta.role === "worker") {
          workerCalls += 1;
          fs.writeFileSync(
            path.join(meta.cwd, "src", "app.ts"),
            `export const v = ${workerCalls + 1};\n`,
            "utf8",
          );
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(server.store, meta.runId),
            makeValidWorkerReceipt({ runId: meta.runId, inputRef: baseSha }),
            "utf8",
          );
          if (workerCalls === 1) {
            yield {
              kind: "usage",
              at: new Date().toISOString(),
              turnId: `${meta.runId}-t1`,
              agent: "pi",
              model: "mock-model",
              inputTokens: 5_200_000,
              cachedInputTokens: 5_000_000,
              outputTokens: 5_000,
            };
          }
        } else if (runMeta.role === "reviewer") {
          fs.writeFileSync(
            server.store.paths.receiptMd(meta.taskId, runDir),
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\nreviewed_ref: "${baseSha}"\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\npass\n## 缺陷清单\n无\n## 测试真实性与复现核查\nok\n`,
            "utf8",
          );
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    });

    server = createDemoConvergenceServer({
      root,
      repoPath,
      backend,
      tokenSecret: "p1-1a-secret-0123456789",
    });
    servers.push(server);
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: false,
        roles: {
          worker: { backend_id: "mock-p1-1a", agent: "pi", model: "mock-model" },
          reviewer: { backend_id: "mock-p1-1a", agent: "pi", model: "mock-model" },
        },
      }),
    );

    const card = makeConvergenceCard("t-p1-1a", {
      workflow: buildCustomWorkflow({
        preset: "standard_dev",
        includePlan: false,
        includeReview: true,
        includeAccept: false,
        deliverApproval: false,
        hostTwoPhase: false,
        hasDeliverCmd: false,
      }),
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 0,
        max_tokens: 5_000_000,
        max_raw_tokens: 5_000_000,
      },
    });
    server.stateMachine.createTask(card, "# P1-1a retry implement bump");
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.pendingDecisions.get("t-p1-1a")?.reason === "max_raw_tokens_exceeded",
      "pauses after worker gate passes",
    );

    const pending = server.pendingDecisions.get("t-p1-1a")!;
    expect(pending.options.find((o) => o.id === "opt-send-review")?.label).toContain(
      "并追加原始 Token 上限 +",
    );
    expect(pending.options.find((o) => o.id === "opt-retry-implement")?.label).toContain(
      "并追加原始 Token 上限 +",
    );

    const res = await postTaskDecide(server, "t-p1-1a", {
      decision_id: pending.id,
      option_id: "opt-retry-implement",
    });
    expect(res.status).toBe(200);
    expect(server.store.readTaskCard("t-p1-1a").limits.max_raw_tokens).toBeGreaterThan(5_205_000);

    await waitUntil(
      () => server.store.getTaskIndex("t-p1-1a")?.status === "done",
      "retries implement without immediate pre-dispatch raw breaker block",
    );
    expect(workerCalls).toBe(2);
  });

  it("P1-1b: gatePassedTokenCap omits non-deliver resume options at 100M cap and allows 0-token deliver", () => {
    const root = mkTemp("kiln-p1-1b-");
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);
    const card = makeConvergenceCard("t-p1-1b", {
      limits: { max_tokens: 5_000_000, max_raw_tokens: MAX_AUTO_BUMPED_RAW_TOKENS },
    });
    store.createTask(card, "# Hard cap");

    expect(
      buildGatePassedTokenCapOptions({
        proceedTargetStage: "review",
        reason: "max_raw_tokens_exceeded",
        card,
        totalRawTokens: MAX_AUTO_BUMPED_RAW_TOKENS,
      }).map((o) => o.id),
    ).toEqual(["opt-cancel"]);

    expect(
      buildGatePassedTokenCapOptions({
        proceedTargetStage: "accept",
        reason: "max_raw_tokens_exceeded",
        card,
        totalRawTokens: MAX_AUTO_BUMPED_RAW_TOKENS,
      }).map((o) => o.id),
    ).toEqual(["opt-cancel"]);

    const deliverOpts = buildGatePassedTokenCapOptions({
      proceedTargetStage: "deliver",
      reason: "max_raw_tokens_exceeded",
      card,
      totalRawTokens: MAX_AUTO_BUMPED_RAW_TOKENS,
    });
    expect(deliverOpts.map((o) => o.id)).toEqual(["opt-proceed-next", "opt-cancel"]);
    expect(deliverOpts[0]?.label).toContain("0-Token 合并");

    const pending = PendingDecisionSchema.parse({
      id: "dec-100m",
      task_id: card.id,
      contract_version: 1,
      reason: "max_raw_tokens_exceeded",
      category: "gate_failure_escalation",
      question: "cap",
      options: deliverOpts,
      created_at: new Date().toISOString(),
    });
    applyConvergenceLimitOverrideOnResume({
      store,
      taskId: card.id,
      pending,
      selectedOption: deliverOpts[0]!,
    });
    expect(store.readTaskCard(card.id).limits.max_raw_tokens).toBe(MAX_AUTO_BUMPED_RAW_TOKENS);
  });

  it("P1-2a: parallel review on_fail=continue blocks deliver and routes max_raw_tokens_exceeded to implement", async () => {
    const root = mkTemp("kiln-p1-2a-");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const v = 1;\n" });
    const { store, card, pair, acceptMeta, reviewMeta, evidenceDir } = makeParallelFixture({
      root,
      repoPath,
      baseSha,
    });
    stores.push(store);

    fs.writeFileSync(
      store.paths.receiptMd(card.id, "001-accept"),
      makeVerifierReceipt(acceptMeta.run_id, baseSha, "pass"),
      "utf8",
    );
    fs.writeFileSync(
      store.paths.receiptMd(card.id, "002-review"),
      `---\nrun_id: "${reviewMeta.run_id}"\ncontract_version: 1\nreviewed_ref: "${baseSha}"\nverdict: changes_requested\np0: 1\np1: 0\np2: 0\n---\n## 结论\nP0\n## 缺陷清单\n1. [P0] blocker\n## 测试真实性与复现核查\nok\n`,
      "utf8",
    );

    const advancedStages: StageId[] = [];
    const waitingDecisions: PendingDecision[] = [];
    await resolveParallelAcceptAndReviewOutcome({
      host: makeResolveHost({
        store,
        card,
        onAdvance: (st) => advancedStages.push(st),
        onWaiting: (dec) => waitingDecisions.push(dec),
      }),
      plan: {
        taskId: card.id,
        card,
        stage: "accept",
        round: 1,
        contractVersion: 1,
        stepIndex: pair.acceptStepIndex,
        role: "verifier",
        effectivePriority: "P2",
        roleAssignment: null,
      },
      pair,
      guard: { runId: acceptMeta.run_id, contractVersion: 1 },
      acceptDirName: "001-accept",
      reviewDirName: "002-review",
      acceptRunMeta: acceptMeta,
      reviewRunMeta: reviewMeta,
      acceptMcp: false,
      reviewMcp: false,
      blackboxCwd: repoPath,
      evidenceDir,
      acceptExit: { kind: "exit", at: new Date().toISOString(), reason: "completed" },
      reviewExit: { kind: "exit", at: new Date().toISOString(), reason: "completed" },
    });

    expect(advancedStages).toEqual([]);
    expect(waitingDecisions).toHaveLength(1);
    expect(waitingDecisions[0]?.reason).toBe("max_raw_tokens_exceeded");
    expect(waitingDecisions[0]?.run_id).toBe(reviewMeta.run_id);
    expect(
      waitingDecisions[0]?.options.find((o) => o.id === "opt-raise-raw-tokens")?.target_stage,
    ).toBe("implement");
  });

  it("P1-2b: parallel acceptExit max_raw_tokens_exceeded salvages disk receipt and routes to implement", async () => {
    const root = mkTemp("kiln-p1-2b-");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const v = 1;\n" });
    const { store, card, pair, acceptMeta, reviewMeta, evidenceDir } = makeParallelFixture({
      root,
      repoPath,
      baseSha,
    });
    stores.push(store);

    fs.writeFileSync(
      store.paths.receiptMd(card.id, "001-accept"),
      makeVerifierReceipt(acceptMeta.run_id, baseSha, "fail"),
      "utf8",
    );

    const onExitFailure = vi.fn();
    const waitingDecisions: PendingDecision[] = [];
    await resolveParallelAcceptAndReviewOutcome({
      host: makeResolveHost({
        store,
        card,
        onExitFailure,
        onWaiting: (dec) => waitingDecisions.push(dec),
      }),
      plan: {
        taskId: card.id,
        card,
        stage: "accept",
        round: 1,
        contractVersion: 1,
        stepIndex: pair.acceptStepIndex,
        role: "verifier",
        effectivePriority: "P2",
        roleAssignment: null,
      },
      pair,
      guard: { runId: acceptMeta.run_id, contractVersion: 1 },
      acceptDirName: "001-accept",
      reviewDirName: "002-review",
      acceptRunMeta: acceptMeta,
      reviewRunMeta: reviewMeta,
      acceptMcp: false,
      reviewMcp: false,
      blackboxCwd: repoPath,
      evidenceDir,
      acceptExit: {
        kind: "exit",
        at: new Date().toISOString(),
        reason: "failed",
        detail: "max_raw_tokens_exceeded: hit cap after writing receipt",
      },
      reviewExit: { kind: "exit", at: new Date().toISOString(), reason: "completed" },
    });

    expect(onExitFailure).not.toHaveBeenCalled();
    const report = readYamlOptional(
      store.paths.runAcceptReportYaml(card.id, "001-accept"),
      AcceptVerificationReportSchema,
    );
    expect(report?.verdict).toBe("fail");
    expect(waitingDecisions).toHaveLength(1);
    expect(waitingDecisions[0]?.reason).toBe("max_raw_tokens_exceeded");
    expect(
      waitingDecisions[0]?.options.find((o) => o.id === "opt-raise-raw-tokens")?.target_stage,
    ).toBe("implement");
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcceptVerificationReportSchema,
  DEFAULT_MAX_RAW_TOKENS,
  RunMetaSchema,
  buildCustomWorkflow,
  type RunEvent,
  type RunMeta,
  type TaskCard,
} from "@kiln/protocol";
import { readYamlOptional } from "../../store/index.js";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";
import {
  DEFAULT_RAW_TOKEN_BUMP_FLOOR,
  MAX_AUTO_BUMPED_RAW_TOKENS,
  MAX_RAW_TOKEN_BUMP_STEP,
  MIN_RAW_TOKEN_BUMP,
  applyConvergenceLimitOverrideOnResume,
  buildConvergenceLimitPendingDecision,
  computeRawTokenBump,
} from "../convergence-guards.js";
import type { KilndServer } from "../index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import {
  createDemoConvergenceServer,
  initGitRepo,
  makeConvergenceCard,
  makeMockPiBackend,
  makeValidWorkerReceipt,
  postTaskDecide,
  waitUntil,
} from "./convergence-invariants-helpers.js";

function findRunDirById(server: KilndServer, taskId: string, runId: string): string {
  const dirs = fs.readdirSync(server.store.paths.runsDir(taskId));
  const match = dirs.find((d) =>
    fs
      .readFileSync(path.join(server.store.paths.runsDir(taskId), d, "RUN.yaml"), "utf8")
      .includes(runId),
  );
  if (!match) throw new Error(`RUN.yaml missing for ${runId}`);
  return match;
}

function makeVerifierReceipt(runId: string, verifiedRef: string, verdict: "pass" | "fail"): string {
  const passed = verdict === "pass" ? 1 : 0;
  const failed = verdict === "fail" ? 1 : 0;
  return [
    "---",
    `run_id: "${runId}"`,
    "contract_version: 1",
    `verified_ref: "${verifiedRef}"`,
    `verdict: ${verdict}`,
    "entry_mode: cli",
    `passed_scenarios: ${passed}`,
    `failed_scenarios: ${failed}`,
    "console_errors_count: 0",
    "evidence_files: []",
    "scenarios:",
    "  - name: E2E check",
    `    status: ${verdict}`,
    `    note: ${verdict === "pass" ? "ok" : "failed scenario"}`,
    "---",
    "## 验收场景明细",
    verdict,
    "",
  ].join("\n");
}

function makeReviewerReceipt(runId: string, reviewedRef: string): string {
  return [
    "---",
    `run_id: "${runId}"`,
    "contract_version: 1",
    `reviewed_ref: "${reviewedRef}"`,
    "verdict: pass",
    "p0: 0",
    "p1: 0",
    "p2: 0",
    "---",
    "## 结论",
    "pass",
    "## 缺陷清单",
    "无",
    "## 测试真实性与复现核查",
    "通过",
    "",
  ].join("\n");
}

describe("Raw token breaker receipt salvage & dynamic bump", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.stop().catch(() => {});
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function setupHarness(
    prefix: string,
    handler: (ctx: {
      server: KilndServer;
      baseSha: string;
      runMeta: RunMeta;
      runDir: string;
      cwd: string;
    }) => AsyncGenerator<RunEvent, void, unknown>,
  ): { server: KilndServer; baseSha: string; repoPath: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(root);
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const v = 1;\n" });
    let server!: KilndServer;
    const backend = makeMockPiBackend({
      backendId: `${prefix}-be`,
      async *events(sessionRef) {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string; cwd: string };
        const runDir = findRunDirById(server, meta.taskId, meta.runId);
        const runMeta = readYamlOptional(
          server.store.paths.runYaml(meta.taskId, runDir),
          RunMetaSchema,
        )!;
        yield* handler({ server, baseSha, runMeta, runDir, cwd: meta.cwd });
      },
    });
    server = createDemoConvergenceServer({
      root,
      repoPath,
      backend,
      tokenSecret: `${prefix}-secret-0123456789`,
    });
    servers.push(server);
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: false,
        roles: {
          worker: { backend_id: backend.backendId, agent: "pi", model: "mock-model" },
          verifier: { backend_id: backend.backendId, agent: "pi", model: "mock-model" },
          reviewer: { backend_id: backend.backendId, agent: "pi", model: "mock-model" },
        },
      }),
    );
    return { server, baseSha, repoPath };
  }

  function makeFullOrAcceptCard(
    id: string,
    opts: { includeAccept: boolean; includeReview: boolean },
  ): TaskCard {
    return makeConvergenceCard(id, {
      workflow: buildCustomWorkflow({
        preset: opts.includeAccept ? "full_delivery" : "standard_dev",
        includePlan: false,
        includeReview: opts.includeReview,
        includeAccept: opts.includeAccept,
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
  }

  it("case 1 (t-106): salvages passed accept receipt on raw breaker, pauses before review, and never re-runs accept", async () => {
    let acceptCalls = 0;
    let reviewCalls = 0;
    const { server } = setupHarness(
      "kiln-salvage-1-",
      async function* ({ server: srv, baseSha, runMeta, runDir, cwd }) {
        if (runMeta.role === "worker") {
          fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const v = 2;\n", "utf8");
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(srv.store, runMeta.run_id),
            makeValidWorkerReceipt({ runId: runMeta.run_id, inputRef: baseSha }),
            "utf8",
          );
        } else if (runMeta.role === "verifier") {
          acceptCalls += 1;
          fs.writeFileSync(
            srv.store.paths.receiptMd(runMeta.task_id, runDir),
            makeVerifierReceipt(runMeta.run_id, baseSha, "pass"),
            "utf8",
          );
          yield {
            kind: "usage",
            at: new Date().toISOString(),
            turnId: `${runMeta.run_id}-t1`,
            agent: "pi",
            model: "mock-model",
            inputTokens: 5_800_000,
            cachedInputTokens: 5_300_000,
            outputTokens: 30_000,
          };
        } else if (runMeta.role === "reviewer") {
          reviewCalls += 1;
          fs.writeFileSync(
            srv.store.paths.receiptMd(runMeta.task_id, runDir),
            makeReviewerReceipt(runMeta.run_id, baseSha),
            "utf8",
          );
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    );

    server.stateMachine.createTask(
      makeFullOrAcceptCard("t-salvage-pass", { includeAccept: true, includeReview: true }),
      "# Salvage accept pass",
    );
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.pendingDecisions.get("t-salvage-pass")?.reason === "max_raw_tokens_exceeded",
      "pauses before dispatching review",
    );
    expect(acceptCalls).toBe(1);
    expect(reviewCalls).toBe(0);

    const acceptDir = fs
      .readdirSync(server.store.paths.runsDir("t-salvage-pass"))
      .find((d) => d.endsWith("-accept"))!;
    const report = readYamlOptional(
      server.store.paths.runAcceptReportYaml("t-salvage-pass", acceptDir),
      AcceptVerificationReportSchema,
    );
    expect(report?.verdict).toBe("pass");
    expect(report?.gate_ok).toBe(true);
    expect(
      fs.readFileSync(
        path.join(server.store.paths.taskDir("t-salvage-pass"), "board.ndjson"),
        "utf8",
      ),
    ).toContain('"kind":"accept","status":"ok"');

    const pending = server.pendingDecisions.get("t-salvage-pass")!;
    const raiseOpt = pending.options.find((o) => o.id === "opt-raise-raw-tokens")!;
    expect(raiseOpt.target_stage).toBe("review");

    const res = await postTaskDecide(server, "t-salvage-pass", {
      decision_id: pending.id,
      option_id: "opt-raise-raw-tokens",
    });
    expect(res.status).toBe(200);
    await waitUntil(
      () => server.store.getTaskIndex("t-salvage-pass")?.status === "done",
      "finishes review without re-running accept",
    );
    expect(acceptCalls).toBe(1);
    expect(reviewCalls).toBe(1);
  });

  it("case 2: blocks salvaged accept receipt if verifier mutated the worktree", async () => {
    let reviewCalls = 0;
    let workerCwd = "";
    const { server } = setupHarness(
      "kiln-salvage-2-",
      async function* ({ server: srv, baseSha, runMeta, runDir, cwd }) {
        if (runMeta.role === "worker") {
          workerCwd = cwd;
          fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const v = 2;\n", "utf8");
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(srv.store, runMeta.run_id),
            makeValidWorkerReceipt({ runId: runMeta.run_id, inputRef: baseSha }),
            "utf8",
          );
        } else if (runMeta.role === "verifier") {
          fs.writeFileSync(
            path.join(workerCwd, "src", "app.ts"),
            "export const v = 999;\n",
            "utf8",
          );
          fs.writeFileSync(
            srv.store.paths.receiptMd(runMeta.task_id, runDir),
            makeVerifierReceipt(runMeta.run_id, baseSha, "pass"),
            "utf8",
          );
          yield {
            kind: "usage",
            at: new Date().toISOString(),
            turnId: `${runMeta.run_id}-t1`,
            agent: "pi",
            model: "mock-model",
            inputTokens: 6_000_000,
            cachedInputTokens: 5_900_000,
            outputTokens: 1_000,
          };
        } else if (runMeta.role === "reviewer") {
          reviewCalls += 1;
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    );

    server.stateMachine.createTask(
      makeFullOrAcceptCard("t-salvage-mutated", { includeAccept: true, includeReview: true }),
      "# Salvage mutation guard",
    );
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () =>
        server.pendingDecisions.get("t-salvage-mutated")?.reason === "read_only_workspace_mutation",
      "blocked by mutation guard",
    );
    const acceptDir = fs
      .readdirSync(server.store.paths.runsDir("t-salvage-mutated"))
      .find((d) => d.endsWith("-accept"))!;
    const blockedReport = readYamlOptional(
      server.store.paths.runAcceptReportYaml("t-salvage-mutated", acceptDir),
      AcceptVerificationReportSchema,
    );
    expect(blockedReport?.verdict).toBe("blocked");
    expect(blockedReport?.rejection_reasons).toContain("verifier_workspace_mutation");
    expect(reviewCalls).toBe(0);
  });

  it("case 3: salvages passed review receipt and completes 0-token deliver without extra prompt", async () => {
    let reviewCalls = 0;
    const { server } = setupHarness(
      "kiln-salvage-3-",
      async function* ({ server: srv, baseSha, runMeta, runDir, cwd }) {
        if (runMeta.role === "worker") {
          fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const v = 2;\n", "utf8");
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(srv.store, runMeta.run_id),
            makeValidWorkerReceipt({ runId: runMeta.run_id, inputRef: baseSha }),
            "utf8",
          );
        } else if (runMeta.role === "reviewer") {
          reviewCalls += 1;
          fs.writeFileSync(
            srv.store.paths.receiptMd(runMeta.task_id, runDir),
            makeReviewerReceipt(runMeta.run_id, baseSha),
            "utf8",
          );
          yield {
            kind: "usage",
            at: new Date().toISOString(),
            turnId: `${runMeta.run_id}-t1`,
            agent: "pi",
            model: "mock-model",
            inputTokens: 6_000_000,
            cachedInputTokens: 5_900_000,
            outputTokens: 10_000,
          };
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    );

    server.stateMachine.createTask(
      makeFullOrAcceptCard("t-salvage-review", { includeAccept: false, includeReview: true }),
      "# Salvage review to deliver",
    );
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.store.getTaskIndex("t-salvage-review")?.status === "done",
      "salvaged review proceeds straight through 0-token deliver",
    );
    expect(reviewCalls).toBe(1);
    expect(server.pendingDecisions.get("t-salvage-review")).toBeNull();
  });

  it("case 4: salvages failed accept receipt, preserves ACCEPT_REPORT.yaml, and points raise option to implement", async () => {
    const { server } = setupHarness(
      "kiln-salvage-4-",
      async function* ({ server: srv, baseSha, runMeta, runDir, cwd }) {
        if (runMeta.role === "worker") {
          fs.writeFileSync(path.join(cwd, "src", "app.ts"), "export const v = 2;\n", "utf8");
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(srv.store, runMeta.run_id),
            makeValidWorkerReceipt({ runId: runMeta.run_id, inputRef: baseSha }),
            "utf8",
          );
        } else if (runMeta.role === "verifier") {
          fs.writeFileSync(
            srv.store.paths.receiptMd(runMeta.task_id, runDir),
            makeVerifierReceipt(runMeta.run_id, baseSha, "fail"),
            "utf8",
          );
          yield {
            kind: "usage",
            at: new Date().toISOString(),
            turnId: `${runMeta.run_id}-t1`,
            agent: "pi",
            model: "mock-model",
            inputTokens: 5_500_000,
            cachedInputTokens: 5_400_000,
            outputTokens: 5_000,
          };
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    );

    server.stateMachine.createTask(
      makeFullOrAcceptCard("t-salvage-fail", { includeAccept: true, includeReview: false }),
      "# Salvage accept fail routes to implement",
    );
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.pendingDecisions.get("t-salvage-fail")?.reason === "max_raw_tokens_exceeded",
      "accept fail + raw breaker pauses for token bump",
    );

    const acceptDir = fs
      .readdirSync(server.store.paths.runsDir("t-salvage-fail"))
      .find((d) => d.endsWith("-accept"))!;
    const report = readYamlOptional(
      server.store.paths.runAcceptReportYaml("t-salvage-fail", acceptDir),
      AcceptVerificationReportSchema,
    );
    expect(report?.verdict).toBe("fail");

    const raiseOpt = server.pendingDecisions
      .get("t-salvage-fail")!
      .options.find((o) => o.id === "opt-raise-raw-tokens")!;
    expect(raiseOpt.target_stage).toBe("implement");
  });

  it("case 5: computes dynamic raw token bumps and matches UI label increment with persisted card limit", () => {
    expect(DEFAULT_MAX_RAW_TOKENS).toBe(50_000_000);
    expect(computeRawTokenBump({ currentLimit: 500_000 })).toBe(MIN_RAW_TOKEN_BUMP);
    expect(computeRawTokenBump({ currentLimit: 25_000_000 })).toBe(DEFAULT_RAW_TOKEN_BUMP_FLOOR);
    expect(computeRawTokenBump({ currentLimit: 50_000_000 })).toBe(17_500_000);
    expect(computeRawTokenBump({ currentLimit: 25_000_000, lastRunRawTokens: 5_830_000 })).toBe(
      11_660_000,
    );
    expect(computeRawTokenBump({ currentLimit: 50_000_000, lastRunRawTokens: 15_000_000 })).toBe(
      MAX_RAW_TOKEN_BUMP_STEP,
    );

    const { server, baseSha, repoPath } = setupHarness("kiln-bump-5-", async function* () {
      yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
    });
    const card = makeConvergenceCard("t-bump-parity", {
      limits: { max_tokens: 5_000_000, max_raw_tokens: 25_000_000 },
    });
    server.store.createTask(card, "# Bump parity");
    const runMeta: RunMeta = RunMetaSchema.parse({
      schema_version: 1,
      run_id: "run-t-bump-parity-accept-r1-v1",
      task_id: card.id,
      stage: "accept",
      round: 1,
      role: "verifier",
      contract_version: 1,
      backend_id: "kiln-bump-5--be",
      agent: "pi",
      model: "mock-model",
      session_ref: { backendId: "kiln-bump-5--be", sessionId: "s" },
      cwd: repoPath,
      input_ref: baseSha,
      started_at: new Date().toISOString(),
    });
    server.store.persistRunBeforeDispatch(runMeta, "001-accept", "# H\n");
    server.store.recordRunEvent(card.id, "001-accept", {
      kind: "usage",
      at: new Date().toISOString(),
      turnId: "turn-1",
      agent: "pi",
      model: "mock-model",
      inputTokens: 27_000_000,
      cachedInputTokens: 25_000_000,
      outputTokens: 375_730,
    });

    const pending = buildConvergenceLimitPendingDecision({
      taskId: card.id,
      card,
      stage: "review",
      reason: "max_raw_tokens_exceeded",
      runId: runMeta.run_id,
      totalRawTokens: 27_375_730,
      lastRunRawTokens: 27_375_730,
    });
    const raiseOpt = pending.options.find((o) => o.id === "opt-raise-raw-tokens")!;
    expect(raiseOpt.label).toContain("+20,000,000");

    applyConvergenceLimitOverrideOnResume({
      store: server.store,
      taskId: card.id,
      pending,
      selectedOption: raiseOpt,
    });
    const updatedCard = server.store.readTaskCard(card.id);
    expect(updatedCard.limits.max_raw_tokens).toBe(27_375_730 + 20_000_000);
    expect(updatedCard.limits.max_raw_tokens).toBeLessThanOrEqual(MAX_AUTO_BUMPED_RAW_TOKENS);
  });
});

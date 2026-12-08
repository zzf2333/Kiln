import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GateReportSchema,
  PendingDecisionSchema,
  RunMetaSchema,
  parseAndValidateReceipt,
  type GateReport,
  type RunMeta,
  type TaskCard,
} from "@kiln/protocol";
import { runVerificationGate } from "../../gate/index.js";
import type { StageCounters } from "../../state/index.js";
import { KilnStore, readYamlOptional } from "../../store/index.js";
import { buildGateFailureDeltaSummary } from "../accept-guidance.js";
import type { KilndServer } from "../index.js";
import { buildHandoffPayload } from "../orchestrator-handoff.js";
import { resolveWorkerDropboxReceiptPath, syncWorkerDropboxReceipt } from "../receipt-dropbox.js";
import {
  createDemoConvergenceServer,
  initGitRepo,
  makeConvergenceCard,
  makeInvalidWorkerReceipt,
  makeMockPiBackend,
  makeQuickLoopWorkflow,
  makeValidWorkerReceipt,
  postTaskDecide,
  runConvergenceInvariantBfs,
  waitUntil,
} from "./convergence-invariants-helpers.js";

describe("Convergence state-machine invariants (INV-1 through INV-4)", () => {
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

  it("INV-1: syncWorkerDropboxReceipt repairs invalid canonical RECEIPT.md while preserving valid canonical and blocking symlinks", () => {
    const root = mkTemp("kiln-inv1-dropbox-");
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);
    const card = makeConvergenceCard("t-inv1-unit");
    store.createTask(card, "# Spec");

    const runId = "run-inv1-1";
    const runDir = "001-implement";
    const dropboxPath = resolveWorkerDropboxReceiptPath(store, runId);
    const canonicalPath = store.paths.receiptMd(card.id, runDir);
    fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });

    const invalidReceipt = makeInvalidWorkerReceipt(runId, 1);
    fs.writeFileSync(dropboxPath, invalidReceipt, "utf8");
    expect(syncWorkerDropboxReceipt(store, card.id, runDir, runId)).toBe(true);
    expect(fs.existsSync(dropboxPath)).toBe(false);
    expect(parseAndValidateReceipt("worker", fs.readFileSync(canonicalPath, "utf8")).ok).toBe(
      false,
    );

    // Symlink at dropbox while canonical is invalid must be rejected without clobbering canonical
    const decoyPath = path.join(root, "decoy.md");
    fs.writeFileSync(decoyPath, makeValidWorkerReceipt({ runId, summary: "symlink-injected" }));
    fs.symlinkSync(decoyPath, dropboxPath);
    expect(syncWorkerDropboxReceipt(store, card.id, runDir, runId)).toBe(true);
    expect(fs.existsSync(dropboxPath)).toBe(false);
    expect(fs.readFileSync(canonicalPath, "utf8")).toBe(invalidReceipt);

    // Valid repaired dropbox receipt MUST overwrite stale invalid canonical
    fs.writeFileSync(
      dropboxPath,
      makeValidWorkerReceipt({ runId, summary: "repaired-turn-2" }),
      "utf8",
    );
    expect(syncWorkerDropboxReceipt(store, card.id, runDir, runId)).toBe(true);
    expect(fs.existsSync(dropboxPath)).toBe(false);
    const afterRepair = fs.readFileSync(canonicalPath, "utf8");
    expect(parseAndValidateReceipt("worker", afterRepair).ok).toBe(true);
    expect(afterRepair).toContain("repaired-turn-2");

    // Once canonical is valid, stray dropbox MUST NOT overwrite it
    fs.writeFileSync(
      dropboxPath,
      makeValidWorkerReceipt({ runId, summary: "stray-overwrite" }),
      "utf8",
    );
    expect(syncWorkerDropboxReceipt(store, card.id, runDir, runId)).toBe(true);
    expect(fs.existsSync(dropboxPath)).toBe(false);
    expect(fs.readFileSync(canonicalPath, "utf8")).toContain("repaired-turn-2");
    expect(fs.readFileSync(canonicalPath, "utf8")).not.toContain("stray-overwrite");
  });

  it("INV-1 E2E: in-run receipt nudge repairs invalid non-MCP dropbox receipt within the same run", async () => {
    const root = mkTemp("kiln-inv1-e2e-");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const v = 1;\n" });

    let server!: KilndServer;
    const sendPrompts: string[] = [];
    let sessionTurn = 0;

    const backend = makeMockPiBackend({
      backendId: "mock-inv1",
      warmSessionReuse: true,
      onStart: () => {
        sessionTurn = 0;
      },
      onSend: (_ref, prompt) => sendPrompts.push(prompt),
      async *events(sessionRef) {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string; cwd: string };
        sessionTurn += 1;
        const dropbox = resolveWorkerDropboxReceiptPath(server.store, meta.runId);
        if (sessionTurn === 1) {
          fs.writeFileSync(path.join(meta.cwd, "src", "app.ts"), "export const v = 2;\n", "utf8");
          fs.writeFileSync(dropbox, makeInvalidWorkerReceipt(meta.runId, 1), "utf8");
        } else {
          fs.writeFileSync(
            dropbox,
            makeValidWorkerReceipt({
              runId: meta.runId,
              inputRef: baseSha,
              summary: "fixed-nudge",
            }),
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
      tokenSecret: "inv1-e2e-secret-0123456789abcdef",
      v2Roster: true,
    });
    servers.push(server);

    const card = makeConvergenceCard("t-inv1-e2e", {
      workflow: makeQuickLoopWorkflow(2),
      limits: { retries_per_stage: 0, review_rounds: 0 },
    });
    server.stateMachine.createTask(card, "# Spec");
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.store.getTaskIndex("t-inv1-e2e")?.status === "done",
      "t-inv1-e2e finishes on round 1 after in-run dropbox repair",
    );
    expect(sendPrompts.length).toBe(1);
    expect(
      fs
        .readdirSync(server.store.paths.runsDir("t-inv1-e2e"))
        .filter((d) => d.includes("implement")),
    ).toHaveLength(1);
  });

  it("INV-2: runVerificationGate persists schema_errors in GATE.yaml and formats actionable delta into next HANDOFF.md", async () => {
    const root = mkTemp("kiln-inv2-gate-");
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);
    const worktreePath = path.join(root, "wt");
    const baseSha = initGitRepo(worktreePath, { "src/app.ts": "export const a = 1;\n" });

    const card = makeConvergenceCard("t-inv2-diag");
    store.createTask(card, "# Spec");
    const runMeta: RunMeta = RunMetaSchema.parse({
      schema_version: 1,
      run_id: "run-inv2-1",
      task_id: card.id,
      stage: "implement",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "mock",
      agent: "pi",
      model: "mock-model",
      session_ref: { backendId: "mock", sessionId: "s-inv2" },
      cwd: worktreePath,
      input_ref: baseSha,
      started_at: new Date().toISOString(),
    });
    store.persistRunBeforeDispatch(runMeta, "001-implement", "# H1\n");
    fs.writeFileSync(
      store.paths.receiptMd(card.id, "001-implement"),
      makeInvalidWorkerReceipt(runMeta.run_id, 1),
      "utf8",
    );

    const gateRes = await runVerificationGate(store, {
      taskId: card.id,
      runDirName: "001-implement",
      worktreePath,
      inputRef: baseSha,
    });
    expect(gateRes.passed).toBe(false);
    expect(gateRes.report.schema_ok).toBe(false);

    const persistedGate = readYamlOptional(
      store.paths.gateYaml(card.id, "001-implement"),
      GateReportSchema,
    ) as (GateReport & { schema_errors?: string[] }) | null;
    expect(persistedGate?.schema_errors?.some((e) => e.includes("output_ref"))).toBe(true);
    expect(persistedGate?.schema_errors?.some((e) => e.includes("改动说明"))).toBe(true);

    const delta = buildGateFailureDeltaSummary({
      store,
      taskId: card.id,
      runDirName: "001-implement",
      runMeta,
      gate: persistedGate!,
    });
    expect(delta).toContain("output_ref");
    expect(delta).toContain("改动说明");
    expect(delta).toMatch(/代码|工作区/);
    expect(delta).not.toContain("/runs/");

    const handoff = buildHandoffPayload({
      store,
      card,
      runId: "run-inv2-2",
      runDirName: "002-implement",
      stage: "implement",
      round: 2,
      role: "worker",
      cwd: worktreePath,
      mcpEnabled: false,
      receiptPathOverride: resolveWorkerDropboxReceiptPath(store, "run-inv2-2"),
      previousFailureSummary: delta,
    });
    expect(handoff.fullMarkdown).toContain("## 上轮门禁失败摘要");
    expect(handoff.fullMarkdown).toContain("output_ref");
    expect(handoff.fullMarkdown).not.toContain(`/tasks/${card.id}/runs/`);

    // Missing RECEIPT.md ENOENT path persists schema_errors without leaking /runs/
    store.persistRunBeforeDispatch(
      RunMetaSchema.parse({ ...runMeta, run_id: "run-inv2-missing", round: 2 }),
      "002-implement",
      "# H2\n",
    );
    const missingRes = await runVerificationGate(store, {
      taskId: card.id,
      runDirName: "002-implement",
      worktreePath,
      inputRef: baseSha,
    });
    expect(missingRes.passed).toBe(false);
    const missingPersisted = readYamlOptional(
      store.paths.gateYaml(card.id, "002-implement"),
      GateReportSchema,
    ) as (GateReport & { schema_errors?: string[] }) | null;
    expect(missingPersisted?.schema_errors?.[0]).toContain("Missing RECEIPT.md");
    expect(missingPersisted?.schema_errors?.[0]).not.toContain("/runs/");
  });

  it("INV-3: in-run streaming guard aborts 98%-cache-hit raw token burns and turn loops mid-stream without retrying", async () => {
    const root = mkTemp("kiln-inv3-stream-");
    const repoPath = path.join(root, "repo");
    initGitRepo(repoPath, { "src/app.ts": "export const x = 1;\n" });

    const cancelledSessions: string[] = [];
    const yieldedTurns = new Map<string, number>();

    const backend = makeMockPiBackend({
      backendId: "mock-inv3",
      onCancel: (ref) => cancelledSessions.push(ref.sessionId),
      async *events(sessionRef) {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string };
        for (let t = 1; t <= 30; t++) {
          yieldedTurns.set(meta.taskId, t);
          yield {
            kind: "usage",
            at: new Date().toISOString(),
            turnId: `${meta.runId}-turn-${t}`,
            agent: "pi",
            model: "mock-model",
            inputTokens: 100_000,
            cachedInputTokens: 98_000,
            outputTokens: 500,
          };
          await new Promise((r) => setTimeout(r, 5));
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    });

    const server = createDemoConvergenceServer({
      root,
      repoPath,
      backend,
      tokenSecret: "inv3-stream-secret-0123456789abcdef",
    });
    servers.push(server);

    const rawCard = makeConvergenceCard("t-inv3-raw", {
      limits: { max_tokens: 5_000_000, max_raw_tokens: 500_000, max_turns_per_run: 50 },
    });
    const turnsCard = makeConvergenceCard("t-inv3-turns", {
      limits: { max_tokens: 5_000_000, max_raw_tokens: 50_000_000, max_turns_per_run: 3 },
    });

    server.stateMachine.createTask(rawCard, "# Raw token breaker");
    server.stateMachine.createTask(turnsCard, "# Turn breaker");
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () =>
        server.store.getTaskIndex("t-inv3-raw")?.status === "waiting" &&
        server.store.getTaskIndex("t-inv3-turns")?.status === "waiting",
      "both streaming breaker tasks waiting",
    );

    expect(server.pendingDecisions.get("t-inv3-raw")?.reason).toBe("max_raw_tokens_exceeded");
    expect(yieldedTurns.get("t-inv3-raw")).toBe(5);
    expect(fs.readdirSync(server.store.paths.runsDir("t-inv3-raw"))).toHaveLength(1);

    expect(server.pendingDecisions.get("t-inv3-turns")?.reason).toBe("run_turns_exceeded");
    expect(yieldedTurns.get("t-inv3-turns")).toBe(4);
    expect(fs.readdirSync(server.store.paths.runsDir("t-inv3-turns"))).toHaveLength(1);
    expect(cancelledSessions.length).toBeGreaterThanOrEqual(2);

    const rawCounters = (
      server.orchestrator as unknown as {
        computeStageCounters: (
          taskId: string,
          card: TaskCard,
          stage: "implement",
          runId: string,
        ) => { counters: StageCounters };
      }
    ).computeStageCounters("t-inv3-raw", rawCard, "implement", "run-probe");
    expect(rawCounters.counters.totalTokens).toBe(12_500);
    expect(
      (rawCounters.counters as StageCounters & { totalRawTokens?: number }).totalRawTokens,
    ).toBe(502_500);
  });

  it("INV-4: lifetime implement round ceiling survives resume resets, requires explicit override, and bumps max_tokens additively", async () => {
    const root = mkTemp("kiln-inv4-lifetime-");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const n = 0;\n" });

    let server!: KilndServer;
    let implCalls = 0;

    const backend = makeMockPiBackend({
      backendId: "mock-inv4",
      async *events(sessionRef) {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string; cwd: string };
        implCalls += 1;
        const dropbox = resolveWorkerDropboxReceiptPath(server.store, meta.runId);
        if (implCalls >= 3) {
          fs.writeFileSync(path.join(meta.cwd, "src", "app.ts"), "export const n = 3;\n", "utf8");
        }
        fs.writeFileSync(
          dropbox,
          makeValidWorkerReceipt({
            runId: meta.runId,
            inputRef: baseSha,
            summary: `r-${implCalls}`,
          }),
          "utf8",
        );
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
    });

    server = createDemoConvergenceServer({
      root,
      repoPath,
      backend,
      tokenSecret: "inv4-lifetime-secret-0123456789abcdef",
    });
    servers.push(server);

    const card = makeConvergenceCard("t-inv4-rounds", {
      acceptCmd: `node -e 'const fs=require("fs"); process.exit(fs.readFileSync("src/app.ts","utf8").includes("n = 3") ? 0 : 1)'`,
      workflow: makeQuickLoopWorkflow(3),
      limits: { retries_per_stage: 0, review_rounds: 0, max_total_implement_rounds: 2 },
    });
    server.stateMachine.createTask(card, "# Lifetime ceiling test");
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.store.getTaskIndex("t-inv4-rounds")?.status === "waiting",
      "r1 waiting",
    );
    const dec1 = server.pendingDecisions.get("t-inv4-rounds")!;
    expect(implCalls).toBe(1);

    const retryOpt1 = dec1.options.find((o) => o.action === "resume")!;
    expect(
      (
        await postTaskDecide(server, "t-inv4-rounds", {
          decision_id: dec1.id,
          option_id: retryOpt1.id,
        })
      ).status,
    ).toBe(200);

    await waitUntil(
      () =>
        implCalls === 2 &&
        server.store.getTaskIndex("t-inv4-rounds")?.status === "waiting" &&
        server.pendingDecisions.get("t-inv4-rounds")?.id !== dec1.id,
      "r2 hits lifetime ceiling",
    );
    const dec2 = server.pendingDecisions.get("t-inv4-rounds")!;
    expect(dec2.reason).toBe("max_total_implement_rounds_exceeded");
    expect(dec2.options.find((o) => o.id === "opt-extend-implement-rounds")).toBeTruthy();

    // Generic resume event (which resets listCurrentWindowRuns!) without explicit limit extension must be blocked pre-dispatch (implCalls stays 2)
    server.stateMachine.applyDecision({
      taskId: "t-inv4-rounds",
      decision: dec2,
      optionId: "opt-extend-implement-rounds",
      rationale: "generic resume without extending lifetime ceiling",
    });
    server.pendingDecisions.remove("t-inv4-rounds");
    await server.orchestrator.wake();

    await waitUntil(
      () =>
        server.store.getTaskIndex("t-inv4-rounds")?.status === "waiting" &&
        server.pendingDecisions.get("t-inv4-rounds")?.reason ===
          "max_total_implement_rounds_exceeded" &&
        server.pendingDecisions.get("t-inv4-rounds")?.id !== dec2.id,
      "pre-dispatch blocks generic resume",
    );
    expect(implCalls).toBe(2);

    // Explicit opt-extend-implement-rounds raises limit by +2 and lets round 3 succeed
    const decBlocked = server.pendingDecisions.get("t-inv4-rounds")!;
    expect(
      (
        await postTaskDecide(server, "t-inv4-rounds", {
          decision_id: decBlocked.id,
          option_id: "opt-extend-implement-rounds",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        server.store.readTaskCard("t-inv4-rounds").limits as TaskCard["limits"] & {
          max_total_implement_rounds?: number;
        }
      ).max_total_implement_rounds,
    ).toBe(4);

    await waitUntil(() => server.store.getTaskIndex("t-inv4-rounds")?.status === "done", "r3 done");
    expect(implCalls).toBe(3);

    // /decide max_tokens auto-bump is bounded additive (not exponential 2x)
    const tokenCard = makeConvergenceCard("t-inv4-token-bump", {
      limits: { max_tokens: 4_000_000 },
    });
    server.stateMachine.createTask(tokenCard, "# Additive bump test");
    const tokenDec = PendingDecisionSchema.parse({
      id: "dec-tok-bump",
      task_id: tokenCard.id,
      contract_version: 1,
      reason: "max_tokens_exceeded",
      category: "budget",
      question: "max_tokens_exceeded",
      options: [{ id: "opt-resume", label: "resume", action: "resume", recommended: true }],
      created_at: new Date().toISOString(),
    });
    server.pendingDecisions.set(tokenDec);
    server.stateMachine.requestDecision(tokenCard.id, tokenDec, new Date().toISOString());
    server.store.recordChatUsage(
      { runId: "run-bump-1", taskId: tokenCard.id, stage: "implement" },
      {
        kind: "usage",
        at: new Date().toISOString(),
        turnId: "turn-bump-1",
        agent: "pi",
        model: "mock-model",
        inputTokens: 4_000_100,
        cachedInputTokens: 0,
        outputTokens: 0,
      },
    );
    expect(
      (
        await postTaskDecide(server, tokenCard.id, {
          decision_id: tokenDec.id,
          option_id: "opt-resume",
        })
      ).status,
    ).toBe(200);
    const bumpedMaxTokens = server.store.readTaskCard(tokenCard.id).limits.max_tokens;
    expect(bumpedMaxTokens).toBeGreaterThanOrEqual(4_250_100);
    expect(bumpedMaxTokens).toBeLessThan(8_000_000);
  });

  it("Deterministic BFS state-machine check proves INV-1..INV-4 hold over reachable states and fail under mutations", () => {
    const root = mkTemp("kiln-bfs-invariants-");
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);

    const clean = runConvergenceInvariantBfs(store, {});
    expect(clean.visitedStates).toBeGreaterThan(20);
    expect(clean.violations).toEqual([]);

    expect(
      runConvergenceInvariantBfs(store, { mutateInv1IgnoreDropbox: true }).violations.length,
    ).toBeGreaterThan(0);
    expect(
      runConvergenceInvariantBfs(store, { mutateInv2DropSchemaErrors: true }).violations.length,
    ).toBeGreaterThan(0);
    expect(
      runConvergenceInvariantBfs(store, { mutateInv3ExcludeCacheInStream: true }).violations.length,
    ).toBeGreaterThan(0);
    expect(
      runConvergenceInvariantBfs(store, { mutateInv4ResetLifetimeOnResume: true }).violations
        .length,
    ).toBeGreaterThan(0);
  });
});

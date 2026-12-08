import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GateReportSchema,
  PendingDecisionSchema,
  RunMetaSchema,
  buildCustomWorkflow,
  type GateReport,
  type RunMeta,
  type TaskCard,
} from "@kiln/protocol";
import { runVerificationGate } from "../../gate/index.js";
import { KilnStore, readYamlOptional } from "../../store/index.js";
import { buildGateFailureDeltaSummary } from "../accept-guidance.js";
import {
  MAX_AUTO_BUMPED_RAW_TOKENS,
  MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP,
  applyConvergenceLimitOverrideOnResume,
  buildConvergenceLimitPendingDecision,
} from "../convergence-guards.js";
import type { KilndServer } from "../index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";
import {
  createDemoConvergenceServer,
  initGitRepo,
  makeConvergenceCard,
  makeMockPiBackend,
  makeValidWorkerReceipt,
  postTaskDecide,
  waitUntil,
} from "./convergence-invariants-helpers.js";

describe("Convergence invariants edge cases (P1/P2 regressions)", () => {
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

  it("P1: gatePassed=true + max_raw_tokens_exceeded formats accurate question and bumps max_raw_tokens on opt-send-review/opt-proceed-next", async () => {
    const root = mkTemp("kiln-p1-gatepass-raw-");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath, { "src/app.ts": "export const v = 1;\n" });

    let server!: KilndServer;
    let reviewerRan = false;

    const backend = makeMockPiBackend({
      backendId: "mock-p1-raw",
      async *events(sessionRef) {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string; cwd: string };
        const runDirs = fs.readdirSync(server.store.paths.runsDir(meta.taskId));
        const runDir = runDirs.find((d) =>
          fs
            .readFileSync(path.join(server.store.paths.runsDir(meta.taskId), d, "RUN.yaml"), "utf8")
            .includes(meta.runId),
        )!;
        const runMeta = readYamlOptional(
          server.store.paths.runYaml(meta.taskId, runDir),
          RunMetaSchema,
        )!;

        if (runMeta.role === "worker") {
          fs.writeFileSync(path.join(meta.cwd, "src", "app.ts"), "export const v = 2;\n", "utf8");
          const dropbox = resolveWorkerDropboxReceiptPath(server.store, meta.runId);
          fs.writeFileSync(
            dropbox,
            makeValidWorkerReceipt({ runId: meta.runId, inputRef: baseSha, summary: "done" }),
            "utf8",
          );
          // Complete run cleanly, then record raw usage right at max_raw_tokens before gate eval
          server.store.recordChatUsage(
            { runId: "chat-pre-raw", taskId: meta.taskId, stage: "implement" },
            {
              kind: "usage",
              at: new Date().toISOString(),
              turnId: "turn-raw-hit",
              agent: "pi",
              model: "mock-model",
              inputTokens: 500_000,
              cachedInputTokens: 495_000,
              outputTokens: 1_000,
            },
          );
        } else if (runMeta.role === "reviewer") {
          reviewerRan = true;
          fs.writeFileSync(
            server.store.paths.receiptMd(meta.taskId, runDir),
            [
              "---",
              `run_id: "${meta.runId}"`,
              "contract_version: 1",
              `reviewed_ref: "${baseSha}"`,
              "verdict: pass",
              "p0: 0",
              "p1: 0",
              "p2: 0",
              "---",
              "## 结论",
              "LGTM",
              "## 缺陷清单",
              "无",
              "## 测试真实性与复现核查",
              "已核实",
              "",
            ].join("\n"),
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
      tokenSecret: "p1-gatepass-raw-secret-0123456789",
    });
    servers.push(server);
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: false,
        roles: {
          worker: { backend_id: "mock-p1-raw", agent: "pi", model: "mock-model" },
          reviewer: { backend_id: "mock-p1-raw", agent: "pi", model: "mock-model" },
        },
      }),
    );

    const card = makeConvergenceCard("t-p1-gatepass-raw", {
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
        max_raw_tokens: 500_000,
      },
    });
    server.stateMachine.createTask(card, "# Gate passed + raw cap");
    await server.start();
    await server.orchestrator.wake();

    await waitUntil(
      () => server.pendingDecisions.get("t-p1-gatepass-raw")?.reason === "max_raw_tokens_exceeded",
      "pauses after passing gate on max_raw_tokens_exceeded",
    );

    const pending = server.pendingDecisions.get("t-p1-gatepass-raw")!;
    expect(pending.question).toContain("max_raw_tokens_exceeded");
    expect(pending.question).not.toContain("max_tokens_exceeded");
    expect(pending.options[0]?.id).toBe("opt-send-review");

    // Clicking opt-send-review MUST bump max_raw_tokens so reviewer isn't trapped back in waiting
    const res = await postTaskDecide(server, "t-p1-gatepass-raw", {
      decision_id: pending.id,
      option_id: "opt-send-review",
    });
    expect(res.status).toBe(200);
    const updatedRawCap = (
      server.store.readTaskCard("t-p1-gatepass-raw").limits as TaskCard["limits"] & {
        max_raw_tokens?: number;
      }
    ).max_raw_tokens;
    expect(updatedRawCap).toBeGreaterThan(501_000);

    await waitUntil(
      () => server.store.getTaskIndex("t-p1-gatepass-raw")?.status === "done",
      "proceeds through review to done without bouncing back to waiting",
    );
    expect(reviewerRan).toBe(true);

    // Also verify opt-proceed-next bumps max_raw_tokens even if legacy question text mentioned max_tokens_exceeded
    const nextCard = makeConvergenceCard("t-p1-proceed-next", {
      limits: { max_tokens: 5_000_000, max_raw_tokens: 500_000 },
    });
    server.store.createTask(nextCard, "# proceed-next");
    server.store.recordChatUsage(
      { runId: "r-next", taskId: nextCard.id, stage: "implement" },
      {
        kind: "usage",
        at: new Date().toISOString(),
        turnId: "t-next",
        agent: "pi",
        model: "mock-model",
        inputTokens: 500_000,
        cachedInputTokens: 495_000,
        outputTokens: 500,
      },
    );
    applyConvergenceLimitOverrideOnResume({
      store: server.store,
      taskId: nextCard.id,
      pending: PendingDecisionSchema.parse({
        id: "dec-next-raw",
        task_id: nextCard.id,
        contract_version: 1,
        reason: "max_raw_tokens_exceeded",
        category: "gate_failure_escalation",
        question: "legacy text mentioning max_tokens_exceeded should never hijack raw reason",
        options: [
          {
            id: "opt-proceed-next",
            label: "进入交付",
            action: "resume",
            target_stage: "deliver",
            recommended: true,
          },
        ],
        created_at: new Date().toISOString(),
      }),
      selectedOption: {
        id: "opt-proceed-next",
        label: "进入交付",
        action: "resume",
        target_stage: "deliver",
        recommended: true,
      },
    });
    expect(server.store.readTaskCard(nextCard.id).limits.max_raw_tokens).toBeGreaterThan(500_500);
  });

  it("P2: hard-cap decisions omit no-op extend/raise options at 30 implement rounds and 100M raw tokens", () => {
    const cardAtRoundCap = makeConvergenceCard("t-p2-cap-rounds", {
      limits: { max_total_implement_rounds: MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP },
    });
    const roundCapDec = buildConvergenceLimitPendingDecision({
      taskId: cardAtRoundCap.id,
      card: cardAtRoundCap,
      stage: "implement",
      reason: "max_total_implement_rounds_exceeded",
      lifetimeImplementRounds: MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP,
    });
    expect(roundCapDec.options.some((o) => o.id === "opt-extend-implement-rounds")).toBe(false);
    expect(roundCapDec.options.map((o) => o.id)).toEqual(["opt-cancel"]);

    const cardAtRawCap = makeConvergenceCard("t-p2-cap-raw", {
      limits: { max_raw_tokens: MAX_AUTO_BUMPED_RAW_TOKENS },
    });
    const rawCapDec = buildConvergenceLimitPendingDecision({
      taskId: cardAtRawCap.id,
      card: cardAtRawCap,
      stage: "implement",
      reason: "max_raw_tokens_exceeded",
      totalRawTokens: MAX_AUTO_BUMPED_RAW_TOKENS,
    });
    expect(rawCapDec.options.some((o) => o.id === "opt-raise-raw-tokens")).toBe(false);
    expect(rawCapDec.options.map((o) => o.id)).toEqual(["opt-cancel"]);
  });

  it("P2: schema_errors sanitization strips /tasks/.../runs/ even when kilnHome contains spaces", async () => {
    const root = mkTemp("kiln-p2-spaces-");
    const spacedHome = path.join(root, "My Kiln Home With Spaces");
    const store = new KilnStore({ kilnHome: spacedHome });
    stores.push(store);
    const worktreePath = path.join(root, "wt");
    const baseSha = initGitRepo(worktreePath, { "src/app.ts": "export const a = 1;\n" });

    const card = makeConvergenceCard("t-p2-space-path");
    store.createTask(card, "# Space path test");
    const runMeta: RunMeta = RunMetaSchema.parse({
      schema_version: 1,
      run_id: "run-p2-space",
      task_id: card.id,
      stage: "implement",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "mock",
      agent: "pi",
      model: "mock-model",
      session_ref: { backendId: "mock", sessionId: "s" },
      cwd: worktreePath,
      input_ref: baseSha,
      started_at: new Date().toISOString(),
    });
    store.persistRunBeforeDispatch(runMeta, "001-implement", "# H\n");

    const missingRes = await runVerificationGate(store, {
      taskId: card.id,
      runDirName: "001-implement",
      worktreePath,
      inputRef: baseSha,
    });
    expect(missingRes.passed).toBe(false);
    const persisted = readYamlOptional(
      store.paths.gateYaml(card.id, "001-implement"),
      GateReportSchema,
    ) as (GateReport & { schema_errors?: string[] }) | null;
    expect(persisted?.schema_errors?.[0]).toBe("Missing RECEIPT.md");

    // Also test legacy GATE.yaml containing a spaced /tasks/.../runs/ path directly in buildGateFailureDeltaSummary
    const delta = buildGateFailureDeltaSummary({
      store,
      taskId: card.id,
      runDirName: "001-implement",
      runMeta,
      gate: {
        ...persisted!,
        schema_errors: [
          `Missing RECEIPT.md at ${spacedHome}/tasks/${card.id}/runs/001-implement/RECEIPT.md`,
        ],
      },
    });
    expect(delta).toContain("Missing RECEIPT.md");
    expect(delta).not.toContain("/runs/");
    expect(delta).not.toContain("My Kiln Home");
  });
});

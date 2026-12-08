import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunMetaSchema, buildWorkflowPreset } from "@kiln/protocol";
import { BackendRegistry } from "../../backend/index.js";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { readYamlOptional, writeFileAtomic } from "../../store/index.js";
import { KilndServer } from "../index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import { readTaskBoardEntries } from "../task-board.js";
import {
  NOOP_DELIVER_STEP,
  findRunDir,
  initGitRepo,
  initSpaceAndConfigs,
  makeLimits,
  makeRoster,
  makeSeqParallelMockBackend,
  makeWarmMultiBackend,
  mkCard,
  mkTempRoot,
  verifierReceipt,
  waitUntil,
  workerReceipt,
} from "./efficiency-phase123-helpers.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) await servers.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Phase 1-3 efficiency integration: hot rework, cold reset, #seq board, probe hint & UI gating", () => {
  it("wires warm_receipt_repair, 18-min cross-stage warm_rework (<8KB + #seq + --fast hint), and >=75% cold reset", async () => {
    const root = mkTempRoot("kiln-eff-p1-", tempDirs);
    const { repoPath, baseCommit } = initGitRepo(root);
    const acceptCmd =
      "node -e \"const s=require('fs').readFileSync('src/app.ts','utf8'); process.exit(s.includes('v = 1') || s.includes('v = 2') ? 0 : 1)\"";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const backend = makeWarmMultiBackend(false);
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);

    const server = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "eff-phase123-secret-0123456789abcd",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        const wt = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        const dirName = findRunDir(server, ctx.taskId, ctx.runId);
        if (req.action === "w_bad_schema") {
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 1;\n");
          writeFileAtomic(
            resolveWorkerDropboxReceiptPath(server.store, ctx.runId),
            `---\nrun_id: "${ctx.runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: ${baseCommit}\noutput_ref: HEAD\nchanged_paths:\n  - src/app.ts\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 验证命令与真实输出\nok\n`,
          );
        } else if (req.action === "w_repair_receipt") {
          writeFileAtomic(
            resolveWorkerDropboxReceiptPath(server.store, ctx.runId),
            workerReceipt(ctx.runId, baseCommit, ["src/app.ts"]),
          );
        } else if (req.action === "accept_fail_with_probe") {
          clockOffsetMs += 18 * 60_000;
          const evDir = server.store.paths.runEvidenceDir(ctx.taskId, dirName);
          writeFileAtomic(
            path.join(evDir, "repro-v2.mjs"),
            "import fs from 'node:fs'; if (!fs.readFileSync('src/app.ts','utf8').includes('v = 2')) { console.error('FAIL at src/app.ts:1 expected v = 2'); process.exit(1); }\n",
          );
          writeFileAtomic(
            server.store.paths.receiptMd(ctx.taskId, dirName),
            verifierReceipt(ctx.runId, "fail", {
              probeFiles: ["evidence/repro-v2.mjs"],
              note: "Mismatch at src/app.ts:1",
            }),
          );
        } else if (req.action === "w_rework_v2") {
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 2;\n");
          writeFileAtomic(
            resolveWorkerDropboxReceiptPath(server.store, ctx.runId),
            workerReceipt(ctx.runId, baseCommit, ["src/app.ts"]),
          );
        } else if (req.action === "accept_pass") {
          writeFileAtomic(
            server.store.paths.receiptMd(ctx.taskId, dirName),
            verifierReceipt(ctx.runId, "pass"),
          );
        } else if (req.action === "cold_w1") {
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 1;\n");
          writeFileAtomic(
            resolveWorkerDropboxReceiptPath(server.store, ctx.runId),
            workerReceipt(ctx.runId, baseCommit, ["src/app.ts"]),
          );
        } else if (req.action === "cold_accept_fail") {
          writeFileAtomic(
            server.store.paths.receiptMd(ctx.taskId, dirName),
            verifierReceipt(ctx.runId, "fail", { note: "still v = 1" }),
          );
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    server.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    server.store.writeConfig("limits", makeLimits());
    server.store.writeConfig("roster", makeRoster());

    backend.enqueueScript(
      [
        { kind: "context_window", usedTokens: 64_000, contextWindowTokens: 100_000, percent: 64 },
        { kind: "approval", action: "w_bad_schema", detail: "r1" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-hot-rework", role: "worker", turnNumber: 1 },
    );
    backend.enqueueScript(
      [
        { kind: "context_window", usedTokens: 65_000, contextWindowTokens: 100_000, percent: 65 },
        { kind: "approval", action: "w_repair_receipt", detail: "r2" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-hot-rework", role: "worker", turnNumber: 2 },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "accept_fail_with_probe", detail: "acc1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-hot-rework" &&
        ctx.runSpec.role === "verifier" &&
        !ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "w_rework_v2", detail: "r3" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-hot-rework", role: "worker", turnNumber: 3 },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "accept_pass", detail: "acc2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-hot-rework" &&
        ctx.runSpec.role === "verifier" &&
        ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );

    const loopWf = {
      schema_version: 1 as const,
      preset: "custom" as const,
      steps: [
        {
          kind: "loop" as const,
          max_rounds: 5,
          stuck_threshold: 2,
          steps: [
            {
              kind: "agent" as const,
              stage: "implement" as const,
              role: "worker" as const,
              fresh_context: false,
            },
            { kind: "gate" as const, stage: "verify" as const, check: "full" as const },
            {
              kind: "agent" as const,
              stage: "accept" as const,
              role: "verifier" as const,
              fresh_context: true,
            },
          ],
        },
        NOOP_DELIVER_STEP,
      ],
    };
    const now = new Date(realNow()).toISOString();
    server.stateMachine.createTask(
      mkCard({
        id: "t-hot-rework",
        workflow: loopWf,
        goal: "Update src/app.ts to v = 2",
        end: "src/app.ts exports v = 2",
        acceptCmd,
        acceptFilesHash: snap.hash,
        scope: ["src/app.ts"],
        now,
      }),
      "# Hot Rework Brief",
    );
    await server.start();
    await waitUntil(
      () => server.store.getTaskIndex("t-hot-rework")?.status === "done",
      "hot rework done",
    );

    const workerSpecsA = backend
      .getRecordedSpecs()
      .filter((s) => s.taskId === "t-hot-rework" && s.role === "worker");
    expect(workerSpecsA).toHaveLength(1);
    const sendsA = backend.getRecordedSends();
    expect(sendsA).toHaveLength(2);
    expect(sendsA[0]!.message).toContain("warm_receipt_repair");
    expect(sendsA[0]!.message).toContain("改动说明");
    expect(Buffer.byteLength(sendsA[0]!.message, "utf8")).toBeLessThan(4_096);
    expect(sendsA[1]!.message).toContain("warm_rework");
    expect(sendsA[1]!.message).toContain("#1");
    expect(sendsA[1]!.message).toContain("src/app.ts:1");
    expect(sendsA[1]!.message).toContain("kiln probe-check --fast t-hot-rework");
    expect(Buffer.byteLength(sendsA[1]!.message, "utf8")).toBeLessThan(8_192);

    const boardEntries = readTaskBoardEntries(server.store.paths.taskDir("t-hot-rework"));
    expect(boardEntries.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["implement", "gate", "accept"]),
    );
    expect(boardEntries.map((e) => e.seq)).toEqual(boardEntries.map((_, i) => i + 1));

    // Task B: contextPercent = 76% forces cold reset even on cross-stage rework
    backend.enqueueScript(
      [
        { kind: "context_window", usedTokens: 76_000, contextWindowTokens: 100_000, percent: 76 },
        { kind: "approval", action: "cold_w1", detail: "c1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-cold-75" &&
        ctx.runSpec.role === "worker" &&
        !ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "cold_accept_fail", detail: "ca1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-cold-75" &&
        ctx.runSpec.role === "verifier" &&
        !ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "w_rework_v2", detail: "c2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-cold-75" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "accept_pass", detail: "ca2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-cold-75" &&
        ctx.runSpec.role === "verifier" &&
        ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    server.stateMachine.createTask(
      mkCard({
        id: "t-cold-75",
        workflow: loopWf,
        goal: "Cold reset on 76% context",
        end: "src/app.ts exports v = 2",
        acceptCmd,
        acceptFilesHash: snap.hash,
        scope: ["src/app.ts"],
        now,
      }),
      "# Cold 75 Brief",
    );
    await server.orchestrator.wake();
    await waitUntil(
      () => server.store.getTaskIndex("t-cold-75")?.status === "done",
      "cold 75 done",
    );

    const workerSpecsB = backend
      .getRecordedSpecs()
      .filter((s) => s.taskId === "t-cold-75" && s.role === "worker");
    expect(workerSpecsB).toHaveLength(2);
    expect(workerSpecsB[1]!.resumeSession).toBeUndefined();
    const coldMeta1 = readYamlOptional(
      server.store.paths.runYaml("t-cold-75", "001-implement"),
      RunMetaSchema,
    );
    const coldMeta2 = readYamlOptional(
      server.store.paths.runYaml("t-cold-75", "003-implement"),
      RunMetaSchema,
    );
    expect(coldMeta2?.session_reused).toBeUndefined();
    expect(coldMeta2?.session_ref.sessionId).not.toBe(coldMeta1?.session_ref.sessionId);
  }, 30_000);

  it("gates UI/visual full_delivery cards to sequential accept-before-review without breaking backend parallel_verify", async () => {
    const root = mkTempRoot("kiln-eff-p2-", tempDirs);
    const { repoPath } = initGitRepo(root);
    fs.mkdirSync(path.join(repoPath, "apps/web/src/views"), { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, "apps/web/src/views/ChartView.tsx"),
      "export const Chart = () => null;\n",
    );
    execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
    execFileSync("git", ["-C", repoPath, "commit", "-m", "add ui view"], { stdio: "pipe" });
    const latestCommit = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    let server!: KilndServer;
    const { backend, state } = makeSeqParallelMockBackend({
      getServer: () => server,
      baseCommit: latestCommit,
      uiTaskId: "t-ui-seq",
    });
    const registry = new BackendRegistry();
    registry.register(backend);
    server = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "eff-p2-seq-secret-0123456789abcdef",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
    });
    servers.push(server);
    server.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    server.store.writeConfig("limits", makeLimits());
    server.store.writeConfig("roster", makeRoster("mock-seq"));

    const fullDeliveryNoApproval = {
      ...buildWorkflowPreset("full_delivery"),
      steps: buildWorkflowPreset("full_delivery").steps.filter((s) => s.kind !== "approval"),
    };
    server.stateMachine.createTask(
      mkCard({
        id: "t-ui-seq",
        title: "Refine ChartView layout",
        workflow: fullDeliveryNoApproval,
        goal: "Polish ChartView rendering",
        end: "Chart renders cleanly",
        acceptCmd: 'node -e "process.exit(0)"',
        scope: ["apps/web/src/views/ChartView.tsx"],
        requireReview: true,
      }),
      "# UI Task",
    );
    server.stateMachine.createTask(
      mkCard({
        id: "t-be-par",
        title: "Kernel math refactor",
        workflow: fullDeliveryNoApproval,
        goal: "Update src/app.ts backend logic",
        end: "src/app.ts updated",
        acceptCmd: 'node -e "process.exit(0)"',
        scope: ["src/app.ts"],
        requireReview: true,
      }),
      "# Backend Task",
    );
    await server.start();

    await waitUntil(
      () =>
        server.store.getTaskIndex("t-ui-seq")?.status === "done" &&
        server.store.getTaskIndex("t-be-par")?.status === "done",
      "ui seq and backend parallel done",
    );

    expect(state.uiVerifierRuns).toBe(2);
    expect(state.uiReviewerRuns).toBe(1);
    expect(state.uiObservedOverlap).toBe(false);
    expect(state.beObservedOverlap).toBe(true);
    const parBoard = readTaskBoardEntries(server.store.paths.taskDir("t-be-par"));
    expect(parBoard.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["plan", "accept", "review"]),
    );
  }, 30_000);

  it("preserves human /decide(resume) rationale in warm_rework delta after worker need_decision", async () => {
    const root = mkTempRoot("kiln-eff-decide-", tempDirs);
    const { repoPath, baseCommit } = initGitRepo(root);
    const acceptCmd =
      "node -e \"process.exit(require('fs').readFileSync('src/app.ts','utf8').includes('poolSize = 10') ? 0 : 1)\"";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const backend = makeWarmMultiBackend(false);

    const server = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "eff-decide-warm-secret-0123456789a",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        const wt = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        if (req.action === "ask_human") {
          writeFileAtomic(
            resolveWorkerDropboxReceiptPath(server.store, ctx.runId),
            `---\nrun_id: "${ctx.runId}"\ncontract_version: 1\noutcome: need_decision\ncategory: scope_clarification\nquestion: "Postgres 连接池大小应设多少？"\ninput_ref: ${baseCommit}\noutput_ref: HEAD\nchanged_paths: []\naccept_result: skipped\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\n待确认连接池参数\n\n## 验证命令与真实输出\nskipped\n\n## 未完成或待决问题\n请确认 Postgres 连接池大小\n`,
          );
        } else if (req.action === "apply_decision") {
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const poolSize = 10;\n");
          writeFileAtomic(
            resolveWorkerDropboxReceiptPath(server.store, ctx.runId),
            workerReceipt(ctx.runId, baseCommit, ["src/app.ts"]),
          );
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    initSpaceAndConfigs(server, repoPath);

    backend.enqueueScript(
      [
        { kind: "context_window", usedTokens: 25_000, contextWindowTokens: 100_000, percent: 25 },
        { kind: "approval", action: "ask_human", detail: "r1" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-warm-decide", role: "worker", turnNumber: 1 },
    );
    backend.enqueueScript(
      [
        { kind: "approval", action: "apply_decision", detail: "r2" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-warm-decide", role: "worker", turnNumber: 2 },
    );

    server.stateMachine.createTask(
      mkCard({
        id: "t-warm-decide",
        track: "L1",
        workflow: buildWorkflowPreset("quick"),
        goal: "Configure Postgres connection pool",
        end: "src/app.ts exports poolSize = 10",
        acceptCmd,
        acceptFilesHash: snap.hash,
        scope: ["src/app.ts"],
      }),
      "# Warm Decide Brief",
    );
    await server.start();
    await waitUntil(
      () => server.store.getTaskIndex("t-warm-decide")?.status === "waiting",
      "t-warm-decide waiting",
    );

    const pending = server.pendingDecisions.get("t-warm-decide")!;
    const resumeOpt = pending.options.find((o) => o.action === "resume")!;
    const humanRationale = "使用 Postgres 连接池 10，保持单连接超时 5s";
    const res = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-warm-decide/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending.id,
          option_id: resumeOpt.id,
          rationale: humanRationale,
          apply_ledger_rule: false,
        }),
      }),
    );
    expect(res.status).toBe(200);

    await waitUntil(
      () => server.store.getTaskIndex("t-warm-decide")?.status === "done",
      "t-warm-decide done",
    );

    const run1Meta = readYamlOptional(
      server.store.paths.runYaml("t-warm-decide", "001-implement"),
      RunMetaSchema,
    );
    const run2Meta = readYamlOptional(
      server.store.paths.runYaml("t-warm-decide", "002-implement"),
      RunMetaSchema,
    );
    expect(run2Meta?.session_reused).toBe(true);
    expect(run2Meta?.session_resume_mode).toBe("warm_memory");
    expect(run2Meta?.session_ref.sessionId).toBe(run1Meta?.session_ref.sessionId);

    const sends = backend.getRecordedSends();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.message).toContain(humanRationale);
  }, 30_000);
});

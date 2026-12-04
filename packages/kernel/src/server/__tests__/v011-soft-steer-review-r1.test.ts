import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RosterConfigSchema,
  SpaceConfigSchema,
  buildCustomWorkflow,
  serializeFrontmatterMarkdown,
  type StateEvent,
  type TaskCard,
} from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { KilndServer } from "../daemon.js";
import { extractUnconsumedPostDispatchSteers } from "../orchestrator-steer-notes.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix = "kiln-v011-r1-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root: string): { repoPath: string; baseCommit: string } {
  const repoPath = path.join(root, "repo");
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@kiln.local"], {
    cwd: repoPath,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Kiln Test"], { cwd: repoPath, stdio: "ignore" });
  fs.writeFileSync(path.join(repoPath, "src", "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "src/app.ts"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoPath, stdio: "ignore" });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { repoPath, baseCommit };
}

function makeReusableBackend(): FakeBackend {
  return new FakeBackend({
    backendId: "fake",
    interruptTurnBehavior: "reusable",
    agents: [
      {
        id: "codex",
        label: "Codex",
        capabilities: {
          interactiveChat: true,
          readOnlySandbox: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
          warmSessionReuse: true,
          contextWindowTelemetry: true,
        },
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
      },
    ],
    models: { codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: ["medium"] }] },
  });
}

function makeWorkerRoster() {
  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: false,
    roster: {
      main_dev: {
        group: "core",
        enabled: true,
        name: "Worker",
        stage: "implement",
        perm: "workspace_write",
        traits: "impl",
        mode: "agent",
        primary: { backend_id: "fake", provider: "codex", model: "gpt-5.4" },
      },
      tester: {
        group: "kernel",
        enabled: true,
        name: "Tester",
        stage: "verify",
        perm: "kernel_gate",
        traits: "verify",
        mode: "kernel",
      },
      deliverer: {
        group: "kernel",
        enabled: true,
        name: "Deliver",
        stage: "deliver",
        perm: "kernel_gate",
        traits: "deliver",
        mode: "kernel",
      },
    },
  });
}

function makeWorkerReceipt(runId: string, baseCommit: string): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: runId,
      contract_version: 1,
      outcome: "completed",
      input_ref: baseCommit,
      output_ref: "HEAD",
      changed_paths: ["src/app.ts"],
      accept_result: "pass",
      is_bugfix: false,
      complexity_escalate: false,
    },
    "## 改动说明\n完成改动。\n\n## 验证命令与真实输出\nnode -e exit 0 -> 0\n\n## 未完成或待决问题\n无",
  );
}

function makeCard(id: string, acceptHash: string): TaskCard {
  const now = new Date().toISOString();
  return {
    schema_version: 1,
    id,
    title: id,
    space: "demo",
    priority: "P1",
    track: "L1",
    workspace_mode: "git_worktree",
    autonomy: "cruise",
    parent: null,
    depends_on: [],
    contract_version: 1,
    workflow: buildCustomWorkflow({
      includePlan: false,
      includeReview: false,
      includeAccept: false,
      hasDeliverCmd: false,
      hostTwoPhase: false,
      deliverApproval: false,
    }),
    contract: {
      goal: "Verify R1 review regressions",
      end: "Done",
      accept_cmd: 'node -e "process.exit(0)"',
      accept_files_hash: acceptHash,
      scope: ["src/**"],
      deliver: { mode: "manual", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
    created_at: now,
    updated_at: now,
  };
}

async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function submitReceiptForActiveRun(
  srv: KilndServer,
  fake: FakeBackend,
  taskId: string,
  runId: string,
  baseCommit: string,
): Promise<void> {
  const wt = path.join(srv.store.paths.workspaceDir(taskId), "worktree");
  fs.writeFileSync(path.join(wt, "src", "app.ts"), `export const v = "${runId}";\n`);
  const spec = fake
    .getRecordedSpecs()
    .filter((s) => s.taskId === taskId)
    .at(-1);
  const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
  const rpcRes = await srv.invokeMcpRpc({
    method: "POST",
    url: "/rpc/mcp/wb_submit_receipt",
    headers: { Authorization: `Bearer ${token}` },
    rawBody: JSON.stringify({ markdown: makeWorkerReceipt(runId, baseCommit) }),
  });
  expect(rpcRes.status).toBe(200);
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers
      .pop()!
      .stop()
      .catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("v0.0.11 Round 1 review regressions", () => {
  it("never swallows a concurrent Shift+Enter steer arriving while in-place send() is awaiting", async () => {
    const root = makeTempDir("kiln-r1-conc-");
    const repo = initGitRepo(root);
    const fake = makeReusableBackend();

    let srv!: KilndServer;
    const origSend = fake.send.bind(fake);
    let interceptedSend = false;
    (fake as unknown as { send: typeof fake.send }).send = async (ref, message) => {
      if (!interceptedSend && message.includes("live interrupt")) {
        interceptedSend = true;
        await srv.orchestrator.steerTask("t-r1-conc", {
          message: "concurrent mid-send note",
          interrupt: false,
        });
      }
      return await origSend(ref, message);
    };

    srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-r1-conc-secret-0123456789abcd",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_receipt") {
          await submitReceiptForActiveRun(srv, fake, ctx.taskId, ctx.runId, repo.baseCommit);
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeWorkerRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repo.repoPath,
        default_branch: "main",
      }),
    );

    const snap = computeFrozenSnapshot(repo.repoPath, [], 'node -e "process.exit(0)"');
    srv.stateMachine.createTask(makeCard("t-r1-conc", snap.hash), "# Brief");

    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_receipt", detail: "turn 2" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 2 },
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_receipt", detail: "rework 002" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 3 },
    );

    await srv.start();
    await waitUntil(
      () =>
        fs.existsSync(srv.store.paths.runEventsNdjson("t-r1-conc", "001-implement")) &&
        fs
          .readFileSync(srv.store.paths.runEventsNdjson("t-r1-conc", "001-implement"), "utf8")
          .includes("thinking"),
      "t-r1-conc running",
    );

    const preQueued = await srv.orchestrator.steerTask("t-r1-conc", {
      message: "pre-queued note",
      interrupt: false,
    });
    const liveRes = await srv.orchestrator.steerTask("t-r1-conc", {
      message: "live interrupt",
      interrupt: true,
    });
    expect(liveRes.mode).toBe("interrupt_in_place");

    await waitUntil(() => srv.store.getTaskIndex("t-r1-conc")?.status === "done", "t-r1-conc done");

    const sends = fake.getRecordedSends();
    expect(sends[0]?.message).toContain("pre-queued note");
    expect(sends[0]?.message).toContain("live interrupt");
    expect(sends[0]?.message).not.toContain("concurrent mid-send note");

    const liveEvent = srv.store
      .readStateEvents("t-r1-conc")
      .find((ev) => ev.type === "steered" && ev.message === "live interrupt") as
      | (Extract<StateEvent, { type: "steered" }> & { absorbed_steer_ids?: string[] })
      | undefined;
    expect(liveEvent?.absorbed_steer_ids).toEqual([preQueued.steer.id]);
    expect(fs.readdirSync(srv.store.paths.runsDir("t-r1-conc")).sort()).toEqual([
      "001-implement",
      "002-implement",
    ]);
  });

  it("falls back cleanly when Turn 1 already completed its stage lease via wb_submit_receipt", async () => {
    const root = makeTempDir("kiln-r1-lease-");
    const repo = initGitRepo(root);
    const fake = makeReusableBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-r1-lease-secret-0123456789abc",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_receipt") {
          await submitReceiptForActiveRun(srv, fake, ctx.taskId, ctx.runId, repo.baseCommit);
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeWorkerRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repo.repoPath,
        default_branch: "main",
      }),
    );

    const snap = computeFrozenSnapshot(repo.repoPath, [], 'node -e "process.exit(0)"');
    srv.stateMachine.createTask(makeCard("t-r1-lease", snap.hash), "# Brief");

    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_receipt", detail: "rework 002" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 1 },
    );

    await srv.start();
    await waitUntil(
      () =>
        fs.existsSync(srv.store.paths.runEventsNdjson("t-r1-lease", "001-implement")) &&
        fs
          .readFileSync(srv.store.paths.runEventsNdjson("t-r1-lease", "001-implement"), "utf8")
          .includes("thinking"),
      "t-r1-lease running",
    );

    const activeRunId = srv.store.getStageLease("t-r1-lease")?.run_id;
    expect(activeRunId).toBeTruthy();
    await submitReceiptForActiveRun(srv, fake, "t-r1-lease", activeRunId!, repo.baseCommit);
    expect(srv.store.getStageLease("t-r1-lease")?.state).toBe("completed");

    const steerRes = await srv.orchestrator.steerTask("t-r1-lease", {
      message: "steer after receipt",
      interrupt: true,
    });
    expect(steerRes.mode).not.toBe("interrupt_in_place");

    await waitUntil(
      () => srv.store.getTaskIndex("t-r1-lease")?.status === "done",
      "t-r1-lease done",
    );
    expect(fs.readdirSync(srv.store.paths.runsDir("t-r1-lease")).sort()).toEqual([
      "001-implement",
      "002-implement",
    ]);
  });

  it("does not strand the task when interrupt steer arrives during post-stream receipt nudge", async () => {
    const root = makeTempDir("kiln-r1-stream-");
    const repo = initGitRepo(root);
    const fake = makeReusableBackend();

    let markNudgeEntered!: () => void;
    const nudgeEntered = new Promise<void>((resolve) => {
      markNudgeEntered = resolve;
    });
    let releaseNudge!: () => void;
    const nudgeReleased = new Promise<void>((resolve) => {
      releaseNudge = resolve;
    });

    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-r1-stream-secret-0123456789ab",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_receipt") {
          await submitReceiptForActiveRun(srv, fake, ctx.taskId, ctx.runId, repo.baseCommit);
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeWorkerRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repo.repoPath,
        default_branch: "main",
      }),
    );

    const origSend = fake.send.bind(fake);
    let pausedNudgeOnce = false;
    (fake as unknown as { send: typeof fake.send }).send = async (ref, message) => {
      if (!pausedNudgeOnce && message.includes("尚未收到可结案的回执")) {
        pausedNudgeOnce = true;
        markNudgeEntered();
        await nudgeReleased;
      }
      return await origSend(ref, message);
    };

    const snap = computeFrozenSnapshot(repo.repoPath, [], 'node -e "process.exit(0)"');
    srv.stateMachine.createTask(makeCard("t-r1-stream", snap.hash), "# Brief");

    fake.enqueueScript([{ kind: "thinking" }, { kind: "exit", reason: "completed" }], {
      role: "worker",
      turnNumber: 1,
    });
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_receipt", detail: "rework 002" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 1 },
    );

    await srv.start();
    await nudgeEntered;
    const steerPromise = srv.orchestrator.steerTask("t-r1-stream", {
      message: "steer during post-stream",
      interrupt: true,
    });
    releaseNudge();
    const steerRes = await steerPromise;
    expect(steerRes.mode).not.toBe("interrupt_in_place");

    await waitUntil(
      () => srv.store.getTaskIndex("t-r1-stream")?.status === "done",
      "t-r1-stream done",
    );
    expect(fs.readdirSync(srv.store.paths.runsDir("t-r1-stream")).sort()).toEqual([
      "001-implement",
      "002-implement",
    ]);
  });

  it("includes same-millisecond non-interrupt steers in timestamp fallback mode", () => {
    const t = "2026-12-04T10:00:00.000Z";
    const events: StateEvent[] = [
      {
        type: "steered",
        at: t,
        steer_id: "steer-same-ms",
        message: "same ms note",
        interrupt: false,
        contract_version: 1,
        stage: "implement",
      },
    ];
    expect(extractUnconsumedPostDispatchSteers(events, "run-synthetic", t, 1)).toEqual([
      { steer_id: "steer-same-ms", at: t, message: "same ms note", stage: "implement" },
    ]);
  });
});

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
  type TaskCard,
} from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { KilndServer } from "../daemon.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix = "kiln-v011-merge-"): string {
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
      goal: "Test merged in-place steer",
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

describe("v0.0.11 in-place steer absorbs prior queued Shift+Enter steers", () => {
  it("merges queued Shift+Enter steers into in-place Enter steer without opening 002-implement, and rebuilds cleanly", async () => {
    const root = makeTempDir();
    const repo = initGitRepo(root);
    const fake = makeReusableBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-merge-steer-secret-0123456789",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_v2") {
          const wt = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 2;\n");
          const spec = fake
            .getRecordedSpecs()
            .filter((s) => s.taskId === ctx.taskId)
            .at(-1);
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          const rpcRes = await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: makeWorkerReceipt(ctx.runId, repo.baseCommit) }),
          });
          expect(rpcRes.status).toBe(200);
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
    srv.stateMachine.createTask(makeCard("t-merge-steer", snap.hash), "# Brief");

    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_v2", detail: "after merged steer" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 2 },
    );

    await srv.start();
    await waitUntil(
      () =>
        fs.existsSync(srv.store.paths.runEventsNdjson("t-merge-steer", "001-implement")) &&
        fs
          .readFileSync(srv.store.paths.runEventsNdjson("t-merge-steer", "001-implement"), "utf8")
          .includes("thinking"),
      "t-merge-steer turn 1 running",
    );

    const q1 = await srv.orchestrator.steerTask("t-merge-steer", {
      message: "补充约束A：保留旧导出",
      interrupt: false,
    });
    expect(q1.interrupted).toBe(false);
    const q2 = await srv.orchestrator.steerTask("t-merge-steer", {
      message: "补充约束B：不改函数名",
      interrupt: false,
    });
    expect(q2.interrupted).toBe(false);

    const intRes = await srv.orchestrator.steerTask("t-merge-steer", {
      message: "立即切入C：直接完成",
      interrupt: true,
    });
    expect(intRes.interrupted).toBe(true);
    expect((intRes as { mode?: string }).mode).toBe("interrupt_in_place");

    await waitUntil(
      () => srv.store.getTaskIndex("t-merge-steer")?.status === "done",
      "t-merge-steer done",
    );

    expect(fs.readdirSync(srv.store.paths.runsDir("t-merge-steer"))).toEqual(["001-implement"]);
    const sends = fake.getRecordedSends();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.message).toContain("补充约束A：保留旧导出");
    expect(sends[0]?.message).toContain("补充约束B：不改函数名");
    expect(sends[0]?.message).toContain("立即切入C：直接完成");

    srv.store.rebuildIndexFromDisk();
    const rebuilt = srv.store.getTaskIndex("t-merge-steer");
    expect(rebuilt?.status).toBe("done");
    expect(rebuilt?.last_agent).toBe("codex");
    expect(rebuilt?.last_model).toBe("gpt-5.4");
  });

  it("still opens 002-implement for a new Shift+Enter steer queued AFTER an in-place Enter turn began", async () => {
    const root = makeTempDir("kiln-v011-post-steer-");
    const repo = initGitRepo(root);
    const fake = makeReusableBackend();

    let markTurn2Started!: () => void;
    const turn2Started = new Promise<void>((resolve) => {
      markTurn2Started = resolve;
    });
    let releaseTurn2!: () => void;
    const turn2Released = new Promise<void>((resolve) => {
      releaseTurn2 = resolve;
    });

    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-post-steer-secret-0123456789a",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "hold_turn2") {
          markTurn2Started();
          await turn2Released;
        }
        if (req.action === "hold_turn2" || req.action === "submit_v2") {
          const wt = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), `export const v = "${ctx.runId}";\n`);
          const spec = fake
            .getRecordedSpecs()
            .filter((s) => s.taskId === ctx.taskId)
            .at(-1);
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: makeWorkerReceipt(ctx.runId, repo.baseCommit) }),
          });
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
    srv.stateMachine.createTask(makeCard("t-post-steer", snap.hash), "# Brief");

    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    fake.enqueueScript(
      [
        { kind: "approval", action: "hold_turn2", detail: "in turn 2" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 2 },
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_v2", detail: "rework run 2" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 3 },
    );

    await srv.start();
    await waitUntil(
      () =>
        fs.existsSync(srv.store.paths.runEventsNdjson("t-post-steer", "001-implement")) &&
        fs
          .readFileSync(srv.store.paths.runEventsNdjson("t-post-steer", "001-implement"), "utf8")
          .includes("thinking"),
      "t-post-steer turn 1",
    );

    const intRes = await srv.orchestrator.steerTask("t-post-steer", {
      message: "原地切入第2回合",
      interrupt: true,
    });
    expect((intRes as { mode?: string }).mode).toBe("interrupt_in_place");

    await turn2Started;

    // Queue a new Shift+Enter steer AFTER in-place Enter turn 2 already started
    const postQueued = await srv.orchestrator.steerTask("t-post-steer", {
      message: "第2回合后置约束D",
      interrupt: false,
    });
    expect(postQueued.interrupted).toBe(false);

    releaseTurn2();

    await waitUntil(
      () => srv.store.getTaskIndex("t-post-steer")?.status === "done",
      "t-post-steer done",
    );

    expect(fs.readdirSync(srv.store.paths.runsDir("t-post-steer")).sort()).toEqual([
      "001-implement",
      "002-implement",
    ]);
    const handoff2 = fs.readFileSync(
      srv.store.paths.handoffMd("t-post-steer", "002-implement"),
      "utf8",
    );
    expect(handoff2).toContain("第2回合后置约束D");
  }, 15_000);
});

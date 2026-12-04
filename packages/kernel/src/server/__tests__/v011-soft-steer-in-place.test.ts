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

function makeTempDir(prefix = "kiln-v011-ip-"): string {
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
  execFileSync("git", ["add", "."], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoPath, stdio: "ignore" });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  }).trim();
  return { repoPath, baseCommit };
}

function makeBackend(behavior: "reusable" | "non_reusable"): FakeBackend {
  const caps = {
    interactiveChat: true,
    readOnlySandbox: true,
    approvals: true,
    mcpInjection: true,
    usageCacheBreakdown: true,
    interrupt: true,
    warmSessionReuse: true,
    contextWindowTelemetry: true,
  };
  return new FakeBackend({
    backendId: "fake",
    interruptTurnBehavior: behavior,
    agents: [
      {
        id: "codex",
        label: "Codex",
        capabilities: caps,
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

async function waitUntil(pred: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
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

describe("v0.0.11 Step 4 P2-A: in-place same-run Soft Steer", () => {
  it("interrupts and steers in place inside the same runDir & lease when reusable, and falls back cold on non_reusable", async () => {
    const root1 = makeTempDir("kiln-v011-inplace-");
    const repo1 = initGitRepo(root1);
    const fake = makeBackend("reusable");
    const srv = new KilndServer({
      kilnHome: path.join(root1, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-inplace-secret-0123456789abc",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_v2") {
          const wt = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 2;\n");
          const spec = fake.getRecordedSpecs().find((s) => s.taskId === ctx.taskId);
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          const rpcRes = await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: makeWorkerReceipt(ctx.runId, repo1.baseCommit) }),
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
        repo_path: repo1.repoPath,
        default_branch: "main",
      }),
    );

    const snap1 = computeFrozenSnapshot(repo1.repoPath, [], 'node -e "process.exit(0)"');
    const card: TaskCard = {
      schema_version: 1,
      id: "t-in-place",
      title: "In-place steer",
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
        goal: "Test in-place steer",
        end: "Done",
        accept_cmd: 'node -e "process.exit(0)"',
        accept_files_hash: snap1.hash,
        scope: ["src/**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    srv.stateMachine.createTask(card, "# Brief");
    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_v2", detail: "after steer" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 2 },
    );

    await srv.start();
    await waitUntil(
      () =>
        fs.existsSync(srv.store.paths.runEventsNdjson("t-in-place", "001-implement")) &&
        fs
          .readFileSync(srv.store.paths.runEventsNdjson("t-in-place", "001-implement"), "utf8")
          .includes("thinking"),
      "turn 1 running",
    );

    const steerRes = await srv.orchestrator.steerTask("t-in-place", {
      message: "改用 CSS Grid 布局",
      interrupt: true,
    });
    expect(steerRes.interrupted).toBe(true);
    expect((steerRes as { mode?: string }).mode).toBe("interrupt_in_place");

    await waitUntil(
      () => srv.store.getTaskIndex("t-in-place")?.status === "done",
      "t-in-place done",
    );
    expect(fs.readdirSync(srv.store.paths.runsDir("t-in-place"))).toEqual(["001-implement"]);
    expect(fake.getRecordedSpecs().filter((s) => s.taskId === "t-in-place")).toHaveLength(1);
    expect(fake.getRecordedSends()).toHaveLength(1);
    expect(fake.getRecordedSends()[0]?.message).toContain("改用 CSS Grid 布局");

    // Non-reusable backend falls back Fail-Closed to interrupt_rework (new 002-implement dir)
    const root2 = makeTempDir("kiln-v011-fallback-");
    const repo2 = initGitRepo(root2);
    const nonReus = makeBackend("non_reusable");
    const srv2 = new KilndServer({
      kilnHome: path.join(root2, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-fallback-secret-0123456789ab",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_v2") {
          const wt = path.join(srv2.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 2;\n");
          const spec = nonReus.getRecordedSpecs().at(-1);
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          await srv2.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: makeWorkerReceipt(ctx.runId, repo2.baseCommit) }),
          });
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv2);
    srv2.backendRegistry.register(nonReus);
    srv2.store.writeConfig("roster", makeWorkerRoster());
    srv2.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repo2.repoPath,
        default_branch: "main",
      }),
    );
    const snap2 = computeFrozenSnapshot(repo2.repoPath, [], 'node -e "process.exit(0)"');
    srv2.stateMachine.createTask(
      { ...card, id: "t-fallback", contract: { ...card.contract, accept_files_hash: snap2.hash } },
      "# Brief",
    );
    nonReus.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    nonReus.enqueueScript(
      [
        { kind: "approval", action: "submit_v2", detail: "cold retry" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "worker" && nonReus.getRecordedSpecs().length === 2,
    );

    await srv2.start();
    await waitUntil(
      () =>
        fs.existsSync(srv2.store.paths.runEventsNdjson("t-fallback", "001-implement")) &&
        fs
          .readFileSync(srv2.store.paths.runEventsNdjson("t-fallback", "001-implement"), "utf8")
          .includes("thinking"),
      "non-reusable running",
    );
    const fbRes = await srv2.orchestrator.steerTask("t-fallback", {
      message: "冷启重派",
      interrupt: true,
    });
    expect(fbRes.interrupted).toBe(true);
    expect((fbRes as { mode?: string }).mode).toBe("interrupt_rework");
    await waitUntil(
      () => srv2.store.getTaskIndex("t-fallback")?.status === "done",
      "t-fallback done",
    );
    expect(fs.readdirSync(srv2.store.paths.runsDir("t-fallback")).sort()).toEqual([
      "001-implement",
      "002-implement",
    ]);
  });
});

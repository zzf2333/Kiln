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

function makeTempDir(prefix = "kiln-v011-race-"): string {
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

function makeBackend(): FakeBackend {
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
    interruptTurnBehavior: "reusable",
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

function makeBaseCard(id: string, hash: string): TaskCard {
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
      goal: "Test race",
      end: "Done",
      accept_cmd: 'node -e "process.exit(0)"',
      accept_files_hash: hash,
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

describe("v0.0.11 Step 4 P0: in-place steer concurrency, pause/cancel race & waiter settlement", () => {
  it("guards in-place steer against concurrent steer(409), pause/cancel races, and mid-handshake exceptions", async () => {
    // Subcase A: concurrent steer(interrupt: true) returns 409 steer_in_progress without cancelling active session
    const rootA = makeTempDir("kiln-v011-conc-");
    const repoA = initGitRepo(rootA);
    const fakeA = makeBackend();
    const origInterruptA = fakeA.interruptTurn.bind(fakeA);
    let releaseInterruptA!: () => void;
    const interruptEnteredA = new Promise<void>((res) => {
      (fakeA as unknown as { interruptTurn: typeof fakeA.interruptTurn }).interruptTurn = async (
        ref,
        opts,
      ) => {
        res();
        await new Promise<void>((r) => {
          releaseInterruptA = r;
        });
        return await origInterruptA(ref, opts);
      };
    });
    const srvA = new KilndServer({
      kilnHome: path.join(rootA, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-conc-secret-0123456789abcde",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_v2") {
          const wt = path.join(srvA.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 2;\n");
          const spec = fakeA.getRecordedSpecs().find((s) => s.taskId === ctx.taskId);
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          await srvA.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: makeWorkerReceipt(ctx.runId, repoA.baseCommit) }),
          });
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srvA);
    srvA.backendRegistry.register(fakeA);
    srvA.store.writeConfig("roster", makeWorkerRoster());
    srvA.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoA.repoPath,
        default_branch: "main",
      }),
    );
    const snapA = computeFrozenSnapshot(repoA.repoPath, [], 'node -e "process.exit(0)"');
    srvA.stateMachine.createTask(makeBaseCard("t-conc", snapA.hash), "# Brief");
    fakeA.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    fakeA.enqueueScript(
      [
        { kind: "approval", action: "submit_v2", detail: "after steer" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 2 },
    );
    await srvA.start();
    await waitUntil(
      () =>
        fs.existsSync(srvA.store.paths.runEventsNdjson("t-conc", "001-implement")) &&
        fs
          .readFileSync(srvA.store.paths.runEventsNdjson("t-conc", "001-implement"), "utf8")
          .includes("thinking"),
      "t-conc running",
    );
    const steer1P = srvA.orchestrator.steerTask("t-conc", { message: "steer 1", interrupt: true });
    await interruptEnteredA;
    const steer2Res = await srvA.app.request(
      new Request("http://127.0.0.1/api/tasks/t-conc/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "steer 2", interrupt: true }),
      }),
    );
    expect(steer2Res.status).toBe(409);
    expect(((await steer2Res.json()) as { error?: string }).error).toBe("steer_in_progress");
    releaseInterruptA();
    const steer1Res = await steer1P;
    expect(steer1Res.interrupted).toBe(true);
    expect(steer1Res.mode).toBe("interrupt_in_place");
    await waitUntil(() => srvA.store.getTaskIndex("t-conc")?.status === "done", "t-conc done");
    expect(fs.readdirSync(srvA.store.paths.runsDir("t-conc"))).toEqual(["001-implement"]);

    // Subcase B: pause during delayed interruptTurn must NOT invoke backend.send()
    const rootB = makeTempDir("kiln-v011-pause-race-");
    const repoB = initGitRepo(rootB);
    const fakeB = makeBackend();
    const origInterruptB = fakeB.interruptTurn.bind(fakeB);
    let releaseInterruptB!: () => void;
    const interruptEnteredB = new Promise<void>((res) => {
      (fakeB as unknown as { interruptTurn: typeof fakeB.interruptTurn }).interruptTurn = async (
        ref,
        opts,
      ) => {
        res();
        await new Promise<void>((r) => {
          releaseInterruptB = r;
        });
        return await origInterruptB(ref, opts);
      };
    });
    const srvB = new KilndServer({
      kilnHome: path.join(rootB, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-pause-secret-0123456789abcd",
    });
    servers.push(srvB);
    srvB.backendRegistry.register(fakeB);
    srvB.store.writeConfig("roster", makeWorkerRoster());
    srvB.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoB.repoPath,
        default_branch: "main",
      }),
    );
    const snapB = computeFrozenSnapshot(repoB.repoPath, [], 'node -e "process.exit(0)"');
    srvB.stateMachine.createTask(makeBaseCard("t-pause-race", snapB.hash), "# Brief");
    fakeB.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    await srvB.start();
    await waitUntil(
      () =>
        fs.existsSync(srvB.store.paths.runEventsNdjson("t-pause-race", "001-implement")) &&
        fs
          .readFileSync(srvB.store.paths.runEventsNdjson("t-pause-race", "001-implement"), "utf8")
          .includes("thinking"),
      "t-pause-race running",
    );
    const sseStatuses: string[] = [];
    const unsubSse = srvB.sseHub.subscribe((ev) => {
      if (ev.type === "task.updated" && ev.taskId === "t-pause-race" && ev.patch.status) {
        sseStatuses.push(ev.patch.status);
      }
    });
    const steerBP = srvB.orchestrator.steerTask("t-pause-race", {
      message: "after pause",
      interrupt: true,
    });
    await interruptEnteredB;
    const pausePromise = srvB.app.request(
      new Request("http://127.0.0.1/api/tasks/t-pause-race/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "human pause mid-steer" }),
      }),
    );
    releaseInterruptB();
    const [pauseRes, steerBRes] = await Promise.all([pausePromise, steerBP]);
    unsubSse();
    expect(pauseRes.status).toBe(200);
    expect(steerBRes.interrupted).toBe(false);
    expect(steerBRes.mode).toBe("queued");
    expect(steerBRes.state.status).toBe("paused");
    expect(sseStatuses.at(-1)).toBe("paused");
    expect(fakeB.getRecordedSends()).toHaveLength(0);
    expect(srvB.store.getTaskIndex("t-pause-race")?.status).toBe("paused");

    // Subcase C: exception thrown mid-handshake settles waiter cleanly and srvC.stop() does not deadlock
    const rootC = makeTempDir("kiln-v011-throw-");
    const repoC = initGitRepo(rootC);
    const fakeC = makeBackend();
    const origInterruptC = fakeC.interruptTurn.bind(fakeC);
    let injectedThrow = false;
    (fakeC as unknown as { interruptTurn: typeof fakeC.interruptTurn }).interruptTurn = async (
      ref,
      opts,
    ) => {
      const r = await origInterruptC(ref, opts);
      injectedThrow = true;
      return r;
    };
    const srvC = new KilndServer({
      kilnHome: path.join(rootC, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-throw-secret-0123456789abcd",
    });
    servers.push(srvC);
    srvC.backendRegistry.register(fakeC);
    srvC.store.writeConfig("roster", makeWorkerRoster());
    srvC.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoC.repoPath,
        default_branch: "main",
      }),
    );
    const snapC = computeFrozenSnapshot(repoC.repoPath, [], 'node -e "process.exit(0)"');
    srvC.stateMachine.createTask(makeBaseCard("t-throw", snapC.hash), "# Brief");
    fakeC.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      role: "worker",
      turnNumber: 1,
    });
    const origReadCard = srvC.store.readTaskCard.bind(srvC.store);
    let cardThrowsLeft = 1;
    (srvC.store as unknown as { readTaskCard: typeof srvC.store.readTaskCard }).readTaskCard = (
      id,
    ) => {
      if (id === "t-throw" && injectedThrow && cardThrowsLeft > 0) {
        cardThrowsLeft -= 1;
        throw new Error("simulated readTaskCard throw after interruptTurn");
      }
      return origReadCard(id);
    };
    await srvC.start();
    await waitUntil(
      () =>
        fs.existsSync(srvC.store.paths.runEventsNdjson("t-throw", "001-implement")) &&
        fs
          .readFileSync(srvC.store.paths.runEventsNdjson("t-throw", "001-implement"), "utf8")
          .includes("thinking"),
      "t-throw running",
    );
    await expect(
      srvC.orchestrator.steerTask("t-throw", { message: "boom", interrupt: true }),
    ).rejects.toThrow();
    const stopRace = await Promise.race([
      srvC.stop().then(() => "stopped"),
      new Promise<string>((r) => setTimeout(() => r("deadlocked"), 2_000)),
    ]);
    expect(stopRace).toBe("stopped");

    // Subcase D: read-only tamper detected concurrently with pause must NOT throw 409/500 or transition paused->waiting
    const rootD = makeTempDir("kiln-v011-ro-pause-");
    const repoD = initGitRepo(rootD);
    const fakeD = new FakeBackend({
      backendId: "fake",
      interruptTurnBehavior: "reusable",
      agents: [
        {
          id: "claude",
          label: "Claude",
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
          modes: [{ id: "default", label: "Default" }],
          defaultModeId: "default",
        },
      ],
      models: { claude: [{ id: "claude-opus-4-6", label: "Opus", thinkingOptions: ["high"] }] },
    });
    const srvD = new KilndServer({
      kilnHome: path.join(rootD, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-ro-pause-0123456789abcdef",
    });
    servers.push(srvD);
    srvD.backendRegistry.register(fakeD);
    srvD.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        heterogeneous_review: false,
        roster: {
          advisor: {
            group: "core",
            enabled: true,
            name: "Plan",
            stage: "plan",
            perm: "read_only",
            traits: "plan",
            mode: "agent",
            primary: { backend_id: "fake", provider: "claude", model: "claude-opus-4-6" },
          },
          ...makeWorkerRoster().roster,
        },
      }),
    );
    srvD.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoD.repoPath,
        default_branch: "main",
      }),
    );
    const snapD = computeFrozenSnapshot(repoD.repoPath, [], "true");
    srvD.stateMachine.createTask(
      {
        ...makeBaseCard("t-ro-pause", snapD.hash),
        workflow: buildCustomWorkflow({
          includePlan: true,
          includeReview: false,
          includeAccept: false,
          hasDeliverCmd: false,
          hostTwoPhase: false,
          deliverApproval: false,
        }),
      },
      "# Brief",
    );
    fakeD.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      taskId: "t-ro-pause",
      role: "advisor",
    });
    const origDetect = (
      srvD.orchestrator as unknown as {
        detectAdvisorWorkspaceMutation: (c: TaskCard, r: string, k?: boolean) => Promise<boolean>;
      }
    ).detectAdvisorWorkspaceMutation.bind(srvD.orchestrator);
    let tamperPauseReady!: () => void;
    const tamperEntered = new Promise<void>((r) => {
      tamperPauseReady = r;
    });
    let releaseTamper!: () => void;
    (
      srvD.orchestrator as unknown as { detectAdvisorWorkspaceMutation: typeof origDetect }
    ).detectAdvisorWorkspaceMutation = async (c, r, k) => {
      const mut = await origDetect(c, r, k);
      tamperPauseReady();
      await new Promise<void>((res) => {
        releaseTamper = res;
      });
      return mut;
    };
    await srvD.start();
    await waitUntil(
      () =>
        fs.existsSync(srvD.store.paths.runEventsNdjson("t-ro-pause", "001-plan")) &&
        fs
          .readFileSync(srvD.store.paths.runEventsNdjson("t-ro-pause", "001-plan"), "utf8")
          .includes("thinking"),
      "t-ro-pause plan",
    );
    fs.writeFileSync(
      path.join(srvD.store.paths.workspaceDir("t-ro-pause"), "worktree", "src", "app.ts"),
      "export const tamper = 1;\n",
    );
    const steerDP = srvD.orchestrator.steerTask("t-ro-pause", {
      message: "steer ro",
      interrupt: true,
    });
    await tamperEntered;
    const pauseDP = srvD.app.request(
      new Request("http://127.0.0.1/api/tasks/t-ro-pause/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    releaseTamper();
    const [pauseDRes, steerDRes] = await Promise.all([pauseDP, steerDP]);
    expect(pauseDRes.status).toBe(200);
    expect(steerDRes.interrupted).toBe(false);
    expect(steerDRes.mode).toBe("queued");
    expect(steerDRes.state.status).toBe("paused");
    expect(srvD.pendingDecisions.get("t-ro-pause")).toBeNull();
  });
});

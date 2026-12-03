import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PendingDecisionSchema,
  RosterConfigSchema,
  SpaceConfigSchema,
  buildCustomWorkflow,
  serializeFrontmatterMarkdown,
  type TaskCard,
} from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import { deriveTaskStatus } from "../../store/index.js";
import { KilndServer } from "../index.js";
import { WAITING_WARM_CACHE_TTL_MS, WarmSessionPool } from "../orchestrator-warm-pool.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root: string): { repoPath: string; baseCommit: string } {
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Kiln Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@kiln.local"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();
  return { repoPath: repoDir, baseCommit };
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeWarmCapableBackend(): FakeBackend {
  const caps = {
    interactiveChat: true,
    approvals: true,
    mcpInjection: true,
    usageCacheBreakdown: true,
    interrupt: true,
    warmSessionReuse: true,
    contextWindowTelemetry: true,
  };
  return new FakeBackend({
    backendId: "fake",
    agents: [
      {
        id: "codex",
        label: "Codex",
        capabilities: caps,
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
      },
      {
        id: "claude",
        label: "Claude",
        capabilities: caps,
        modes: [{ id: "default", label: "Default" }],
        defaultModeId: "default",
      },
    ],
    models: {
      codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: ["medium", "high"] }],
      claude: [{ id: "claude-opus-4-6", label: "Opus 4.6", thinkingOptions: ["high"] }],
    },
  });
}

function makeTestRoster() {
  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: true,
    roster: {
      advisor: {
        group: "core",
        enabled: true,
        name: "Advisor",
        stage: "plan",
        perm: "read_only",
        traits: "plan",
        mode: "agent",
        primary: { backend_id: "fake", provider: "claude", model: "claude-opus-4-6" },
      },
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
      verifier: {
        group: "core",
        enabled: true,
        name: "Verifier",
        stage: "accept",
        perm: "accept_entry",
        traits: "verify",
        mode: "agent",
        verifier_capabilities: ["cli"],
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

function makeReceipt(
  runId: string,
  cv: number,
  kind: "worker" | "advisor",
  baseCommit: string,
): string {
  if (kind === "advisor") {
    return serializeFrontmatterMarkdown(
      {
        run_id: runId,
        contract_version: cv,
        outcome: "resolved",
        chosen_approach: "minimal-fix",
        requires_contract_change: false,
        requires_scope_expansion: false,
        requires_human_approval: false,
      },
      "## 技术取舍\n采用最小安全修复。\n\n## 授权裁决\n无需修改契约或扩权。",
    );
  }
  return serializeFrontmatterMarkdown(
    {
      run_id: runId,
      contract_version: cv,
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

afterEach(async () => {
  while (servers.length > 0)
    await servers
      .pop()!
      .stop()
      .catch(() => {});
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("v0.0.10 Soft Steer, 900s Waiting Warm Pool & Autonomy Policy", () => {
  it("retains waiting sessions in WarmSessionPool past 300s default up to 900s grantedTtlMs", () => {
    let clockMs = 1_000_000;
    const backend = makeWarmCapableBackend();
    const pool = new WarmSessionPool({ now: () => clockMs });
    pool.park(
      {
        taskId: "t-ttl",
        stageSlot: "implement:default",
        sessionRef: { backendId: "fake", sessionId: "s-1" },
        sessionKey: "sk-1",
        backend,
        backendId: "fake",
        agent: "codex",
        model: "gpt-5.4",
        cwd: "/tmp/ws",
        rosterRoleId: "worker",
        contractVersion: 1,
        lastRunId: "run-1",
        reuseCount: 0,
        lastContextPercent: 10,
        lastUsedAtMs: clockMs,
      },
      WAITING_WARM_CACHE_TTL_MS,
    );

    clockMs += 600_000;
    expect(pool.hasWarmSession("t-ttl", clockMs, 300_000, "implement")).toBe(true);
    const taken = pool.takeMatching(
      {
        taskId: "t-ttl",
        stageSlot: "implement:default",
        backendId: "fake",
        agent: "codex",
        model: "gpt-5.4",
        cwd: "/tmp/ws",
        rosterRoleId: "worker",
        contractVersion: 1,
      },
      clockMs,
      300_000,
    );
    expect(taken?.sessionRef.sessionId).toBe("s-1");
  });

  it("performs zero-kill Soft Steer on persistent implement and falls back Fail-Closed on accept", async () => {
    const root = makeTempDir("kiln-soft-steer-");
    const { repoPath, baseCommit } = initGitRepo(root);
    const fake = makeWarmCapableBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v010-soft-steer-secret-0123456789",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_worker") {
          const wt = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 2;\n");
          const spec = fake
            .getRecordedSpecs()
            .find((s) => s.taskId === ctx.taskId && s.role === "worker");
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({
              markdown: makeReceipt(ctx.runId, ctx.card.contract_version, "worker", baseCommit),
            }),
          });
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeTestRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: 'node -e "process.exit(0)"',
      }),
    );

    const card: TaskCard = {
      schema_version: 1,
      id: "t-soft-1",
      title: "Soft Steer Task",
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
        includeAccept: true,
        acceptMode: "verifier",
        hasDeliverCmd: false,
        hostTwoPhase: false,
        deliverApproval: false,
      }),
      contract: {
        goal: "Test soft steer",
        end: "Done",
        accept_cmd: 'node -e "process.exit(0)"',
        accept_files_hash: "pending",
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
        { kind: "approval", action: "submit_worker", detail: "submit receipt" },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker", turnNumber: 2 },
    );
    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], { role: "verifier" });

    await srv.start();
    await waitUntil(
      () =>
        fake.getRecordedSpecs().some((s) => s.role === "worker") &&
        fs.existsSync(srv.store.paths.runEventsNdjson("t-soft-1", "001-implement")) &&
        fs
          .readFileSync(srv.store.paths.runEventsNdjson("t-soft-1", "001-implement"), "utf8")
          .includes("thinking"),
      "worker running turn 1",
    );

    const steerRes = await srv.orchestrator.steerTask("t-soft-1", {
      message: "改用常量 B",
      interrupt: true,
    });
    expect(steerRes.interrupted).toBe(true);

    await waitUntil(() => fake.getRecordedSends().length === 1, "worker resumed via send()");
    expect(fake.getRecordedInterruptTurns()).toHaveLength(1);
    expect(fake.getRecordedSpecs().filter((s) => s.role === "worker")).toHaveLength(1);

    await waitUntil(() => {
      if (!fake.getRecordedSpecs().some((s) => s.role === "verifier")) return false;
      const runsDir = srv.store.paths.runsDir("t-soft-1");
      if (!fs.existsSync(runsDir)) return false;
      const acceptDir = fs.readdirSync(runsDir).find((d) => d.endsWith("-accept"));
      if (!acceptDir) return false;
      const evFile = srv.store.paths.runEventsNdjson("t-soft-1", acceptDir);
      return fs.existsSync(evFile) && fs.readFileSync(evFile, "utf8").includes("thinking");
    }, "accept started");
    const acceptSteer = await srv.orchestrator.steerTask("t-soft-1", {
      message: "重试验收",
      interrupt: true,
    });
    expect(acceptSteer.interrupted).toBe(true);
    expect(fake.getRecordedInterruptTurns()).toHaveLength(1);
    await waitUntil(
      () => fake.getRecordedSpecs().filter((s) => s.role === "verifier").length === 2,
      "accept restarted cold",
    );
  });

  it("enforces copilot checkpoints and overnight allowlist/denylist + merge_main hold", async () => {
    const root = makeTempDir("kiln-autonomy-");
    const { repoPath, baseCommit } = initGitRepo(root);
    const nowClock = 1_700_000_000_000;
    const fake = makeWarmCapableBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v010-autonomy-secret-0123456789abc",
      stallCheckIntervalMs: 60_000,
      orchestratorNowMs: () => nowClock,
      deliverHandler: () => ({ status: "done", deliverRef: "merged-ref" }),
      approvalHandler: async (req, ctx) => {
        const spec = fake
          .getRecordedSpecs()
          .find((s) => s.taskId === ctx.taskId && s.role === ctx.role);
        const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
        if (req.action === "submit_advisor") {
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({
              markdown: makeReceipt(ctx.runId, ctx.card.contract_version, "advisor", baseCommit),
            }),
          });
        } else if (req.action === "submit_worker") {
          const wt = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 3;\n");
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({
              markdown: makeReceipt(ctx.runId, ctx.card.contract_version, "worker", baseCommit),
            }),
          });
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeTestRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: 'node -e "process.exit(0)"',
      }),
    );

    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_advisor", detail: "plan" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-copilot", role: "advisor" },
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_worker", detail: "impl" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-copilot", role: "worker" },
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_worker", detail: "overnight" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-overnight", role: "worker" },
    );

    const nowIso = new Date().toISOString();
    const copilotCard: TaskCard = {
      schema_version: 1,
      id: "t-copilot",
      title: "Copilot Checkpoints",
      space: "demo",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      autonomy: "copilot",
      parent: null,
      depends_on: [],
      contract_version: 1,
      workflow: buildCustomWorkflow({
        includePlan: true,
        includeReview: false,
        includeAccept: false,
        hasDeliverCmd: false,
        hostTwoPhase: false,
        deliverApproval: false,
      }),
      contract: {
        goal: "Check copilot",
        end: "Done",
        accept_cmd: 'node -e "process.exit(0)"',
        accept_files_hash: "pending",
        scope: ["src/**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
      created_at: nowIso,
      updated_at: nowIso,
    };
    srv.stateMachine.createTask(copilotCard, "# Brief");
    await srv.start();

    await waitUntil(
      () => srv.pendingDecisions.get("t-copilot")?.reason === "copilot_plan_review",
      "copilot plan review gate",
    );
    srv.stateMachine.applyDecision({
      taskId: "t-copilot",
      decision: srv.pendingDecisions.get("t-copilot")!,
      optionId: "opt-approve-plan",
      decider: "human",
    });
    srv.pendingDecisions.remove("t-copilot");
    await srv.orchestrator.wake();

    await waitUntil(
      () => srv.pendingDecisions.get("t-copilot")?.reason === "deliver_approval",
      "copilot deliver gate",
    );

    const overnightCard: TaskCard = {
      ...copilotCard,
      id: "t-overnight",
      title: "Overnight Guardrail",
      autonomy: "overnight",
      workflow: buildCustomWorkflow({
        includePlan: false,
        includeReview: false,
        includeAccept: false,
        hasDeliverCmd: false,
        hostTwoPhase: false,
        deliverApproval: false,
      }),
      contract: { ...copilotCard.contract, deliver: { mode: "merge_main", cmd: null } },
    };
    srv.stateMachine.createTask(overnightCard, "# Brief");
    await srv.orchestrator.wake();
    await waitUntil(
      () => srv.pendingDecisions.get("t-overnight")?.reason === "deliver_overnight_hold",
      "overnight merge_main held",
    );

    const createdAt = new Date(nowClock - 905_000).toISOString();
    srv.stateMachine.createTask(
      { ...copilotCard, id: "t-on-low", autonomy: "overnight" },
      "# Brief",
    );
    const decLow = PendingDecisionSchema.parse({
      id: "dec-low-1",
      task_id: "t-on-low",
      contract_version: 1,
      reason: "plan_need_decision",
      category: "plan_decision",
      question: "选择缓存键策略？",
      options: [
        {
          id: "opt-a",
          label: "采用保守方案",
          action: "resume",
          target_stage: "implement",
          recommended: true,
          ledger_rule: "NEVER_WRITE_TO_LEDGER",
        },
        { id: "opt-b", label: "取消", action: "cancel", recommended: false },
      ],
      created_at: createdAt,
    });
    srv.pendingDecisions.set(decLow);
    srv.stateMachine.requestDecision("t-on-low", decLow, createdAt);

    srv.stateMachine.createTask(
      { ...copilotCard, id: "t-on-budget", autonomy: "overnight" },
      "# Brief",
    );
    const decBudget = PendingDecisionSchema.parse({
      id: "dec-bud-1",
      task_id: "t-on-budget",
      contract_version: 1,
      reason: "budget_exceeded",
      category: "budget_exceeded",
      question: "超出预算上限",
      options: [
        {
          id: "opt-go",
          label: "继续",
          action: "resume",
          target_stage: "implement",
          recommended: true,
        },
      ],
      created_at: createdAt,
    });
    srv.pendingDecisions.set(decBudget);
    srv.stateMachine.requestDecision("t-on-budget", decBudget, createdAt);

    const adopted = srv.orchestrator.sweepOvernightWaitingDecisionsNow();
    expect(adopted).toEqual(["t-on-low"]);
    expect(srv.pendingDecisions.get("t-on-low")).toBeNull();
    expect(srv.pendingDecisions.get("t-on-budget")).not.toBeNull();
    expect(
      deriveTaskStatus(srv.store.readTaskCard("t-on-low"), srv.store.readStateEvents("t-on-low"))
        .status,
    ).toBe("queued");
    expect(fs.readFileSync(srv.store.paths.decisionsMd("t-on-low"), "utf8")).toContain(
      "[overnight_auto_adopted]",
    );
    expect(srv.store.readLedger("demo")).toBeNull();
  });
});

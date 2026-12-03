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
import {
  canOvernightAutoAdoptDecision,
  scopeMayTouchHighRiskReviewPaths,
} from "../autonomy-policy.js";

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

function makeWarmBackend(): FakeBackend {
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

function makeRoster() {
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

function makeAdvisorPlanReceipt(runId: string, contractVersion: number): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: runId,
      contract_version: contractVersion,
      outcome: "resolved",
      chosen_approach: "minimal-fix",
      requires_contract_change: false,
      requires_scope_expansion: false,
      requires_human_approval: false,
    },
    "## 技术取舍\n采用分层方案。\n\n## 授权裁决\n无需修改契约或扩权。",
  );
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("REVIEW.md Round 1 safety & state regressions", () => {
  it("P0: blocks overnight auto-adoption on wildcard/parent scopes and actual high-risk worktree changes", () => {
    expect(scopeMayTouchHighRiskReviewPaths(["**"])).toBe(true);
    expect(scopeMayTouchHighRiskReviewPaths(["packages/**"])).toBe(true);
    expect(scopeMayTouchHighRiskReviewPaths(["packages/kernel"])).toBe(true);
    expect(scopeMayTouchHighRiskReviewPaths(["apps/**"])).toBe(true);
    expect(scopeMayTouchHighRiskReviewPaths(["src/**"])).toBe(false);
    expect(scopeMayTouchHighRiskReviewPaths(["apps/web/**"])).toBe(false);

    const nowMs = Date.now();
    const baseDecision = PendingDecisionSchema.parse({
      id: "dec-on-hr",
      task_id: "t-hr",
      contract_version: 1,
      reason: "plan_need_decision",
      category: "plan_decision",
      question: "选择策略？",
      options: [
        {
          id: "opt-a",
          label: "继续",
          action: "resume",
          target_stage: "implement",
          recommended: true,
        },
      ],
      created_at: new Date(nowMs - 1_000_000).toISOString(),
    });
    const baseCard: TaskCard = {
      schema_version: 1,
      id: "t-hr",
      title: "Overnight HR Guard",
      space: "demo",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      autonomy: "overnight",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "Goal",
        end: "Done",
        accept_cmd: "true",
        accept_files_hash: "pending",
        scope: ["**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };

    expect(
      canOvernightAutoAdoptDecision({
        card: baseCard,
        autonomy: "overnight",
        decision: baseDecision,
        nowMs,
        timeoutMs: 900_000,
      }),
    ).toEqual({ eligible: false, reason: "high_risk_review_path_forbidden" });

    expect(
      canOvernightAutoAdoptDecision({
        card: { ...baseCard, contract: { ...baseCard.contract, scope: ["src/**"] } },
        autonomy: "overnight",
        decision: baseDecision,
        nowMs,
        timeoutMs: 900_000,
        changedPaths: ["packages/kernel/src/server/express-task.ts"],
      }),
    ).toEqual({ eligible: false, reason: "high_risk_review_path_forbidden" });
  });

  it("P1: copilot opt-rework-plan requires a second PLAN.md confirmation before implement", async () => {
    const root = makeTempDir("kiln-r1-copilot-rework-");
    const { repoPath } = initGitRepo(root);
    const fake = makeWarmBackend();

    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "kiln-r1-copilot-rework-secret-01",
      deliverHandler: () => ({ status: "done", deliverRef: "ok" }),
      approvalHandler: async (req, ctx) => {
        if (req.action === "submit_plan") {
          const spec = fake
            .getRecordedSpecs()
            .filter((s) => s.taskId === ctx.taskId && s.role === "advisor")
            .at(-1);
          const token = spec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({
              markdown: makeAdvisorPlanReceipt(ctx.runId, ctx.card.contract_version),
            }),
          });
        }
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "true",
      }),
    );

    const card: TaskCard = {
      schema_version: 1,
      id: "t-cop-rw",
      title: "Copilot Rework Guard",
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
        goal: "Plan twice",
        end: "Done",
        accept_cmd: "true",
        accept_files_hash: "pending",
        scope: ["src/**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 2, max_tokens: 1_000_000 },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    srv.stateMachine.createTask(card, "# Brief");
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_plan", detail: "p1" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-cop-rw", role: "advisor" },
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_plan", detail: "p2" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-cop-rw", role: "advisor" },
    );

    await srv.start();
    await waitUntil(
      () => srv.pendingDecisions.get("t-cop-rw")?.reason === "copilot_plan_review",
      "first copilot_plan_review",
    );

    const firstDec = srv.pendingDecisions.get("t-cop-rw")!;
    const decRes = await srv.app.request(
      new Request("http://127.0.0.1/api/tasks/t-cop-rw/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: firstDec.id,
          option_id: "opt-rework-plan",
          rationale: "补充边界再出一次方案",
        }),
      }),
    );
    expect(decRes.status).toBe(200);

    await waitUntil(() => {
      const cur = srv.pendingDecisions.get("t-cop-rw");
      return cur !== null && cur.id !== firstDec.id && cur.reason === "copilot_plan_review";
    }, "second copilot_plan_review after opt-rework-plan");
    expect(
      srv.store
        .readStateEvents("t-cop-rw")
        .filter((ev) => ev.type === "waiting" && ev.reason === "copilot_plan_review"),
    ).toHaveLength(2);
    expect(
      fake.getRecordedSpecs().some((s) => s.taskId === "t-cop-rw" && s.role === "worker"),
    ).toBe(false);
  });

  it("P1: Soft Steer during read-only plan detects worktree tampering, cancels session, and blocks warm reuse", async () => {
    const root = makeTempDir("kiln-r1-steer-ro-");
    const { repoPath } = initGitRepo(root);
    const fake = makeWarmBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "kiln-r1-steer-ro-secret-012345",
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "true",
      }),
    );

    const card: TaskCard = {
      schema_version: 1,
      id: "t-steer-ro",
      title: "Read-Only Steer Tamper",
      space: "demo",
      priority: "P1",
      track: "L2",
      workspace_mode: "git_worktree",
      autonomy: "cruise",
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
        goal: "Plan clean",
        end: "Done",
        accept_cmd: "true",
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
      taskId: "t-steer-ro",
      role: "advisor",
    });

    await srv.start();
    await waitUntil(() => {
      const runsDir = srv.store.paths.runsDir("t-steer-ro");
      if (!fs.existsSync(runsDir)) return false;
      const d = fs.readdirSync(runsDir).find((n) => n.endsWith("-plan"));
      return Boolean(d && fs.existsSync(srv.store.paths.runEventsNdjson("t-steer-ro", d)));
    }, "plan stage running");

    const wt = path.join(srv.store.paths.workspaceDir("t-steer-ro"), "worktree");
    fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const tampered = true;\n");

    const steerRes = await srv.orchestrator.steerTask("t-steer-ro", {
      message: "补充规划要求",
      interrupt: true,
    });
    expect(steerRes.interrupted).toBe(false);
    const planRunSpec = fake.getRecordedSpecs().find((s) => s.taskId === "t-steer-ro");
    expect(planRunSpec).toBeDefined();
    expect(srv.pendingDecisions.get("t-steer-ro")?.reason).toBe("read_only_workspace_mutation");
    expect(
      deriveTaskStatus(
        srv.store.readTaskCard("t-steer-ro"),
        srv.store.readStateEvents("t-steer-ro"),
      ).status,
    ).toBe("waiting");
    // Session must be cancelled (never parked for warm reuse) after tamper detection
    await srv.orchestrator.abortActiveRun("t-steer-ro");
    expect(fake.getRecordedSends()).toHaveLength(0);
  });
});

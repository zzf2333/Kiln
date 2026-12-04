import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AdvisorRequestSchema,
  PendingDecisionSchema,
  RosterConfigSchema,
  SpaceConfigSchema,
  buildCustomWorkflow,
  resolveStageSessionContinuity,
  serializeFrontmatterMarkdown,
} from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import { readYamlOptional } from "../../store/index.js";
import { KilndServer } from "../daemon.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix = "kiln-v011-on-"): string {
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
      codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: ["medium"] }],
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

function makeReceipt(runId: string, kind: "worker" | "advisor", baseCommit: string): string {
  if (kind === "advisor") {
    return serializeFrontmatterMarkdown(
      {
        run_id: runId,
        contract_version: 1,
        outcome: "resolved",
        chosen_approach: "采用方案 X",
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

describe("v0.0.11 Step 4 P2-B: overnight cold advisor, PR_DRAFT.md, mergeQueue & --draft PR", () => {
  it("routes expired overnight whitelist decision to cold advisor, writes PR_DRAFT.md on hold, lists in mergeQueue, and passes --draft", async () => {
    expect(
      resolveStageSessionContinuity({
        stage: "advise",
        advisorTrigger: "overnight_timeout" as never,
      }),
    ).toBe("cold");
    expect(() =>
      AdvisorRequestSchema.parse({
        schema_version: 1,
        contract_version: 1,
        trigger: "overnight_timeout",
        source_stage: "implement",
        source_run_id: "r-1",
        category: "technical_blocker",
        reason: "need_decision",
        question: "Which approach?",
        options: [],
        created_at: new Date().toISOString(),
      }),
    ).not.toThrow();

    const root = makeTempDir();
    const { repoPath, baseCommit } = initGitRepo(root);
    const fake = makeBackend();
    const ghCalls: string[][] = [];
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-overnight-secret-0123456789abc",
      orchestratorNowMs: () => 1_700_000_000_000,
      deliverHandler: () => ({ status: "done", deliverRef: "merged" }),
      prDeliverExec: async (file, args) => {
        if (file === "gh") {
          ghCalls.push([...args]);
          if (args[0] === "pr" && args[1] === "list") return { stdout: "[]", stderr: "" };
          if (args[0] === "pr" && args[1] === "create") {
            return { stdout: "https://github.com/org/repo/pull/99\n", stderr: "" };
          }
        }
        if (file === "git" && args.includes("ls-remote")) {
          return { stdout: `${baseCommit}\trefs/heads/kiln/t-on-pr\n`, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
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
            rawBody: JSON.stringify({ markdown: makeReceipt(ctx.runId, "advisor", baseCommit) }),
          });
        } else if (req.action === "submit_worker") {
          const wt = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const v = 99;\n");
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: makeReceipt(ctx.runId, "worker", baseCommit) }),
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
      }),
    );

    const oldIso = new Date(1_700_000_000_000 - 950_000).toISOString();
    const baseWf = buildCustomWorkflow({
      includePlan: false,
      includeReview: false,
      includeAccept: false,
      hasDeliverCmd: false,
      hostTwoPhase: false,
      deliverApproval: false,
    });
    srv.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-on-adv",
        title: "Overnight Advisor Route",
        space: "demo",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        autonomy: "overnight",
        parent: null,
        depends_on: [],
        contract_version: 1,
        workflow: baseWf,
        contract: {
          goal: "Resolve via advisor",
          end: "Done",
          accept_cmd: 'node -e "process.exit(0)"',
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 2, max_tokens: 1_000_000 },
        created_at: oldIso,
        updated_at: oldIso,
      },
      "# Brief",
    );
    const dec = PendingDecisionSchema.parse({
      id: "dec-adv-1",
      task_id: "t-on-adv",
      contract_version: 1,
      reason: "worker_need_decision",
      category: "technical_blocker",
      question: "Schema format?",
      options: [
        {
          id: "opt-keep",
          label: "Continue",
          action: "resume",
          target_stage: "implement",
          recommended: true,
        },
      ],
      created_at: oldIso,
    });
    srv.pendingDecisions.set(dec);
    srv.stateMachine.requestDecision("t-on-adv", dec, oldIso);

    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_advisor", detail: "adv" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-on-adv", role: "advisor" },
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_worker", detail: "impl" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-on-adv", role: "worker" },
    );

    await srv.start();
    const swept = srv.orchestrator.sweepOvernightWaitingDecisionsNow();
    expect(swept).toContain("t-on-adv");
    const advReq = readYamlOptional(
      srv.store.paths.advisorRequestYaml("t-on-adv"),
      AdvisorRequestSchema,
    );
    expect(advReq?.trigger).toBe("overnight_timeout");

    await waitUntil(() => srv.store.getTaskIndex("t-on-adv")?.status === "done", "t-on-adv done");

    // Overnight merge_main hold writes PR_DRAFT.md & appears in /api/merge-queue
    srv.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-on-hold",
        title: "Overnight Hold PR Draft",
        space: "demo",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        autonomy: "overnight",
        parent: null,
        depends_on: [],
        contract_version: 1,
        workflow: baseWf,
        contract: {
          goal: "Hold merge_main",
          end: "Hold",
          accept_cmd: 'node -e "process.exit(0)"',
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
        created_at: oldIso,
        updated_at: oldIso,
      },
      "# Hold",
    );
    fake.enqueueScript(
      [
        { kind: "approval", action: "submit_worker", detail: "hold" },
        { kind: "exit", reason: "completed" },
      ],
      { taskId: "t-on-hold", role: "worker" },
    );
    await srv.orchestrator.wake();
    await waitUntil(
      () => srv.pendingDecisions.get("t-on-hold")?.reason === "deliver_overnight_hold",
      "t-on-hold reached deliver_overnight_hold",
    );
    const prDraftPath = path.join(srv.store.paths.taskDir("t-on-hold"), "PR_DRAFT.md");
    expect(fs.existsSync(prDraftPath)).toBe(true);
    expect(fs.readFileSync(prDraftPath, "utf8")).toContain("kiln/t-on-hold");

    const mqRes = await srv.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    const mqJson = (await mqRes.json()) as {
      mergeQueue: Array<{ task_id: string; state: string; overnightHold?: boolean }>;
    };
    expect(mqJson.mergeQueue.find((e) => e.task_id === "t-on-hold")).toMatchObject({
      state: "queued",
      overnightHold: true,
    });

    // Overnight open_pr passes --draft to gh pr create
    srv.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-on-pr",
        title: "Overnight Draft PR",
        space: "demo",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        autonomy: "overnight",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "Open draft PR",
          end: "PR opened",
          accept_cmd: 'node -e "process.exit(0)"',
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "open_pr", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
        created_at: oldIso,
        updated_at: oldIso,
      },
      "# PR",
    );
    fs.mkdirSync(path.join(srv.store.paths.workspaceDir("t-on-pr"), "worktree"), {
      recursive: true,
    });
    execFileSync(
      "git",
      [
        "worktree",
        "add",
        "-b",
        "kiln/t-on-pr",
        path.join(srv.store.paths.workspaceDir("t-on-pr"), "worktree"),
        "main",
      ],
      { cwd: repoPath, stdio: "ignore" },
    );
    srv.store.appendStateEvent("t-on-pr", {
      type: "waiting",
      at: oldIso,
      reason: "external_deliver_pr",
    });
    const openRes = await srv.app.request(
      new Request("http://127.0.0.1/api/tasks/t-on-pr/deliver/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "open_pr", confirm: true }),
      }),
    );
    expect(openRes.status).toBe(200);
    expect(ghCalls.find((c) => c[0] === "pr" && c[1] === "create")).toContain("--draft");
  });
});

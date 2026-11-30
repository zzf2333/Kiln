import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RosterConfigSchema,
  RunMetaSchema,
  serializeFrontmatterMarkdown,
  type LimitsConfig,
  type RosterConfig,
} from "@kiln/protocol";
import { FakeBackend, SessionResumeUnavailableError } from "../../backend/index.js";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { readYamlOptional } from "../../store/index.js";
import { KilndServer } from "../index.js";

function git(args: readonly string[], cwd?: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

function makeContinuityBackend(): FakeBackend {
  const caps = {
    interactiveChat: true,
    approvals: true,
    mcpInjection: true,
    usageCacheBreakdown: true,
    interrupt: true,
    warmSessionReuse: true,
    contextWindowTelemetry: true,
    readOnlySandbox: false,
  };
  return new FakeBackend({
    backendId: "fake",
    agents: [
      {
        id: "pi",
        label: "Pi",
        capabilities: caps,
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
      },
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
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
      },
    ],
    models: {
      pi: [{ id: "magpie/group/fast", label: "Pi Fast", thinkingOptions: [] }],
      codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }],
      claude: [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", thinkingOptions: [] }],
    },
  });
}

function makeFullRoster(opts?: {
  testerAgent?: boolean;
  heterogeneousReview?: boolean;
}): RosterConfig {
  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: opts?.heterogeneousReview ?? true,
    roster: {
      architect: {
        group: "core",
        enabled: true,
        name: "架构师",
        stage: "plan",
        perm: "read_only",
        traits: "plan",
        mode: "agent",
        primary: { provider: "codex", model: "gpt-5.4", backend_id: "fake" },
      },
      advisor: {
        group: "core",
        enabled: true,
        name: "技术顾问",
        stage: "advise",
        perm: "read_only",
        traits: "advise",
        mode: "agent",
        primary: { provider: "codex", model: "gpt-5.4", backend_id: "fake" },
      },
      main_dev: {
        group: "core",
        enabled: true,
        name: "主力开发",
        stage: "implement",
        perm: "workspace_write",
        traits: "backend",
        mode: "agent",
        primary: { provider: "pi", model: "magpie/group/fast", backend_id: "fake" },
      },
      tester: opts?.testerAgent
        ? {
            group: "kernel",
            enabled: true,
            name: "独立测试",
            stage: "verify",
            perm: "workspace_write",
            traits: "verify",
            mode: "agent",
            primary: { provider: "claude", model: "claude-sonnet-4-6", backend_id: "fake" },
          }
        : {
            group: "kernel",
            enabled: true,
            name: "独立测试",
            stage: "verify",
            perm: "kernel_gate",
            traits: "verify",
            mode: "kernel",
          },
      reviewer: {
        group: "core",
        enabled: true,
        name: "异构审查",
        stage: "review",
        perm: "read_only",
        traits: "review",
        mode: "agent",
        avoid_same_as: "implement",
        primary: { provider: "codex", model: "gpt-5.4", backend_id: "fake" },
      },
      verifier: {
        group: "core",
        enabled: true,
        name: "真实验收",
        stage: "accept",
        perm: "accept_entry",
        traits: "accept",
        mode: "agent",
        verifier_capabilities: ["cli"],
        primary: { provider: "claude", model: "claude-sonnet-4-6", backend_id: "fake" },
      },
      deliverer: {
        group: "kernel",
        enabled: true,
        name: "合并交付",
        stage: "deliver",
        perm: "kernel_gate",
        traits: "deliver",
        mode: "kernel",
      },
    },
  });
}

function defaultCardLimits(overrides?: {
  retries_per_stage?: number;
  review_rounds?: number;
  advisor_calls?: number;
  max_tokens?: number;
}) {
  return {
    retries_per_stage: overrides?.retries_per_stage ?? 2,
    review_rounds: overrides?.review_rounds ?? 3,
    advisor_calls: overrides?.advisor_calls ?? 3,
    max_tokens: overrides?.max_tokens ?? 5_000_000,
  };
}

function defaultLimits(overrides?: Partial<LimitsConfig>): LimitsConfig {
  return {
    schema_version: 1,
    max_concurrent_slots: 4,
    p0_extra_slot: true,
    max_waiting_wip: 5,
    retries_per_stage: 2,
    review_rounds: 3,
    advisor_calls: 3,
    max_card_tokens: 5_000_000,
    ...overrides,
  };
}

function makeWorkerReceipt(fields: {
  runId: string;
  contractVersion: number;
  inputRef: string;
  changedPaths: string[];
  outcome?: "completed" | "need_decision";
  category?: string;
  question?: string;
}): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: fields.runId,
      contract_version: fields.contractVersion,
      outcome: fields.outcome ?? "completed",
      input_ref: fields.inputRef,
      output_ref: "HEAD",
      changed_paths: fields.changedPaths,
      accept_result: "pass",
      is_bugfix: false,
      complexity_escalate: false,
      ...(fields.category ? { category: fields.category } : {}),
      ...(fields.question ? { question: fields.question } : {}),
    },
    fields.outcome === "need_decision"
      ? `## 改动说明\n遇到技术选型歧义\n\n## 验证命令与真实输出\n待确认\n\n## 未完成或待决问题\n${fields.question ?? "需要确认"}\n`
      : "## 改动说明\n完成实现\n\n## 验证命令与真实输出\nexit code 0\n\n## 未完成或待决问题\n无\n",
  );
}

function makeReviewerReceipt(fields: {
  runId: string;
  contractVersion: number;
  verdict: "pass" | "changes_requested";
  p1?: number;
  defect?: string;
}): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: fields.runId,
      contract_version: fields.contractVersion,
      reviewed_ref: "HEAD",
      verdict: fields.verdict,
      p0: 0,
      p1: fields.p1 ?? (fields.verdict === "changes_requested" ? 1 : 0),
      p2: 0,
    },
    fields.verdict === "changes_requested"
      ? `## 结论\n退回\n\n## 缺陷清单\n1. P1 · ${fields.defect ?? "修复边界"}\n\n## 测试真实性与复现核查\nok\n`
      : "## 结论\n通过\n\n## 缺陷清单\n无\n\n## 测试真实性与复现核查\nok\n",
  );
}

function makeAdvisorReceipt(fields: {
  runId: string;
  contractVersion: number;
  approach?: string;
}): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: fields.runId,
      contract_version: fields.contractVersion,
      outcome: "resolved",
      chosen_approach: fields.approach ?? "采用稳定接口方案",
    },
    "## 技术取舍\n遵循既有架构\n\n## 授权裁决\n1. 在 src/app.ts 完成实现（合同范围内，无需扩权）\n",
  );
}

function makeVerifierReceipt(fields: {
  runId: string;
  contractVersion: number;
  verdict: "pass" | "fail";
}): string {
  return serializeFrontmatterMarkdown(
    {
      run_id: fields.runId,
      contract_version: fields.contractVersion,
      verified_ref: "HEAD",
      verdict: fields.verdict,
      entry_mode: "cli",
      passed_scenarios: fields.verdict === "pass" ? 1 : 0,
      failed_scenarios: fields.verdict === "pass" ? 0 : 1,
      console_errors_count: 0,
      evidence_files: [],
      scenarios: [
        {
          name: "真实入口核验",
          status: fields.verdict,
          note: fields.verdict === "pass" ? "ok" : "failed",
        },
      ],
    },
    `## 验收场景明细\n- 场景 1：${fields.verdict}\n`,
  );
}

function listRunDirs(store: KilndServer["store"], taskId: string): string[] {
  const dir = store.paths.runsDir(taskId);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function findTokenForRun(
  server: KilndServer,
  backend: FakeBackend,
  taskId: string,
  sessionRefSessionId: string,
  role: string,
): string {
  const runs = listRunDirs(server.store, taskId)
    .map((dir) => ({
      dir,
      meta: readYamlOptional(server.store.paths.runYaml(taskId, dir), RunMetaSchema),
    }))
    .filter((r) => r.meta !== null);

  const matchingSessionRuns = runs.filter(
    (r) => r.meta!.session_ref.sessionId === sessionRefSessionId && r.meta!.role === role,
  );
  const candidateRunIds = new Set(matchingSessionRuns.map((r) => r.meta!.run_id));
  const specs = backend
    .getRecordedSpecs()
    .filter((s) => s.taskId === taskId && candidateRunIds.has(s.runId));
  const lastSpec =
    specs[specs.length - 1] ??
    backend
      .getRecordedSpecs()
      .filter((s) => s.taskId === taskId && s.role === role)
      .at(-1);
  return lastSpec?.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "";
}

describe("Per-(task, stage) persistent session continuity (L1 warm + L2 disk + safety guardrails)", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  function makeTempDir(prefix = "kiln-continuity-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function initGitRepo(name: string): { repoPath: string; baseCommit: string } {
    const repoPath = makeTempDir(`kiln-cont-repo-${name}-`);
    git(["init", "-b", "main"], repoPath);
    git(["config", "user.name", "Test User"], repoPath);
    git(["config", "user.email", "test@example.com"], repoPath);
    fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoPath, "src", "app.ts"), "export const v = 0;\n");
    git(["add", "."], repoPath);
    git(["commit", "-m", "chore: initial"], repoPath);
    const baseCommit = git(["rev-parse", "HEAD"], repoPath).trim();
    return { repoPath, baseCommit };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("S1: isolates plan/implement/verify(tester)/review sessions per task and preserves warm sessions across /decide rework and pause/resume", async () => {
    const kilnHome = makeTempDir("kiln-s1-home-");
    const { repoPath, baseCommit } = initGitRepo("s1");
    const acceptCmd =
      "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('src/app.ts','utf8').includes('OK')?0:1)\"";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const fakeBackend = makeContinuityBackend();
    let pauseReviewHolding = false;

    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s1-stage-continuity-secret-0123456789",
      approvalHandler: async (req, ctx) => {
        if (req.action === "s1_pause_wait") {
          pauseReviewHolding = true;
          await ctx.backend.answer(req.id, true);
          return;
        }
        const token = findTokenForRun(
          server,
          fakeBackend,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        let md = "";
        if (req.action === "s1_plan") {
          md = makeAdvisorReceipt({ runId: ctx.runId, contractVersion: ctx.card.contract_version });
        } else if (req.action === "s1_impl_1") {
          fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'V1_OK';\n");
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
          });
        } else if (req.action === "s1_tester_1") {
          fs.writeFileSync(path.join(wtPath, "src", "app.test.ts"), "export const t = 1;\n");
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.test.ts"],
          });
        } else if (req.action === "s1_rev_1") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "changes_requested",
            defect: "补齐 FINAL_OK 逻辑",
          });
        } else if (req.action === "s1_impl_2") {
          fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'FINAL_OK';\n");
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
          });
        } else if (req.action === "s1_tester_2") {
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.test.ts"],
          });
        } else if (req.action === "s1_rev_2") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "pass",
          });
        } else if (req.action === "s1_accept") {
          md = makeVerifierReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "pass",
          });
        }
        const res = await server.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        expect(res.status).toBe(200);
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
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
    server.store.writeConfig("roster", makeFullRoster({ testerAgent: true }));
    server.store.writeConfig("limits", defaultLimits());

    // Script every stage turn for t-s1
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "codex-plan-s1" },
        { kind: "approval", action: "s1_plan", detail: "plan" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s1" && ctx.runSpec.role === "advisor",
    );
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-impl-s1" },
        { kind: "approval", action: "s1_impl_1", detail: "impl-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "pi" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "claude-test-s1" },
        { kind: "approval", action: "s1_tester_1", detail: "tester-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "claude" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "codex-rev-s1" },
        { kind: "approval", action: "s1_rev_1", detail: "rev-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1" && ctx.runSpec.role === "reviewer" && ctx.turnNumber === 1,
    );
    // Round 2 turns MUST hit send() (turnNumber === 2) on their own stage sessions!
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_impl_2", detail: "impl-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "pi" &&
        ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_tester_2", detail: "tester-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "claude" &&
        ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_rev_2", detail: "rev-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1" && ctx.runSpec.role === "reviewer" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_accept", detail: "accept" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s1" && ctx.runSpec.role === "verifier",
    );

    const now = new Date().toISOString();
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s1",
        title: "多步骤独立持久会话 + /decide & pause 保活",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "custom",
          steps: [
            { kind: "agent", stage: "plan", role: "advisor", fresh_context: false },
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            { kind: "approval", stage: "accept", show: ["report"] },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "完成 FINAL_OK 实现并通过多轮核验",
          end: "合入 main",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S1",
    );

    // Enqueue Round 3 worker+tester+review after human /decide rework!
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_impl_2", detail: "impl-3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "worker" && ctx.runSpec.agent === "pi" && ctx.turnNumber === 3,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_tester_2", detail: "tester-3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.role === "worker" && ctx.runSpec.agent === "claude" && ctx.turnNumber === 3,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_rev_2", detail: "rev-3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.role === "reviewer" &&
        (ctx.turnNumber === 3 || (ctx.turnNumber === 1 && ctx.runSpec.prompt.includes("round 3"))),
    );

    await server.start();
    // Wait until accept human approval waiting
    await waitUntil(
      () => server.store.getTaskIndex("t-s1")?.status === "waiting",
      "t-s1 waiting for human_accept",
    );

    const pending1 = server.pendingDecisions.get("t-s1");
    expect(pending1).not.toBeNull();
    // Decide opt-rework -> implement (Round 3 MUST STILL reuse warm implement session!)
    const decideRework = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s1/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending1!.id,
          option_id: "opt-rework",
          rationale: "再微调一轮实现",
        }),
      }),
    );
    expect(decideRework.status).toBe(200);

    await waitUntil(
      () =>
        server.store.getTaskIndex("t-s1")?.status === "waiting" &&
        listRunDirs(server.store, "t-s1").filter((d) => d.endsWith("-review")).length === 3,
      "t-s1 waiting after rework round",
    );

    const pending2 = server.pendingDecisions.get("t-s1");
    expect(pending2).not.toBeNull();
    // Accept and deliver
    const decideAccept = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s1/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending2!.id,
          option_id: "opt-accept-deliver",
        }),
      }),
    );
    expect(decideAccept.status).toBe(200);

    await waitUntil(() => server.store.getTaskIndex("t-s1")?.status === "done", "t-s1 done");

    const runDirs = listRunDirs(server.store, "t-s1");
    const metas = runDirs
      .map((dir) => ({
        dir,
        meta: readYamlOptional(server.store.paths.runYaml("t-s1", dir), RunMetaSchema),
      }))
      .filter((x) => x.meta !== null);

    const implMetas = metas.filter((m) => m.meta!.stage === "implement");
    const verifyMetas = metas.filter((m) => m.meta!.stage === "verify");
    const reviewMetas = metas.filter((m) => m.meta!.stage === "review");
    expect(implMetas).toHaveLength(3);
    expect(verifyMetas).toHaveLength(3);
    expect(reviewMetas).toHaveLength(3);

    // Distinct stage sessions, reused within each stage even after human /decide!
    expect(implMetas[1]!.meta!.session_reused).toBe(true);
    expect(implMetas[1]!.meta!.session_resume_mode).toBe("warm_memory");
    expect(implMetas[2]!.meta!.session_reused).toBe(true);
    expect(implMetas[2]!.meta!.session_resume_mode).toBe("warm_memory");
    expect(implMetas[2]!.meta!.session_ref.sessionId).toBe(
      implMetas[0]!.meta!.session_ref.sessionId,
    );

    expect(verifyMetas[1]!.meta!.session_reused).toBe(true);
    expect(verifyMetas[2]!.meta!.session_reused).toBe(true);
    expect(verifyMetas[1]!.meta!.session_ref.sessionId).toBe(
      verifyMetas[0]!.meta!.session_ref.sessionId,
    );

    expect(reviewMetas[1]!.meta!.session_reused).toBe(true);
    expect(reviewMetas[1]!.meta!.session_ref.sessionId).toBe(
      reviewMetas[0]!.meta!.session_ref.sessionId,
    );
    // Reviewer session stays isolated from implementer & tester
    expect(reviewMetas[0]!.meta!.session_ref.sessionId).not.toBe(
      implMetas[0]!.meta!.session_ref.sessionId,
    );
    expect(reviewMetas[0]!.meta!.session_ref.sessionId).not.toBe(
      verifyMetas[0]!.meta!.session_ref.sessionId,
    );

    // Also verify pause -> resume preserves parked warm sessions!
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-pause-s1" },
        { kind: "approval", action: "s1_impl_1", detail: "pause-i1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "pi" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_impl_2", detail: "pause-i2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "pi" &&
        ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_tester_1", detail: "pause-t1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "claude" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_tester_2", detail: "pause-t2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.agent === "claude" &&
        ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_pause_wait", detail: "pause-hold" },
        { kind: "wait_for_cancel" },
        { kind: "exit", reason: "cancelled", detail: "paused" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "reviewer" &&
        !pauseReviewHolding,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_rev_1", detail: "pause-rev-reject" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "reviewer" &&
        pauseReviewHolding &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s1_rev_2", detail: "pause-rev-pass" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s1-pause" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 2,
    );
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s1-pause",
        title: "暂停恢复保留内存热会话",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "standard_dev",
          steps: [
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "pause/resume 保留 implement 热池会话",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S1-PAUSE",
    );
    await server.orchestrator.wake();
    await waitUntil(() => pauseReviewHolding, "t-s1-pause holding in review");

    const pauseRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s1-pause/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "pause preserving warmPool" }),
      }),
    );
    expect(pauseRes.status).toBe(200);
    await waitUntil(
      () => server.store.getTaskIndex("t-s1-pause")?.status === "paused",
      "t-s1-pause paused",
    );

    const resumeRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s1-pause/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(resumeRes.status).toBe(200);
    await waitUntil(
      () => server.store.getTaskIndex("t-s1-pause")?.status === "done",
      "t-s1-pause done",
    );

    const pauseImplMetas = listRunDirs(server.store, "t-s1-pause")
      .map((dir) => readYamlOptional(server.store.paths.runYaml("t-s1-pause", dir), RunMetaSchema)!)
      .filter((m) => m?.stage === "implement");
    expect(pauseImplMetas).toHaveLength(2);
    expect(pauseImplMetas[1]!.session_reused).toBe(true);
    expect(pauseImplMetas[1]!.session_resume_mode).toBe("warm_memory");
    expect(pauseImplMetas[1]!.session_ref.sessionId).toBe(pauseImplMetas[0]!.session_ref.sessionId);
  });

  it("S2: reuses plan session for technical_ambiguity advise, but forces fresh cold advisor on deadlock", async () => {
    const kilnHome = makeTempDir("kiln-s2-home-");
    const { repoPath, baseCommit } = initGitRepo("s2");
    const acceptCmd = "node -e 'process.exit(0)'";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const fakeBackend = makeContinuityBackend();

    let adviseCount = 0;
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s2-plan-advise-secret-0123456789abcd",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          server,
          fakeBackend,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        let md = "";
        if (req.action === "s2_plan") {
          md = makeAdvisorReceipt({ runId: ctx.runId, contractVersion: ctx.card.contract_version });
        } else if (req.action === "s2_impl_need_dec") {
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
            outcome: "need_decision",
            category: "technical_ambiguity",
            question: "接口返回值用 null 还是 undefined？",
          });
        } else if (req.action === "s2_advise") {
          adviseCount += 1;
          md = makeAdvisorReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            approach: adviseCount === 1 ? "统一返回 null" : "死锁破局方案",
          });
        } else if (req.action === "s2_impl_ok") {
          const wtPath = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
          fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = null;\n");
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
          });
        } else if (req.action === "s2_rev_deadlock") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "changes_requested",
            defect: "连续相同缺陷",
          });
        } else if (req.action === "s2_rev_pass") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "pass",
          });
        }
        const res = await server.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        expect(res.status).toBe(200);
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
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
    server.store.writeConfig("roster", makeFullRoster());
    server.store.writeConfig("limits", defaultLimits({ review_rounds: 1 }));

    // 1. plan (start turn 1) -> 2. advise technical_ambiguity (send turn 2 on same plan_advise session!) -> 3. review_deadlock advise (cold!)
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "codex-plan-s2" },
        { kind: "approval", action: "s2_plan", detail: "plan" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.role === "advisor" &&
        ctx.turnNumber === 1 &&
        !ctx.runSpec.prompt.includes("死锁"),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_advise", detail: "advise-tech" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "advisor" && ctx.turnNumber === 2,
    );
    // Escalated deadlock advisor MUST cold-start a fresh advisor session (turnNumber === 1)
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_advise", detail: "advise-deadlock" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.role === "advisor" &&
        ctx.turnNumber === 1 &&
        ctx.runSpec.prompt.includes("review_deadlock"),
    );

    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_impl_need_dec", detail: "impl-need-dec" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "worker" && ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_impl_ok", detail: "impl-ok-r1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "worker" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_impl_ok", detail: "impl-ok-r2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "worker" && ctx.turnNumber === 3,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_impl_ok", detail: "impl-after-deadlock" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "worker" && ctx.turnNumber === 4,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_rev_deadlock", detail: "rev-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1 &&
        !ctx.runSpec.prompt.includes("round 3"),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_rev_deadlock", detail: "rev-2-same-defect" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "reviewer" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s2_rev_pass", detail: "rev-3-pass" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1 &&
        ctx.runSpec.prompt.includes("round 3"),
    );

    const now = new Date().toISOString();
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s2",
        title: "Plan↔Advise 复用与死锁冷隔离",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "custom",
          steps: [
            { kind: "agent", stage: "plan", role: "advisor", fresh_context: false },
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "测试 plan/advise 会话策略",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ review_rounds: 1 }),
        created_at: now,
        updated_at: now,
      },
      "# S2",
    );

    await server.start();
    await waitUntil(() => server.store.getTaskIndex("t-s2")?.status === "done", "t-s2 done");

    const metas = listRunDirs(server.store, "t-s2")
      .map((dir) => readYamlOptional(server.store.paths.runYaml("t-s2", dir), RunMetaSchema)!)
      .filter(Boolean);
    const planMeta = metas.find((m) => m.stage === "plan")!;
    const adviseMetas = metas.filter((m) => m.stage === "advise");
    expect(adviseMetas).toHaveLength(2);
    // 1st advise (technical_ambiguity) reuses plan session!
    expect(adviseMetas[0]!.session_reused).toBe(true);
    expect(adviseMetas[0]!.session_ref.sessionId).toBe(planMeta.session_ref.sessionId);
    // 2nd advise (review_deadlock / escalated dual advise) MUST start fresh cold session!
    expect(adviseMetas[1]!.session_reused).toBeUndefined();
    expect(adviseMetas[1]!.session_ref.sessionId).not.toBe(planMeta.session_ref.sessionId);
  });

  it("S3: injects cumulative diff stat on warm review round 2, forces cold review on high-risk paths & round 3, and guards readonly mutation", async () => {
    const kilnHome = makeTempDir("kiln-s3-home-");
    const { repoPath, baseCommit } = initGitRepo("s3");
    const acceptCmd = "node -e 'process.exit(0)'";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const fakeBackend = makeContinuityBackend();

    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s3-review-guard-secret-0123456789abcd",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          server,
          fakeBackend,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        let md = "";
        if (req.action.startsWith("impl_safe")) {
          fs.writeFileSync(
            path.join(wtPath, "src", "app.ts"),
            `export const v = "${req.action}";\n`,
          );
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
          });
        } else if (req.action === "impl_high_risk") {
          fs.mkdirSync(path.join(wtPath, "packages/kernel/src/server"), { recursive: true });
          fs.writeFileSync(
            path.join(wtPath, "packages/kernel/src/server/foo.ts"),
            "export const hr = 1;\n",
          );
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["packages/kernel/src/server/foo.ts"],
          });
        } else if (req.action === "rev_reject") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "changes_requested",
            defect: `defect-${ctx.runId}`,
          });
        } else if (req.action === "rev_pass") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "pass",
          });
        } else if (req.action === "rev_mutate_forbidden") {
          // Simulates an agent bypassing readOnly sandbox on warm review
          fs.writeFileSync(
            path.join(wtPath, "src", "app.ts"),
            "export const v = 'MUTATED_BY_REVIEWER';\n",
          );
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "pass",
          });
        }
        await server.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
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
    server.store.writeConfig("roster", makeFullRoster());
    server.store.writeConfig("limits", defaultLimits({ review_rounds: 3 }));

    // Task A: 3-round normal path -> r2 reuses r1 reviewer (with cumulative diff stat), r3 forces cold review!
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_safe_1", detail: "i1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-r3" && ctx.runSpec.role === "worker" && ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_safe_2", detail: "i2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-r3" && ctx.runSpec.role === "worker" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_safe_3", detail: "i3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-r3" && ctx.runSpec.role === "worker" && ctx.turnNumber === 3,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_reject", detail: "r1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-r3" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1 &&
        !ctx.runSpec.prompt.includes("round 3"),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_reject", detail: "r2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-r3" && ctx.runSpec.role === "reviewer" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_pass", detail: "r3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-r3" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1 &&
        ctx.runSpec.prompt.includes("round 3"),
    );

    const now = new Date().toISOString();
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s3-r3",
        title: "Review R2全量Diff & R3冷终审",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "standard_dev",
          steps: [
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 3,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "审查第2轮全量diff与第3轮冷终审",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**", "packages/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ review_rounds: 3 }),
        created_at: now,
        updated_at: now,
      },
      "# S3-R3",
    );

    await server.start();
    await waitUntil(() => server.store.getTaskIndex("t-s3-r3")?.status === "done", "t-s3-r3 done");

    const r3Reviews = listRunDirs(server.store, "t-s3-r3")
      .map((dir) => ({
        dir,
        meta: readYamlOptional(server.store.paths.runYaml("t-s3-r3", dir), RunMetaSchema)!,
      }))
      .filter((x) => x.meta?.stage === "review");
    expect(r3Reviews).toHaveLength(3);
    expect(r3Reviews[1]!.meta.session_reused).toBe(true);
    expect(r3Reviews[1]!.meta.session_ref.sessionId).toBe(r3Reviews[0]!.meta.session_ref.sessionId);
    const rev2Handoff = fs.readFileSync(
      server.store.paths.handoffMd("t-s3-r3", r3Reviews[1]!.dir),
      "utf8",
    );
    expect(rev2Handoff).toContain("全量变更面核查清单");
    expect(rev2Handoff).toContain("src/app.ts");
    // Round 3 MUST cold start
    expect(r3Reviews[2]!.meta.session_reused).toBeUndefined();
    expect(r3Reviews[2]!.meta.session_ref.sessionId).not.toBe(
      r3Reviews[0]!.meta.session_ref.sessionId,
    );

    // Task B: High-risk path touched -> Round 2 review MUST cold start (even with round < 3)!
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_high_risk", detail: "hr-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-hr" && ctx.runSpec.role === "worker" && ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_high_risk", detail: "hr-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-hr" && ctx.runSpec.role === "worker" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_reject", detail: "hr-rev-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-hr" &&
        ctx.runSpec.role === "reviewer" &&
        !ctx.runSpec.prompt.includes("round 2"),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_pass", detail: "hr-rev-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-hr" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.runSpec.prompt.includes("round 2"),
    );

    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s3-hr",
        title: "高风险路径审查强制冷启",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "standard_dev",
          steps: [
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "高风险路径禁止复用审查会话",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["packages/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ review_rounds: 3 }),
        created_at: now,
        updated_at: now,
      },
      "# S3-HR",
    );
    await server.orchestrator.wake();
    await waitUntil(() => server.store.getTaskIndex("t-s3-hr")?.status === "done", "t-s3-hr done");
    const hrReviews = listRunDirs(server.store, "t-s3-hr")
      .map((dir) => readYamlOptional(server.store.paths.runYaml("t-s3-hr", dir), RunMetaSchema)!)
      .filter((m) => m?.stage === "review");
    expect(hrReviews).toHaveLength(2);
    expect(hrReviews[1]!.session_reused).toBeUndefined();
    expect(hrReviews[1]!.session_ref.sessionId).not.toBe(hrReviews[0]!.session_ref.sessionId);

    // Task C: Warm reused review mutates worktree -> blocked by readOnly mutation guard!
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_safe_1", detail: "mut-i1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-mut" && ctx.runSpec.role === "worker" && ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "impl_safe_2", detail: "mut-i2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-mut" && ctx.runSpec.role === "worker" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_reject", detail: "mut-r1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-mut" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "rev_mutate_forbidden", detail: "mut-r2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s3-mut" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 2,
    );
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s3-mut",
        title: "热审查只读防篡改护栏",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "standard_dev",
          steps: [
            {
              kind: "loop",
              max_rounds: 2,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "拦截热复用审查改工作树",
          end: "拦截",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ retries_per_stage: 0, review_rounds: 2 }),
        created_at: now,
        updated_at: now,
      },
      "# S3-MUT",
    );
    await server.orchestrator.wake();
    await waitUntil(
      () => server.store.getTaskIndex("t-s3-mut")?.status === "waiting",
      "t-s3-mut blocked in waiting",
    );
    const pendingMut = server.pendingDecisions.get("t-s3-mut");
    expect(pendingMut).not.toBeNull();
  });

  it("S4 & S5: falls back to L2 disk_resume across daemon restart, gracefully downgrades on SessionResumeUnavailableError, and keeps accept cold", async () => {
    const kilnHome = makeTempDir("kiln-s4-home-");
    const { repoPath, baseCommit } = initGitRepo("s4");
    const acceptCmd =
      "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('src/app.ts','utf8').includes('DISK_RESUMED')?0:1)\"";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const fakeBackend1 = makeContinuityBackend();

    const makeServerWithHandler = (backend: FakeBackend) => {
      const srv = new KilndServer({
        kilnHome,
        host: "127.0.0.1",
        port: 0,
        publicDir: null,
        enableOrchestrator: true,
        tokenSecret: "s4-disk-resume-secret-0123456789abc",
        approvalHandler: async (req, ctx) => {
          const token = findTokenForRun(
            srv,
            backend,
            ctx.taskId,
            req.sessionRef.sessionId,
            ctx.role,
          );
          const wtPath = path.join(srv.store.paths.workspaceDir(ctx.taskId), "worktree");
          let md = "";
          if (req.action === "s4_impl_fail") {
            fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'STEP1';\n");
            md = makeWorkerReceipt({
              runId: ctx.runId,
              contractVersion: ctx.card.contract_version,
              inputRef: baseCommit,
              changedPaths: ["src/app.ts"],
            });
          } else if (req.action === "s4_impl_pass") {
            fs.writeFileSync(
              path.join(wtPath, "src", "app.ts"),
              "export const v = 'DISK_RESUMED';\n",
            );
            md = makeWorkerReceipt({
              runId: ctx.runId,
              contractVersion: ctx.card.contract_version,
              inputRef: baseCommit,
              changedPaths: ["src/app.ts"],
            });
          } else if (req.action === "s4_rev_pass") {
            md = makeReviewerReceipt({
              runId: ctx.runId,
              contractVersion: ctx.card.contract_version,
              verdict: "pass",
            });
          } else if (req.action === "s4_accept_fail") {
            md = makeVerifierReceipt({
              runId: ctx.runId,
              contractVersion: ctx.card.contract_version,
              verdict: "fail",
            });
          } else if (req.action === "s4_accept_pass") {
            md = makeVerifierReceipt({
              runId: ctx.runId,
              contractVersion: ctx.card.contract_version,
              verdict: "pass",
            });
          }
          await srv.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: md }),
          });
          await ctx.backend.answer(req.id, true);
        },
      });
      srv.backendRegistry.register(backend);
      return srv;
    };

    const server1 = makeServerWithHandler(fakeBackend1);
    server1.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    server1.store.writeConfig("roster", makeFullRoster());
    server1.store.writeConfig("limits", defaultLimits({ retries_per_stage: 2 }));

    fakeBackend1.enqueueScript(
      [
        {
          kind: "session_bound",
          providerSessionId: "pi-native-disk-1",
          providerSessionPath: "/tmp/pi-s4.jsonl",
        },
        { kind: "context_window", usedTokens: 20_000, contextWindowTokens: 200_000, percent: 10 },
        { kind: "approval", action: "s4_impl_fail", detail: "r1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s4" && ctx.runSpec.role === "worker",
    );

    const now = new Date().toISOString();
    server1.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s4",
        title: "跨重启 L2 磁盘恢复 & accept 永远冷启",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "full_delivery",
          steps: [
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 3,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            { kind: "agent", stage: "accept", role: "verifier", fresh_context: true },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "测试跨重启磁盘恢复及 accept 隔离",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ retries_per_stage: 2 }),
        created_at: now,
        updated_at: now,
      },
      "# S4",
    );

    await server1.start();
    // Wait until round 1 implement finishes & round 2 implement is queued/about to start
    await waitUntil(
      () =>
        listRunDirs(server1.store, "t-s4").some((d) => d === "001-implement") &&
        fs.existsSync(server1.store.paths.receiptMd("t-s4", "001-implement")),
      "001-implement completed on server1",
    );
    await server1.stop();

    // Restart with fresh server2 (empty RAM warmPool!):
    // - 002-implement picks up L2 disk_resume for pi-native-disk-1!
    // - After accept r1 fails, implement r3 & review r2 reuse L1 warm sessions, while accept r2 MUST remain cold!
    const fakeBackend2 = makeContinuityBackend();
    const server2 = makeServerWithHandler(fakeBackend2);
    servers.push(server2);

    fakeBackend2.enqueueScript(
      [
        { kind: "approval", action: "s4_impl_pass", detail: "impl-resumed" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4" && ctx.runSpec.role === "worker" && ctx.turnNumber === 1,
    );
    fakeBackend2.enqueueScript(
      [
        { kind: "approval", action: "s4_impl_pass", detail: "impl-after-accept-fail" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4" && ctx.runSpec.role === "worker" && ctx.turnNumber === 2,
    );
    fakeBackend2.enqueueScript(
      [
        { kind: "approval", action: "s4_rev_pass", detail: "rev-pass-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4" && ctx.runSpec.role === "reviewer" && ctx.turnNumber === 1,
    );
    fakeBackend2.enqueueScript(
      [
        { kind: "approval", action: "s4_rev_pass", detail: "rev-pass-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4" && ctx.runSpec.role === "reviewer" && ctx.turnNumber === 2,
    );
    // accept r1 fail -> routes back to implement -> rev pass -> accept r2 MUST be cold!
    fakeBackend2.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "claude-accept-r1" },
        { kind: "approval", action: "s4_accept_fail", detail: "accept-fail" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4" &&
        ctx.runSpec.role === "verifier" &&
        !ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );
    fakeBackend2.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "claude-accept-r2" },
        { kind: "approval", action: "s4_accept_pass", detail: "accept-pass" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4" &&
        ctx.runSpec.role === "verifier" &&
        ctx.runSpec.prompt.includes("上轮真实验收失败现场"),
    );

    await server2.start();
    await waitUntil(
      () => server2.store.getTaskIndex("t-s4")?.status === "done",
      "t-s4 done after restart",
    );

    const metas = listRunDirs(server2.store, "t-s4")
      .map((dir) => readYamlOptional(server2.store.paths.runYaml("t-s4", dir), RunMetaSchema)!)
      .filter(Boolean);
    const implMetas = metas.filter((m) => m.stage === "implement");
    const impl2 = implMetas[1]!;
    expect(impl2.session_reused).toBe(true);
    expect(impl2.session_resume_mode).toBe("disk_resume");
    expect(impl2.parent_run_id).toBe(metas[0]!.run_id);

    const diskSpec = fakeBackend2
      .getRecordedSpecs()
      .find((s) => s.taskId === "t-s4" && s.runId === impl2.run_id)!;
    expect(diskSpec.resumeSession).toEqual({
      providerSessionId: "pi-native-disk-1",
      providerSessionPath: "/tmp/pi-s4.jsonl",
    });

    // After accept fail rework, round 3 implement & round 2 review stay warm
    expect(implMetas[2]!.session_reused).toBe(true);
    expect(implMetas[2]!.session_resume_mode).toBe("warm_memory");

    // S5: Both accept runs MUST stay cold (freshContext: true, no resumeSession, no session_reused)
    const acceptSpecs = fakeBackend2
      .getRecordedSpecs()
      .filter((s) => s.taskId === "t-s4" && s.role === "verifier");
    const acceptMetas = metas.filter((m) => m.stage === "accept");
    expect(acceptSpecs).toHaveLength(2);
    expect(acceptSpecs[0]!.freshContext).toBe(true);
    expect(acceptSpecs[1]!.freshContext).toBe(true);
    expect(acceptSpecs[1]!.resumeSession).toBeUndefined();
    expect(acceptMetas[1]!.session_reused).toBeUndefined();

    // S4 graceful downgrade when L2 resumeSession throws SessionResumeUnavailableError -> falls back cleanly to L3 cold start!
    const origStart = fakeBackend2.start.bind(fakeBackend2);
    let resumeAttempted = false;
    vi.spyOn(fakeBackend2, "start").mockImplementation(async (spec) => {
      if (spec.taskId === "t-s4-fallback" && spec.resumeSession) {
        resumeAttempted = true;
        throw new SessionResumeUnavailableError(spec.agent, "unsupported resume");
      }
      return await origStart(spec);
    });
    const origProbe = fakeBackend2.probe.bind(fakeBackend2);
    vi.spyOn(fakeBackend2, "probe").mockImplementation(async (ref) => {
      const res = await origProbe(ref);
      const rec = fakeBackend2.getRecordedSpecs().find((s) => s.taskId === "t-s4-fallback");
      if (rec && listRunDirs(server2.store, "t-s4-fallback").length === 1) {
        return { ...res, alive: false, status: "closed" };
      }
      return res;
    });
    // Force L1 miss by probing closed on run 1 so round 2 attempts L2 disk_resume and downgrades to L3 cold start
    fakeBackend2.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-native-fb-1" },
        { kind: "approval", action: "s4_impl_fail", detail: "fb-r1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4-fallback" &&
        ctx.runSpec.role === "worker" &&
        !ctx.runSpec.prompt.includes("上轮门禁失败摘要"),
    );
    fakeBackend2.enqueueScript(
      [
        { kind: "approval", action: "s4_impl_pass", detail: "fb-r2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s4-fallback" &&
        ctx.runSpec.role === "worker" &&
        ctx.runSpec.prompt.includes("上轮门禁失败摘要"),
    );
    fakeBackend2.enqueueScript(
      [
        { kind: "approval", action: "s4_rev_pass", detail: "fb-rev" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s4-fallback" && ctx.runSpec.role === "reviewer",
    );

    server2.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s4-fallback",
        title: "磁盘恢复不支持时平滑回退冷启",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "standard_dev",
          steps: [
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "不支持恢复时回退 L3",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S4-FALLBACK",
    );
    await server2.orchestrator.wake();

    await waitUntil(
      () => server2.store.getTaskIndex("t-s4-fallback")?.status === "done",
      "t-s4-fallback done via L3 cold fallback",
    );
    expect(resumeAttempted).toBe(true);
    const fbImpl1 = readYamlOptional(
      server2.store.paths.runYaml("t-s4-fallback", "001-implement"),
      RunMetaSchema,
    )!;
    const fbImpl2 = readYamlOptional(
      server2.store.paths.runYaml("t-s4-fallback", "002-implement"),
      RunMetaSchema,
    )!;
    // After fallback, RUN.yaml & HANDOFF.md reflect cold start AND rotate kilnSessionKey cleanly!
    expect(fbImpl2.session_reused).toBeUndefined();
    expect(fbImpl2.session_resume_mode).toBeUndefined();
    expect(fbImpl2.session_ref.meta?.kilnSessionKey).toBeTruthy();
    expect(fbImpl2.session_ref.meta?.kilnSessionKey).not.toBe(
      fbImpl1.session_ref.meta?.kilnSessionKey,
    );
  });

  it("S6 (P1 review regressions): blocks review reuse across /decide when high-risk path committed earlier, isolates workflow_patched L2 disk segment, and evicts warmPool on /decide(cancel) & /complete", async () => {
    const kilnHome = makeTempDir("kiln-s6-home-");
    const { repoPath, baseCommit } = initGitRepo("s6");
    const acceptCmd = "node -e 'process.exit(0)'";
    const snap = computeFrozenSnapshot(repoPath, [], acceptCmd);
    const fakeBackend = makeContinuityBackend();

    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s6-regression-secret-0123456789abcde",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          server,
          fakeBackend,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(server.store.paths.workspaceDir(ctx.taskId), "worktree");
        let md = "";
        if (req.action === "s6_impl_hr") {
          fs.mkdirSync(path.join(wtPath, "packages/kernel/src/server"), { recursive: true });
          fs.writeFileSync(
            path.join(wtPath, "packages/kernel/src/server/hr.ts"),
            "export const h = 1;\n",
          );
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["packages/kernel/src/server/hr.ts"],
          });
        } else if (req.action === "s6_impl_safe") {
          fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 's6-safe';\n");
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
          });
        } else if (req.action === "s6_rev_pass") {
          md = makeReviewerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            verdict: "pass",
          });
        } else if (req.action === "s6_impl_need_dec") {
          fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'need-dec';\n");
          md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
            outcome: "need_decision",
            category: "scope_clarification",
            question: "是否保留外部动作选项？",
          });
        }
        const res = await server.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        expect(res.status).toBe(200);
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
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
    server.store.writeConfig("roster", makeFullRoster());
    server.store.writeConfig("limits", defaultLimits({ review_rounds: 3 }));

    // 1. P1 #2: Task A commits high-risk path in Round 1 -> /decide(opt-rework) -> edits src/app.ts -> Round 2 review MUST cold start!
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s6_impl_hr", detail: "hr1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s6-hr-dec" &&
        ctx.runSpec.role === "worker" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s6_impl_safe", detail: "safe2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s6-hr-dec" &&
        ctx.runSpec.role === "worker" &&
        ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s6_rev_pass", detail: "rev1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s6-hr-dec" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s6_rev_pass", detail: "rev2-cold" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s6-hr-dec" &&
        ctx.runSpec.role === "reviewer" &&
        ctx.turnNumber === 1,
    );
    const now = new Date().toISOString();
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s6-hr-dec",
        title: "跨 decide 高风险路径审查强制冷启",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "custom",
          steps: [
            {
              kind: "loop",
              max_rounds: 3,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            { kind: "approval", stage: "accept", show: ["report"] },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "decide 后高风险路径冷审",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**", "packages/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ review_rounds: 3 }),
        created_at: now,
        updated_at: now,
      },
      "# S6-HR",
    );

    await server.start();
    await waitUntil(
      () => server.store.getTaskIndex("t-s6-hr-dec")?.status === "waiting",
      "t-s6-hr-dec wait 1",
    );
    const dec1 = server.pendingDecisions.get("t-s6-hr-dec")!;
    await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s6-hr-dec/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: dec1.id,
          option_id: "opt-rework",
          rationale: "safe rework",
        }),
      }),
    );
    await waitUntil(
      () =>
        server.store.getTaskIndex("t-s6-hr-dec")?.status === "waiting" &&
        listRunDirs(server.store, "t-s6-hr-dec").filter((d) => d.endsWith("-review")).length === 2,
      "t-s6-hr-dec wait 2",
    );
    const dec2 = server.pendingDecisions.get("t-s6-hr-dec")!;
    await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s6-hr-dec/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision_id: dec2.id, option_id: "opt-accept-deliver" }),
      }),
    );
    await waitUntil(
      () => server.store.getTaskIndex("t-s6-hr-dec")?.status === "done",
      "t-s6-hr-dec done",
    );
    const hrDecReviews = listRunDirs(server.store, "t-s6-hr-dec")
      .map((dir) =>
        readYamlOptional(server.store.paths.runYaml("t-s6-hr-dec", dir), RunMetaSchema)!,
      )
      .filter((m) => m?.stage === "review");
    expect(hrDecReviews).toHaveLength(2);
    expect(hrDecReviews[1]!.session_reused).toBeUndefined();
    expect(hrDecReviews[1]!.session_continuity).toBe("cold");
    expect(hrDecReviews[1]!.session_ref.sessionId).not.toBe(hrDecReviews[0]!.session_ref.sessionId);

    // 2. P1 #4: /decide(cancel) & /complete immediately evict parked warm sessions
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-cancel-s6" },
        { kind: "approval", action: "s6_impl_safe", detail: "impl-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s6-cancel" &&
        ctx.runSpec.role === "worker" &&
        ctx.turnNumber === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s6_impl_need_dec", detail: "need-dec" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s6-cancel" &&
        ctx.runSpec.role === "worker" &&
        ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "approval", action: "s6_rev_pass", detail: "rev-reject" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s6-cancel" && ctx.runSpec.role === "reviewer",
    );
    // Use human_accept to put t-s6-cancel in waiting after implement parks in warmPool!
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s6-cancel",
        title: "/decide cancel 立即回收热池",
        space: "kiln",
        priority: "P1",
        track: "L1",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "cancel 驱逐热池",
          end: "取消",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S6-CANCEL",
    );
    const cancelSpy = vi.spyOn(fakeBackend, "cancel");
    await server.orchestrator.wake();
    await waitUntil(
      () => server.store.getTaskIndex("t-s6-cancel")?.status === "waiting",
      "t-s6-cancel wait",
    );
    const cancelImplMeta = readYamlOptional(
      server.store.paths.runYaml("t-s6-cancel", "001-implement"),
      RunMetaSchema,
    )!;
    // Before /decide(cancel), parked warm session is idle/alive and cancel was not called yet
    expect((await fakeBackend.probe(cancelImplMeta.session_ref)).alive).toBe(true);
    expect(
      cancelSpy.mock.calls.some(
        (args) => args[0].sessionId === cancelImplMeta.session_ref.sessionId,
      ),
    ).toBe(false);
    const decCancel = server.pendingDecisions.get("t-s6-cancel")!;
    const cancelDecRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s6-cancel/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision_id: decCancel.id, option_id: "opt-cancel" }),
      }),
    );
    expect(cancelDecRes.status).toBe(200);
    // Warm session MUST be evicted immediately upon /decide(cancel)!
    await waitUntil(
      () =>
        cancelSpy.mock.calls.some(
          (args) => args[0].sessionId === cancelImplMeta.session_ref.sessionId,
        ),
      "t-s6-cancel warm session evicted",
    );

    // 2b. P1 #4: POST /api/tasks/:id/complete also immediately evicts parked warm sessions
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-complete-s6" },
        { kind: "approval", action: "s6_impl_safe", detail: "complete-impl" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s6-complete" && ctx.runSpec.role === "worker",
    );
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s6-complete",
        title: "/complete 立即回收热池",
        space: "kiln",
        priority: "P1",
        track: "L1",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "complete 驱逐热池",
          end: "完成",
          accept_cmd: acceptCmd,
          accept_files_hash: snap.hash,
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: true,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S6-COMPLETE",
    );
    await server.orchestrator.wake();
    await waitUntil(
      () => server.store.getTaskIndex("t-s6-complete")?.status === "waiting",
      "t-s6-complete wait",
    );
    const completeImplMeta = readYamlOptional(
      server.store.paths.runYaml("t-s6-complete", "001-implement"),
      RunMetaSchema,
    )!;
    expect((await fakeBackend.probe(completeImplMeta.session_ref)).alive).toBe(true);
    expect(
      cancelSpy.mock.calls.some(
        (args) => args[0].sessionId === completeImplMeta.session_ref.sessionId,
      ),
    ).toBe(false);
    const activeExtDec = server.pendingDecisions.get("t-s6-complete")!;
    const extDec = {
      id: activeExtDec.id,
      task_id: "t-s6-complete",
      contract_version: 1,
      reason: "external_wait",
      category: "external_action" as const,
      question: "等待外部响应",
      options: [
        { id: "opt-ext", label: "转外部", action: "return_external" as const, recommended: true },
      ],
      created_at: new Date().toISOString(),
    };
    server.stateMachine.applyDecision({
      taskId: "t-s6-complete",
      decision: extDec,
      optionId: "opt-ext",
      decider: "human",
    });
    const compRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s6-complete/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliver_ref: "pr#99" }),
      }),
    );
    expect(compRes.status).toBe(200);
    await waitUntil(
      () =>
        cancelSpy.mock.calls.some(
          (args) => args[0].sessionId === completeImplMeta.session_ref.sessionId,
        ),
      "t-s6-complete warm session evicted",
    );

    // 3. P1 #1: workflow_patched resets segment boundary for L2 disk_resume across daemon restart
    const fakeBackendPatch = makeContinuityBackend();
    const kilnHomePatch = makeTempDir("kiln-s6-patch-");
    const srvPatch1 = new KilndServer({
      kilnHome: kilnHomePatch,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s6-patch-secret-0123456789abcdef",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          srvPatch1,
          fakeBackendPatch,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(srvPatch1.store.paths.workspaceDir(ctx.taskId), "worktree");
        fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'patch';\n");
        const md = makeWorkerReceipt({
          runId: ctx.runId,
          contractVersion: ctx.card.contract_version,
          inputRef: baseCommit,
          changedPaths: ["src/app.ts"],
        });
        await srvPatch1.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        await ctx.backend.answer(req.id, true);
      },
    });
    srvPatch1.backendRegistry.register(fakeBackendPatch);
    srvPatch1.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    srvPatch1.store.writeConfig("roster", makeFullRoster());
    srvPatch1.store.writeConfig("limits", defaultLimits());
    fakeBackendPatch.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-pre-patch-1" },
        { kind: "approval", action: "p1", detail: "pre-patch" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s6-patch",
    );
    srvPatch1.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s6-patch",
        title: "workflow_patched 分段阻断跨段 L2 恢复",
        space: "kiln",
        priority: "P1",
        track: "L1",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "quick",
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "workflow_patched 不跨段复用",
          end: "完成",
          accept_cmd:
            "node -e \"const fs=require('fs'); process.exit(fs.readFileSync('src/app.ts','utf8').includes('after-patch')?0:1)\"",
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S6-PATCH",
    );
    await srvPatch1.start();
    await waitUntil(
      () =>
        listRunDirs(srvPatch1.store, "t-s6-patch").includes("001-implement") &&
        fs.existsSync(srvPatch1.store.paths.receiptMd("t-s6-patch", "001-implement")),
      "001-implement done before workflow_patched",
    );
    await srvPatch1.stop();

    const fakeBackendPatch2 = makeContinuityBackend();
    const srvPatch2 = new KilndServer({
      kilnHome: kilnHomePatch,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s6-patch-secret-0123456789abcdef",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          srvPatch2,
          fakeBackendPatch2,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(srvPatch2.store.paths.workspaceDir(ctx.taskId), "worktree");
        fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'after-patch';\n");
        const md = makeWorkerReceipt({
          runId: ctx.runId,
          contractVersion: ctx.card.contract_version,
          inputRef: baseCommit,
          changedPaths: ["src/app.ts"],
        });
        await srvPatch2.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srvPatch2);
    srvPatch2.backendRegistry.register(fakeBackendPatch2);
    fakeBackendPatch2.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-post-patch-2" },
        { kind: "approval", action: "p2", detail: "post-patch" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s6-patch",
    );
    // Append workflow_patched event before restart -> segment resets -> 002-implement MUST cold start (no resumeSession)!
    srvPatch2.store.appendStateEvent("t-s6-patch", {
      type: "workflow_patched",
      at: new Date().toISOString(),
      run_id: "run-adv-s6",
      contract_version: 1,
      preserved_prefix_steps: 0,
      new_total_steps: 3,
      resume_stage: "implement",
      resume_step_index: 0,
      rationale: "重新编排实施步骤",
    });
    await srvPatch2.start();
    await waitUntil(
      () => srvPatch2.store.getTaskIndex("t-s6-patch")?.status === "done",
      "t-s6-patch done",
    );
    const postPatchMeta = readYamlOptional(
      srvPatch2.store.paths.runYaml("t-s6-patch", "002-implement"),
      RunMetaSchema,
    )!;
    expect(postPatchMeta.session_reused).toBeUndefined();
    expect(postPatchMeta.session_resume_mode).toBeUndefined();
    const postPatchSpec = fakeBackendPatch2
      .getRecordedSpecs()
      .find((s) => s.taskId === "t-s6-patch" && s.runId === postPatchMeta.run_id)!;
    expect(postPatchSpec.resumeSession).toBeUndefined();
  });

  it("S7 (Round 3 review regressions): enforces 60% context & readonly-mutation L2 barriers and sums pre-/decide(resume) priorCumulativeUsage across restart", async () => {
    // 1. 60% context watermark barrier: Run 1 (<60%) -> Run 2 (65%, evicted from L1) -> Run 3 MUST cold start (must NOT skip Run 2 to resume Run 1)
    const kilnHome = makeTempDir("kiln-s7-home-");
    const { repoPath, baseCommit } = initGitRepo("s7-ctx");
    const fakeBackend = makeContinuityBackend();
    let ctxRunCount = 0;
    const srv1 = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s7-secret-0123456789abcdef0123",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          srv1,
          fakeBackend,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(srv1.store.paths.workspaceDir(ctx.taskId), "worktree");
        if (ctx.taskId === "t-s7-ctx60") {
          ctxRunCount += 1;
          const marker =
            ctxRunCount === 1
              ? "export const v = 'fail-code-1';\n"
              : ctxRunCount === 2
                ? "export const v = 'fail-code-2';\n"
                : "export const v = 'ctx-pass';\n";
          fs.writeFileSync(path.join(wtPath, "src", "app.ts"), marker);
          const md = makeWorkerReceipt({
            runId: ctx.runId,
            contractVersion: ctx.card.contract_version,
            inputRef: baseCommit,
            changedPaths: ["src/app.ts"],
          });
          await srv1.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: md }),
          });
          await ctx.backend.answer(req.id, true);
          return;
        }
        if (ctx.taskId === "t-s7-ro-mut") {
          if (ctx.role === "worker") {
            fs.writeFileSync(path.join(wtPath, "src", "app.ts"), "export const v = 'ro-impl';\n");
            const md = makeWorkerReceipt({
              runId: ctx.runId,
              contractVersion: ctx.card.contract_version,
              inputRef: baseCommit,
              changedPaths: ["src/app.ts"],
            });
            await srv1.invokeMcpRpc({
              method: "POST",
              url: "/rpc/mcp/wb_submit_receipt",
              headers: { Authorization: `Bearer ${token}` },
              rawBody: JSON.stringify({ markdown: md }),
            });
          } else if (ctx.role === "reviewer") {
            const revDirs = listRunDirs(srv1.store, "t-s7-ro-mut").filter((d) =>
              d.endsWith("-review"),
            );
            if (revDirs.length === 1) {
              // First review mutates worktree while submitting changes_requested
              fs.writeFileSync(
                path.join(wtPath, "src", "stray-review-edit.ts"),
                "export const bad = 1;\n",
              );
              const md = makeReviewerReceipt({
                runId: ctx.runId,
                contractVersion: ctx.card.contract_version,
                verdict: "changes_requested",
                defect: "read-only review mutated workspace",
              });
              await srv1.invokeMcpRpc({
                method: "POST",
                url: "/rpc/mcp/wb_submit_receipt",
                headers: { Authorization: `Bearer ${token}` },
                rawBody: JSON.stringify({ markdown: md }),
              });
            } else {
              const md = makeReviewerReceipt({
                runId: ctx.runId,
                contractVersion: ctx.card.contract_version,
                verdict: "pass",
              });
              await srv1.invokeMcpRpc({
                method: "POST",
                url: "/rpc/mcp/wb_submit_receipt",
                headers: { Authorization: `Bearer ${token}` },
                rawBody: JSON.stringify({ markdown: md }),
              });
            }
          }
          await ctx.backend.answer(req.id, true);
        }
      },
    });
    servers.push(srv1);
    srv1.backendRegistry.register(fakeBackend);
    srv1.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    srv1.store.writeConfig("roster", makeFullRoster());
    srv1.store.writeConfig("limits", defaultLimits());

    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-ctx-1" },
        { kind: "context_window", usedTokens: 40_000, contextWindowTokens: 100_000, percent: 40 },
        { kind: "approval", action: "c1", detail: "impl-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-ctx60" && ctx.turnNumber === 1 && ctxRunCount === 0,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "context_window", usedTokens: 65_000, contextWindowTokens: 100_000, percent: 65 },
        { kind: "approval", action: "c2", detail: "impl-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-ctx60" && ctx.turnNumber === 2,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-ctx-3-cold" },
        { kind: "context_window", usedTokens: 10_000, contextWindowTokens: 100_000, percent: 10 },
        { kind: "approval", action: "c3", detail: "impl-3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-ctx60" && ctx.turnNumber === 1 && ctxRunCount >= 2,
    );

    const now = new Date().toISOString();
    srv1.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s7-ctx60",
        title: "60% 上下文上限不可跨越屏障",
        space: "kiln",
        priority: "P1",
        track: "L1",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "quick",
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "超过 60% 水位后不得回退复用更早轮次",
          end: "完成",
          accept_cmd:
            "node -e \"const s=require('fs').readFileSync('src/app.ts','utf8'); if(s.includes('ctx-pass')) process.exit(0); if(s.includes('fail-code-2')) process.exit(2); process.exit(1);\"",
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ retries_per_stage: 3 }),
        created_at: now,
        updated_at: now,
      },
      "# S7-CTX60",
    );

    await srv1.start();
    await waitUntil(
      () => srv1.store.getTaskIndex("t-s7-ctx60")?.status === "done",
      "t-s7-ctx60 done",
    );

    const ctxImpl1 = readYamlOptional(
      srv1.store.paths.runYaml("t-s7-ctx60", "001-implement"),
      RunMetaSchema,
    )!;
    const ctxImpl2 = readYamlOptional(
      srv1.store.paths.runYaml("t-s7-ctx60", "002-implement"),
      RunMetaSchema,
    )!;
    const ctxImpl3 = readYamlOptional(
      srv1.store.paths.runYaml("t-s7-ctx60", "003-implement"),
      RunMetaSchema,
    )!;
    expect(ctxImpl2.session_reused).toBe(true);
    expect(ctxImpl2.session_resume_mode).toBe("warm_memory");
    expect(ctxImpl3.session_reused).toBeUndefined();
    expect(ctxImpl3.session_resume_mode).toBeUndefined();
    expect(ctxImpl3.session_ref.sessionId).not.toBe(ctxImpl1.session_ref.sessionId);
    const ctxImpl3Spec = fakeBackend
      .getRecordedSpecs()
      .find((s) => s.taskId === "t-s7-ctx60" && s.runId === ctxImpl3.run_id)!;
    expect(ctxImpl3Spec.resumeSession).toBeUndefined();

    // 2. Read-only workspace mutation in reviewer marks run cold so retry never L1/L2 resumes mutating session
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-ro-impl" },
        { kind: "approval", action: "ro-i", detail: "impl" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-ro-mut" && ctx.runSpec.role === "worker",
    );
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "codex-ro-mut-1" },
        { kind: "approval", action: "ro-r1", detail: "mutated review" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s7-ro-mut" &&
        ctx.runSpec.role === "reviewer" &&
        listRunDirs(srv1.store, "t-s7-ro-mut").filter((d) => d.endsWith("-review")).length === 1,
    );
    fakeBackend.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "codex-ro-clean-2" },
        { kind: "approval", action: "ro-r2", detail: "clean retry review" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) =>
        ctx.runSpec.taskId === "t-s7-ro-mut" &&
        ctx.runSpec.role === "reviewer" &&
        listRunDirs(srv1.store, "t-s7-ro-mut").filter((d) => d.endsWith("-review")).length === 2,
    );

    srv1.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s7-ro-mut",
        title: "只读阶段越权写盘后强制冷启阻断复用",
        space: "kiln",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "standard_dev",
          steps: [
            {
              kind: "loop",
              max_rounds: 2,
              stuck_threshold: 2,
              steps: [
                { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
                { kind: "gate", stage: "verify", check: "full" },
                { kind: "agent", stage: "review", role: "reviewer", fresh_context: false },
              ],
            },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "测试只读越权后冷隔离",
          end: "完成",
          accept_cmd: 'node -e "process.exit(0)"',
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits({ retries_per_stage: 2 }),
        created_at: now,
        updated_at: now,
      },
      "# S7-RO-MUT",
    );

    await waitUntil(
      () =>
        listRunDirs(srv1.store, "t-s7-ro-mut").includes("003-review") &&
        fs.existsSync(srv1.store.paths.receiptMd("t-s7-ro-mut", "003-review")) &&
        srv1.store.getTaskIndex("t-s7-ro-mut")?.status === "waiting",
      "t-s7-ro-mut retried review finished and halted cleanly at dirty worktree deliver",
    );
    await srv1.stop();
    const roRev1 = readYamlOptional(
      srv1.store.paths.runYaml("t-s7-ro-mut", "002-review"),
      RunMetaSchema,
    )!;
    const roRev2 = readYamlOptional(
      srv1.store.paths.runYaml("t-s7-ro-mut", "003-review"),
      RunMetaSchema,
    )!;
    expect(roRev1.session_continuity).toBe("cold");
    expect(roRev2.session_reused).toBeUndefined();
    expect(roRev2.session_resume_mode).toBeUndefined();
    expect(roRev2.session_ref.sessionId).not.toBe(roRev1.session_ref.sessionId);

    // 3. Cross-/decide(resume) + daemon restart L2 disk_resume sums pre- and post-/decide usage into priorCumulativeUsage
    const kilnHomeDec = makeTempDir("kiln-s7-dec-home-");
    const { repoPath: repoPathDec, baseCommit: baseCommitDec } = initGitRepo("s7-dec");
    const fakeDec1 = makeContinuityBackend();
    const srvDec1 = new KilndServer({
      kilnHome: kilnHomeDec,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s7-dec-secret-0123456789abcd",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          srvDec1,
          fakeDec1,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(srvDec1.store.paths.workspaceDir(ctx.taskId), "worktree");
        fs.writeFileSync(
          path.join(wtPath, "src", "app.ts"),
          `export const v = 'dec-${ctx.runId}';\n`,
        );
        const md = makeWorkerReceipt({
          runId: ctx.runId,
          contractVersion: ctx.card.contract_version,
          inputRef: baseCommitDec,
          changedPaths: ["src/app.ts"],
        });
        await srvDec1.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srvDec1);
    srvDec1.backendRegistry.register(fakeDec1);
    srvDec1.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoPathDec,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    srvDec1.store.writeConfig("roster", makeFullRoster());
    srvDec1.store.writeConfig("limits", defaultLimits());

    fakeDec1.enqueueScript(
      [
        { kind: "session_bound", providerSessionId: "pi-dec-thread-1" },
        {
          kind: "usage",
          inputTokens: 1200,
          cachedInputTokens: 100,
          outputTokens: 300,
        },
        { kind: "approval", action: "d1", detail: "impl-1" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-dec-l2" && ctx.turnNumber === 1,
    );
    fakeDec1.enqueueScript(
      [
        {
          kind: "usage",
          inputTokens: 800,
          cachedInputTokens: 200,
          outputTokens: 200,
        },
        { kind: "approval", action: "d2", detail: "impl-2" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-dec-l2" && ctx.turnNumber === 2,
    );

    srvDec1.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-s7-dec-l2",
        title: "跨 /decide(resume) 与重启累计 usage 对账",
        space: "kiln",
        priority: "P1",
        track: "L1",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        workflow: {
          schema_version: 1,
          preset: "custom",
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            { kind: "approval", stage: "accept", show: ["report"] },
            {
              kind: "command",
              stage: "deliver",
              apply_staged: false,
              run_deliver_cmd: false,
              verify_sha256: false,
              final_accept_gate: false,
            },
          ],
        },
        contract_version: 1,
        contract: {
          goal: "跨 decide(resume) 重启后 L2 priorCumulativeUsage 完整",
          end: "完成",
          accept_cmd: 'node -e "process.exit(0)"',
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: defaultCardLimits(),
        created_at: now,
        updated_at: now,
      },
      "# S7-DEC-L2",
    );

    await srvDec1.start();
    await waitUntil(
      () => srvDec1.store.getTaskIndex("t-s7-dec-l2")?.status === "waiting",
      "t-s7-dec-l2 waiting after round 1",
    );
    const dec1 = srvDec1.pendingDecisions.get("t-s7-dec-l2")!;
    const decRes1 = await srvDec1.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s7-dec-l2/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: dec1.id,
          option_id: "opt-rework",
          rationale: "第一轮退回保留 L1",
        }),
      }),
    );
    expect(decRes1.status).toBe(200);
    await waitUntil(
      () =>
        srvDec1.store.getTaskIndex("t-s7-dec-l2")?.status === "waiting" &&
        listRunDirs(srvDec1.store, "t-s7-dec-l2").includes("002-implement"),
      "t-s7-dec-l2 waiting after L1 round 2",
    );
    await srvDec1.stop();

    const fakeDec2 = makeContinuityBackend();
    const srvDec2 = new KilndServer({
      kilnHome: kilnHomeDec,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "s7-dec-secret-0123456789abcd",
      approvalHandler: async (req, ctx) => {
        const token = findTokenForRun(
          srvDec2,
          fakeDec2,
          ctx.taskId,
          req.sessionRef.sessionId,
          ctx.role,
        );
        const wtPath = path.join(srvDec2.store.paths.workspaceDir(ctx.taskId), "worktree");
        fs.writeFileSync(
          path.join(wtPath, "src", "app.ts"),
          `export const v = 'dec-${ctx.runId}';\n`,
        );
        const md = makeWorkerReceipt({
          runId: ctx.runId,
          contractVersion: ctx.card.contract_version,
          inputRef: baseCommitDec,
          changedPaths: ["src/app.ts"],
        });
        await srvDec2.invokeMcpRpc({
          method: "POST",
          url: "/rpc/mcp/wb_submit_receipt",
          headers: { Authorization: `Bearer ${token}` },
          rawBody: JSON.stringify({ markdown: md }),
        });
        await ctx.backend.answer(req.id, true);
      },
    });
    servers.push(srvDec2);
    srvDec2.backendRegistry.register(fakeDec2);
    fakeDec2.enqueueScript(
      [
        {
          kind: "usage",
          inputTokens: 500,
          cachedInputTokens: 50,
          outputTokens: 150,
        },
        { kind: "approval", action: "d3", detail: "impl-3" },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.taskId === "t-s7-dec-l2",
    );

    await srvDec2.start();
    const dec2 = srvDec2.pendingDecisions.get("t-s7-dec-l2")!;
    const decRes2 = await srvDec2.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s7-dec-l2/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: dec2.id,
          option_id: "opt-rework",
          rationale: "重启后走 L2 恢复并汇总跨 /decide 历史 usage",
        }),
      }),
    );
    expect(decRes2.status).toBe(200);
    await waitUntil(
      () =>
        srvDec2.store.getTaskIndex("t-s7-dec-l2")?.status === "waiting" &&
        listRunDirs(srvDec2.store, "t-s7-dec-l2").includes("003-implement"),
      "t-s7-dec-l2 waiting after L2 round 3",
    );

    const decImpl3 = readYamlOptional(
      srvDec2.store.paths.runYaml("t-s7-dec-l2", "003-implement"),
      RunMetaSchema,
    )!;
    expect(decImpl3.session_reused).toBe(true);
    expect(decImpl3.session_resume_mode).toBe("disk_resume");
    const decImpl3Spec = fakeDec2
      .getRecordedSpecs()
      .find((s) => s.taskId === "t-s7-dec-l2" && s.runId === decImpl3.run_id)!;
    expect(decImpl3Spec.resumeSession?.providerSessionId).toBe("pi-dec-thread-1");
    expect(decImpl3Spec.resumeSession?.priorCumulativeUsage).toEqual({
      inputTokens: 2000,
      cachedReadTokens: 300,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningTokens: 0,
    });

    const dec3 = srvDec2.pendingDecisions.get("t-s7-dec-l2")!;
    const decAccept = await srvDec2.app.request(
      new Request("http://127.0.0.1/api/tasks/t-s7-dec-l2/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision_id: dec3.id, option_id: "opt-accept-deliver" }),
      }),
    );
    expect(decAccept.status).toBe(200);
    await waitUntil(
      () => srvDec2.store.getTaskIndex("t-s7-dec-l2")?.status === "done",
      "t-s7-dec-l2 done",
    );
  });
});

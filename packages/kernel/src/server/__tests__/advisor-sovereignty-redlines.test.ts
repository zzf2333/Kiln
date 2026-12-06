import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LimitsConfigSchema,
  RosterConfigSchema,
  TaskCardSchema,
  WorkflowsConfigSchema,
  buildWorkflowPreset,
  classifyDecisionSovereignty,
  createDefaultBuiltinRosterMetadata,
  createDefaultWorkflowTemplates,
  projectWorkflowsConfigToRoster,
  serializeFrontmatterMarkdown,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
} from "@kiln/protocol";
import { type BackendRunSpec, type ExecutionBackend } from "../../backend/index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import { KilndServer } from "../index.js";

function initGitRepo(repoPath: string): void {
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, "src", "app.ts"), "export const val = 1;\n", "utf8");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
}

async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function findRunDir(server: KilndServer, taskId: string, runId: string): string {
  const baseId = runId.replace(/-cand-[ab]$/, "");
  for (const d of fs.readdirSync(server.store.paths.runsDir(taskId))) {
    const ry = path.join(server.store.paths.runsDir(taskId), d, "RUN.yaml");
    if (fs.existsSync(ry) && fs.readFileSync(ry, "utf8").includes(baseId)) return d;
  }
  throw new Error(`Missing RUN.yaml for ${runId}`);
}

async function mcpPost(
  server: KilndServer,
  token: string,
  tool: "wb_ask_decision" | "wb_submit_receipt",
  payload: Record<string, unknown>,
) {
  return await server.invokeMcpRpc({
    method: "POST",
    url: `/rpc/mcp/${tool}`,
    headers: { Authorization: `Bearer ${token}` },
    rawBody: JSON.stringify(payload),
  });
}

function makeTaskCard(
  id: string,
  title: string,
  workflow: ReturnType<typeof buildWorkflowPreset>,
  now: string,
) {
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    workflow,
    contract_version: 1,
    contract: {
      goal: title,
      end: "Done",
      accept_cmd: "node -e 'process.exit(0)'",
      accept_files_hash: "pending",
      scope: ["src/app.ts"],
      deliver: { mode: "merge_main", cmd: null },
    },
    limits: { retries_per_stage: 0, review_rounds: 2, advisor_calls: 3, max_tokens: 500_000 },
    created_at: now,
    updated_at: now,
  });
}

describe("Escalation sovereignty inversion: Advisor-First + 5 Human-Only Redlines", () => {
  const roots: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("auto-inherits advisor from workflows.yaml, raises default advisor_calls to 3, and heals stale roster on startup", async () => {
    const wf = WorkflowsConfigSchema.parse({
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: true,
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4" },
        review: { provider: "claude", model: "claude-opus-4-6" },
      },
      templates: createDefaultWorkflowTemplates(),
    });
    const projected = projectWorkflowsConfigToRoster(wf, null);
    expect(projected.roster.advisor?.enabled).toBe(true);
    expect(projected.roster.advisor?.primary).toEqual({
      provider: "claude",
      model: "claude-opus-4-6",
    });
    expect(projected.roster.advisor?.fallbacks).toEqual([{ provider: "codex", model: "gpt-5.4" }]);
    expect(LimitsConfigSchema.parse({ schema_version: 1 }).advisor_calls).toBe(3);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-sov-heal-"));
    roots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const server1 = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "sov-heal-secret-0123456789abcdef",
    });
    servers.push(server1);
    server1.store.writeConfig("workflows", wf);
    const staleSeed = createDefaultBuiltinRosterMetadata();
    server1.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        roster: {
          ...staleSeed,
          main_dev: {
            ...staleSeed.main_dev,
            enabled: true,
            primary: { provider: "codex", model: "gpt-5.4" },
          },
          reviewer: {
            ...staleSeed.reviewer,
            enabled: true,
            primary: { provider: "claude", model: "claude-opus-4-6" },
          },
          advisor: { ...staleSeed.advisor, enabled: false },
        },
      }),
    );
    await server1.stop();
    servers.pop();

    const server2 = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "sov-heal-secret-0123456789abcdef",
    });
    servers.push(server2);
    await server2.start();
    const healed = server2.store.readConfig("roster");
    expect(healed?.roster.advisor?.enabled).toBe(true);
    expect(healed?.roster.advisor?.primary).toEqual({
      provider: "claude",
      model: "claude-opus-4-6",
    });
  });

  it("routes non-MCP worker default questions, verifier wb_ask_decision, and missing-evidence stage exhaustion to advisor without waking human", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-sov-e2e-"));
    roots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    initGitRepo(repoPath);

    let workerRuns = 0;
    let verifierRuns = 0;
    let advisorRuns = 0;
    const seenAdvIds = new Set<string>();
    const seenAdvisorSources: string[] = [];
    let waitingCount = 0;
    let server!: KilndServer;

    const backend: ExecutionBackend = {
      backendId: "mock-sov",
      async listAgents() {
        return ["pi", "codex", "claude"].map((id) => ({
          id,
          label: id,
          capabilities: {
            interactiveChat: true,
            approvals: false,
            mcpInjection: id === "codex",
            usageCacheBreakdown: true,
            interrupt: true,
          },
          modes: [],
          defaultModeId: null,
        }));
      },
      async listModels() {
        return [
          { id: "pi-work", label: "Pi Work", thinkingOptions: [] },
          { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] },
          { id: "claude-opus", label: "Opus", thinkingOptions: [] },
        ];
      },
      async capabilities(agent): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: agent === "codex",
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-sov",
          sessionId: `${spec.runId}-s`,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
            prompt: spec.prompt,
            token: spec.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "",
          },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as Record<string, string>;
        const { taskId, role, runId, token } = meta;
        const dirName = findRunDir(server, taskId!, runId!);
        const rPath = server.store.paths.receiptMd(taskId!, dirName);

        if (role === "worker") {
          if (taskId === "t-sov-redline") {
            fs.writeFileSync(
              resolveWorkerDropboxReceiptPath(server.store, runId!),
              `---\nrun_id: "${runId}"\ncontract_version: 1\noutcome: need_decision\ncategory: scope_clarification\ninput_ref: HEAD\noutput_ref: pending\nchanged_paths: []\naccept_result: fail\nis_bugfix: false\ncomplexity_escalate: false\nquestion: "Expand contract scope to db/?"\n---\n## 改动说明\n待定\n## 验证命令与真实输出\n未执行\n## 未完成或待决问题\n范围变更\n`,
            );
            yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
            return;
          }
          workerRuns += 1;
          if (workerRuns === 1) {
            // Non-MCP dropbox receipt without explicit allowlisted category (defaults to "worker_decision")
            fs.writeFileSync(
              resolveWorkerDropboxReceiptPath(server.store, runId!),
              `---\nrun_id: "${runId}"\ncontract_version: 1\noutcome: need_decision\ninput_ref: HEAD\noutput_ref: pending\nchanged_paths: []\naccept_result: fail\nis_bugfix: false\ncomplexity_escalate: false\nquestion: "Use LRU or TTL map for in-memory index?"\n---\n## 改动说明\n待定\n## 验证命令与真实输出\n未执行\n## 未完成或待决问题\n选型待定\n`,
            );
          } else {
            const wt = path.join(server.store.paths.workspaceDir(taskId!), "worktree");
            fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const val = 42;\n");
            fs.writeFileSync(
              resolveWorkerDropboxReceiptPath(server.store, runId!),
              `---\nrun_id: "${runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - src/app.ts\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nok\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
            );
          }
        } else if (role === "verifier") {
          verifierRuns += 1;
          if (verifierRuns === 1) {
            const res = await mcpPost(server, token!, "wb_ask_decision", {
              category: "accept_env_port_selection",
              reason: "verify_port_choice",
              question: "Probe port 3100 or ephemeral?",
              options: [{ id: "opt-eph", label: "Ephemeral", action: "resume", recommended: true }],
            });
            expect(res.status).toBe(200);
            expect((res.body as { routedToAdvisor?: boolean }).routedToAdvisor).toBe(true);
            return;
          }
          if (verifierRuns === 2) {
            await mcpPost(server, token!, "wb_submit_receipt", {
              markdown: serializeFrontmatterMarkdown(
                {
                  run_id: runId,
                  contract_version: 1,
                  verified_ref: "HEAD",
                  verdict: "pass",
                  entry_mode: "browser",
                  passed_scenarios: 1,
                  failed_scenarios: 0,
                  console_errors_count: 0,
                  evidence_files: [],
                  scenarios: [{ name: "home", status: "pass", evidence_files: [] }],
                },
                "## 验收场景明细\n- missing shot\n",
              ),
            });
          } else {
            const evDir = server.store.paths.runEvidenceDir(taskId!, dirName);
            fs.mkdirSync(evDir, { recursive: true });
            fs.writeFileSync(
              path.join(evDir, "shot.png"),
              Buffer.from([
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
                0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
              ]),
            );
            await mcpPost(server, token!, "wb_submit_receipt", {
              markdown: serializeFrontmatterMarkdown(
                {
                  run_id: runId,
                  contract_version: 1,
                  verified_ref: "HEAD",
                  verdict: "pass",
                  entry_mode: "browser",
                  passed_scenarios: 1,
                  failed_scenarios: 0,
                  console_errors_count: 0,
                  evidence_files: ["evidence/shot.png"],
                  scenarios: [
                    { name: "home", status: "pass", evidence_files: ["evidence/shot.png"] },
                  ],
                },
                "## 验收场景明细\n- shot.png\n",
              ),
            });
          }
        } else if (role === "reviewer") {
          fs.writeFileSync(
            rPath,
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: 1,
                reviewed_ref: "HEAD",
                verdict: "pass",
                p0: 0,
                p1: 0,
                p2: 0,
              },
              "## 结论\npass\n## 缺陷清单\n无\n## 测试真实性与复现核查\nok\n",
            ),
          );
        } else if (role === "advisor") {
          const baseId = runId!.replace(/-cand-[ab]$/, "");
          if (!seenAdvIds.has(baseId)) {
            seenAdvIds.add(baseId);
            advisorRuns += 1;
            seenAdvisorSources.push(
              meta.prompt!.includes("来源阶段: accept") ? "accept" : "implement",
            );
          }
          const md = serializeFrontmatterMarkdown(
            {
              run_id: runId,
              contract_version: 1,
              outcome: "resolved",
              chosen_approach: `Advisor resolve #${advisorRuns}`,
              ...(meta.prompt!.includes("来源阶段: accept") ? { target_stage: "accept" } : {}),
            },
            "## 技术取舍\n独立裁决\n## 授权裁决\n继续执行\n",
          );
          if (token) {
            await mcpPost(server, token, "wb_submit_receipt", { markdown: md });
          } else {
            const targetFile = runId!.endsWith("-cand-a")
              ? path.join(server.store.paths.runDir(taskId!, dirName), "RECEIPT_CAND_A.md")
              : runId!.endsWith("-cand-b")
                ? path.join(server.store.paths.runDir(taskId!, dirName), "RECEIPT_CAND_B.md")
                : rPath;
            fs.writeFileSync(targetFile, md);
          }
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
      async cancel() {},
      async probe() {
        return { alive: false, status: "running" as const };
      },
      async liveViewUrl() {
        return null;
      },
      onApproval() {
        return () => {};
      },
      async answer() {},
      async dispose() {},
    };

    server = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: true,
      tokenSecret: "sov-e2e-secret-0123456789abcdef",
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    server.sseHub.subscribe((ev) => {
      if (ev.type === "task.updated" && ev.patch.status === "waiting") waitingCount += 1;
    });
    const wf = WorkflowsConfigSchema.parse({
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: true,
      stage_bindings: {
        implement: { provider: "pi", model: "pi-work", backend_id: "mock-sov" },
        accept: { provider: "codex", model: "gpt-5.4", backend_id: "mock-sov" },
        review: { provider: "claude", model: "claude-opus", backend_id: "mock-sov" },
      },
      templates: createDefaultWorkflowTemplates(),
    });
    const projRoster = projectWorkflowsConfigToRoster(wf, null);
    server.store.writeConfig("workflows", wf);
    server.store.writeConfig("roster", projRoster);
    server.store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    await server.start();

    const fullWf = buildWorkflowPreset("full_delivery", { includePlan: false });
    const now = new Date().toISOString();
    server.stateMachine.createTask(
      makeTaskCard("t-sov-auto", "Zero human technical blockers", fullWf, now),
      "# Brief",
    );
    await server.orchestrator.wake();
    await waitUntil(() => server.store.getTaskIndex("t-sov-auto")?.status === "done", 12_000);

    expect(waitingCount).toBe(0);
    expect(advisorRuns).toBe(3);
    expect(seenAdvisorSources).toEqual(["implement", "accept", "accept"]);
    expect(fs.readFileSync(path.join(repoPath, "src", "app.ts"), "utf8")).toBe(
      "export const val = 42;\n",
    );

    // Human Redline #1 (scope_clarification) must bypass enabled advisor directly to waiting
    server.stateMachine.createTask(
      makeTaskCard("t-sov-redline", "Scope redline hits human", fullWf, now),
      "# Brief",
    );
    await server.orchestrator.wake();
    await waitUntil(() => server.store.getTaskIndex("t-sov-redline")?.status === "waiting", 12_000);
    expect(advisorRuns).toBe(3);
    expect(server.pendingDecisions.get("t-sov-redline")?.category).toBe("scope_clarification");
  });

  it("strictly preserves all 5 Human-Only Redlines in sovereignty classifier", () => {
    expect(classifyDecisionSovereignty({ category: "scope_clarification" })).toEqual({
      owner: "human",
      redline: "contract_or_scope_change",
    });
    expect(classifyDecisionSovereignty({ reason: "deliver_approval" })).toEqual({
      owner: "human",
      redline: "host_or_external_effect",
    });
    expect(classifyDecisionSovereignty({ category: "budget_exceeded" })).toEqual({
      owner: "human",
      redline: "budget_or_config_blocked",
    });
    expect(classifyDecisionSovereignty({ category: "advisor_guardrail_escalation" })).toEqual({
      owner: "human",
      redline: "security_guardrail_breach",
    });
    expect(classifyDecisionSovereignty({ reason: "advisor_need_decision" })).toEqual({
      owner: "human",
      redline: "unresolved_major_disagreement",
    });
    expect(classifyDecisionSovereignty({ category: "subtask_split" })).toEqual({
      owner: "advisor",
    });
    expect(classifyDecisionSovereignty({ category: "worker_decision" })).toEqual({
      owner: "advisor",
    });
  });
});

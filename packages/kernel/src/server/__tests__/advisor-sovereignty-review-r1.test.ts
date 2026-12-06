import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RosterConfigSchema,
  TaskCardSchema,
  WorkflowsConfigSchema,
  buildWorkflowPreset,
  classifyDecisionSovereignty,
  createDefaultWorkflowTemplates,
  projectWorkflowsConfigToRoster,
  serializeFrontmatterMarkdown,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
} from "@kiln/protocol";
import { type BackendRunSpec, type ExecutionBackend } from "../../backend/index.js";
import { KilndServer } from "../index.js";
import { canOvernightAutoAdoptDecision } from "../autonomy-policy.js";

function mkRepo(repoPath: string): void {
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, "src", "app.cjs"), "module.exports = { code: 1 };\n");
  for (const args of [
    ["init", "-b", "main", repoPath],
    ["-C", repoPath, "config", "user.name", "Kiln Test"],
    ["-C", repoPath, "config", "user.email", "t@k.local"],
    ["-C", repoPath, "add", "."],
    ["-C", repoPath, "commit", "-m", "init"],
  ]) {
    execFileSync("git", args, { stdio: "pipe" });
  }
}

async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function findRunDir(server: KilndServer, taskId: string, runId: string): string {
  for (const d of fs.readdirSync(server.store.paths.runsDir(taskId))) {
    const ry = path.join(server.store.paths.runsDir(taskId), d, "RUN.yaml");
    if (fs.existsSync(ry) && fs.readFileSync(ry, "utf8").includes(runId)) return d;
  }
  throw new Error(`Missing RUN.yaml for ${runId}`);
}

function mkCard(
  id: string,
  workflow?: ReturnType<typeof buildWorkflowPreset>,
  retries = 2,
  extra?: Record<string, unknown>,
) {
  const now = new Date().toISOString();
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: id,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    ...(workflow ? { workflow } : {}),
    contract_version: 1,
    contract: {
      goal: id,
      end: "Done",
      accept_cmd: "node -e \"const m = require('./src/app.cjs'); process.exit(m.code);\"",
      accept_files_hash: "pending",
      scope: ["src/app.cjs"],
      deliver: { mode: "merge_main", cmd: null },
      ...extra,
    },
    limits: { retries_per_stage: retries, review_rounds: 2, advisor_calls: 3, max_tokens: 500_000 },
    created_at: now,
    updated_at: now,
  });
}

describe("Advisor sovereignty Round 1 review regressions", () => {
  const roots: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("P1 #3 & P2 #6: expanded redlines, overnight guard, and explicit advisor disable persistence", async () => {
    const baseCard = mkCard("t-ov");
    for (const [category, reason, expectedRedline] of [
      ["scope_ambiguity", "scope_ambiguity", "contract_or_scope_change"],
      ["review_scope_clarification", "review_scope_clarification", "contract_or_scope_change"],
      ["backend_policy_blocked", "backend_policy", "budget_or_config_blocked"],
      ["deliver_final_accept_failed", "deliver_conflict_verify_failed", "host_or_external_effect"],
      ["other", "read_only_workspace_mutation: reviewer altered file", "security_guardrail_breach"],
      ["other", "advisor_requires_scope_expansion", "security_guardrail_breach"],
    ] as const) {
      expect(classifyDecisionSovereignty({ category, reason })).toEqual({
        owner: "human",
        redline: expectedRedline,
      });
      expect(
        canOvernightAutoAdoptDecision({
          card: baseCard,
          autonomy: "overnight",
          nowMs: Date.now() + 60_000,
          timeoutMs: 1_000,
          decision: {
            id: "d1",
            task_id: "t-ov",
            contract_version: 1,
            category: "plan_decision",
            reason,
            question: "q",
            options: [{ id: "o1", label: "ok", action: "resume", recommended: true }],
            created_at: new Date(0).toISOString(),
          },
        }),
      ).toEqual({ eligible: false, reason: "forbidden_category" });
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-r1-disable-"));
    roots.push(root);
    const kilnHome = path.join(root, "kh");
    const srv1 = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "r1-sec-0123456789abcdef0123",
    });
    servers.push(srv1);
    const wf = WorkflowsConfigSchema.parse({
      schema_version: 1,
      default_template_id: "standard_dev",
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4" },
        review: { provider: "claude", model: "claude-opus" },
      },
      templates: createDefaultWorkflowTemplates(),
    });
    const proj = projectWorkflowsConfigToRoster(wf, null);
    srv1.store.writeConfig("workflows", wf);
    srv1.store.writeConfig("roster", proj);
    await srv1.start();

    const putRes = await srv1.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            ...proj,
            roster: { ...proj.roster, advisor: { ...proj.roster.advisor!, enabled: false } },
          }),
        ),
      }),
    );
    expect(putRes.status).toBe(200);
    await srv1.stop();
    servers.pop();

    const srv2 = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "r1-sec-0123456789abcdef0123",
    });
    servers.push(srv2);
    await srv2.start();
    expect(srv2.store.readConfig("workflows")?.disabled_stages?.advisor).toBe(true);
    expect(srv2.store.readConfig("roster")?.roster.advisor?.enabled).toBe(false);
  });

  it("P0 #1/#2 & P1 #4/#5: parallel accept retry, reviewer mutation, distinct failure, env & jump", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-r1-runtime-"));
    roots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    mkRepo(repoPath);

    const counts = {
      p01Accept: 0,
      p01Advisor: 0,
      p02Review: 0,
      p02Advisor: 0,
      p14Worker: 0,
      p14Advisor: 0,
      p14Env: 0,
      p14EnvAdv: 0,
      p15Review: 0,
    };
    let server!: KilndServer;

    const backend: ExecutionBackend = {
      backendId: "mock-r1",
      async listAgents() {
        return ["codex", "claude"].map((id) => ({
          id,
          label: id,
          capabilities: {
            interactiveChat: true,
            approvals: false,
            mcpInjection: true,
            usageCacheBreakdown: true,
            interrupt: true,
          },
          modes: [],
          defaultModeId: null,
        }));
      },
      async listModels() {
        return [
          { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] },
          { id: "claude-opus", label: "Opus", thinkingOptions: [] },
        ];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-r1",
          sessionId: `${spec.runId}-s`,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
            token: spec.mcpServers?.[0]?.env?.KILN_RUN_TOKEN ?? "",
          },
        };
      },
      async send() {},
      async *events(ref: SessionRef): AsyncIterable<RunEvent> {
        const { taskId, role, runId, cwd, token } = (ref.meta ?? {}) as Record<string, string>;
        const dirName = findRunDir(server, taskId!, runId!);
        const submit = async (md: string) =>
          server.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: md }),
          });

        if (role === "worker") {
          if (taskId === "t-r1-p1-5") {
            await server.invokeMcpRpc({
              method: "POST",
              url: "/rpc/mcp/wb_ask_decision",
              headers: { Authorization: `Bearer ${token}` },
              rawBody: JSON.stringify({
                category: "worker_decision",
                reason: "worker_decision",
                question: "Pick index type",
                options: [{ id: "opt-1", label: "Map", action: "resume", recommended: true }],
              }),
            });
            return;
          }
          if (taskId === "t-r1-p1-4") {
            counts.p14Worker += 1;
            const code = counts.p14Advisor > 0 ? 0 : counts.p14Worker;
            fs.writeFileSync(
              path.join(cwd!, "src", "app.cjs"),
              `module.exports = { code: ${code} };\n`,
            );
          } else {
            fs.writeFileSync(path.join(cwd!, "src", "app.cjs"), "module.exports = { code: 0 };\n");
          }
          await submit(
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: 1,
                outcome: "completed",
                input_ref: "HEAD",
                output_ref: "HEAD",
                changed_paths: ["src/app.cjs"],
                accept_result: "pass",
                is_bugfix: false,
                complexity_escalate: false,
              },
              "## 改动说明\nok\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n",
            ),
          );
        } else if (role === "verifier") {
          if (taskId === "t-r1-p0-1") {
            counts.p01Accept += 1;
            const hasShot = counts.p01Advisor > 0;
            if (hasShot) {
              const evDir = server.store.paths.runEvidenceDir(taskId!, dirName);
              fs.mkdirSync(evDir, { recursive: true });
              fs.writeFileSync(
                path.join(evDir, "shot.png"),
                Buffer.from([
                  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44,
                  0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0x90, 0x77, 0x53, 0xde,
                ]),
              );
            }
            const ev = hasShot ? ["evidence/shot.png"] : [];
            await submit(
              serializeFrontmatterMarkdown(
                {
                  run_id: runId,
                  contract_version: 1,
                  verified_ref: "HEAD",
                  verdict: "pass",
                  entry_mode: "browser",
                  passed_scenarios: 1,
                  failed_scenarios: 0,
                  console_errors_count: 0,
                  evidence_files: ev,
                  scenarios: [{ name: "home", status: "pass", evidence_files: ev }],
                },
                "## 验收场景明细\n- ok\n",
              ),
            );
          } else {
            await submit(
              serializeFrontmatterMarkdown(
                {
                  run_id: runId,
                  contract_version: 1,
                  verified_ref: "HEAD",
                  verdict: "pass",
                  entry_mode: "cli",
                  passed_scenarios: 1,
                  failed_scenarios: 0,
                  console_errors_count: 0,
                  evidence_files: [],
                  scenarios: [{ name: "cli", status: "pass", evidence_files: [] }],
                },
                "## 验收场景明细\n- ok\n",
              ),
            );
          }
        } else if (role === "reviewer") {
          if (taskId === "t-r1-p0-2") {
            counts.p02Review += 1;
            fs.writeFileSync(path.join(cwd!, "src", "app.cjs"), "// reviewer mutated\n");
          } else if (taskId === "t-r1-p1-5") counts.p15Review += 1;
          await submit(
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
          let target: "implement" | "review" | "accept" = "implement";
          if (taskId === "t-r1-p0-1") {
            counts.p01Advisor += 1;
            target = "accept";
          } else if (taskId === "t-r1-p0-2") counts.p02Advisor += 1;
          else if (taskId === "t-r1-p1-4") counts.p14Advisor += 1;
          else if (taskId === "t-r1-p1-4-env") {
            counts.p14EnvAdv += 1;
            target = "accept";
          } else if (taskId === "t-r1-p1-5") target = "review";
          await submit(
            serializeFrontmatterMarkdown(
              {
                run_id: runId,
                contract_version: 1,
                outcome: "resolved",
                chosen_approach: `Resolve ${taskId}`,
                target_stage: target,
              },
              "## 技术取舍\nok\n## 授权裁决\n继续\n",
            ),
          );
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
      tokenSecret: "r1-runtime-secret-0123456789abcd",
      acceptEnvStarter: async () => {
        counts.p14Env += 1;
        const traffic = {
          observed: false,
          total_requests: 0,
          unique_paths: [] as string[],
          error_responses: [],
        };
        if (counts.p14Env === 1) {
          return {
            ok: false,
            entryKind: "http_server" as const,
            services: [],
            traffic,
            prepareError: "port busy",
          };
        }
        const snap = {
          entryKind: "http_server" as const,
          primaryUrl: "http://127.0.0.1:49111",
          services: [{ name: "web", status: "ready" as const, url: "http://127.0.0.1:49111" }],
          traffic,
        };
        return {
          ok: true,
          ...snap,
          session: {
            entryKind: "http_server" as const,
            primaryUrl: snap.primaryUrl,
            getLiveSnapshot: () => snap,
            async stop() {},
          },
        };
      },
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    const wf = WorkflowsConfigSchema.parse({
      schema_version: 1,
      default_template_id: "standard_dev",
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4", backend_id: "mock-r1" },
        review: { provider: "claude", model: "claude-opus", backend_id: "mock-r1" },
        accept: { provider: "codex", model: "gpt-5.4", backend_id: "mock-r1" },
      },
      templates: createDefaultWorkflowTemplates(),
    });
    server.store.writeConfig("workflows", wf);
    server.store.writeConfig("roster", projectWorkflowsConfigToRoster(wf, null));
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

    const runTask = async (
      id: string,
      wfArg: ReturnType<typeof buildWorkflowPreset>,
      waitStatus: "done" | "waiting",
      extra?: Record<string, unknown>,
    ) => {
      const retries = id.startsWith("t-r1-p1-4") ? 1 : id === "t-r1-p1-5" ? 0 : 2;
      server.stateMachine.createTask(mkCard(id, wfArg, retries, extra), "# Brief");
      await server.orchestrator.wake();
      await waitUntil(() => server.store.getTaskIndex(id)?.status === waitStatus);
    };

    await runTask(
      "t-r1-p0-1",
      buildWorkflowPreset("full_delivery", { includePlan: false }),
      "done",
    );
    expect(counts.p01Accept).toBe(4);
    expect(counts.p01Advisor).toBe(1);

    await runTask(
      "t-r1-p0-2",
      buildWorkflowPreset("standard_dev", { includePlan: false, parallelVerify: false }),
      "waiting",
    );
    expect(counts.p02Review).toBe(1);
    expect(counts.p02Advisor).toBe(0);
    expect(server.pendingDecisions.get("t-r1-p0-2")?.reason).toBe("read_only_workspace_mutation");

    await runTask(
      "t-r1-p1-4",
      buildWorkflowPreset("standard_dev", { includePlan: false, parallelVerify: false }),
      "done",
    );
    expect(counts.p14Worker).toBe(3);
    expect(counts.p14Advisor).toBe(1);

    await runTask(
      "t-r1-p1-5",
      buildWorkflowPreset("standard_dev", { includePlan: false, parallelVerify: false }),
      "waiting",
    );
    expect(server.pendingDecisions.get("t-r1-p1-5")?.reason).toBe("advisor_invalid_target_stage");
    expect(counts.p15Review).toBe(0);

    await runTask(
      "t-r1-p1-4-env",
      buildWorkflowPreset("full_delivery", { includePlan: false }),
      "done",
      {
        accept_entry: {
          kind: "http_server",
          required_capability: "cli",
          services: [{ name: "web", cmd: "echo ok", ready_probe: { kind: "delay", ms: 10 } }],
          observe_http: false,
        },
      },
    );
    expect(counts.p14Env).toBe(2);
    expect(counts.p14EnvAdv).toBe(1);
  });
});

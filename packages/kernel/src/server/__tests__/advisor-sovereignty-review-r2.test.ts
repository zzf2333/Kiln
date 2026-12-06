import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TaskCardSchema,
  WorkflowsConfigSchema,
  buildWorkflowPreset,
  createDefaultWorkflowTemplates,
  projectWorkflowsConfigToRoster,
  serializeFrontmatterMarkdown,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
} from "@kiln/protocol";
import { type BackendRunSpec, type ExecutionBackend } from "../../backend/index.js";
import {
  isAdvisorTargetStageAllowed,
  resolveAdvisorDefaultTargetStage,
} from "../advisor-sovereignty.js";
import { KilndServer } from "../index.js";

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

async function waitUntil(pred: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${ms}ms`);
}

function findRunDir(server: KilndServer, taskId: string, runId: string): string {
  for (const d of fs.readdirSync(server.store.paths.runsDir(taskId))) {
    const ry = path.join(server.store.paths.runsDir(taskId), d, "RUN.yaml");
    if (fs.existsSync(ry) && fs.readFileSync(ry, "utf8").includes(runId)) return d;
  }
  throw new Error(`Missing RUN.yaml for ${runId}`);
}

function readRunStages(server: KilndServer, taskId: string): string[] {
  return fs
    .readdirSync(server.store.paths.runsDir(taskId))
    .sort()
    .map((d) => {
      const ry = path.join(server.store.paths.runsDir(taskId), d, "RUN.yaml");
      const m = fs.existsSync(ry) ? /^stage:\s*(\S+)/m.exec(fs.readFileSync(ry, "utf8")) : null;
      return m?.[1] ?? "";
    })
    .filter(Boolean);
}

function mkCard(
  id: string,
  workflow?: ReturnType<typeof buildWorkflowPreset>,
  autonomy?: "cruise" | "copilot" | "overnight",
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
    ...(autonomy ? { autonomy } : {}),
    contract_version: 1,
    contract: {
      goal: id,
      end: "Done",
      accept_cmd: "node -e \"const m = require('./src/app.cjs'); process.exit(m.code);\"",
      accept_files_hash: "pending",
      scope: ["src/app.cjs"],
      deliver: { mode: "merge_main", cmd: null },
    },
    limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 3, max_tokens: 500_000 },
    created_at: now,
    updated_at: now,
  });
}

describe("Advisor sovereignty Round 2 review regressions", () => {
  const roots: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  });

  async function setupServer(handlers: {
    worker: (
      meta: { taskId: string; runId: string; cwd: string; count: number },
      submit: (md: string) => Promise<void>,
    ) => Promise<void> | void;
    advisor: (meta: { taskId: string; runId: string }) => string;
    verifier?: (meta: { taskId: string; runId: string }) => string;
  }) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-sov-r2-"));
    roots.push(tmpRoot);
    const repoPath = path.join(tmpRoot, "repo");
    const kilnHome = path.join(tmpRoot, "kiln-home");
    mkRepo(repoPath);

    let server!: KilndServer;
    const counts: Record<string, number> = {};
    const backend: ExecutionBackend = {
      backendId: "mock-r2",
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
          backendId: "mock-r2",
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
        const count = (counts[role!] = (counts[role!] ?? 0) + 1);
        const submit = async (md: string) => {
          const res = await server.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: md }),
          });
          if (res.status !== 200) {
            throw new Error(`submit failed ${res.status}: ${JSON.stringify(res.body)}`);
          }
        };
        if (role === "worker") {
          await handlers.worker({ taskId: taskId!, runId: runId!, cwd: cwd!, count }, submit);
        } else if (role === "advisor") {
          await submit(handlers.advisor({ taskId: taskId!, runId: runId! }));
        } else if (role === "reviewer") {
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
        } else if (role === "verifier") {
          await submit(
            handlers.verifier
              ? handlers.verifier({ taskId: taskId!, runId: runId! })
              : serializeFrontmatterMarkdown(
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
      tokenSecret: "r2-runtime-secret-0123456789abcd",
    });
    servers.push(server);
    server.backendRegistry.register(backend);
    const wf = WorkflowsConfigSchema.parse({
      schema_version: 1,
      default_template_id: "standard_dev",
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4", backend_id: "mock-r2" },
        review: { provider: "claude", model: "claude-opus", backend_id: "mock-r2" },
        accept: { provider: "codex", model: "gpt-5.4", backend_id: "mock-r2" },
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
    return server;
  }

  it("P1 #1: worker schema_invalid exhaustion routes to advisor once (recovers or escalates after 1x)", async () => {
    const serverOk = await setupServer({
      worker: async ({ taskId, runId, cwd, count }, submit) => {
        fs.writeFileSync(path.join(cwd, "src", "app.cjs"), "module.exports = { code: 0 };\n");
        if (count <= 3) {
          fs.writeFileSync(
            serverOk.store.paths.receiptMd(taskId, findRunDir(serverOk, taskId, runId)),
            "not valid frontmatter\n",
          );
          return;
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
            "## 改动说明\nfixed\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n",
          ),
        );
      },
      advisor: ({ runId }) =>
        serializeFrontmatterMarkdown(
          {
            run_id: runId,
            contract_version: 1,
            outcome: "resolved",
            chosen_approach: "Submit structured worker receipt via wb_submit_receipt",
            target_stage: "implement",
          },
          "## 技术取舍\nfix\n## 授权裁决\n继续\n",
        ),
    });
    const bp = buildWorkflowPreset("full_delivery");
    serverOk.stateMachine.createTask(mkCard("t-r2-schema-ok", bp, "cruise"), "# Brief");
    await serverOk.orchestrator.wake();
    await waitUntil(() => serverOk.store.getTaskIndex("t-r2-schema-ok")?.status === "done");
    expect(
      serverOk.store.readStateEvents("t-r2-schema-ok").filter((e) => e.type === "waiting"),
    ).toHaveLength(0);
    const okStages = readRunStages(serverOk, "t-r2-schema-ok");
    expect(okStages.filter((s) => s === "advise")).toHaveLength(1);

    const serverLoop = await setupServer({
      worker: async ({ taskId, runId, cwd }) => {
        fs.writeFileSync(path.join(cwd, "src", "app.cjs"), "module.exports = { code: 0 };\n");
        fs.writeFileSync(
          serverLoop.store.paths.receiptMd(taskId, findRunDir(serverLoop, taskId, runId)),
          "still malformed\n",
        );
      },
      advisor: ({ runId }) =>
        serializeFrontmatterMarkdown(
          {
            run_id: runId,
            contract_version: 1,
            outcome: "resolved",
            chosen_approach: "Retry implement with valid YAML receipt",
            target_stage: "implement",
          },
          "## 技术取舍\nretry\n## 授权裁决\n继续\n",
        ),
    });
    serverLoop.stateMachine.createTask(
      mkCard("t-r2-schema-stop", buildWorkflowPreset("standard_dev")),
      "# Brief",
    );
    await serverLoop.orchestrator.wake();
    await waitUntil(() => serverLoop.store.getTaskIndex("t-r2-schema-stop")?.status === "waiting");
    const stopStages = readRunStages(serverLoop, "t-r2-schema-stop");
    expect(stopStages.filter((s) => s === "advise")).toHaveLength(1);
    expect(stopStages.filter((s) => s === "implement")).toHaveLength(6);
  });

  it("P1 #2: blocks advisor stage jump accept -> review in full_delivery and enforces full stage matrix", async () => {
    expect(
      isAdvisorTargetStageAllowed({
        requestedTargetStage: "review",
        sourceStage: "accept",
        pipelineStages: ["implement", "verify", "accept", "review", "deliver"],
        currentCycleAcceptPassed: false,
      }).ok,
    ).toBe(false);
    expect(
      isAdvisorTargetStageAllowed({
        requestedTargetStage: "accept",
        sourceStage: "review",
        pipelineStages: ["implement", "verify", "review", "accept", "deliver"],
      }).ok,
    ).toBe(false);
    expect(
      isAdvisorTargetStageAllowed({
        requestedTargetStage: "review",
        sourceStage: "review",
        pipelineStages: ["implement", "verify", "accept", "review", "deliver"],
        currentCycleAcceptPassed: false,
      }).ok,
    ).toBe(false);
    expect(
      isAdvisorTargetStageAllowed({
        requestedTargetStage: "review",
        sourceStage: "review",
        pipelineStages: ["implement", "verify", "accept", "review", "deliver"],
        currentCycleAcceptPassed: true,
      }).ok,
    ).toBe(true);
    expect(
      resolveAdvisorDefaultTargetStage(
        "review",
        "review_rounds_exceeded",
        ["implement", "verify", "accept", "review", "deliver"],
        false,
        "review_deadlock",
      ),
    ).toBe("implement");

    const server = await setupServer({
      worker: async ({ runId, cwd }, submit) => {
        fs.writeFileSync(path.join(cwd, "src", "app.cjs"), "module.exports = { code: 0 };\n");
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
            "## 改动说明\ndone\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n",
          ),
        );
      },
      verifier: ({ runId }) =>
        serializeFrontmatterMarkdown(
          {
            run_id: runId,
            contract_version: 1,
            verified_ref: "HEAD",
            verdict: "fail",
            entry_mode: "cli",
            passed_scenarios: 0,
            failed_scenarios: 1,
            console_errors_count: 0,
            evidence_files: [],
            scenarios: [{ name: "cli", status: "fail", evidence_files: [] }],
          },
          "## 验收场景明细\n- accept failed consistently\n",
        ),
      advisor: ({ runId }) =>
        serializeFrontmatterMarkdown(
          {
            run_id: runId,
            contract_version: 1,
            outcome: "resolved",
            chosen_approach: "Skip accept and go straight to review",
            target_stage: "review",
          },
          "## 技术取舍\njump\n## 授权裁决\n继续\n",
        ),
    });
    const bp = buildWorkflowPreset("full_delivery");
    server.stateMachine.createTask(mkCard("t-r2-jump", bp, "cruise"), "# Brief");
    await server.orchestrator.wake();
    await waitUntil(() => server.store.getTaskIndex("t-r2-jump")?.status === "waiting");
    expect(server.pendingDecisions.get("t-r2-jump")?.reason).toBe("advisor_invalid_target_stage");
    const runs = readRunStages(server, "t-r2-jump");
    expect(runs).not.toContain("deliver");
  });
});

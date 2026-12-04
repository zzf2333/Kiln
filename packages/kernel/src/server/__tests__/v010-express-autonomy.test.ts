import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  RunMetaSchema,
  SpaceConfigSchema,
  TaskCardSchema,
  createDefaultWorkflowsConfig,
} from "@kiln/protocol";
import { BackendRegistry, FakeBackend } from "../../backend/index.js";
import { writeYamlAtomic } from "../../store/index.js";
import { KilndServer } from "../daemon.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root: string): string {
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@kiln.local"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Kiln Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "express-fixture", scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("v0.0.10 Express launch & batch DAG dispatch API", () => {
  it("returns 409 express_requires_clarification when zero project spaces exist and auto-creates when single project space exists", async () => {
    const root = makeTempDir("kiln-v010-express-");
    const kilnHome = path.join(root, "kiln-home");
    const registry = new BackendRegistry();
    registry.register(new FakeBackend({ backendId: "fake" }));

    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "v010-express-secret-0123456789ab",
      backendRegistry: registry,
    });
    servers.push(server);
    await server.start();

    // 1. No project spaces registered -> 409 clarification
    const clarifyRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/express", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "修复登录按钮样式", preset: "quick" }),
      }),
    );
    expect(clarifyRes.status).toBe(409);
    const clarifyJson = (await clarifyRes.json()) as { error: string; reason: string };
    expect(clarifyJson.error).toBe("express_requires_clarification");
    expect(clarifyJson.reason).toBe("ambiguous_or_missing_space");

    // 2. Register 1 git space with default_accept_cmd -> auto-selects space and creates card
    const repoPath = initGitRepo(root);
    server.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo App",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "npm test",
      }),
    );

    const expressRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/express", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-express-1",
          prompt: "修复页脚日期格式并返回 YYYY-MM-DD",
          preset: "quick",
          autonomy: "copilot",
        }),
      }),
    );
    expect(expressRes.status).toBe(201);
    const expressJson = (await expressRes.json()) as {
      ok: boolean;
      card: { id: string; space: string; autonomy: string; track: string };
      state: { status: string };
    };
    expect(expressJson.ok).toBe(true);
    expect(expressJson.card.id).toBe("t-express-1");
    expect(expressJson.card.space).toBe("demo");
    expect(expressJson.card.autonomy).toBe("copilot");
    expect(expressJson.card.track).toBe("L1");
    expect(expressJson.state.status).toBe("queued");

    // Visible in /api/bootstrap with autonomy persisted on disk
    const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      tasks: Array<{ id: string; autonomy?: string }>;
    };
    expect(bootJson.tasks.find((t) => t.id === "t-express-1")?.autonomy).toBe("copilot");
  });

  it("supports batch topological DAG dispatch via key mapping and rejects cyclic dependencies cleanly", async () => {
    const root = makeTempDir("kiln-v010-dispatch-");
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = initGitRepo(root);
    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "v010-dispatch-secret-0123456789a",
    });
    servers.push(server);
    await server.start();

    server.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "app",
        name: "App Repo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "npm test",
      }),
    );

    // 1. Cycle rejected before creating any task
    const cycleRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          space: "app",
          tasks: [
            { key: "a", prompt: "A", depends_on: ["b"] },
            { key: "b", prompt: "B", depends_on: ["a"] },
          ],
        }),
      }),
    );
    expect(cycleRes.status).toBe(400);
    const cycleJson = (await cycleRes.json()) as { error: string };
    expect(cycleJson.error).toBe("dependency_cycle");
    expect(server.store.listTasks()).toHaveLength(0);

    // 2. Valid DAG batch resolves `key -> taskId` in topological order
    const batchRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          space: "app",
          autonomy: "overnight",
          tasks: [
            {
              key: "web",
              id: "t-batch-web",
              prompt: "接入列表分页 UI",
              depends_on: ["api"],
              scope: ["apps/web/**"],
            },
            {
              key: "api",
              id: "t-batch-api",
              prompt: "新增分页 REST 接口",
              scope: ["packages/kernel/**"],
            },
          ],
        }),
      }),
    );
    expect(batchRes.status).toBe(201);
    const batchJson = (await batchRes.json()) as {
      ok: boolean;
      key_to_task_id: Record<string, string>;
      tasks: Array<{ card: { id: string; depends_on: string[]; autonomy?: string } }>;
    };
    expect(batchJson.ok).toBe(true);
    expect(batchJson.key_to_task_id).toEqual({ api: "t-batch-api", web: "t-batch-web" });
    const webCard = batchJson.tasks.find((t) => t.card.id === "t-batch-web")?.card;
    expect(webCard?.depends_on).toEqual(["t-batch-api"]);
    expect(webCard?.autonomy).toBe("overnight");
  });

  it("supports scratch_dir/host_scoped deliver.mode, inherits workflows.default_autonomy, and runs atomic out-of-order id batch dispatch", async () => {
    const root = makeTempDir("kiln-v010-express-r2-");
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = initGitRepo(root);
    const registry = new BackendRegistry();
    registry.register(new FakeBackend({ backendId: "fake" }));

    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "v010-express-secret-r2-0123456789",
      backendRegistry: registry,
    });
    servers.push(server);
    server.store.writeConfig("workflows", {
      ...createDefaultWorkflowsConfig(),
      default_autonomy: "copilot",
    });
    server.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo App",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "npm test",
      }),
    );
    await server.start();

    // 1. scratch_dir (space: local) uses valid manual deliver.mode and inherits workflows.default_autonomy when omitted
    const scratchRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/express", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-exp-scratch",
          space: "local",
          workspace_mode: "scratch_dir",
          prompt: "生成发布检查清单",
          accept_cmd: "test -f README.md",
        }),
      }),
    );
    expect(scratchRes.status).toBe(201);
    const scratchJson = (await scratchRes.json()) as {
      card: {
        autonomy?: string;
        workspace_mode: string;
        contract: { deliver: { mode: string } };
      };
    };
    expect(scratchJson.card.workspace_mode).toBe("scratch_dir");
    expect(scratchJson.card.contract.deliver.mode).toBe("manual");
    expect(scratchJson.card.autonomy).toBeUndefined();

    // 2. host_scoped rejects wildcard/missing scope with 409 and accepts explicit whitelist path with manual deliver
    const hostMissingScope = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/express", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          space: "local",
          workspace_mode: "host_scoped",
          prompt: "写入本机配置",
          accept_cmd: "true",
        }),
      }),
    );
    expect(hostMissingScope.status).toBe(409);
    expect(((await hostMissingScope.json()) as { reason: string }).reason).toBe(
      "missing_host_scope",
    );

    const hostValidRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/express", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-exp-host",
          space: "local",
          workspace_mode: "host_scoped",
          scope: [path.join(root, "target.txt")],
          prompt: "更新本机目标文件",
          accept_cmd: "true",
        }),
      }),
    );
    expect(hostValidRes.status).toBe(201);
    const hostJson = (await hostValidRes.json()) as {
      card: { workspace_mode: string; contract: { deliver: { mode: string } } };
    };
    expect(hostJson.card.workspace_mode).toBe("host_scoped");
    expect(hostJson.card.contract.deliver.mode).toBe("manual");

    // 3. Out-of-order id-only dependency succeeds; invalid 2nd task rolls back 1st without SSE/queue side effects
    const idBatchRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          space: "demo",
          tasks: [
            {
              id: "t-id-child",
              prompt: "下游子任务",
              depends_on: ["t-id-parent"],
              scope: ["src/**"],
            },
            { id: "t-id-parent", prompt: "上游父任务", scope: ["src/**"] },
          ],
        }),
      }),
    );
    expect(idBatchRes.status).toBe(201);

    const atomicFailRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          space: "demo",
          tasks: [
            { id: "t-rollback-ok", prompt: "有效第一项", scope: ["src/**"] },
            { id: "t-id-parent", prompt: "冲突 ID 触发整批回滚", scope: ["src/**"] },
          ],
        }),
      }),
    );
    expect(atomicFailRes.status).toBe(409);
    expect(server.store.getTaskIndex("t-rollback-ok")).toBeNull();

    // Round 2 P2 checks: host_scoped rejects root/home wildcards & relative paths; batch rollback restores upstream P2 priority
    for (const badScope of [["/**"], ["~/**"], ["config.yaml"]]) {
      const badHostRes = await server.app.request(
        new Request("http://127.0.0.1/api/tasks/express", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            space: "local",
            workspace_mode: "host_scoped",
            scope: badScope,
            prompt: "禁止宽泛或相对宿主机路径",
            accept_cmd: "true",
          }),
        }),
      );
      expect(badHostRes.status).toBe(409);
      expect(((await badHostRes.json()) as { reason: string }).reason).toBe("missing_host_scope");
    }

    const upstreamRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/express", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-upstream-p2",
          space: "demo",
          priority: "P2",
          prompt: "已有 P2 上游任务",
          scope: ["src/**"],
        }),
      }),
    );
    expect(upstreamRes.status).toBe(201);
    expect(server.store.getTaskIndex("t-upstream-p2")?.effective_priority).toBe("P2");

    const p0RollbackRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          space: "demo",
          tasks: [
            {
              id: "t-p0-child-fail",
              priority: "P0",
              depends_on: ["t-upstream-p2"],
              prompt: "临时提权上游后再回滚",
              scope: ["src/**"],
            },
            { id: "t-upstream-p2", prompt: "冲突 ID 触发回滚", scope: ["src/**"] },
          ],
        }),
      }),
    );
    expect(p0RollbackRes.status).toBe(409);
    expect(server.store.getTaskIndex("t-p0-child-fail")).toBeNull();
    expect(server.store.getTaskIndex("t-upstream-p2")?.effective_priority).toBe("P2");

    // Verify GET /api/bootstrap reads done_digest from SQLite without scanning tasks/<id>/runs via fs.readdirSync
    server.store.createTask(
      TaskCardSchema.parse({
        schema_version: 1,
        id: "t-done-boot",
        title: "Done bootstrap digest",
        space: "demo",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        contract_version: 1,
        contract: {
          goal: "Done digest cached in SQLite",
          end: "Boot without disk run scan",
          accept_cmd: "true",
          accept_files_hash: "sha256:doneboot",
          scope: ["src/**"],
          deliver: { mode: "merge_main", cmd: null },
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
        created_at: "2026-12-04T09:00:00.000Z",
        updated_at: "2026-12-04T09:00:00.000Z",
      }),
      "# Done Bootstrap",
    );
    writeYamlAtomic(
      server.store.paths.runYaml("t-done-boot", "001-implement"),
      {
        schema_version: 1,
        run_id: "run-boot-1",
        task_id: "t-done-boot",
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: { backendId: "fake", sessionId: "s-boot-1" },
        started_at: "2026-12-04T09:00:01.000Z",
      },
      RunMetaSchema,
    );
    server.store.persistRunBeforeDispatch(
      RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-boot-2",
        task_id: "t-done-boot",
        stage: "accept",
        round: 1,
        role: "verifier",
        contract_version: 1,
        backend_id: "fake",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: { backendId: "fake", sessionId: "s-boot-2" },
        started_at: "2026-12-04T09:00:02.000Z",
      }),
      "002-accept",
    );
    writeYamlAtomic(
      server.store.paths.gateYaml("t-done-boot", "001-implement"),
      {
        schema_version: 1,
        run_id: "run-boot-1",
        contract_version: 1,
        schema_ok: true,
        scope_ok: true,
        artifacts_ok: true,
        out_of_scope_paths: [],
        frozen_files_changed: [],
        accept_exit_code: 0,
        accept_duration_ms: 15,
        escalated_to_l2: false,
        checked_at: "2026-12-04T09:00:03.000Z",
      },
      GateReportSchema,
    );
    writeYamlAtomic(
      server.store.paths.runAcceptReportYaml("t-done-boot", "002-accept"),
      {
        schema_version: 1,
        run_id: "run-boot-2",
        contract_version: 1,
        checked_at: "2026-12-04T09:00:04.000Z",
        entry_kind: "http_server",
        verdict: "pass",
        gate_ok: true,
        rejection_reasons: [],
        services: [],
        traffic: { observed: true, total_requests: 1, unique_paths: ["/"], error_responses: [] },
        evidence_files: [
          { rel_path: "evidence/ok.png", kind: "image", size_bytes: 64, valid: true },
        ],
        scenarios: [],
      },
      AcceptVerificationReportSchema,
    );
    server.store.appendStateEvent("t-done-boot", {
      type: "done",
      at: "2026-12-04T09:00:05.000Z",
    });

    const readdirSpy = vi.spyOn(fs, "readdirSync");
    try {
      const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
      expect(bootRes.status).toBe(200);
      const bootJson = (await bootRes.json()) as {
        tasks: Array<{
          id: string;
          done_digest?: { gate_passed: boolean; evidence_count: number };
        }>;
      };
      const doneBootTask = bootJson.tasks.find((t) => t.id === "t-done-boot");
      expect(doneBootTask?.done_digest).toEqual({ gate_passed: true, evidence_count: 1 });
      const runsDirTarget = server.store.paths.runsDir("t-done-boot");
      const scannedRuns = readdirSpy.mock.calls.some(([dir]) => String(dir) === runsDirTarget);
      expect(scannedRuns).toBe(false);
    } finally {
      readdirSpy.mockRestore();
    }
  });
});

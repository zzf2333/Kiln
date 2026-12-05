import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  ProvidersConfigSchema,
  RosterConfigSchema,
  TaskCardSchema,
  WorkflowsConfigSchema,
  buildCustomWorkflow,
  buildWorkflowPreset,
  createDefaultBuiltinRosterMetadata,
  createDefaultProvidersConfig,
  createDefaultWorkflowsConfig,
  projectWorkflowsConfigToRoster,
  type BackendCapabilities,
  type ProviderEntry,
  type RunEvent,
  type SessionRef,
  type SseEvent,
} from "@kiln/protocol";
import {
  BackendRegistry,
  CodexAppServerBackend,
  CompositeBackend,
  PiRpcBackend,
  ProviderHealthTracker,
  type BackendRunSpec,
  type ExecutionBackend,
  type ProviderTelemetryBackend,
} from "../../backend/index.js";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";
import { mapDomainError } from "../errors.js";
import {
  InvalidSpacePathError,
  KilndServer,
  MAX_CONSECUTIVE_FAILED_WRITE_ATTEMPTS,
  MAX_READONLY_SAME_TOOL_TARGET_CALLS,
  extractDeterministicTaskRetro,
  hasUnconsumedPostDispatchSteer,
  importGithubIssueToDraft,
  inspectGitSpacePath,
  inspectTailscaleStatus,
  normalizeResearchMarkdown,
} from "../index.js";
import { buildHandoffMarkdown } from "../orchestrator-handoff.js";

function makeTempDir(prefix = "kiln-multi-qa-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGitRepo(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe("MULTI-ANGLE QA report fixes (BUG-003..007 & items 8, 9, 11)", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("BUG-003: flags unauthenticated Codex CLI and empty-model / unreachable-local-server Pi CLI instead of reporting ready", async () => {
    const root = makeTempDir("kiln-bug003-");
    tempDirs.push(root);

    // 1. Fake Codex app-server: model/list succeeds, account/rateLimits/read fails auth, account/read reports requiresOpenaiAuth=true
    const unauthCodexScript = path.join(root, "codex-unauth.mjs");
    fs.writeFileSync(
      unauthCodexScript,
      `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.170.0");
  process.exit(0);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const i = buf.indexOf("\\n");
    if (i === -1) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-fake" } }) + "\\n");
    } else if (msg.method === "model/list") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: "gpt-5.4", displayName: "GPT-5.4" }] } }) + "\\n");
    } else if (msg.method === "account/rateLimits/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32600, message: "codex account authentication required" } }) + "\\n");
    } else if (msg.method === "account/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } }) + "\\n");
    }
  }
});
`,
      "utf8",
    );

    const baseCfg = createDefaultProvidersConfig();
    const codexEntry = {
      ...baseCfg.providers.find((p) => p.id === "codex")!,
      enabled: true,
      command: process.execPath,
      args: [unauthCodexScript],
      env: { OPENAI_API_KEY: "" },
    };
    const codexHealth = new ProviderHealthTracker();
    const codexBackend = new CodexAppServerBackend({
      provider: codexEntry,
      healthTracker: codexHealth,
    });
    const codexProbe = await codexBackend.probeProvider();
    expect(codexProbe.available).toBe(false);
    expect(codexProbe.authRequired).toBe(true);
    expect(codexProbe.detail).toContain("尚未完成登录认证");
    expect(codexHealth.buildRuntimeStatus(codexEntry, [], null).status).toBe("auth_required");

    // 1b. Codex with inactive [model_providers.ollama] section must stay ready when logged in
    const okCodexScript = path.join(root, "codex-ok.mjs");
    fs.writeFileSync(
      okCodexScript,
      `
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.170.0");
  process.exit(0);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const i = buf.indexOf("\\n");
    if (i === -1) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-fake" } }) + "\\n");
    } else if (msg.method === "model/list") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ id: "gpt-5.4", displayName: "GPT-5.4" }] } }) + "\\n");
    } else if (msg.method === "account/rateLimits/read") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { rateLimits: { primary: null, secondary: null } } }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    const codexHomeInactive = path.join(root, "codex-home-inactive");
    fs.mkdirSync(codexHomeInactive, { recursive: true });
    fs.writeFileSync(
      path.join(codexHomeInactive, "config.toml"),
      `model = "gpt-5.4"\n[model_providers.ollama]\nbase_url = "http://127.0.0.1:59124/v1"\n`,
      "utf8",
    );
    const codexInactiveBackend = new CodexAppServerBackend({
      provider: {
        ...codexEntry,
        command: process.execPath,
        args: [okCodexScript],
      },
      sourceCodexHome: codexHomeInactive,
      kilnHome: path.join(root, "codex-kiln-home"),
      probeLoopbackFn: async () => ({
        isLoopback: true,
        reachable: false,
        hostPort: "127.0.0.1:59124",
      }),
    });
    const inactiveProbe = await codexInactiveBackend.probeProvider();
    expect(inactiveProbe.available).toBe(true);

    // 2. Pi RPC with 0 models -> auth_required (use #!/bin/sh wrapper because PiRpcBackend prepends --mode rpc)
    const piEmptyScript = path.join(root, "pi-empty.mjs");
    fs.writeFileSync(
      piEmptyScript,
      `
if (process.argv.includes("--version")) {
  console.log("pi 1.6.1");
  process.exit(0);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const i = buf.indexOf("\\n");
    if (i === -1) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_available_models") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", success: true, data: { models: [] } }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    const piEmptyBin = path.join(root, "pi-empty-bin.sh");
    fs.writeFileSync(
      piEmptyBin,
      `#!/bin/sh\nexec "${process.execPath}" "${piEmptyScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(piEmptyBin, 0o755);
    const piEmptyEntry: ProviderEntry = {
      ...baseCfg.providers.find((p) => p.id === "pi")!,
      enabled: true,
      command: piEmptyBin,
      args: ["--mode", "rpc"],
      env: { PI_CODING_AGENT_DIR: path.join(root, "pi-empty-agent") },
    };
    const piEmptyHealth = new ProviderHealthTracker();
    const piEmptyBackend = new PiRpcBackend({
      provider: piEmptyEntry,
      healthTracker: piEmptyHealth,
    });
    const piEmptyProbe = await piEmptyBackend.probeProvider();
    expect(piEmptyProbe.available).toBe(false);
    expect(piEmptyProbe.authRequired).toBe(true);
    expect(piEmptyHealth.buildRuntimeStatus(piEmptyEntry, [], null).status).toBe("auth_required");

    // 3. Pi RPC with models.json pointing at unreachable local loopback inference port -> unavailable until reachable
    const piLocalAgentDir = path.join(root, "pi-local-agent");
    fs.mkdirSync(piLocalAgentDir, { recursive: true });
    fs.writeFileSync(
      path.join(piLocalAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:59123/v1",
            models: [{ id: "qwen3-4b" }],
          },
        },
      }),
      "utf8",
    );
    const piLocalScript = path.join(root, "pi-local.mjs");
    fs.writeFileSync(
      piLocalScript,
      `
if (process.argv.includes("--version")) {
  console.log("pi 1.6.1");
  process.exit(0);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const i = buf.indexOf("\\n");
    if (i === -1) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_available_models") {
      process.stdout.write(JSON.stringify({
        id: msg.id,
        type: "response",
        success: true,
        data: { models: [{ provider: "local", id: "qwen3-4b", name: "Qwen3 4B" }] },
      }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    const piLocalBin = path.join(root, "pi-local-bin.sh");
    fs.writeFileSync(
      piLocalBin,
      `#!/bin/sh\nexec "${process.execPath}" "${piLocalScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(piLocalBin, 0o755);
    const piLocalEntry: ProviderEntry = {
      ...baseCfg.providers.find((p) => p.id === "pi")!,
      enabled: true,
      command: piLocalBin,
      args: ["--mode", "rpc"],
      env: { PI_CODING_AGENT_DIR: piLocalAgentDir },
    };
    let localServerUp = false;
    const piLocalHealth = new ProviderHealthTracker();
    const piLocalBackend = new PiRpcBackend({
      provider: piLocalEntry,
      healthTracker: piLocalHealth,
      probeLoopbackFn: async () => ({
        isLoopback: true,
        reachable: localServerUp,
        hostPort: "127.0.0.1:59123",
      }),
    });
    const downProbe = await piLocalBackend.probeProvider();
    expect(downProbe.available).toBe(false);
    expect(downProbe.detail).toContain("本地推理服务未启动或无法连接 (127.0.0.1:59123)");
    expect(piLocalHealth.buildRuntimeStatus(piLocalEntry, [], null).status).toBe("unavailable");

    localServerUp = true;
    const upProbe = await piLocalBackend.probeProvider();
    expect(upProbe.available).toBe(true);
    expect(piLocalHealth.buildRuntimeStatus(piLocalEntry, [], null).status).toBe("ready");
  });

  it("BUG-004, BUG-005 & Item 11: publishes catalog.changed SSE on remote pairing, space upsert, and draft upsert, and formats space errors in Chinese", async () => {
    const root = makeTempDir("kiln-sse-catalog-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    const nonGitDir = path.join(root, "not-git");
    fs.mkdirSync(nonGitDir, { recursive: true });

    await expect(inspectGitSpacePath(path.join(root, "does-not-exist"))).rejects.toThrow(
      /Directory does not exist:/,
    );
    await expect(inspectGitSpacePath(nonGitDir)).rejects.toThrow(/not inside a Git repository/);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "catalog-secret-0123456789abcdef",
    });
    servers.push(server);
    await server.start();

    const missingInspectRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: path.join(root, "does-not-exist") }),
      }),
    );
    expect(missingInspectRes.status).toBe(400);
    expect(((await missingInspectRes.json()) as { message: string }).message).toContain(
      "目录不存在：",
    );

    const nonGitInspectRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: nonGitDir }),
      }),
    );
    expect(nonGitInspectRes.status).toBe(400);
    expect(((await nonGitInspectRes.json()) as { message: string }).message).toContain(
      "不是 Git 仓库",
    );

    const localSseAbort = new AbortController();
    const localSseRes = await server.app.request(
      new Request("http://127.0.0.1/api/events?includeCatalog=1", {
        signal: localSseAbort.signal,
      }),
    );
    expect(localSseRes.status).toBe(200);
    const localReader = localSseRes.body!.getReader();

    const pair1Challenge = server.remoteAuth.createPairingChallenge();
    const pair1Res = await server.remoteApp.request(
      new Request("http://127.0.0.1/api/auth/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pair1Challenge.code, label: "Phone 1" }),
      }),
    );
    expect(pair1Res.status).toBe(200);
    const rawCookie = pair1Res.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(rawCookie).toContain("kiln_session=");

    const remoteSseAbort = new AbortController();
    const remoteSseRes = await server.remoteApp.request(
      new Request("http://127.0.0.1/api/events?includeCatalog=1", {
        headers: { Cookie: rawCookie },
        signal: remoteSseAbort.signal,
      }),
    );
    expect(remoteSseRes.status).toBe(200);
    const remoteReader = remoteSseRes.body!.getReader();

    try {
      const challenge = server.remoteAuth.createPairingChallenge();
      const pairRes = await server.remoteApp.request(
        new Request("http://127.0.0.1/api/auth/pair", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: challenge.code, label: "iPhone QA" }),
        }),
      );
      expect(pairRes.status).toBe(200);

      const spaceRes = await server.app.request(
        new Request("http://127.0.0.1/api/spaces/demo2", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "demo2",
            repo_path: repoPath,
            default_branch: "main",
            copy_untracked: [],
            clone_deps: [],
            freeze_patterns: [],
          }),
        }),
      );
      expect(spaceRes.status).toBe(201);

      const draftRes = await server.app.request(
        new Request("http://127.0.0.1/api/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "d-cli-1", title: "CLI Draft", space: "demo2" }),
        }),
      );
      expect(draftRes.status).toBe(201);

      const readScopes = async (
        reader: ReadableStreamDefaultReader<Uint8Array>,
        expectedCount: number,
      ): Promise<string[]> => {
        const decoder = new TextDecoder();
        let text = "";
        const scopes: string[] = [];
        const deadline = Date.now() + 2000;
        while (scopes.length < expectedCount && Date.now() < deadline) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += decoder.decode(chunk.value, { stream: true });
          const frames = text.split("\n\n");
          text = frames.pop() ?? "";
          for (const frame of frames) {
            const dataLine = frame
              .split("\n")
              .find((l) => l.startsWith("data: "))
              ?.slice(6);
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine) as SseEvent;
            if (parsed.type === "catalog.changed") {
              scopes.push(parsed.scope);
            }
          }
        }
        return scopes;
      };

      const [localScopes, remoteScopes] = await Promise.all([
        readScopes(localReader, 4),
        readScopes(remoteReader, 2),
      ]);
      expect(localScopes).toEqual(["remote_devices", "remote_devices", "spaces", "drafts"]);
      expect(remoteScopes).toEqual(["spaces", "drafts"]);
    } finally {
      localSseAbort.abort();
      remoteSseAbort.abort();
      await localReader.cancel().catch(() => {});
      await remoteReader.cancel().catch(() => {});
    }
  });

  it("BUG-007 & Items 8, 9, BUG-006: materializes read-only delta receipt on Turn 1, respects contract.require_review on docs_only, captures accept_output, and reflects dispatch_failures in retro", async () => {
    const root = makeTempDir("kiln-pi-review-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let workerCalls = 0;
    let reviewerCalls = 0;

    // Mock ExecutionBackend where `pi` has mcpInjection=false and readOnlySandbox=true (so reviewer cannot write RECEIPT.md directly)
    const mockBackend: ExecutionBackend = {
      backendId: "mock-pi",
      async listAgents() {
        return [
          {
            id: "pi",
            label: "Pi Coding Agent",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "local/qwen3-4b", label: "Qwen3 4B", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: true,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-pi",
          sessionId: `${spec.role}-${spec.runId}`,
          meta: { role: spec.role, runId: spec.runId, cwd: spec.cwd },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as { role?: string; runId?: string; cwd?: string };
        const role = meta.role ?? "worker";
        const runId = meta.runId ?? "run-1";
        const cwd = meta.cwd ?? "";
        const now = new Date().toISOString();

        if (role === "worker") {
          workerCalls += 1;
          fs.writeFileSync(path.join(cwd, "README.md"), "# Demo\n从这里开始使用本项目。\n", "utf8");
          execFileSync("git", ["add", "README.md"], { cwd });
          execFileSync("git", ["commit", "-m", "docs: add getting started"], { cwd });
          const implDir = fs
            .readdirSync(server.store.paths.runsDir("t-102"))
            .find((d) => d.includes("implement"))!;
          const workerReceiptPath = server.store.paths.receiptMd("t-102", implDir);
          fs.writeFileSync(
            workerReceiptPath,
            `---
run_id: ${runId}
contract_version: 1
outcome: completed
input_ref: HEAD
output_ref: HEAD
changed_paths:
  - README.md
accept_result: pass
is_bugfix: false
complexity_escalate: false
---
## 改动说明
补充 README 说明
## 验证命令与真实输出
\`grep -q '从这里开始' README.md\`
## 未完成或待决问题
无
`,
            "utf8",
          );
          yield { kind: "message", at: now, text: "implemented README", delta: false };
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }

        if (role === "reviewer") {
          reviewerCalls += 1;
          // Emit receipt ONLY via delta:true text chunks (simulating Pi read-only session with write tools stripped)
          const part1 = `先读取修改。\n---\nrun_id: ${runId}\ncontract_version: 1\n`;
          const part2 = `reviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\n内容有效且明确说明了起步操作。\n## 缺陷清单\n无\n## 测试真实性与复现核查\n已核对 README.md 修改与验证命令一致。\n`;
          yield { kind: "message", at: now, text: part1, delta: true };
          yield { kind: "message", at: now, text: part2, delta: true };
          yield { kind: "exit", at: now, reason: "completed" };
        }
      },
      async cancel() {},
      async probe() {
        return { alive: true, status: "running" as const };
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

    const registry = new BackendRegistry();
    registry.register(mockBackend);
    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "pi-review-secret-0123456789abcdef",
    });
    servers.push(server);

    // Start with EMPTY roles.yaml first so t-102 hits 1 dispatch_error before roles are configured (tests BUG-006 retro honesty)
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

    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-102", title: "Docs with mandatory review", space: "demo" }),
      }),
    );
    expect(draftRes.status).toBe(201);

    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-102/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-102",
          title: "Docs with mandatory review",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("standard_dev"),
          contract: {
            goal: "Update README clearly",
            end: "README updated",
            accept_cmd: "grep -q '从这里开始' README.md",
            scope: ["README.md"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief\nAdd clear getting-started note to README.md",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    await waitUntil(() => server.store.getTaskIndex("t-102")?.status === "waiting");
    const pending = server.pendingDecisions.get("t-102");
    expect(pending?.reason).toBe("dispatch_error");

    const putRolesRes = await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          makeRosterFromLegacyRoles({
            heterogeneous_review: false,
            roles: {
              worker: { backend_id: "mock-pi", agent: "pi", model: "local/qwen3-4b" },
              reviewer: { backend_id: "mock-pi", agent: "pi", model: "local/qwen3-4b" },
            },
          }),
        ),
      }),
    );
    expect(putRolesRes.status).toBe(200);

    const resumeRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-102/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending!.id,
          option_id: "opt-retry",
          action: "resume",
        }),
      }),
    );
    expect(resumeRes.status).toBe(200);

    await waitUntil(() => server.store.getTaskIndex("t-102")?.status === "done");
    expect(workerCalls).toBe(1);
    // require_review=true ensured docs_only did NOT skip review, AND read-only Pi receipt succeeded on Turn 1
    expect(reviewerCalls).toBe(1);

    const runDirs = fs.readdirSync(server.store.paths.runsDir("t-102"));
    const implDir = runDirs.find((d) => d.includes("implement"))!;
    const gateYaml = fs.readFileSync(server.store.paths.gateYaml("t-102", implDir), "utf8");
    const gate = GateReportSchema.parse((await import("yaml")).parse(gateYaml));
    expect(gate.accept_cmd).toBe("grep -q '从这里开始' README.md");
    expect(gate.accept_output).toBe("");

    const revDir = runDirs.find((d) => d.includes("review"))!;
    const materializedReceipt = fs.readFileSync(
      server.store.paths.receiptMd("t-102", revDir),
      "utf8",
    );
    expect(materializedReceipt).toContain("verdict: pass");

    const retro = extractDeterministicTaskRetro(server.store, "t-102");
    expect(retro.metrics.dispatch_failures).toBe(1);
    expect(retro.metrics.human_decisions).toBe(1);
    expect(retro.metrics.first_pass).toBe(false);
    expect(retro.summary).not.toContain("顺滑通过");
    expect(retro.summary).toContain("1 次启动前派发阻断");
  });

  it("BUG-008: PiRpcBackend emits tool end isError/detail and only emits file_write when edit/write succeeds", async () => {
    const root = makeTempDir("kiln-bug008-");
    tempDirs.push(root);

    const piToolScript = path.join(root, "pi-tool-telemetry.mjs");
    fs.writeFileSync(
      piToolScript,
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const i = buf.indexOf("\\n");
    if (i === -1) break;
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", success: true, data: { sessionId: "pi-bug008-s1" } }) + "\\n");
    } else if (msg.type === "get_session_stats") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", success: true, data: {} }) + "\\n");
    } else if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", success: true, data: {} }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "edit", args: { path: "README.md" } }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc-1",
        toolName: "edit",
        isError: true,
        result: { content: [{ type: "text", text: "Could not find exact text in README.md" }] }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "tc-2", toolName: "edit", args: { path: "docs/ok.md" } }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc-2",
        toolName: "edit",
        isError: false,
        result: { content: [{ type: "text", text: "Successfully edited docs/ok.md" }] }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
    }
  }
});
`,
      "utf8",
    );
    const piBin = path.join(root, "pi-tool-bin.sh");
    fs.writeFileSync(
      piBin,
      `#!/bin/sh\nexec "${process.execPath}" "${piToolScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(piBin, 0o755);

    const baseCfg = createDefaultProvidersConfig();
    const piEntry: ProviderEntry = {
      ...baseCfg.providers.find((p) => p.id === "pi")!,
      enabled: true,
      command: piBin,
      args: ["--mode", "rpc"],
      env: { PI_CODING_AGENT_DIR: path.join(root, "pi-agent") },
    };
    const backend = new PiRpcBackend({ provider: piEntry });
    const sessionRef = await backend.start({
      runId: "run-bug008",
      taskId: "t-bug008",
      role: "worker",
      cwd: root,
      agent: "pi",
      model: "local/qwen3",
      prompt: "test edit telemetry",
      freshContext: true,
    });
    const collected: RunEvent[] = [];
    for await (const ev of backend.events(sessionRef)) {
      collected.push(ev);
    }

    const writeEvents = collected.filter(
      (e): e is Extract<RunEvent, { kind: "file_write" }> => e.kind === "file_write",
    );
    expect(writeEvents.map((e) => e.path)).toEqual(["docs/ok.md"]);

    const toolEnds = collected.filter(
      (e): e is Extract<RunEvent, { kind: "tool" }> => e.kind === "tool" && e.phase === "end",
    );
    expect(toolEnds).toHaveLength(2);
    expect(toolEnds[0]?.isError).toBe(true);
    expect(toolEnds[0]?.detail).toContain("Could not find exact text in README.md");
    expect(toolEnds[1]?.isError).toBe(false);
    await backend.dispose();
  });

  it("Items 05, 06, 07, 15, 17: supports verifier CLI template, command_error accept pause/edit, draft workflow_summary, duplicate GitHub issue guard, and space raw_message", async () => {
    const root = makeTempDir("kiln-follow-qa-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    // Item 17: InvalidSpacePathError preserves raw_message in error payload
    const spacePayload = mapDomainError(
      new InvalidSpacePathError("fatal: not a git repository", "请提供有效的 Git 仓库目录"),
    ).payload;
    expect(spacePayload.raw_message).toBe("fatal: not a git repository");

    const registry = new BackendRegistry();
    let workerCall = 0;
    let reviewerCall = 0;
    let verifierCall = 0;
    let server!: KilndServer;

    const mockBackend: ExecutionBackend = {
      backendId: "mock-codex",
      async listAgents() {
        return [
          {
            id: "codex",
            label: "Codex",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-codex",
          sessionId: `${spec.runId}-s`,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
          },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as {
          taskId: string;
          role: string;
          runId: string;
          cwd: string;
        };
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(meta.taskId));
        const stageHint =
          meta.role === "verifier" ? "accept" : meta.role === "reviewer" ? "review" : "implement";
        const runDirName = [...runDirs].reverse().find((d) => d.includes(stageHint))!;
        const rPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        if (meta.role === "worker") {
          workerCall += 1;
          fs.writeFileSync(path.join(meta.cwd, "app.mjs"), "console.log(42);\n", "utf8");
          execFileSync("git", ["add", "app.mjs"], { cwd: meta.cwd });
          execFileSync("git", ["commit", "-m", "feat: add app.mjs"], { cwd: meta.cwd });
          yield { kind: "file_write", at: now, path: "app.mjs" };
          fs.writeFileSync(
            rPath,
            `---
run_id: "${meta.runId}"
contract_version: 1
outcome: completed
input_ref: HEAD
output_ref: HEAD
changed_paths:
  - app.mjs
accept_result: pass
is_bugfix: false
complexity_escalate: false
---
## 改动说明
完成 app.mjs 实现
## 验证命令与真实输出
已通过
## 未完成或待决问题
无
`,
            "utf8",
          );
        } else if (meta.role === "reviewer") {
          reviewerCall += 1;
          const card = server.store.readTaskCard(meta.taskId)!;
          if (meta.taskId === "t-105-err" && reviewerCall === 1) {
            fs.writeFileSync(
              rPath,
              `---
run_id: "${meta.runId}"
contract_version: ${card.contract_version}
reviewed_ref: HEAD
verdict: changes_requested
outcome: need_decision
category: ambiguous_rule
question: 请确认验收命令配置后继续进入 accept 阶段。
options:
  - id: opt-continue
    label: 确认验收命令并继续
    action: resume
    recommended: true
p0: 0
p1: 0
p2: 0
---
## 结论
待确认验收命令。
## 缺陷清单
无
## 测试真实性与复现核查
已核对改动。
## 未完成或待决问题
请确认 accept_cmd。
`,
              "utf8",
            );
          } else {
            fs.writeFileSync(
              rPath,
              `---
run_id: "${meta.runId}"
contract_version: ${card.contract_version}
reviewed_ref: HEAD
verdict: pass
p0: 0
p1: 0
p2: 0
---
## 结论
通过审查。
## 缺陷清单
无
## 测试真实性与复现核查
已核对 app.mjs 与测试。
`,
              "utf8",
            );
          }
        } else if (meta.role === "verifier") {
          verifierCall += 1;
          const card = server.store.readTaskCard(meta.taskId)!;
          const cmd = card.contract.accept_cmd;
          const isBroken = cmd.includes('"console.log(42)') && !cmd.endsWith('"');
          fs.writeFileSync(
            rPath,
            `---
run_id: "${meta.runId}"
contract_version: ${card.contract_version}
verified_ref: HEAD
verdict: ${isBroken ? "fail" : "pass"}
entry_mode: "cli"
passed_scenarios: ${isBroken ? 0 : 1}
failed_scenarios: ${isBroken ? 1 : 0}
console_errors_count: 0
evidence_files: []
scenarios:
  - name: "cli-run"
    status: ${isBroken ? "fail" : "pass"}
    note: ${JSON.stringify(isBroken ? "Command failed with syntax error" : "Printed 42")}
    evidence_files: []
---
## 验收场景明细
- ${isBroken ? "/bin/sh: Syntax error: Unterminated quoted string" : "通过 CLI 入口验证。"}
`,
            "utf8",
          );
        }
        yield { kind: "exit", at: now, reason: "completed" };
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
    registry.register(mockBackend);

    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "qa-follow-up-secret-0123456789abcd",
    });
    servers.push(server);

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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    const putRosterRes = await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              pm: {
                ...rosterSeed.pm,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
              },
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
              },
              reviewer: {
                ...rosterSeed.reviewer,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                verifier_capabilities: ["cli", "browser"],
              },
              deliverer: {
                ...rosterSeed.deliverer,
                enabled: true,
                mode: "kernel",
              },
            },
          }),
        ),
      }),
    );
    expect(putRosterRes.status).toBe(200);

    // Item 15: duplicate GitHub issue guard + forceNew override
    const mockGh: NonNullable<
      Parameters<typeof importGithubIssueToDraft>[0]["execCommand"]
    > = async (cmd) => {
      if (cmd === "git") {
        return { code: 0, stdout: "https://github.com/acme/demo.git\n", stderr: "" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          number: 42,
          title: "Fix accept command handling",
          body: "Reproduce broken shell quote in accept_cmd",
          url: "https://github.com/acme/demo/issues/42",
          author: { login: "alice" },
          labels: [{ name: "bug" }],
        }),
        stderr: "",
      };
    };
    const imp1 = await importGithubIssueToDraft({
      store: server.store,
      spaceId: "demo",
      issueInput: "#42",
      execCommand: mockGh,
    });
    expect(imp1.duplicate).toBe(false);
    const imp2 = await importGithubIssueToDraft({
      store: server.store,
      spaceId: "demo",
      issueInput: "#42",
      execCommand: mockGh,
    });
    expect(imp2.duplicate).toBe(true);
    expect(imp2.draft.id).toBe(imp1.draft.id);
    const imp3 = await importGithubIssueToDraft({
      store: server.store,
      spaceId: "demo",
      issueInput: "#42",
      forceNew: true,
      execCommand: mockGh,
    });
    expect(imp3.duplicate).toBe(false);
    expect(imp3.draft.id).not.toBe(imp1.draft.id);

    // Item 06: verifier handoff adapts CLI vs Browser template
    const baseFullWf = buildWorkflowPreset("full_delivery");
    const sampleCard = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-tpl-check",
      space: "demo",
      parent: null,
      title: "Template check",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      workflow: baseFullWf,
      contract_version: 1,
      depends_on: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      contract: {
        goal: "Test template",
        end: "Done",
        accept_cmd: "node app.mjs",
        scope: ["app.mjs"],
        frozen_files: [],
        non_goals: [],
        require_review: false,
        human_accept: false,
        accept_files_hash: "pending-v1",
        deliver: { mode: "merge_main", cmd: null },
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_tokens: 100_000,
      },
    });
    const cliHandoff = buildHandoffMarkdown({
      store: server.store,
      card: sampleCard,
      runId: "r-cli",
      runDirName: "01-accept",
      stage: "accept",
      round: 1,
      role: "verifier",
      cwd: repoPath,
      mcpEnabled: false,
    });
    expect(cliHandoff).toContain("entry_mode: cli");
    expect(cliHandoff).toContain("evidence_files: []");

    const browserHandoff = buildHandoffMarkdown({
      store: server.store,
      card: sampleCard,
      runId: "r-web",
      runDirName: "01-accept",
      stage: "accept",
      round: 1,
      role: "verifier",
      cwd: repoPath,
      mcpEnabled: false,
      acceptEnvContext: {
        entryKind: "http_server",
        requiredCapability: "browser",
        services: [],
        evidenceDir: ".kiln/runs/01-accept/evidence",
      },
    });
    expect(browserHandoff).toContain("entry_mode: browser");
    expect(browserHandoff).toContain("evidence/scenario-1.png");

    // Item 05: Commit agent-verifier task & assert workflow_summary.acceptance_mode === "agent_verifier"
    const commitRes = await server.app.request(
      new Request(`http://127.0.0.1/api/drafts/${imp1.draft.id}/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-105",
          title: "CLI accept syntax recovery",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: false,
            includeAccept: true,
            acceptMode: "verifier",
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Create app.mjs and run CLI output",
            end: "node app.mjs prints 42",
            accept_cmd: "node app.mjs",
            scope: ["app.mjs"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief\nRun CLI accept.",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);
    const commitBody = (await commitRes.json()) as {
      workflow_summary: { accept_mode: string; stages: string[] };
    };
    expect(commitBody.workflow_summary.accept_mode).toBe("agent_verifier");
    expect(commitBody.workflow_summary.stages).toContain("accept");

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-105");
      if (idx?.status === "waiting") {
        throw new Error(
          `t-105 unexpectedly waiting: ${JSON.stringify(server.pendingDecisions.get("t-105"))}`,
        );
      }
      return idx?.status === "done";
    });
    expect(workerCall).toBe(1);
    expect(verifierCall).toBe(1);

    // Item 07: Test accept_command_execution_error & inline contract_update fix via decide
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-105-err", title: "Accept syntax error", space: "demo" }),
      }),
    );
    const commitErrTaskRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-105-err/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-105-err",
          title: "Accept syntax error",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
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
                  { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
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
          contract: {
            goal: "Run valid impl then patch broken accept_cmd",
            end: "Broken quote triggers accept_command_execution_error",
            accept_cmd: "node -e 'process.exit(0)'",
            scope: ["app.mjs"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief\nTest command error.",
        }),
      }),
    );
    expect(commitErrTaskRes.status).toBe(201);

    await waitUntil(() => server.store.getTaskIndex("t-105-err")?.status === "waiting");
    const reviewPauseDec = server.pendingDecisions.get("t-105-err")!;
    expect(reviewPauseDec).toBeTruthy();

    const postJson = (p: string, b: unknown) =>
      server.app.request(
        new Request(`http://127.0.0.1${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(b),
        }),
      );
    const breakAcceptRes = await postJson("/api/tasks/t-105-err/decide", {
      decision_id: reviewPauseDec.id,
      option_id: reviewPauseDec.options[0]!.id,
      action: "resume",
      contract_update: {
        contract_patch: { accept_cmd: 'node -e "console.log(42)' },
        affected_stages: ["accept"],
        accept_files_hash: "auto",
      },
    });
    expect(breakAcceptRes.status).toBe(200);

    await waitUntil(
      () => server.pendingDecisions.get("t-105-err")?.reason === "accept_command_execution_error",
    );
    const detailRes = await server.app.request(new Request("http://127.0.0.1/api/tasks/t-105-err"));
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as { state: { stage: string; status: string } };
    expect(detailBody.state.status).toBe("waiting");
    expect(detailBody.state.stage).toBe("accept");

    const acceptRuns = fs
      .readdirSync(server.store.paths.runsDir("t-105-err"))
      .filter((d) => d.includes("accept"));
    const latestAcceptDir = acceptRuns[acceptRuns.length - 1]!;
    const reportRaw = fs.readFileSync(
      path.join(server.store.paths.runDir("t-105-err", latestAcceptDir), "ACCEPT_REPORT.yaml"),
      "utf8",
    );
    const parsedReport = AcceptVerificationReportSchema.parse(
      (await import("yaml")).parse(reportRaw),
    );
    expect(parsedReport.command_error?.command).toContain("console.log");

    // Simulate locked test_first_lock baseline before auto hash recomputation
    const errWtDir = path.join(server.store.paths.workspaceDir("t-105-err"), "worktree");
    fs.mkdirSync(path.join(errWtDir, "test"), { recursive: true });
    fs.writeFileSync(path.join(errWtDir, "test/contract.test.ts"), "// contract test\n", "utf8");
    execFileSync("git", ["add", "test/contract.test.ts"], { cwd: errWtDir });
    execFileSync("git", ["commit", "-m", "test: add locked contract test"], { cwd: errWtDir });
    const baselinePath = path.join(server.store.paths.taskDir("t-105-err"), "frozen_baseline.json");
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({
        hash: server.store.readTaskCard("t-105-err")!.contract.accept_files_hash,
        acceptCmd: server.store.readTaskCard("t-105-err")!.contract.accept_cmd,
        files: [{ path: "test/contract.test.ts", exists: true, sizeBytes: 17, sha256: "deadbeef" }],
      }),
      "utf8",
    );

    const cmdErrDec = server.pendingDecisions.get("t-105-err")!;
    const fixCmdRes = await postJson("/api/tasks/t-105-err/decide", {
      decision_id: cmdErrDec.id,
      option_id: cmdErrDec.options[0]!.id,
      action: "resume",
      contract_update: {
        contract_patch: { accept_cmd: 'node -e "console.log(42)"' },
        affected_stages: ["accept"],
        accept_files_hash: "auto",
      },
    });
    expect(fixCmdRes.status).toBe(200);
    const savedBaseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as {
      files: Array<{ path: string }>;
    };
    expect(savedBaseline.files.map((f) => f.path)).toContain("test/contract.test.ts");
    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-105-err");
      if (idx?.status === "waiting") {
        throw new Error(
          `t-105-err unexpectedly waiting: ${JSON.stringify(server.pendingDecisions.get("t-105-err"))}`,
        );
      }
      return idx?.status === "done";
    });
    const finalCard = server.store.readTaskCard("t-105-err")!;
    expect(finalCard.contract.accept_cmd).toBe('node -e "console.log(42)"');
    expect(finalCard.contract.accept_files_hash).not.toMatch(/^pending-/);
  });

  it("Review P1 regression: does NOT misclassify ENOENT deliverable failures or backtick apostrophes in verifier prose as accept_command_execution_error", async () => {
    const root = makeTempDir("kiln-accept-normal-fail-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let workerCalls = 0;
    let verifierCalls = 0;
    let server!: KilndServer;

    const mockBackend: ExecutionBackend = {
      backendId: "mock-codex",
      async listAgents() {
        return [
          {
            id: "codex",
            label: "Codex",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-codex",
          sessionId: `${spec.runId}-s`,
          meta: { taskId: spec.taskId, role: spec.role, runId: spec.runId, cwd: spec.cwd },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as {
          taskId: string;
          role: string;
          runId: string;
          cwd: string;
        };
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(meta.taskId));
        const runDirName = [...runDirs]
          .reverse()
          .find((d) => d.includes(meta.role === "verifier" ? "accept" : "implement"))!;
        const rPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        if (meta.role === "worker") {
          workerCalls += 1;
          fs.mkdirSync(path.join(meta.cwd, "dist"), { recursive: true });
          // First round omits dist/out.txt; rework round 2 produces it so accept passes!
          fs.writeFileSync(
            path.join(meta.cwd, "check.mjs"),
            "const fs = require('node:fs'); fs.readFileSync('dist/out.txt', 'utf8'); console.log('ok');\n",
            "utf8",
          );
          if (workerCalls >= 2) {
            fs.writeFileSync(path.join(meta.cwd, "dist/out.txt"), "artifact\n", "utf8");
          }
          execFileSync("git", ["add", "."], { cwd: meta.cwd });
          execFileSync("git", ["commit", "-m", `round-${workerCalls}`], { cwd: meta.cwd });
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - check.mjs\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nround ${workerCalls}\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
        } else if (meta.role === "verifier") {
          verifierCalls += 1;
          const missingDeliverable = verifierCalls === 1;
          if (missingDeliverable) {
            yield {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: "node check.mjs",
              phase: "end",
              isError: true,
              exitCode: 1,
              detail: "ENOENT: no such file or directory, open 'dist/out.txt'",
            };
          }
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\nverified_ref: HEAD\nverdict: ${missingDeliverable ? "fail" : "pass"}\nentry_mode: "cli"\npassed_scenarios: ${missingDeliverable ? 0 : 1}\nfailed_scenarios: ${missingDeliverable ? 1 : 0}\nconsole_errors_count: 0\nevidence_files: []\nscenarios:\n  - name: "check-artifact"\n    status: ${missingDeliverable ? "fail" : "pass"}\n    note: "Observed \`file doesn't exist\` in dist and \`User's config\` missing"\n    evidence_files: []\n---\n## 验收场景明细\n- Note: \`dist/out.txt doesn't exist\`\n`,
            "utf8",
          );
        }
        yield { kind: "exit", at: now, reason: "completed" };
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
    const registry = new BackendRegistry();
    registry.register(mockBackend);

    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "p1-accept-rework-secret-0123456789ab",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                verifier_capabilities: ["cli"],
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-normal-fail", title: "Normal ENOENT rework", space: "demo" }),
      }),
    );
    const res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-normal-fail/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-normal-fail",
          title: "Normal ENOENT rework",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: false,
            includeAccept: true,
            acceptMode: "verifier",
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Produce dist/out.txt",
            end: "node check.mjs prints ok",
            accept_cmd: "node -e 'process.exit(0)'",
            scope: ["check.mjs", "dist/out.txt"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(res.status).toBe(201);

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-normal-fail");
      if (idx?.status === "waiting") {
        throw new Error(
          `Expected automatic rework, got waiting: ${JSON.stringify(server.pendingDecisions.get("t-normal-fail"))}`,
        );
      }
      return idx?.status === "done";
    });
    expect(workerCalls).toBe(2);
    expect(verifierCalls).toBe(2);
  });

  it("Decision 2A: early fixed verifier syntax error followed by real ENOENT still reworks accept -> implement", async () => {
    const root = makeTempDir("kiln-accept-2a-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);
    let workerCalls = 0;
    let verifierCalls = 0;
    let server!: KilndServer;

    const mockBackend: ExecutionBackend = {
      backendId: "mock-codex",
      async listAgents() {
        return [
          {
            id: "codex",
            label: "Codex",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-codex",
          sessionId: `${spec.runId}-s`,
          meta: { taskId: spec.taskId, role: spec.role, runId: spec.runId, cwd: spec.cwd },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as {
          taskId: string;
          role: string;
          runId: string;
          cwd: string;
        };
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(meta.taskId));
        const runDirName = [...runDirs]
          .reverse()
          .find((d) => d.includes(meta.role === "verifier" ? "accept" : "implement"))!;
        const rPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        if (meta.role === "worker") {
          workerCalls += 1;
          fs.mkdirSync(path.join(meta.cwd, "dist"), { recursive: true });
          fs.writeFileSync(
            path.join(meta.cwd, "check.mjs"),
            "const fs = require('node:fs'); fs.readFileSync('dist/out.txt', 'utf8'); console.log('ok');\n",
            "utf8",
          );
          if (workerCalls >= 2) {
            fs.writeFileSync(path.join(meta.cwd, "dist/out.txt"), "artifact\n", "utf8");
          }
          execFileSync("git", ["add", "."], { cwd: meta.cwd });
          execFileSync("git", ["commit", "-m", `round-${workerCalls}`], { cwd: meta.cwd });
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - check.mjs\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nround ${workerCalls}\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
        } else if (meta.role === "verifier") {
          verifierCalls += 1;
          const missingDeliverable = verifierCalls === 1;
          if (missingDeliverable) {
            // Early self-corrected shell typo should NOT falsely trigger accept_command_execution_error
            yield {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: 'node -e "broken',
              phase: "end",
              isError: true,
              exitCode: 2,
              detail: 'zsh:1: unmatched "',
            };
            // Final verifier tool failure is a genuine product ENOENT failure
            yield {
              kind: "tool",
              at: now,
              name: "commandExecution",
              target: "node check.mjs",
              phase: "end",
              isError: true,
              exitCode: 1,
              detail: "ENOENT: no such file or directory, open 'dist/out.txt'",
            };
          }
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\nverified_ref: HEAD\nverdict: ${missingDeliverable ? "fail" : "pass"}\nentry_mode: "cli"\npassed_scenarios: ${missingDeliverable ? 0 : 1}\nfailed_scenarios: ${missingDeliverable ? 1 : 0}\nconsole_errors_count: 0\nevidence_files: []\nscenarios:\n  - name: "check-artifact"\n    status: ${missingDeliverable ? "fail" : "pass"}\n    note: "${missingDeliverable ? "dist/out.txt missing" : "verified"}"\n    evidence_files: []\n---\n## 验收场景明细\n- ${missingDeliverable ? "dist/out.txt missing" : "verified"}\n`,
            "utf8",
          );
        }
        yield { kind: "exit", at: now, reason: "completed" };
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
    const registry = new BackendRegistry();
    registry.register(mockBackend);

    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "p1-early-typo-then-enoent-secret-0123",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                verifier_capabilities: ["cli"],
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-2a-rework", title: "Early typo then ENOENT", space: "demo" }),
      }),
    );
    const res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-2a-rework/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-2a-rework",
          title: "Early typo then ENOENT",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: false,
            includeAccept: true,
            acceptMode: "verifier",
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Produce dist/out.txt",
            end: "node check.mjs prints ok",
            accept_cmd: "node -e 'process.exit(0)'",
            scope: ["check.mjs", "dist/out.txt"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(res.status).toBe(201);

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-2a-rework");
      if (idx?.status === "waiting") {
        throw new Error(
          `Expected automatic rework, got waiting: ${JSON.stringify(server.pendingDecisions.get("t-2a-rework"))}`,
        );
      }
      return idx?.status === "done";
    });
    expect(workerCalls).toBe(2);
    expect(verifierCalls).toBe(2);
  });

  it("Decision 4B: runtime write-tool empty-spin circuit breaker cancels after 8 consecutive failed writes without waiting for full loop", async () => {
    const root = makeTempDir("kiln-write-spin-4b-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);
    const perRunAttempts: number[] = [];
    const cancelledRunIds = new Set<string>();
    let cancelCalls = 0;

    const spinBackend: ExecutionBackend = {
      backendId: "mock-codex",
      async listAgents() {
        return [
          {
            id: "codex",
            label: "Codex",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-codex",
          sessionId: spec.runId,
          meta: { taskId: spec.taskId, role: spec.role, runId: spec.runId, cwd: spec.cwd },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const runIndex = perRunAttempts.length;
        perRunAttempts.push(0);
        for (let attempt = 1; attempt <= 20; attempt += 1) {
          if (cancelledRunIds.has(sessionRef.sessionId)) {
            break;
          }
          perRunAttempts[runIndex] = attempt;
          yield {
            kind: "tool",
            at: new Date().toISOString(),
            name: "edit",
            target: "src/app.ts",
            phase: "end",
            isError: true,
            exitCode: 1,
            detail: `Permission denied on attempt ${attempt}`,
          };
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        if (!cancelledRunIds.has(sessionRef.sessionId)) {
          yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
        }
      },
      async cancel(sessionRef: SessionRef) {
        cancelCalls += 1;
        cancelledRunIds.add(sessionRef.sessionId);
      },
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
    const registry = new BackendRegistry();
    registry.register(spinBackend);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "p1-write-spin-breaker-secret-01234567",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-write-spin", title: "Write spin breaker", space: "demo" }),
      }),
    );
    const res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-write-spin/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-write-spin",
          title: "Write spin breaker",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: false,
            includeAccept: false,
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Avoid spin loop",
            end: "Stops on circuit breaker",
            accept_cmd: "node -e 'process.exit(0)'",
            scope: ["src/app.ts"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(res.status).toBe(201);

    await waitUntil(() => server.store.getTaskIndex("t-write-spin")?.status === "waiting", 8_000);
    expect(perRunAttempts.length).toBeGreaterThanOrEqual(1);
    expect(perRunAttempts.every((count) => count === MAX_CONSECUTIVE_FAILED_WRITE_ATTEMPTS)).toBe(
      true,
    );
    expect(cancelCalls).toBe(perRunAttempts.length);

    const decision = server.pendingDecisions.get("t-write-spin");
    expect(decision?.category).toBe("stage_failure_escalation");
    expect(`${decision?.question ?? ""} ${decision?.reason ?? ""}`).toMatch(
      /连续失败 8 次.*切换模型底座/,
    );
  });

  it("608b878 regression (03/08/17): zero-model Pi never seeds pi/default, missing model stops after 1 run with Chinese dispatch_error + 409 guard until real model is configured", async () => {
    const root = makeTempDir("kiln-608b878-03-08-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    const modelReadyFlag = path.join(root, "pi-model-ready.flag");
    const fakePiScript = path.join(root, "fake-pi-stateful.cjs");
    fs.writeFileSync(
      fakePiScript,
      `
const fs = require("node:fs");
const path = require("node:path");
const flagFile = process.env.KILN_TEST_PI_READY_FLAG;
const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const selectedModel = modelIdx >= 0 ? args[modelIdx + 1] : "default";
if (args.includes("--version")) {
  console.log("pi 1.6.1");
  process.exit(0);
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const hasModel = Boolean(flagFile && fs.existsSync(flagFile));
    if (msg.type === "get_available_models") {
      process.stdout.write(JSON.stringify({
        type: "response",
        command: "get_available_models",
        id: msg.id,
        success: true,
        data: {
          models: hasModel ? [{ provider: "local-qa", id: "qa-qwen3-4b", name: "qa-qwen3-4b", baseUrl: "http://127.0.0.1:18080/v1" }] : []
        }
      }) + "\\n");
    } else if (msg.type === "get_state") {
      process.stdout.write(JSON.stringify({
        type: "response",
        command: "get_state",
        id: msg.id,
        success: true,
        data: { sessionId: "pi-s1", sessionFile: path.join(process.cwd(), ".pi-session.jsonl") }
      }) + "\\n");
    } else if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ type: "response", command: "prompt", id: msg.id, success: true }) + "\\n");
      if (!hasModel || selectedModel !== "qa-qwen3-4b") {
        process.stderr.write('Error: Model "' + selectedModel + '" not found. Use --list-models to see available models.\\n');
        process.exit(1);
      }
      const promptText = String(msg.message || "");
      const receiptMatch = /本轮回执写入路径：([^\\r\\n]+)/.exec(promptText);
      const runIdMatch = /- run_id:\\s*([^\\r\\n]+)/.exec(promptText);
      const verMatch = /- contract_version:\\s*(\\d+)/.exec(promptText);
      fs.writeFileSync(path.join(process.cwd(), "app.sh"), "echo hello kiln\\n", { mode: 0o755 });
      if (receiptMatch && runIdMatch) {
        fs.writeFileSync(
          receiptMatch[1].trim(),
          [
            "---",
            'run_id: "' + runIdMatch[1].trim() + '"',
            "contract_version: " + Number(verMatch ? verMatch[1] : 1),
            "outcome: completed",
            "input_ref: HEAD",
            "output_ref: HEAD",
            "changed_paths:",
            "  - app.sh",
            "accept_result: pass",
            "is_bugfix: false",
            "complexity_escalate: false",
            "---",
            "## 改动说明",
            "Updated app.sh",
            "## 验证命令与真实输出",
            "sh app.sh -> hello kiln",
            "## 未完成或待决问题",
            "无",
          ].join("\\n"),
          "utf8",
        );
      }
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] }
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end" }) + "\\n");
    } else if (msg.type === "abort") {
      process.stdout.write(JSON.stringify({ type: "response", command: "abort", id: msg.id, success: true }) + "\\n");
    }
  }
});
`,
      "utf8",
    );

    const fakePiBin = path.join(root, "fake-pi-bin.sh");
    fs.writeFileSync(
      fakePiBin,
      `#!/bin/sh\nexec "${process.execPath}" "${fakePiScript}" "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakePiBin, 0o755);

    const health = new ProviderHealthTracker();
    const baseCfg = createDefaultProvidersConfig();
    const providersCfg = ProvidersConfigSchema.parse({
      schema_version: 1,
      providers: baseCfg.providers.map((p) =>
        p.id === "pi"
          ? {
              ...p,
              enabled: true,
              command: fakePiBin,
              args: ["--mode", "rpc"],
              env: { KILN_TEST_PI_READY_FLAG: modelReadyFlag },
              custom_models: [],
            }
          : { ...p, enabled: false },
      ),
    });

    const composite = new CompositeBackend({
      backendId: "composite",
      kilnHome,
      initialConfig: providersCfg,
      healthTracker: health,
      adapterFactories: {
        pi_rpc: (entry, tracker) =>
          new PiRpcBackend({
            provider: entry,
            kilnHome,
            healthTracker: tracker,
            probeLoopbackFn: async () => ({
              isLoopback: true,
              reachable: true,
              hostPort: "127.0.0.1:18080",
            }),
          }),
      },
    });
    const registry = new BackendRegistry();
    registry.register(composite);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      providerHealth: health,
      enableOrchestrator: true,
      tokenSecret: "608b878-03-08-regression-secret-0123",
    });
    servers.push(server);
    server.store.writeConfig("providers", providersCfg);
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

    // 1. Cold-start bootstrap probes zero-model Pi -> MUST stay auth_required and MUST NOT seed pi/default!
    const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      providers: Array<{ provider_id: string; status: string }>;
    };
    const bootPiStatus = bootJson.providers.find((p) => p.provider_id === "pi");
    expect(bootPiStatus?.status).toBe("auth_required");

    const seedRes = await server.ensureDefaultWorkflowSeeded();
    expect(seedRes.seeded).toBe(false);
    const wfAfterColdStart = server.store.readConfig("workflows");
    expect(wfAfterColdStart?.stage_bindings.implement).toBeUndefined();

    // 2. Simulate legacy cold-start leftover `pi/default` bindings & commit `t-201`
    const legacyWorkflows = WorkflowsConfigSchema.parse({
      ...createDefaultWorkflowsConfig(null),
      heterogeneous_review: false,
      stage_bindings: {
        implement: { provider: "pi", model: "default" },
        review: { provider: "pi", model: "default" },
        accept: { provider: "pi", model: "default" },
      },
    });
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/workflows", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(legacyWorkflows),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-201", title: "Legacy pi/default card", space: "demo" }),
      }),
    );
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-201/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-201",
          title: "Legacy pi/default card",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: false,
            includeAccept: false,
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Run app.sh",
            end: "sh app.sh prints hello kiln",
            accept_cmd: "sh app.sh",
            scope: ["app.sh"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    await waitUntil(() => server.store.getTaskIndex("t-201")?.status === "waiting", 10_000);
    // Zero-model Pi stops at dispatch pre-check (0 runs) with dispatch_error & recommended=false
    expect(fs.existsSync(server.store.paths.runsDir("t-201"))).toBe(false);
    const pending = server.pendingDecisions.get("t-201");
    expect(pending?.category).toBe("dispatch_error");
    expect(pending?.options.find((o) => o.id === "opt-retry")?.recommended).toBe(false);

    // 3. Connect real model -> testProvider reports ready, yet legacy `pi/default` STILL blocks `/decide` with 409 model_not_configured
    fs.writeFileSync(modelReadyFlag, "ready\n", "utf8");
    const testRes = await server.app.request(
      new Request("http://127.0.0.1/api/providers/pi/test", { method: "POST" }),
    );
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { status: { status: string } };
    expect(testJson.status.status).toBe("ready");

    const blockedDecide = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-201/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending!.id,
          option_id: "opt-retry",
          action: "resume",
        }),
      }),
    );
    expect(blockedDecide.status).toBe(409);
    const blockedJson = (await blockedDecide.json()) as { error: string; reason: string };
    expect(blockedJson.error).toBe("execution_config_incomplete");
    expect(blockedJson.reason).toBe("model_not_configured");

    // 3b. Direct task dispatch with `pi/default` while Pi is ready stops after 1 run (NOT 3 failed retries) on Model "default" not found
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-202", title: "Direct pi/default card", space: "demo" }),
      }),
    );
    const commit202Res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-202/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-202",
          title: "Direct pi/default card",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: false,
            includeAccept: false,
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Run app.sh",
            end: "sh app.sh prints hello kiln",
            accept_cmd: "sh app.sh",
            scope: ["app.sh"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(commit202Res.status).toBe(201);
    await waitUntil(() => server.store.getTaskIndex("t-202")?.status === "waiting", 10_000);
    expect(fs.readdirSync(server.store.paths.runsDir("t-202"))).toHaveLength(1);
    const pending202 = server.pendingDecisions.get("t-202");
    expect(pending202?.category).toBe("dispatch_error");
    expect(pending202?.question).toContain("不存在");
    expect(pending202?.question).not.toMatch(/^StdioRpcProcess exited/);
    expect(pending202?.options.find((o) => o.id === "opt-retry")?.recommended).toBe(false);

    // 4. Bind real model -> resume `t-201` succeeds end-to-end!

    const fixedWorkflows = WorkflowsConfigSchema.parse({
      ...legacyWorkflows,
      stage_bindings: {
        implement: { provider: "pi", model: "local-qa/qa-qwen3-4b" },
        review: { provider: "pi", model: "local-qa/qa-qwen3-4b" },
        accept: { provider: "pi", model: "local-qa/qa-qwen3-4b" },
      },
    });
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/workflows", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fixedWorkflows),
      }),
    );

    const resumeRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-201/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending!.id,
          option_id: "opt-retry",
          action: "resume",
        }),
      }),
    );
    expect(resumeRes.status).toBe(200);

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-201");
      if (idx?.status === "waiting") {
        throw new Error(
          `Unexpected waiting: ${JSON.stringify(server.pendingDecisions.get("t-201"))}`,
        );
      }
      return idx?.status === "done";
    }, 10_000);
  });

  it("608b878 regression (04/06): read-only non-MCP prompt drops write contradiction, auto-breaks spin loops after 3 same-target tool calls, and strips markdown fences on materialized & MCP-submitted receipts", async () => {
    const root = makeTempDir("kiln-608b878-04-06-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let server!: KilndServer;
    let reviewerReadsInTurn1 = 0;
    let reviewerCancelCalls = 0;
    const nudgeMessages: string[] = [];
    const cancelledSessions = new Set<string>();

    // Verify read-only non-MCP HANDOFF drops contradictory write path instructions
    const dummyStore = new KilndServer({
      kilnHome: path.join(root, "handoff-check"),
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "handoff-secret-0123456789abcdef",
    }).store;
    dummyStore.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    const sampleCard = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-handoff-ro",
      title: "Readonly handoff check",
      space: "demo",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "Check handoff",
        non_goals: [],
        end: "done",
        accept_cmd: "sh app.sh",
        accept_files_hash: "sha256:test",
        scope: ["app.sh"],
        deliver: { mode: "merge_main", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 250_000 },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const roHandoff = buildHandoffMarkdown({
      store: dummyStore,
      card: sampleCard,
      role: "reviewer",
      stage: "review",
      round: 1,
      runId: "run-ro-1",
      runDirName: "002-review",
      cwd: repoPath,
      mcpEnabled: false,
    });
    expect(roHandoff).not.toContain("本轮回执写入路径");
    expect(roHandoff).not.toContain("将阶段回执写入下文");
    expect(roHandoff).toContain("严禁尝试写盘");

    const sessionTurnMode = new Map<string, "spin" | "fenced_receipt">();
    const fencedTextBySession = new Map<string, string>();
    const turnQueues = new Map<
      string,
      { push: (ev: RunEvent) => void; events: RunEvent[]; waiter: (() => void) | null }
    >();

    const dualBackend: ExecutionBackend = {
      backendId: "mock-dual",
      async listAgents() {
        return [
          {
            id: "pi",
            label: "Pi",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
              readOnlySandbox: true,
              warmSessionReuse: true,
            },
            modes: [],
            defaultModeId: null,
          },
          {
            id: "codex",
            label: "Codex",
            capabilities: {
              interactiveChat: true,
              approvals: true,
              mcpInjection: true,
              usageCacheBreakdown: true,
              interrupt: true,
              readOnlySandbox: true,
              warmSessionReuse: false,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "m1", label: "M1", thinkingOptions: [] }];
      },
      async capabilities(agent: string): Promise<BackendCapabilities> {
        return agent === "pi"
          ? {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
              readOnlySandbox: true,
              warmSessionReuse: true,
            }
          : {
              interactiveChat: true,
              approvals: true,
              mcpInjection: true,
              usageCacheBreakdown: true,
              interrupt: true,
              readOnlySandbox: true,
              warmSessionReuse: false,
            };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        const ref: SessionRef = {
          backendId: "mock-dual",
          sessionId: spec.runId,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
            agent: spec.agent,
          },
        };
        if (spec.role === "reviewer") {
          sessionTurnMode.set(spec.runId, "spin");
        }
        return ref;
      },
      async send(sessionRef: SessionRef, message: string) {
        nudgeMessages.push(message);
        const meta = sessionRef.meta as { runId: string };
        sessionTurnMode.set(sessionRef.sessionId, "fenced_receipt");
        const fencedReviewerReceipt = [
          "```markdown",
          "---",
          `run_id: "${meta.runId}"`,
          "contract_version: 1",
          "reviewed_ref: HEAD",
          "verdict: pass",
          "p0: 0",
          "p1: 0",
          "p2: 0",
          "---",
          "## 结论",
          "代码符合契约。",
          "## 缺陷清单",
          "- 无",
          "## 测试真实性与复现核查",
          "- 已核对 app.sh 与门禁记录。",
          "```",
        ].join("\n");
        fencedTextBySession.set(sessionRef.sessionId, fencedReviewerReceipt);
        turnQueues.get(sessionRef.sessionId)?.waiter?.();
      },
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as {
          taskId: string;
          role: string;
          runId: string;
          cwd: string;
        };
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(meta.taskId));
        const runDirName = [...runDirs]
          .reverse()
          .find((d) =>
            d.includes(
              meta.role === "verifier"
                ? "accept"
                : meta.role === "reviewer"
                  ? "review"
                  : "implement",
            ),
          )!;
        const rPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        if (meta.role === "worker") {
          fs.writeFileSync(path.join(meta.cwd, "app.sh"), "echo hello kiln\n", { mode: 0o755 });
          execFileSync("git", ["add", "app.sh"], { cwd: meta.cwd });
          execFileSync("git", ["commit", "-m", "add app.sh"], { cwd: meta.cwd });
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - app.sh\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nAdded app.sh\n## 验证命令与真实输出\nhello kiln\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }
        if (meta.role === "reviewer") {
          const mode = sessionTurnMode.get(sessionRef.sessionId) ?? "spin";
          if (mode === "spin") {
            for (let i = 1; i <= 10; i += 1) {
              if (cancelledSessions.has(sessionRef.sessionId)) {
                yield { kind: "exit", at: new Date().toISOString(), reason: "cancelled" };
                return;
              }
              reviewerReadsInTurn1 = i;
              yield {
                kind: "tool",
                at: new Date().toISOString(),
                name: "read",
                target: "app.sh",
                phase: "end",
                isError: false,
              };
              await new Promise((r) => setTimeout(r, 2));
            }
            yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
            return;
          }
          // Turn 2 after spin cancel + nudge: emit fenced markdown receipt as assistant message
          yield {
            kind: "message",
            at: new Date().toISOString(),
            text: fencedTextBySession.get(sessionRef.sessionId) ?? "",
            delta: false,
          };
          yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
          return;
        }
        if (meta.role === "verifier") {
          // Simulate Codex MCP wb_submit_receipt with ```markdown ... ``` outer fences
          const token = server.issueRunToken({
            taskId: meta.taskId,
            runId: meta.runId,
            role: "verifier",
            contractVersion: 1,
          });
          const fencedVerifierReceipt = [
            "```markdown",
            "---",
            `run_id: "${meta.runId}"`,
            "contract_version: 1",
            "verified_ref: HEAD",
            "verdict: pass",
            'entry_mode: "cli"',
            "passed_scenarios: 1",
            "failed_scenarios: 0",
            "console_errors_count: 0",
            "evidence_files: []",
            "scenarios:",
            '  - name: "run app.sh"',
            "    status: pass",
            '    note: "sh app.sh printed hello kiln"',
            "    evidence_files: []",
            "---",
            "## 验收场景明细",
            "- 场景 1：运行 sh app.sh 退出码 0，输出 hello kiln。",
            "```",
          ].join("\n");
          const mcpRes = await server.invokeMcpRpc({
            method: "POST",
            url: "/rpc/mcp/wb_submit_receipt",
            headers: { Authorization: `Bearer ${token}` },
            rawBody: JSON.stringify({ markdown: fencedVerifierReceipt }),
          });
          expect(mcpRes.status).toBe(200);
          yield { kind: "exit", at: now, reason: "completed" };
        }
      },
      async cancel(sessionRef: SessionRef) {
        const meta = sessionRef.meta as { role?: string } | undefined;
        if (meta?.role === "reviewer") {
          reviewerCancelCalls += 1;
        }
        cancelledSessions.add(sessionRef.sessionId);
      },
      async probe() {
        return { alive: true, status: "idle" as const };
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

    const registry = new BackendRegistry();
    registry.register(dualBackend);
    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "608b878-04-06-regression-secret-0123",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-dual" },
              },
              reviewer: {
                ...rosterSeed.reviewer,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-dual" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "codex", model: "m1", backend_id: "mock-dual" },
                verifier_capabilities: ["cli"],
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-04-06", title: "Autonomous review+accept", space: "demo" }),
      }),
    );
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-04-06/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-04-06",
          title: "Autonomous review+accept",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: true,
            includeAccept: true,
            acceptMode: "verifier",
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Create and verify app.sh",
            end: "app.sh prints hello kiln",
            accept_cmd: "sh app.sh",
            scope: ["app.sh"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-04-06");
      if (idx?.status === "waiting") {
        throw new Error(
          `Expected autonomous completion, got waiting: ${JSON.stringify(server.pendingDecisions.get("t-04-06"))}`,
        );
      }
      return idx?.status === "done";
    }, 10_000);

    expect(reviewerReadsInTurn1).toBe(MAX_READONLY_SAME_TOOL_TARGET_CALLS);
    // 1 spin-breaker cancel mid-turn + 1 end-of-run session teardown cancel in finalizeActiveRun
    expect(reviewerCancelCalls).toBe(2);
    expect(nudgeMessages).toHaveLength(1);
    expect(nudgeMessages[0]).toContain("严禁再调用任何工具");
    expect(nudgeMessages[0]).not.toContain("写入 `");

    const runDirs = fs.readdirSync(server.store.paths.runsDir("t-04-06"));
    const acceptRunDir = runDirs.find((d) => d.includes("accept"))!;
    const storedAcceptReceipt = fs.readFileSync(
      server.store.paths.receiptMd("t-04-06", acceptRunDir),
      "utf8",
    );
    expect(storedAcceptReceipt.startsWith("---\n")).toBe(true);
    expect(storedAcceptReceipt).not.toContain("```markdown");
  });

  const createQuarantineTestBackend = (params: {
    backendId: string;
    baseSha: string;
    onImplementStart: (ctx: {
      attempt: number;
      spec: BackendRunSpec;
      handoffText: string;
      externalReceiptPath: string;
    }) => void;
    getServer: () => KilndServer;
  }): ExecutionBackend => {
    let implementAttempt = 0;
    const mockCaps: BackendCapabilities = {
      interactiveChat: true,
      approvals: false,
      mcpInjection: false,
      usageCacheBreakdown: true,
      interrupt: true,
      readOnlySandbox: true,
      warmSessionReuse: true,
    };
    const findRunDirName = (taskId: string, runId: string, role: string): string => {
      const serverRef = params.getServer();
      const suffix =
        role === "verifier"
          ? "accept"
          : role === "reviewer"
            ? "review"
            : role === "advisor"
              ? "advise"
              : "implement";
      const dirs = fs.readdirSync(serverRef.store.paths.runsDir(taskId)).sort().reverse();
      for (const d of dirs) {
        const metaRaw = fs.existsSync(serverRef.store.paths.runYaml(taskId, d))
          ? fs.readFileSync(serverRef.store.paths.runYaml(taskId, d), "utf8")
          : "";
        if (metaRaw.includes(runId)) return d;
      }
      return dirs.find((d) => d.includes(suffix))!;
    };

    return {
      backendId: params.backendId,
      async listAgents() {
        return [
          {
            id: "pi",
            label: "Pi Coding Agent",
            capabilities: mockCaps,
            modes: [{ id: "readOnly", label: "ReadOnly" }],
            defaultModeId: "readOnly",
          },
        ];
      },
      async listModels() {
        return [{ id: "m1", label: "Mock M1", thinkingOptions: [] }];
      },
      async capabilities() {
        return mockCaps;
      },
      onApproval() {
        return () => {};
      },
      async answer() {},
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        if (spec.role === "worker") {
          implementAttempt += 1;
          const serverRef = params.getServer();
          const runDirName = findRunDirName(spec.taskId, spec.runId, spec.role);
          const handoffText = fs.readFileSync(
            serverRef.store.paths.handoffMd(spec.taskId, runDirName),
            "utf8",
          );
          const externalReceiptPath = serverRef.store.paths.receiptMd(spec.taskId, runDirName);
          params.onImplementStart({
            attempt: implementAttempt,
            spec,
            handoffText,
            externalReceiptPath,
          });
          fs.writeFileSync(
            externalReceiptPath,
            [
              "---",
              `run_id: "${spec.runId}"`,
              "contract_version: 1",
              `input_ref: ${params.baseSha}`,
              "output_ref: HEAD",
              "changed_paths:",
              "  - app.sh",
              "accept_result: pass",
              "is_bugfix: false",
              "complexity_escalate: false",
              "outcome: completed",
              "---",
              "## 改动说明",
              "Updated app.sh",
              "## 验证命令与真实输出",
              "hello kiln",
              "## 未完成或待决问题",
              "无",
              "",
            ].join("\n"),
            "utf8",
          );
        }
        return {
          backendId: params.backendId,
          sessionId: spec.runId,
          meta: { role: spec.role, runId: spec.runId },
        };
      },
      async probe(ref) {
        return { sessionRef: ref, alive: true, status: "running" };
      },
      async liveViewUrl() {
        return null;
      },
      async *events(ref): AsyncIterable<RunEvent> {
        const now = new Date().toISOString();
        const meta = (ref.meta ?? {}) as { role?: string; runId?: string };
        const runId = meta.runId ?? ref.sessionId;
        if (meta.role === "advisor") {
          yield {
            kind: "message",
            at: now,
            text: [
              "---",
              `run_id: "${runId}"`,
              "contract_version: 1",
              "outcome: resolved",
              "chosen_approach: Clean out-of-scope files and write app.sh only",
              "target_stage: implement",
              "---",
              "## 技术取舍",
              "Only app.sh is in scope.",
              "## 授权裁决",
              "Clean notes.txt and README.md before receipt.",
              "",
            ].join("\n"),
          };
        } else if (meta.role === "reviewer") {
          yield {
            kind: "message",
            at: now,
            text: [
              "---",
              `run_id: "${runId}"`,
              "contract_version: 1",
              `reviewed_ref: ${params.baseSha}`,
              "verdict: pass",
              "p0: 0",
              "p1: 0",
              "p2: 0",
              "---",
              "## 结论",
              "Pass.",
              "## 缺陷清单",
              "- 无",
              "## 测试真实性与复现核查",
              "- 已核对。",
              "",
            ].join("\n"),
          };
        } else if (meta.role === "verifier") {
          yield {
            kind: "message",
            at: now,
            text: [
              "---",
              `run_id: "${runId}"`,
              "contract_version: 1",
              "verified_ref: HEAD",
              "verdict: pass",
              "entry_mode: cli",
              "passed_scenarios: 1",
              "failed_scenarios: 0",
              "console_errors_count: 0",
              "evidence_files: []",
              "scenarios:",
              "  - name: CLI",
              "    status: pass",
              '    note: "hello kiln"',
              "    evidence_files: []",
              "---",
              "## 验收场景明细",
              "- CLI verified",
              "",
            ].join("\n"),
          };
        }
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
      async send() {},
      async cancel() {},
    };
  };

  it("6dcd6e3 regression: stops repeated non-protocol out-of-scope failures after Round 3 into waiting and cleans/resumes cleanly via opt-quarantine-oos-and-resume", async () => {
    const root = makeTempDir("kiln-6dcd6e3-oos-decide-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);
    fs.writeFileSync(path.join(repoPath, "app.sh"), '#!/bin/sh\necho "old"\n', "utf8");
    execFileSync("git", ["-C", repoPath, "add", "app.sh"], { stdio: "pipe" });
    execFileSync("git", ["-C", repoPath, "commit", "-m", "add app.sh"], { stdio: "pipe" });
    const baseSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    let implementAttempt = 0;
    let server!: KilndServer;
    const mockBackend = createQuarantineTestBackend({
      backendId: "mock-6dcd6e3-b",
      baseSha,
      getServer: () => server,
      onImplementStart: ({ attempt, spec }) => {
        implementAttempt = attempt;
        fs.writeFileSync(path.join(spec.cwd, "app.sh"), '#!/bin/sh\necho "hello kiln"\n', "utf8");
        if (attempt <= 3) {
          fs.writeFileSync(path.join(spec.cwd, "notes.txt"), `stray notes r${attempt}\n`, "utf8");
          fs.writeFileSync(path.join(spec.cwd, "README.md"), "# Tampered README\n", "utf8");
        } else {
          expect(fs.existsSync(path.join(spec.cwd, "notes.txt"))).toBe(false);
          expect(fs.readFileSync(path.join(spec.cwd, "README.md"), "utf8")).toBe("# Demo\n");
        }
      },
    });

    server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "6dcd6e3-oos-secret-0123456789abcde",
    });
    servers.push(server);
    server.backendRegistry.register(mockBackend);
    server.store.writeSpace({
      schema_version: 1,
      id: "first",
      name: "First Space",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    await server.start();

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-6dcd6e3-b" },
              },
              advisor: {
                ...rosterSeed.advisor,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-6dcd6e3-b" },
              },
              reviewer: {
                ...rosterSeed.reviewer,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-6dcd6e3-b" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-6dcd6e3-b" },
                verifier_capabilities: ["cli"],
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-oos", title: "Out of scope stop at r3", space: "first" }),
      }),
    );
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-oos/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-oos-decide",
          title: "Out of scope stop at r3",
          space: "first",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("standard_dev", { maxRounds: 3, stuckThreshold: 2 }),
          contract: {
            goal: "Update app.sh",
            end: "Only modify app.sh",
            accept_cmd: "sh app.sh | grep -Fx 'hello kiln'",
            scope: ["app.sh"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    await waitUntil(() => server.store.getTaskIndex("t-oos-decide")?.status === "waiting", 10_000);
    // Must stop cleanly after Round 3 without looping into a 4th implement round!
    expect(implementAttempt).toBe(3);

    const pending = server.pendingDecisions.get("t-oos-decide")!;
    expect(pending.category).toBe("gate_failure_escalation");
    expect(pending.question).toContain("notes.txt");
    expect(pending.question).toContain("README.md");
    expect(pending.question).toContain("accept_exit_code=0");
    expect(pending.options[0]).toMatchObject({
      id: "opt-quarantine-oos-and-resume",
      action: "resume",
      target_stage: "implement",
      recommended: true,
    });
    expect(pending.options.find((o) => o.id === "opt-retry-implement")?.recommended).toBe(false);

    const decideRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-oos-decide/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending.id,
          option_id: "opt-quarantine-oos-and-resume",
          action: "resume",
          rationale: "清理越界文件继续",
        }),
      }),
    );
    expect(decideRes.status).toBe(200);

    const decideQuarantineDir = server.store.paths.taskQuarantineBatchDir(
      "t-oos-decide",
      `decide-${pending.id}`,
    );
    expect(fs.readFileSync(path.join(decideQuarantineDir, "files", "notes.txt"), "utf8")).toBe(
      "stray notes r3\n",
    );
    expect(fs.readFileSync(path.join(decideQuarantineDir, "files", "README.md"), "utf8")).toBe(
      "# Tampered README\n",
    );
    const decideManifest = JSON.parse(
      fs.readFileSync(path.join(decideQuarantineDir, "manifest.json"), "utf8"),
    ) as { files: Array<{ rel_path: string; kind: string }> };
    expect(decideManifest.files.map((f) => `${f.rel_path}:${f.kind}`).sort()).toEqual([
      "README.md:tracked_modified",
      "notes.txt:untracked",
    ]);

    await waitUntil(() => server.store.getTaskIndex("t-oos-decide")?.status === "done", 10_000);
    expect(implementAttempt).toBe(4);

    const decisionsContent = fs.readFileSync(
      server.store.paths.decisionsMd("t-oos-decide"),
      "utf8",
    );
    expect(decisionsContent).toContain("manifest.json");

    const diffFiles = execFileSync(
      "git",
      ["-C", repoPath, "diff", "--name-only", `${baseSha}..HEAD`],
      {
        encoding: "utf8",
      },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(diffFiles).toEqual(["app.sh"]);
    expect(fs.existsSync(path.join(repoPath, "notes.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repoPath, "README.md"), "utf8")).toBe("# Demo\n");
    expect(execFileSync("sh", ["app.sh"], { cwd: repoPath, encoding: "utf8" })).toBe(
      "hello kiln\n",
    );
  });

  it("verifier repetitive bash spin is broken at 3 calls and single-session nudge materializes valid receipt to complete delivery", async () => {
    const root = makeTempDir("kiln-vnt-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);
    const cancelledSessions: string[] = [];
    const verifierSpecs: BackendRunSpec[] = [];
    const nudgeMessages: string[] = [];
    const sessionPhase = new Map<string, "spin" | "nudge_reply">();
    let verifierBashCallsInTurn0 = 0;

    let server!: KilndServer;
    const piBackend: ExecutionBackend = {
      backendId: "mock-pi-verifier",
      async listAgents() {
        return [];
      },
      async listModels() {
        return [{ id: "m1", label: "M1", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: true,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        if (spec.role === "verifier") {
          verifierSpecs.push(spec);
          sessionPhase.set(spec.runId, "spin");
        }
        return {
          backendId: "mock-pi-verifier",
          sessionId: spec.runId,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
          },
        };
      },
      async send(sessionRef: SessionRef, message: string) {
        nudgeMessages.push(message);
        sessionPhase.set(sessionRef.sessionId, "nudge_reply");
      },
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = sessionRef.meta as Record<string, string>;
        const taskId = meta.taskId!;
        const role = meta.role!;
        const runId = meta.runId!;
        const cwd = meta.cwd!;
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(taskId));
        const runDirName = [...runDirs]
          .reverse()
          .find((d) =>
            d.includes(
              role === "verifier" ? "accept" : role === "reviewer" ? "review" : "implement",
            ),
          )!;
        const rPath = server.store.paths.receiptMd(taskId, runDirName);
        if (role === "worker") {
          fs.writeFileSync(path.join(cwd, "app.sh"), "printf 'hello kiln\\n'\n", {
            mode: 0o755,
          });
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - app.sh\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nAdded app.sh\n## 验证命令与真实输出\nhello kiln\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }
        if (role === "reviewer") {
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${runId}"\ncontract_version: 1\nreviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\n通过\n## 缺陷清单\n- 无\n## 测试真实性与复现核查\n- 已核对。\n`,
            "utf8",
          );
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }

        const phase = sessionPhase.get(sessionRef.sessionId) ?? "spin";
        if (phase === "spin") {
          for (let i = 1; i <= 10; i += 1) {
            if (cancelledSessions.includes(sessionRef.sessionId)) {
              yield { kind: "exit", at: new Date().toISOString(), reason: "cancelled" };
              return;
            }
            verifierBashCallsInTurn0 = i;
            yield {
              kind: "tool",
              at: new Date().toISOString(),
              name: "bash",
              target: "sh app.sh | grep -Fx 'hello kiln'",
              phase: "end",
              isError: false,
            };
            await new Promise((r) => setTimeout(r, 2));
          }
          yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
          return;
        }
        // Turn 1 after single-session spin break + nudge emits YAML receipt directly in message
        yield {
          kind: "message",
          at: new Date().toISOString(),
          text: [
            "---",
            `run_id: "${runId}"`,
            "contract_version: 1",
            "verified_ref: HEAD",
            "verdict: pass",
            'entry_mode: "cli"',
            "passed_scenarios: 1",
            "failed_scenarios: 0",
            "---",
            "## 验收场景明细",
            "- sh app.sh | grep -Fx 'hello kiln' 输出 hello kiln，退出码 0。",
          ].join("\n"),
          delta: false,
        };
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
      async cancel(sessionRef: SessionRef) {
        cancelledSessions.push(sessionRef.sessionId);
      },
      async probe() {
        return { alive: true, status: "idle" as const };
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

    const registry = new BackendRegistry();
    registry.register(piBackend);
    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "8d7b2f3-verifier-notools-secret-0123",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "pi", model: "qwen3-4b", backend_id: "mock-pi-verifier" },
              },
              reviewer: {
                ...rosterSeed.reviewer,
                enabled: true,
                primary: { provider: "pi", model: "qwen3-4b", backend_id: "mock-pi-verifier" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "pi", model: "qwen3-4b", backend_id: "mock-pi-verifier" },
                verifier_capabilities: ["cli"],
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    const baseSha = execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-v-notools", title: "Verifier spin wrap-up", space: "demo" }),
      }),
    );
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-v-notools/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-v-notools",
          title: "Verifier spin wrap-up",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: true,
            includeAccept: true,
            acceptMode: "verifier",
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Create app.sh",
            end: "app.sh prints hello kiln",
            accept_cmd: "sh app.sh",
            scope: ["app.sh"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-v-notools");
      if (idx?.status === "waiting") {
        throw new Error(
          `Expected done without human intervention, got waiting: ${JSON.stringify(server.pendingDecisions.get("t-v-notools"))}`,
        );
      }
      return idx?.status === "done";
    }, 10_000);

    expect(verifierBashCallsInTurn0).toBe(MAX_READONLY_SAME_TOOL_TARGET_CALLS);
    expect(nudgeMessages).toHaveLength(1);
    expect(verifierSpecs).toHaveLength(1);
    expect(verifierSpecs[0]!.prompt).toContain("严禁修改任何工作区/源码文件");

    const diffFiles = execFileSync(
      "git",
      ["-C", repoPath, "diff", "--name-only", `${baseSha}..HEAD`],
      { encoding: "utf8" },
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(diffFiles).toEqual(["app.sh"]);
    expect(execFileSync("sh", ["app.sh"], { cwd: repoPath, encoding: "utf8" })).toBe(
      "hello kiln\n",
    );
  });

  it("verifier worktree mutation is blocked even after steer(interrupt: true) and recovers cleanly via opt-restore-reviewed-and-accept", async () => {
    const root = makeTempDir("kiln-vm-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);
    let verifierStartCount = 0;
    let seenRestoredAppContent = "";

    let server!: KilndServer;
    const backend: ExecutionBackend = {
      backendId: "mock-mut-interrupt",
      async listAgents() {
        return [];
      },
      async listModels() {
        return [{ id: "qwen3-4b", label: "Qwen3 4B", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: true,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        if (spec.role === "verifier") {
          verifierStartCount += 1;
        }
        return {
          backendId: "mock-mut-interrupt",
          sessionId: spec.runId,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
            verifierAttempt: String(verifierStartCount),
          },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = sessionRef.meta as Record<string, string>;
        const taskId = meta.taskId!;
        const role = meta.role!;
        const runId = meta.runId!;
        const cwd = meta.cwd!;
        const verifierAttempt = Number(meta.verifierAttempt ?? "0");
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(taskId));
        const runDirName = [...runDirs]
          .reverse()
          .find((d) =>
            d.includes(
              role === "verifier" ? "accept" : role === "reviewer" ? "review" : "implement",
            ),
          )!;
        const rPath = server.store.paths.receiptMd(taskId, runDirName);
        if (role === "worker") {
          fs.writeFileSync(path.join(cwd, "app.sh"), "printf 'hello kiln\\n'\n", {
            mode: 0o755,
          });
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - app.sh\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nAdded app.sh\n## 验证命令与真实输出\nhello kiln\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }
        if (role === "reviewer") {
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${runId}"\ncontract_version: 1\nreviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\n通过\n## 缺陷清单\n- 无\n## 测试真实性与复现核查\n- 已核对。\n`,
            "utf8",
          );
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }

        if (verifierAttempt === 1) {
          // Verifier #1 mutates already-reviewed app.sh before user interrupts it
          fs.writeFileSync(path.join(cwd, "app.sh"), "echo hello kiln\n", { mode: 0o755 });
          await new Promise((r) => setTimeout(r, 400));
          yield { kind: "exit", at: new Date().toISOString(), reason: "cancelled" };
          return;
        }

        // Verifier #2 after opt-restore-reviewed-and-accept must see original reviewed app.sh
        seenRestoredAppContent = fs.readFileSync(path.join(cwd, "app.sh"), "utf8");
        fs.writeFileSync(
          rPath,
          `---\nrun_id: "${runId}"\ncontract_version: 1\nverified_ref: HEAD\nverdict: pass\nentry_mode: cli\npassed_scenarios: 1\nfailed_scenarios: 0\n---\n## 验收场景明细\n- 验证通过。\n## 失败或阻塞项（如无写“无”）\n- 无\n`,
          "utf8",
        );
        yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
      },
      async cancel() {},
      async probe() {
        return { alive: true, status: "idle" as const };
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

    const registry = new BackendRegistry();
    registry.register(backend);
    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "8d7b2f3-verifier-mut-interrupt-0123",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "pi", model: "qwen3-4b", backend_id: "mock-mut-interrupt" },
              },
              reviewer: {
                ...rosterSeed.reviewer,
                enabled: true,
                primary: { provider: "pi", model: "qwen3-4b", backend_id: "mock-mut-interrupt" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "pi", model: "qwen3-4b", backend_id: "mock-mut-interrupt" },
                verifier_capabilities: ["cli"],
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-mut-int", title: "Mutate & interrupt", space: "demo" }),
      }),
    );
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-mut-int/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-mut-int",
          title: "Mutate & interrupt",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildCustomWorkflow({
            includePlan: false,
            includeReview: true,
            includeAccept: true,
            acceptMode: "verifier",
            deliverApproval: false,
            hostTwoPhase: false,
            hasDeliverCmd: false,
          }),
          contract: {
            goal: "Create app.sh",
            end: "app.sh prints hello kiln",
            accept_cmd: "sh app.sh",
            scope: ["app.sh"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief",
        }),
      }),
    );

    const worktreeAppPath = path.join(
      server.store.paths.workspaceDir("t-mut-int"),
      "worktree",
      "app.sh",
    );
    await waitUntil(
      () =>
        verifierStartCount === 1 &&
        fs.existsSync(worktreeAppPath) &&
        fs.readFileSync(worktreeAppPath, "utf8").includes("echo hello kiln"),
      10_000,
    );

    const steerRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-mut-int/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "停止重跑", interrupt: true }),
      }),
    );
    expect(steerRes.status).toBe(200);
    const steerBody = (await steerRes.json()) as { interrupted: boolean };
    expect(steerBody.interrupted).toBe(true);

    await waitUntil(() => server.store.getTaskIndex("t-mut-int")?.status === "waiting", 10_000);
    // Must intercept BEFORE launching a second verifier session or creating 002-accept!
    expect(verifierStartCount).toBe(1);
    const runDirsBeforeDecide = fs.readdirSync(server.store.paths.runsDir("t-mut-int"));
    expect(runDirsBeforeDecide.filter((d) => d.includes("accept"))).toHaveLength(1);

    const pending = server.pendingDecisions.get("t-mut-int")!;
    expect(pending.reason).toBe("read_only_workspace_mutation");
    expect(pending.category).toBe("read_only_guardrail_escalation");
    expect(pending.options[0]).toMatchObject({
      id: "opt-restore-reviewed-and-accept",
      action: "resume",
      target_stage: "accept",
      recommended: true,
    });

    const acceptRunDir = runDirsBeforeDecide.find((d) => d.includes("accept"))!;
    const backfilledReport = AcceptVerificationReportSchema.parse(
      parseYaml(
        fs.readFileSync(server.store.paths.runAcceptReportYaml("t-mut-int", acceptRunDir), "utf8"),
      ),
    );
    expect(backfilledReport.verdict).toBe("blocked");
    expect(backfilledReport.gate_ok).toBe(false);
    expect(backfilledReport.rejection_reasons).toContain("verifier_workspace_mutation");

    const qFiles = fs.readdirSync(server.store.paths.taskQuarantineDir("t-mut-int"));
    const mutDiffFile = qFiles.find(
      (f) => f.startsWith("verifier-mutation-") && f.endsWith(".diff"),
    );
    expect(mutDiffFile).toBeDefined();
    expect(
      fs.readFileSync(
        path.join(server.store.paths.taskQuarantineDir("t-mut-int"), mutDiffFile!),
        "utf8",
      ),
    ).toContain("-printf 'hello kiln\\n'");

    const decideRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-mut-int/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending.id,
          option_id: "opt-restore-reviewed-and-accept",
          action: "resume",
          rationale: "恢复已审查版本并重跑验收",
        }),
      }),
    );
    expect(decideRes.status).toBe(200);

    await waitUntil(() => server.store.getTaskIndex("t-mut-int")?.status === "done", 10_000);
    expect(verifierStartCount).toBe(2);
    expect(seenRestoredAppContent).toBe("printf 'hello kiln\\n'\n");
    expect(execFileSync("sh", ["app.sh"], { cwd: repoPath, encoding: "utf8" })).toBe(
      "hello kiln\n",
    );
  });

  it("re-enters implement before review when a non-interrupt steer arrives after implement starts, without looping", async () => {
    const root = makeTempDir("kiln-st-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let server!: KilndServer;
    let implementStarts = 0;
    let reviewStarts = 0;
    const seenImplementHandoffs: string[] = [];
    let releaseFirstImplement!: () => void;
    const firstImplementEntered = new Promise<void>((resolve) => {
      releaseFirstImplement = resolve;
    });
    let resolveSteerPosted!: () => void;
    const steerPosted = new Promise<void>((resolve) => {
      resolveSteerPosted = resolve;
    });

    const steerBackend: ExecutionBackend = {
      backendId: "mock-steer-gate",
      async listAgents() {
        return [];
      },
      async listModels() {
        return [{ id: "m1", label: "M1", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        if (spec.role === "worker") {
          implementStarts += 1;
          seenImplementHandoffs.push(spec.prompt);
        } else if (spec.role === "reviewer") {
          reviewStarts += 1;
        }
        return {
          backendId: "mock-steer-gate",
          sessionId: spec.runId,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            cwd: spec.cwd,
          },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = sessionRef.meta as Record<string, string>;
        const taskId = meta.taskId!;
        const role = meta.role!;
        const runId = meta.runId!;
        const cwd = meta.cwd!;
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(taskId));
        const runDirName = [...runDirs]
          .reverse()
          .find((d) => d.includes(role === "reviewer" ? "review" : "implement"))!;
        const rPath = server.store.paths.receiptMd(taskId, runDirName);
        if (role === "worker") {
          if (implementStarts === 1) {
            releaseFirstImplement();
            await steerPosted;
            fs.writeFileSync(path.join(cwd, "app.sh"), "printf 'hello kiln\\n'\n", {
              mode: 0o755,
            });
          } else {
            fs.writeFileSync(
              path.join(cwd, "app.sh"),
              "# JSDoc: demo script\nprintf 'hello kiln\\n'\n",
              { mode: 0o755 },
            );
          }
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - app.sh\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nUpdated app.sh\n## 验证命令与真实输出\nhello kiln\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
          yield { kind: "exit", at: now, reason: "completed" };
          return;
        }
        fs.writeFileSync(
          rPath,
          `---\nrun_id: "${runId}"\ncontract_version: 1\nreviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\n通过\n## 缺陷清单\n- 无\n## 测试真实性与复现核查\n- 已核对。\n`,
          "utf8",
        );
        yield { kind: "exit", at: now, reason: "completed" };
      },
      async cancel() {},
      async probe() {
        return { alive: true, status: "idle" as const };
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

    const registry = new BackendRegistry();
    registry.register(steerBackend);
    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "steer-handoff-gate-secret-0123",
    });
    servers.push(server);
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

    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: false,
            roster: {
              ...rosterSeed,
              main_dev: {
                ...rosterSeed.main_dev!,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-steer-gate" },
                fallbacks: [],
              },
              reviewer: {
                ...rosterSeed.reviewer!,
                enabled: true,
                primary: { provider: "pi", model: "m1", backend_id: "mock-steer-gate" },
                fallbacks: [],
              },
              deliverer: {
                ...rosterSeed.deliverer!,
                enabled: true,
                mode: "kernel",
              },
            },
          }),
        ),
      }),
    );

    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-steer-gate",
          title: "Steer Handoff Gate",
          space: "demo",
        }),
      }),
    );
    expect(draftRes.status).toBe(201);

    const taskRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-steer-gate/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-steer-gate",
          title: "Steer Handoff Gate",
          space: "demo",
          priority: "P1",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("standard_dev"),
          contract: {
            goal: "Consume mid-flight non-interrupt steer before review",
            end: "Done",
            accept_cmd: "sh app.sh",
            scope: ["app.sh"],
            non_goals: [],
            deliver: { mode: "merge_main", cmd: null },
            human_accept: false,
            external_actions: "ask",
          },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(taskRes.status).toBe(201);

    await firstImplementEntered;
    const steerRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-steer-gate/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "补充 JSDoc 注释", interrupt: false }),
      }),
    );
    expect(steerRes.status).toBe(200);
    resolveSteerPosted();

    await waitUntil(() => {
      const idx = server.store.getTaskIndex("t-steer-gate");
      if (idx?.status === "waiting") {
        throw new Error(
          `Unexpected waiting state: ${JSON.stringify(server.pendingDecisions.get("t-steer-gate"))}`,
        );
      }
      return idx?.status === "done";
    }, 10_000);

    expect(implementStarts).toBe(2);
    expect(reviewStarts).toBe(1);
    expect(seenImplementHandoffs[0]).not.toContain("补充 JSDoc 注释");
    expect(seenImplementHandoffs[1]).toContain("补充 JSDoc 注释");
    expect(fs.readFileSync(path.join(repoPath, "app.sh"), "utf8")).toContain("JSDoc: demo script");
    expect(
      hasUnconsumedPostDispatchSteer(
        server.store.readStateEvents("t-steer-gate"),
        "nonexistent",
        "2026-01-01T00:00:00.000Z",
        1,
      ),
    ).toBe(true);
  });

  it("exposes per-KILN_HOME instanceId on bootstrap, localPort on remote settings, and Chinese missing detail for broken Tailscale wrapper", async () => {
    const rootA = makeTempDir("kiln-id-a-");
    const rootB = makeTempDir("kiln-id-b-");
    tempDirs.push(rootA, rootB);

    const serverA = new KilndServer({
      kilnHome: path.join(rootA, "kiln-home"),
      port: 4390,
      enableOrchestrator: false,
      tokenSecret: "instance-a-secret-0123456789",
    });
    const serverB = new KilndServer({
      kilnHome: path.join(rootB, "kiln-home"),
      port: 4395,
      enableOrchestrator: false,
      tokenSecret: "instance-b-secret-0123456789",
    });
    servers.push(serverA, serverB);

    const bootARes = await serverA.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    const bootBRes = await serverB.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    expect(bootARes.status).toBe(200);
    expect(bootBRes.status).toBe(200);
    const bootA = (await bootARes.json()) as { instanceId: string };
    const bootB = (await bootBRes.json()) as { instanceId: string };
    expect(bootA.instanceId).toMatch(/^[a-f0-9]{12}$/);
    expect(bootB.instanceId).toMatch(/^[a-f0-9]{12}$/);
    expect(bootA.instanceId).not.toBe(bootB.instanceId);

    const remoteGetRes = await serverA.app.request(
      new Request("http://127.0.0.1/api/settings/remote"),
    );
    expect(remoteGetRes.status).toBe(200);
    const remoteGet = (await remoteGetRes.json()) as { localPort: number };
    expect(remoteGet.localPort).toBe(4390);

    const brokenWrapperStatus = await inspectTailscaleStatus({
      remotePort: 4391,
      platform: "darwin",
      existsSync: () => false,
      execFileImpl: async () => {
        const err = new Error(
          "Command failed: tailscale status --json\n/usr/local/bin/tailscale: line 2: /Applications/Tailscale.app/Contents/MacOS/Tailscale: No such file or directory",
        ) as Error & { code?: number; stderr?: string };
        err.code = 127;
        err.stderr =
          "/usr/local/bin/tailscale: line 2: /Applications/Tailscale.app/Contents/MacOS/Tailscale: No such file or directory";
        throw err;
      },
    });
    expect(brokenWrapperStatus.installed).toBe(false);
    expect(brokenWrapperStatus.running).toBe(false);
    expect(brokenWrapperStatus.detail).toContain("未检测到可用的 Tailscale 客户端");
    expect(brokenWrapperStatus.detail).not.toContain("/Applications/Tailscale.app");

    // Verify built Web CSS preserves non-native appearance & high-contrast .chip-tab.on styling (BUG-003)
    const assetsDir = path.resolve(import.meta.dirname, "../../../public/assets");
    const cssFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith(".css"));
    expect(cssFiles.length).toBeGreaterThan(0);
    const bundledCss = fs.readFileSync(path.join(assetsDir, cssFiles[0]!), "utf8");
    expect(bundledCss).toMatch(/\.chip-tab\{[^}]*appearance:none/s);
    expect(bundledCss).toMatch(/\.chip-tab\.on\{[^}]*background-color:var\(--t1\)/s);
  });

  it("GA-003/004/005/006: auto-seeds advisor fallbacks, enables researcher on research templates, separates streamed delta headings, and exposes local-only instance_id & scratchWorkspace", async () => {
    // 1. projectWorkflowsConfigToRoster automatically enables researcher when any template has stage: "research"
    const wfWithResearch = createDefaultWorkflowsConfig(null);
    wfWithResearch.stage_bindings.advisor = { provider: "codex", model: "gpt-5.4" };
    wfWithResearch.templates = wfWithResearch.templates.map((tpl) =>
      tpl.id === "standard_dev"
        ? {
            ...tpl,
            blueprint: {
              ...tpl.blueprint,
              steps: [
                { kind: "agent", stage: "research", role: "advisor", fresh_context: true },
                ...tpl.blueprint.steps,
              ],
            },
          }
        : tpl,
    );
    const projected = projectWorkflowsConfigToRoster(wfWithResearch, null);
    expect(projected.roster.researcher?.enabled).toBe(true);
    expect(projected.roster.researcher?.primary).toEqual({
      provider: "codex",
      model: "gpt-5.4",
    });

    // 2. normalizeResearchMarkdown splits glued sentence+heading while preserving fenced code blocks
    const glued = [
      "已核对测试脚本及其运行条件。## 项目环境与运行基线",
      "正文。",
      "```md",
      "示例结束。## 代码块内不拆",
      "```",
      "继续说明。",
      "## 现有调用链与约束",
    ].join("\n");
    const normalizedMd = normalizeResearchMarkdown(glued);
    expect(normalizedMd).toContain("已核对测试脚本及其运行条件。\n\n## 项目环境与运行基线");
    expect(normalizedMd).toContain("示例结束。## 代码块内不拆");
    expect(normalizedMd).toContain("继续说明。\n\n## 现有调用链与约束");

    // 3. Multi-provider cold-start auto-seed populates heterogeneous advisor.fallbacks (GA-003)
    const root = makeTempDir("kiln-ga-kernel-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const baseProviders = createDefaultProvidersConfig();
    const providersCfg = ProvidersConfigSchema.parse({
      schema_version: 1,
      providers: baseProviders.providers.map((p) =>
        p.id === "codex" || p.id === "pi" || p.id === "claude"
          ? { ...p, enabled: true }
          : { ...p, enabled: false },
      ),
    });

    const health = new ProviderHealthTracker();
    const makeMockTelemetryAdapter = (
      entry: ProviderEntry,
      tracker: ProviderHealthTracker,
      modelId: string,
      customEvents?: () => AsyncIterable<RunEvent>,
    ): ProviderTelemetryBackend => {
      const caps: BackendCapabilities = {
        interactiveChat: true,
        approvals: false,
        mcpInjection: entry.id === "codex",
        usageCacheBreakdown: false,
        interrupt: false,
        readOnlySandbox: true,
      };
      const modes = [
        { id: "read_only", label: "Read Only" },
        { id: "workspace_write", label: "Workspace Write" },
      ];
      const syncHealth = () => {
        tracker.setAvailability(entry.id, { available: true, authRequired: false });
      };
      return {
        backendId: entry.id,
        async probeProvider() {
          syncHealth();
          return { available: true, authRequired: false, modelsCount: 1, capabilities: caps };
        },
        async refreshProviders() {
          syncHealth();
        },
        async listAgents() {
          syncHealth();
          return [
            {
              id: entry.id,
              label: entry.label,
              capabilities: caps,
              modes,
              defaultModeId: "workspace_write",
            },
          ];
        },
        async listModels() {
          return [{ id: modelId, label: modelId, thinkingOptions: [] }];
        },
        async capabilities() {
          return caps;
        },
        async start(spec: BackendRunSpec): Promise<SessionRef> {
          return { backendId: entry.id, sessionId: `sess-${spec.runId}` };
        },
        async send() {},
        async *events(): AsyncIterable<RunEvent> {
          if (customEvents) {
            yield* customEvents();
            return;
          }
          yield { kind: "exit", reason: "completed", at: new Date().toISOString() };
        },
        onApproval() {
          return () => {};
        },
        async answer() {},
        async cancel() {},
        async probe() {
          return { alive: false, status: "closed" };
        },
        async liveViewUrl() {
          return null;
        },
        async dispose() {},
      };
    };

    const composite = new CompositeBackend({
      backendId: "composite",
      kilnHome,
      initialConfig: providersCfg,
      healthTracker: health,
      adapterFactories: {
        codex_app_server: (entry, tracker) => makeMockTelemetryAdapter(entry, tracker, "gpt-5.4"),
        pi_rpc: (entry, tracker) =>
          makeMockTelemetryAdapter(entry, tracker, "sonnet-4-6", async function* () {
            const now = new Date().toISOString();
            yield { kind: "message", text: "已检查 package.json。", delta: true, at: now };
            yield { kind: "tool", name: "read", target: "package.json", at: now };
            yield {
              kind: "message",
              text: "## 项目环境与运行基线\n- Node 24",
              delta: true,
              at: now,
            };
            yield { kind: "exit", reason: "completed", at: now };
          }),
        claude_direct: (entry, tracker) =>
          makeMockTelemetryAdapter(entry, tracker, "claude-opus-4-6"),
      },
    });

    const registry = new BackendRegistry();
    registry.register(composite);
    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      providerHealth: health,
      enableOrchestrator: false,
      tokenSecret: "ga-kernel-secret-0123456789abc",
    });
    servers.push(server);
    server.store.writeConfig("providers", providersCfg);
    await server.start();

    const seedRes = await server.ensureDefaultWorkflowSeeded();
    expect(seedRes.seeded).toBe(true);
    const advisorPrimary = seedRes.workflows?.stage_bindings.advisor;
    const advisorFallbacks = seedRes.workflows?.stage_fallbacks.advisor ?? [];
    expect(advisorPrimary).toBeTruthy();
    expect(advisorFallbacks.length).toBeGreaterThanOrEqual(1);
    expect(advisorFallbacks.some((fb) => fb.provider !== advisorPrimary!.provider)).toBe(true);
    expect((seedRes.roster?.roster.advisor?.fallbacks ?? []).length).toBeGreaterThanOrEqual(1);

    // 4. Draft recon separates delta text across tool events & writes clean Markdown heading separation
    const repoDir = path.join(root, "repo");
    createFakeGitRepo(repoDir);
    server.store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoDir,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    const curRoster = server.store.readEffectiveRosterConfig();
    server.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        ...curRoster,
        roster: {
          ...curRoster.roster,
          researcher: {
            ...curRoster.roster.researcher!,
            enabled: true,
            mode: "agent",
            primary: { provider: "pi", model: "sonnet-4-6" },
          },
        },
      }),
    );
    server.store.writeDraft({
      schema_version: 1,
      id: "d-recon-nl",
      title: "Recon Newline Test",
      space: "demo",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      depends_on: [],
      contract: {},
      session_ref: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const reconHttpRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-recon-nl/recon", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hint: "检查脚本" }),
      }),
    );
    expect(reconHttpRes.status).toBe(200);
    const reconRes = (await reconHttpRes.json()) as {
      ran: boolean;
      research_markdown?: string;
    };
    expect(reconRes.ran).toBe(true);
    expect(reconRes.research_markdown).toBe(
      "已检查 package.json。\n\n## 项目环境与运行基线\n- Node 24",
    );

    // 5. /api/health returns instance_id on local listener and omits on remote; GET /api/tasks/:id returns scratchWorkspace only locally
    const healthLocalRes = await server.app.request(new Request("http://127.0.0.1/api/health"));
    const healthLocalJson = (await healthLocalRes.json()) as {
      ok: boolean;
      instance_id?: string;
    };
    const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    const bootJson = (await bootRes.json()) as { instanceId: string };
    expect(healthLocalJson.instance_id).toBe(bootJson.instanceId);

    server.store.createTask(
      TaskCardSchema.parse({
        schema_version: 1,
        id: "t-scratch-ws",
        title: "Scratch WS Info",
        space: "local",
        priority: "P2",
        effective_priority: "P2",
        track: "L2",
        workspace_mode: "scratch_dir",
        depends_on: [],
        contract_version: 1,
        limits: {
          retries_per_stage: 2,
          review_rounds: 3,
          advisor_calls: 1,
          max_tokens: 5_000_000,
        },
        contract: {
          goal: "Produce csv2json",
          end: "csv2json.mjs exists",
          accept_cmd: "node csv2json.mjs --self-test",
          accept_files_hash: "pending",
          scope: ["csv2json.mjs"],
          non_goals: [],
          deliver: { mode: "manual" },
          human_accept: false,
          external_actions: "ask",
        },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
      "# Brief",
    );
    const scratchDir = server.store.paths.workspaceDir("t-scratch-ws");
    fs.mkdirSync(path.join(scratchDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(scratchDir, "csv2json.mjs"), "console.log('ok');\n", "utf8");
    fs.writeFileSync(path.join(scratchDir, "sub", "out.json"), "[]\n", "utf8");

    const localDetailRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-scratch-ws"),
    );
    const localDetail = (await localDetailRes.json()) as {
      scratchWorkspace?: { dir: string; files: string[] } | null;
    };
    expect(localDetail.scratchWorkspace).toEqual({
      dir: scratchDir,
      files: ["csv2json.mjs", "sub/out.json"],
    });

    // Verify neither remote /api/health nor remote /api/tasks/:id exposes local host paths/instance_id
    const remoteHealthRes = await server.remoteApp.request(
      new Request("http://127.0.0.1/api/health"),
    );
    const remoteHealthJson = (await remoteHealthRes.json()) as Record<string, unknown>;
    expect(remoteHealthJson).toEqual({ ok: true, mode: "remote" });

    const challenge = server.remoteAuth.createPairingChallenge();
    const exchangeRes = await server.remoteApp.request(
      new Request("http://127.0.0.1/api/auth/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: challenge.code, label: "Test Phone" }),
      }),
    );
    expect(exchangeRes.status).toBe(200);
    const cookieHeader = exchangeRes.headers.get("set-cookie")!.split(";")[0]!;
    const remoteDetailRes = await server.remoteApp.request(
      new Request("http://127.0.0.1/api/tasks/t-scratch-ws", {
        headers: { Cookie: cookieHeader },
      }),
    );
    expect(remoteDetailRes.status).toBe(200);
    const remoteDetail = (await remoteDetailRes.json()) as {
      scratchWorkspace?: unknown;
    };
    expect(remoteDetail.scratchWorkspace).toBeNull();
  });
});

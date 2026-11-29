import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GateReportSchema,
  buildWorkflowPreset,
  createDefaultProvidersConfig,
  type BackendCapabilities,
  type ProviderEntry,
  type RunEvent,
  type SessionRef,
  type SseEvent,
} from "@kiln/protocol";
import {
  BackendRegistry,
  CodexAppServerBackend,
  PiRpcBackend,
  ProviderHealthTracker,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { KilndServer, extractDeterministicTaskRetro, inspectGitSpacePath } from "../index.js";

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

    // Configure Pi for worker + reviewer (with heterogeneous_review: false for single provider)
    const putRolesRes = await server.app.request(
      new Request("http://127.0.0.1/api/settings/roles", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schema_version: 1,
          heterogeneous_review: false,
          roles: {
            worker: { backend_id: "mock-pi", agent: "pi", model: "local/qwen3-4b" },
            reviewer: { backend_id: "mock-pi", agent: "pi", model: "local/qwen3-4b" },
          },
        }),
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
});

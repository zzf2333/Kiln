import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunEvent } from "@kiln/protocol";
import {
  AcpBackend,
  CLAUDE_DIRECT_CAPABILITIES,
  ClaudeDirectBackend,
  CodexAppServerBackend,
  isAcpIsolationSupported,
  resolveAcpIsolationArgs,
  resolveBackendIsolationOutcome,
  resolveHeadlessCleanCodexHome,
  resolveIsolatedCodexHome,
  type ExecutionBackend,
} from "../index.js";
import { buildClaudeCliArgs, writeTempClaudeMcpConfig } from "../claude-direct-args.js";
import { stableProviderConfigKey } from "../turn-interrupt.js";
import {
  writeFakeAcpScript,
  writeFakeClaudeScript,
  writeFakeCodexScript,
} from "./isolation-fixtures.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function collectEvents(
  backend: ExecutionBackend,
  ref: Awaited<ReturnType<ExecutionBackend["start"]>>,
): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const ev of backend.events(ref)) {
    events.push(ev);
  }
  return events;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

describe("Cross-backend headless isolation (Codex, Claude Direct, ACP)", () => {
  it("CodexAppServerBackend isolates headless_clean vs inherit_host per run on the same instance and honors explicit CODEX_HOME override", async () => {
    const tmp = makeTempDir("kiln-codex-multi-mode-");
    const kilnHome = path.join(tmp, "kiln-home");
    const sourceHome = path.join(tmp, "source-codex");
    const explicitHome = path.join(tmp, "explicit-codex");
    const cwd = path.join(tmp, "ws");
    const logFile = path.join(tmp, "codex-env.log");
    const codexScript = writeFakeCodexScript(tmp);
    fs.mkdirSync(sourceHome, { recursive: true });
    fs.mkdirSync(explicitHome, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(sourceHome, "config.toml"), 'model = "gpt-5.4"\n', "utf8");

    const backend = new CodexAppServerBackend({
      provider: {
        id: "codex",
        label: "Codex",
        adapter: "codex_app_server",
        enabled: true,
        command: process.execPath,
        args: [codexScript],
        env: { TEST_CODEX_LOG: logFile },
        custom_models: [],
      },
      kilnHome,
      sourceCodexHome: sourceHome,
    });

    const providerInheritBackend = new CodexAppServerBackend({
      provider: {
        id: "codex",
        label: "Codex",
        adapter: "codex_app_server",
        enabled: true,
        command: process.execPath,
        args: [codexScript],
        env: { TEST_CODEX_LOG: logFile },
        custom_models: [],
        isolation_mode: "inherit_host",
      },
      kilnHome,
      sourceCodexHome: sourceHome,
    });

    try {
      const cleanRef = await backend.start({
        runId: "r-clean",
        taskId: "t-1",
        role: "worker",
        agent: "codex",
        model: "gpt-5.4",
        cwd,
        prompt: "clean task",
        freshContext: true,
      });
      await collectEvents(backend, cleanRef);
      expect(cleanRef.meta?.codexHome).toBe(resolveHeadlessCleanCodexHome(kilnHome));

      const inheritRef = await backend.start({
        runId: "r-chat",
        taskId: "t-2",
        role: "intake",
        agent: "codex",
        model: "gpt-5.4",
        cwd,
        prompt: "chat inherit",
        freshContext: false,
        isolationMode: "inherit_host",
      });
      await collectEvents(backend, inheritRef);
      expect(inheritRef.meta?.codexHome).toBe(resolveIsolatedCodexHome(kilnHome));

      const explicitRef = await backend.start({
        runId: "r-explicit",
        taskId: "t-3",
        role: "worker",
        agent: "codex",
        model: "gpt-5.4",
        cwd,
        prompt: "explicit env",
        freshContext: true,
        env: { CODEX_HOME: explicitHome },
      });
      await collectEvents(backend, explicitRef);
      expect(explicitRef.meta?.codexHome).toBe(explicitHome);

      const provWinRef = await providerInheritBackend.start({
        runId: "r-prov-win",
        taskId: "t-4",
        role: "worker",
        agent: "codex",
        model: "gpt-5.4",
        cwd,
        prompt: "provider override",
        freshContext: true,
        isolationMode: "headless_clean",
      });
      await collectEvents(providerInheritBackend, provWinRef);
      expect(provWinRef.meta?.codexHome).toBe(resolveIsolatedCodexHome(kilnHome));

      await providerInheritBackend.probeProvider();

      const loggedHomes = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { CODEX_HOME: string | null }).CODEX_HOME);
      expect(loggedHomes).toEqual([
        resolveHeadlessCleanCodexHome(kilnHome),
        resolveIsolatedCodexHome(kilnHome),
        explicitHome,
        resolveIsolatedCodexHome(kilnHome),
        resolveIsolatedCodexHome(kilnHome),
      ]);
    } finally {
      await backend.dispose();
      await providerInheritBackend.dispose();
    }
  });

  it("Claude Direct exposes headlessIsolation, injects --setting-sources project & --strict-mcp-config without --bare, respects overrides, and skips in inherit_host", () => {
    expect(CLAUDE_DIRECT_CAPABILITIES.headlessIsolation).toBe(true);

    const baseRunSpec = {
      runId: "r-1",
      taskId: "t-1",
      role: "reviewer" as const,
      agent: "claude",
      model: "claude-sonnet-4-6",
      cwd: "/tmp/ws",
      prompt: "review",
      freshContext: true,
      mcpServers: [{ name: "kiln", command: "node", args: ["mcp.js"] }],
    };

    const cleanArgs = buildClaudeCliArgs(
      [],
      baseRunSpec,
      true,
      "/tmp/mcp.json",
      null,
      "headless_clean",
    );
    expect(cleanArgs).not.toContain("--bare");
    expect(cleanArgs).toContain("--setting-sources");
    expect(cleanArgs[cleanArgs.indexOf("--setting-sources") + 1]).toBe("project");
    expect(cleanArgs).toContain("--strict-mcp-config");
    expect(cleanArgs).toContain("--mcp-config");
    expect(cleanArgs).toContain("/tmp/mcp.json");
    expect(cleanArgs[cleanArgs.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(cleanArgs).toContain("--allowedTools");
    expect(cleanArgs).toContain("mcp__kiln__*");

    const overriddenArgs = buildClaudeCliArgs(
      ["--setting-sources=user,project", "--strict-mcp-config"],
      baseRunSpec,
      false,
      "/tmp/mcp.json",
      null,
      "headless_clean",
    );
    expect(overriddenArgs.filter((a) => a.startsWith("--setting-sources"))).toEqual([
      "--setting-sources=user,project",
    ]);
    expect(overriddenArgs.filter((a) => a === "--strict-mcp-config")).toHaveLength(1);
    expect(overriddenArgs).not.toContain("--bare");

    const inheritArgs = buildClaudeCliArgs(
      [],
      baseRunSpec,
      true,
      "/tmp/mcp.json",
      null,
      "inherit_host",
    );
    expect(inheritArgs).not.toContain("--bare");
    expect(inheritArgs).not.toContain("--setting-sources");
    expect(inheritArgs).not.toContain("--strict-mcp-config");
    expect(inheritArgs).toContain("--mcp-config");
    expect(inheritArgs).toContain("--allowedTools");
  });

  it("ClaudeDirectBackend creates 0o600 empty MCP config in headless_clean, recreates on respawn, cleans up on exit, and omits in inherit_host", async () => {
    const tmp = makeTempDir("kiln-claude-iso-");
    const logFile = path.join(tmp, "claude.log");
    const claudeScript = writeFakeClaudeScript(tmp);

    expect(
      writeTempClaudeMcpConfig(
        {
          runId: "r-0",
          taskId: "t-0",
          role: "worker",
          agent: "claude",
          model: "claude-sonnet-4-6",
          cwd: tmp,
          prompt: "hi",
          freshContext: true,
        },
        "inherit_host",
      ),
    ).toBeNull();

    const backend = new ClaudeDirectBackend({
      provider: {
        id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        enabled: true,
        command: process.execPath,
        args: [claudeScript],
        env: { TEST_CLAUDE_LOG: logFile },
        custom_models: [],
      },
    });

    try {
      const cleanRef = await backend.start({
        runId: "r-cl-clean",
        taskId: "t-cl",
        role: "worker",
        agent: "claude",
        model: "claude-sonnet-4-6",
        cwd: tmp,
        prompt: "EXIT_AFTER_TURN",
        freshContext: true,
      });
      await collectEvents(backend, cleanRef);
      await new Promise((r) => setTimeout(r, 80));
      await backend.send(cleanRef, "follow up after exit");
      await collectEvents(backend, cleanRef);
      await backend.cancel(cleanRef);

      const inheritRef = await backend.start({
        runId: "r-cl-inherit",
        taskId: "t-cl",
        role: "intake",
        agent: "claude",
        model: "claude-sonnet-4-6",
        cwd: tmp,
        prompt: "chat run",
        freshContext: false,
        isolationMode: "inherit_host",
      });
      await collectEvents(backend, inheritRef);
      await backend.cancel(inheritRef);

      const logs = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map(
          (l) =>
            JSON.parse(l) as {
              argv: string[];
              mcpConfigPath: string | null;
              mcpContent: string | null;
              mcpMode: number | null;
            },
        );
      expect(logs).toHaveLength(3);

      for (const cleanLog of [logs[0]!, logs[1]!]) {
        expect(cleanLog.argv).not.toContain("--bare");
        expect(cleanLog.argv).toContain("--setting-sources");
        expect(cleanLog.argv[cleanLog.argv.indexOf("--setting-sources") + 1]).toBe("project");
        expect(cleanLog.argv).toContain("--strict-mcp-config");
        expect(cleanLog.argv).not.toContain("--allowedTools");
        expect(cleanLog.mcpConfigPath).toBeTruthy();
        expect(JSON.parse(cleanLog.mcpContent!)).toEqual({ mcpServers: {} });
        if (process.platform !== "win32") {
          expect(cleanLog.mcpMode).toBe(0o600);
        }
        expect(fs.existsSync(cleanLog.mcpConfigPath!)).toBe(false);
      }

      const inheritLog = logs[2]!;
      expect(inheritLog.argv).not.toContain("--bare");
      expect(inheritLog.argv).not.toContain("--setting-sources");
      expect(inheritLog.argv).not.toContain("--strict-mcp-config");
      expect(inheritLog.argv).not.toContain("--mcp-config");
      expect(inheritLog.mcpConfigPath).toBeNull();

      // Provider-level isolation_mode: "inherit_host" wins over runSpec.isolationMode: "headless_clean"
      const providerInheritClaude = new ClaudeDirectBackend({
        provider: {
          id: "claude",
          label: "Claude Code",
          adapter: "claude_direct",
          enabled: true,
          command: process.execPath,
          args: [claudeScript],
          env: { TEST_CLAUDE_LOG: logFile },
          custom_models: [],
          isolation_mode: "inherit_host",
        },
      });
      try {
        const provRef = await providerInheritClaude.start({
          runId: "r-cl-prov-inherit",
          taskId: "t-cl",
          role: "worker",
          agent: "claude",
          model: "claude-sonnet-4-6",
          cwd: tmp,
          prompt: "provider inherit wins",
          freshContext: true,
          isolationMode: "headless_clean",
        });
        await collectEvents(providerInheritClaude, provRef);
        await providerInheritClaude.cancel(provRef);
      } finally {
        await providerInheritClaude.dispose();
      }
      const allLogs = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv: string[]; mcpConfigPath: string | null });
      expect(allLogs).toHaveLength(4);
      expect(allLogs[3]!.argv).not.toContain("--setting-sources");
      expect(allLogs[3]!.argv).not.toContain("--strict-mcp-config");
      expect(allLogs[3]!.mcpConfigPath).toBeNull();
    } finally {
      await backend.dispose();
    }
  });

  it("AcpBackend reports unsupported for agy (verified on 1.5.27), gemini, opencode, and custom ACP without injecting fabricated flags", async () => {
    const tmp = makeTempDir("kiln-acp-iso-");
    const kilnHome = path.join(tmp, "kiln-home");
    const logFile = path.join(tmp, "acp-argv.log");
    const acpScript = writeFakeAcpScript(tmp);

    for (const providerId of ["agy", "gemini", "opencode", "custom-acp"]) {
      expect(isAcpIsolationSupported(providerId)).toBe(false);
      const baseArgs = [acpScript, "--custom"];
      expect(resolveAcpIsolationArgs(providerId, baseArgs, "headless_clean")).toEqual(baseArgs);
      expect(resolveAcpIsolationArgs(providerId, baseArgs, "inherit_host")).toEqual(baseArgs);
    }

    const agyBackend = new AcpBackend({
      kilnHome,
      provider: {
        id: "agy",
        label: "Antigravity CLI",
        adapter: "acp",
        enabled: true,
        command: process.execPath,
        args: [acpScript],
        env: { TEST_ACP_ARGV_LOG: logFile },
        custom_models: [],
      },
    });
    const geminiBackend = new AcpBackend({
      kilnHome,
      provider: {
        id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        enabled: true,
        command: process.execPath,
        args: [acpScript],
        env: { TEST_ACP_ARGV_LOG: logFile },
        custom_models: [],
      },
    });

    try {
      const agyProbe = await agyBackend.probeProvider();
      expect(agyProbe.available).toBe(true);
      expect(agyProbe.capabilities?.headlessIsolation).toBe(false);
      const agyCaps = await agyBackend.capabilities("agy");
      expect(agyCaps.headlessIsolation).toBe(false);
      expect(
        resolveBackendIsolationOutcome({
          adapter: "acp",
          providerId: "agy",
          mode: "headless_clean",
          acpIsolationSupported: agyCaps.headlessIsolation,
        }),
      ).toMatchObject({ mode: "headless_clean", status: "unsupported" });

      const gemCaps = await geminiBackend.capabilities("gemini");
      expect(gemCaps.headlessIsolation).toBe(false);
      expect(
        resolveBackendIsolationOutcome({
          adapter: "acp",
          providerId: "gemini",
          mode: "headless_clean",
          acpIsolationSupported: gemCaps.headlessIsolation,
        }),
      ).toMatchObject({ mode: "headless_clean", status: "unsupported" });

      const refClean = await agyBackend.start({
        runId: "r-agy-clean",
        taskId: "t-agy",
        role: "worker",
        agent: "agy",
        model: "m1",
        cwd: tmp,
        prompt: "hi",
        freshContext: true,
        isolationMode: "headless_clean",
      });
      await collectEvents(agyBackend, refClean);

      const refInherit = await agyBackend.start({
        runId: "r-agy-inherit",
        taskId: "t-agy",
        role: "intake",
        agent: "agy",
        model: "m1",
        cwd: tmp,
        prompt: "chat",
        freshContext: false,
        isolationMode: "inherit_host",
      });
      await collectEvents(agyBackend, refInherit);

      const argvLogs = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { argv: string[] }).argv);
      for (const argv of argvLogs) {
        expect(argv).toEqual([]);
        expect(argv).not.toContain("--include-default-customizations=false");
      }
    } finally {
      await agyBackend.dispose();
      await geminiBackend.dispose();
    }
  });

  it("stableProviderConfigKey detects isolation_mode changes for CompositeBackend hot-reload", () => {
    const base = {
      id: "codex",
      label: "Codex",
      adapter: "codex_app_server" as const,
      enabled: true,
      args: [],
      env: {},
      custom_models: [],
    };
    expect(stableProviderConfigKey(base)).not.toBe(
      stableProviderConfigKey({ ...base, isolation_mode: "headless_clean" }),
    );
    expect(stableProviderConfigKey({ ...base, isolation_mode: "headless_clean" })).not.toBe(
      stableProviderConfigKey({ ...base, isolation_mode: "inherit_host" }),
    );
  });
});

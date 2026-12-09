import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { BackendIsolationMode, ProviderEntry } from "@kiln/protocol";
import { describe, expect, it } from "vitest";
import {
  PI_RPC_CAPABILITIES,
  PiRpcBackend,
  resolveBackendIsolationOutcome,
  resolveEffectiveIsolationMode,
} from "../index.js";
import { buildPiSessionArgs } from "../pi-rpc-args.js";
import type { SpawnProcessFn } from "../stdio-rpc.js";
import type { BackendRunSpec } from "../types.js";

const HEADLESS_ISOLATION_FLAGS = [
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
] as const;

function createProvider(
  args: string[] = [],
  overrides: Partial<ProviderEntry> = {},
): ProviderEntry {
  return {
    id: "pi",
    label: "Pi",
    adapter: "pi_rpc",
    enabled: true,
    command: "pi",
    args,
    env: {},
    custom_models: [],
    ...overrides,
  };
}

function createRunSpec(overrides: Partial<BackendRunSpec> = {}): BackendRunSpec {
  return {
    runId: "run-1",
    taskId: "task-1",
    role: "worker",
    agent: "pi",
    model: "anthropic/claude-sonnet-4-6",
    cwd: process.cwd(),
    prompt: "Check isolation flags",
    freshContext: true,
    ...overrides,
  };
}

function createRecordingSpawnFn() {
  const capturedArgs: string[][] = [];

  const spawnFn: SpawnProcessFn = (_command, args) => {
    capturedArgs.push([...args]);
    const child = new EventEmitter() as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = "";
    let closed = false;

    const emitClose = () => {
      if (closed) return;
      closed = true;
      queueMicrotask(() => {
        child.emit("close", 0, null);
      });
    };

    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const req = JSON.parse(line) as { id?: string | number; type?: string };
          const data =
            req.type === "get_state"
              ? { sessionId: "pi-sess-1" }
              : req.type === "get_available_models"
                ? {
                    models: [
                      {
                        id: "claude-sonnet-4-6",
                        provider: "anthropic",
                        name: "Claude Sonnet 4.6",
                        reasoning: true,
                      },
                    ],
                  }
                : {};
          stdout.write(
            `${JSON.stringify({
              id: req.id,
              type: "response",
              command: req.type,
              success: true,
              data,
            })}\n`,
          );
        }
        idx = buffer.indexOf("\n");
      }
    });
    stdin.on("finish", emitClose);

    Object.assign(child, {
      stdin,
      stdout,
      stderr,
      kill: () => {
        emitClose();
        return true;
      },
    });
    return child;
  };

  return { capturedArgs, spawnFn };
}

async function startAndCaptureArgs(
  providerArgs: string[],
  runSpecOverrides: Partial<BackendRunSpec> = {},
  providerOverrides: Partial<ProviderEntry> = {},
): Promise<string[]> {
  const { capturedArgs, spawnFn } = createRecordingSpawnFn();
  const backend = new PiRpcBackend({
    provider: createProvider(providerArgs, providerOverrides),
    spawnFn,
  });

  try {
    await backend.start(createRunSpec(runSpecOverrides));
  } finally {
    await backend.dispose();
  }

  expect(capturedArgs).toHaveLength(1);
  return capturedArgs[0]!;
}

async function probeAndCaptureArgs(
  providerArgs: string[] = [],
  providerOverrides: Partial<ProviderEntry> = {},
): Promise<{ args: string[]; available: boolean; modelsCount?: number }> {
  const { capturedArgs, spawnFn } = createRecordingSpawnFn();
  const backend = new PiRpcBackend({
    provider: createProvider(providerArgs, {
      command: process.execPath,
      ...providerOverrides,
    }),
    spawnFn,
    probeOptions: {
      execFileFn: async () => ({ stdout: "pi 1.7.0", stderr: "" }),
    },
  });

  try {
    const snap = await backend.probeProvider();
    expect(capturedArgs).toHaveLength(1);
    return {
      args: capturedArgs[0]!,
      available: snap.available,
      modelsCount: snap.modelsCount,
    };
  } finally {
    await backend.dispose();
  }
}

describe("PiRpcBackend headless isolation flags", () => {
  it("injects all headless isolation flags by default for worker runs", async () => {
    const args = await startAndCaptureArgs([], { role: "worker" });

    expect(args).toEqual(
      expect.arrayContaining([
        "--mode",
        "rpc",
        "--provider",
        "anthropic",
        "--model",
        "claude-sonnet-4-6",
        "--no-session",
        ...HEADLESS_ISOLATION_FLAGS,
      ]),
    );
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--exclude-tools");
  });

  it("preserves read-only tool allowlist and --no-mcp alongside isolation flags", async () => {
    const args = await startAndCaptureArgs([], { role: "reviewer" });

    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe("read,grep,find,ls");
    expect(args).toContain("--no-mcp");
    expect(args).toEqual(expect.arrayContaining([...HEADLESS_ISOLATION_FLAGS]));
  });

  it("preserves verifier --exclude-tools edit alongside isolation flags", async () => {
    const args = await startAndCaptureArgs([], { role: "verifier" });

    const excludeIdx = args.indexOf("--exclude-tools");
    expect(excludeIdx).toBeGreaterThan(-1);
    expect(args[excludeIdx + 1]).toBe("edit");
    expect(args).toEqual(expect.arrayContaining([...HEADLESS_ISOLATION_FLAGS]));
  });

  it("suppresses --no-extensions when provider.args specifies -e or --extension", async () => {
    const shortArgs = await startAndCaptureArgs(["--mode", "rpc", "-e", "/tmp/ext.ts"]);
    expect(shortArgs).not.toContain("--no-extensions");
    expect(shortArgs).toContain("-e");
    expect(shortArgs).toEqual(
      expect.arrayContaining([
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
      ]),
    );

    const longArgs = await startAndCaptureArgs(["--mode", "rpc", "--extension", "/tmp/ext.ts"]);
    expect(longArgs).not.toContain("--no-extensions");
    expect(longArgs).toContain("--extension");
  });

  it("suppresses corresponding --no-* flags for --skill, --prompt-template, --theme, --use-theme, and -nc", async () => {
    const args = await startAndCaptureArgs([
      "--mode",
      "rpc",
      "--skill",
      "/tmp/skills",
      "--prompt-template",
      "/tmp/templates",
      "--use-theme",
      "dark",
      "-nc",
    ]);

    expect(args).toContain("--no-extensions");
    expect(args).not.toContain("--no-skills");
    expect(args).not.toContain("--no-prompt-templates");
    expect(args).not.toContain("--no-themes");
    expect(args).not.toContain("--no-context-files");
    expect(args).toContain("-nc");

    const themeEqArgs = await startAndCaptureArgs([
      "--mode",
      "rpc",
      "--extension=/tmp/ext.ts",
      "--skill=/tmp/skills",
      "--theme=/tmp/theme.json",
    ]);
    expect(themeEqArgs).not.toContain("--no-extensions");
    expect(themeEqArgs).not.toContain("--no-skills");
    expect(themeEqArgs).not.toContain("--no-themes");
    expect(themeEqArgs).toContain("--no-prompt-templates");
    expect(themeEqArgs).toContain("--no-context-files");
  });

  it("does not duplicate isolation flags when provider.args already includes them", async () => {
    const args = await startAndCaptureArgs([
      "--mode",
      "rpc",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
    ]);

    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(args.filter((a) => a === flag)).toHaveLength(1);
    }

    const shortDisabledArgs = await startAndCaptureArgs([
      "--mode",
      "rpc",
      "-ne",
      "-ns",
      "-np",
      "-nc",
    ]);
    expect(shortDisabledArgs).not.toContain("--no-extensions");
    expect(shortDisabledArgs).not.toContain("--no-skills");
    expect(shortDisabledArgs).not.toContain("--no-prompt-templates");
    expect(shortDisabledArgs).toContain("--no-themes");
    expect(shortDisabledArgs).not.toContain("--no-context-files");
  });

  it("advertises headlessIsolation capability on PI_RPC_CAPABILITIES and PiRpcBackend.capabilities()", async () => {
    expect(PI_RPC_CAPABILITIES.headlessIsolation).toBe(true);
    const backend = new PiRpcBackend({ provider: createProvider() });
    try {
      const caps = await backend.capabilities("pi");
      expect(caps.headlessIsolation).toBe(true);
    } finally {
      await backend.dispose();
    }
  });

  it("omits the 5 headless isolation flags in inherit_host mode while enforcing provider.isolation_mode precedence", async () => {
    // 1. runSpec.isolationMode = inherit_host (e.g. interactive chat) omits the 5 flags
    const chatArgs = await startAndCaptureArgs([], {
      role: "worker",
      isolationMode: "inherit_host",
    });
    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(chatArgs).not.toContain(flag);
    }

    // 2. provider.isolation_mode = inherit_host overrides runSpec.isolationMode = headless_clean
    const providerInheritArgs = await startAndCaptureArgs(
      [],
      { role: "worker", isolationMode: "headless_clean" },
      { isolation_mode: "inherit_host" },
    );
    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(providerInheritArgs).not.toContain(flag);
    }

    // 3. provider.isolation_mode = headless_clean overrides runSpec.isolationMode = inherit_host
    const providerCleanArgs = await startAndCaptureArgs(
      [],
      { role: "worker", isolationMode: "inherit_host" },
      { isolation_mode: "headless_clean" },
    );
    expect(providerCleanArgs).toEqual(expect.arrayContaining([...HEADLESS_ISOLATION_FLAGS]));

    // 4. Read-only & verifier security restrictions remain intact even in inherit_host mode
    const reviewerInheritArgs = await startAndCaptureArgs(
      [],
      { role: "reviewer", isolationMode: "inherit_host" },
      { isolation_mode: "inherit_host" },
    );
    expect(reviewerInheritArgs).toContain("--tools");
    expect(reviewerInheritArgs[reviewerInheritArgs.indexOf("--tools") + 1]).toBe(
      "read,grep,find,ls",
    );
    expect(reviewerInheritArgs).toContain("--no-mcp");
    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(reviewerInheritArgs).not.toContain(flag);
    }

    const verifierInheritArgs = await startAndCaptureArgs(
      [],
      { role: "verifier", isolationMode: "inherit_host" },
      { isolation_mode: "inherit_host" },
    );
    expect(verifierInheritArgs).toContain("--exclude-tools");
    expect(verifierInheritArgs[verifierInheritArgs.indexOf("--exclude-tools") + 1]).toBe("edit");
    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(verifierInheritArgs).not.toContain(flag);
    }

    // 5. Direct buildPiSessionArgs honors isolationMode option and defaults to headless_clean
    const defaultDirectArgs = buildPiSessionArgs({
      providerId: "pi",
      providerArgs: [],
      discoveredModels: null,
      runSpec: createRunSpec(),
      isReadOnly: false,
    });
    expect(defaultDirectArgs).toEqual(expect.arrayContaining([...HEADLESS_ISOLATION_FLAGS]));

    const inheritDirectArgs = buildPiSessionArgs({
      providerId: "pi",
      providerArgs: [],
      discoveredModels: null,
      runSpec: createRunSpec(),
      isReadOnly: false,
      isolationMode: "inherit_host",
    });
    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(inheritDirectArgs).not.toContain(flag);
    }
  });

  it("injects headless isolation flags in probeProvider() by default, respects overrides, and omits them in inherit_host", async () => {
    const defaultProbe = await probeAndCaptureArgs([]);
    expect(defaultProbe.available).toBe(true);
    expect(defaultProbe.modelsCount).toBe(1);
    expect(defaultProbe.args).toEqual(
      expect.arrayContaining(["--mode", "rpc", "--no-session", ...HEADLESS_ISOLATION_FLAGS]),
    );

    const overrideProbe = await probeAndCaptureArgs(["--mode", "rpc", "-e", "/tmp/ext.ts"], {
      isolation_mode: "headless_clean",
    });
    expect(overrideProbe.available).toBe(true);
    expect(overrideProbe.args).not.toContain("--no-extensions");
    expect(overrideProbe.args).toContain("-e");
    expect(overrideProbe.args).toEqual(
      expect.arrayContaining([
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--no-session",
      ]),
    );

    const inheritProbe = await probeAndCaptureArgs([], {
      isolation_mode: "inherit_host",
    });
    expect(inheritProbe.available).toBe(true);
    expect(inheritProbe.args).toEqual(expect.arrayContaining(["--mode", "rpc", "--no-session"]));
    for (const flag of HEADLESS_ISOLATION_FLAGS) {
      expect(inheritProbe.args).not.toContain(flag);
    }
  });
});

describe("shared backend isolation contract", () => {
  it("resolves effective isolation mode with providerMode > runSpecMode > defaultMode > headless_clean precedence", () => {
    expect(resolveEffectiveIsolationMode({})).toBe("headless_clean");
    expect(resolveEffectiveIsolationMode({ defaultMode: "inherit_host" })).toBe("inherit_host");
    expect(
      resolveEffectiveIsolationMode({
        runSpecMode: "inherit_host",
        defaultMode: "headless_clean",
      }),
    ).toBe("inherit_host");
    expect(
      resolveEffectiveIsolationMode({
        providerMode: "inherit_host",
        runSpecMode: "headless_clean",
        defaultMode: "headless_clean",
      }),
    ).toBe("inherit_host");
    expect(
      resolveEffectiveIsolationMode({
        providerMode: "headless_clean",
        runSpecMode: "inherit_host",
        defaultMode: "inherit_host",
      }),
    ).toBe("headless_clean");
  });

  it("reports honest backend isolation outcomes for every adapter kind", () => {
    const inheritMode: BackendIsolationMode = "inherit_host";
    expect(
      resolveBackendIsolationOutcome({
        adapter: "pi_rpc",
        providerId: "pi",
        mode: inheritMode,
      }),
    ).toMatchObject({ mode: "inherit_host", status: "inherited" });
    expect(
      resolveBackendIsolationOutcome({
        adapter: "acp",
        providerId: "gemini",
        mode: inheritMode,
      }),
    ).toMatchObject({ mode: "inherit_host", status: "inherited" });

    expect(
      resolveBackendIsolationOutcome({
        adapter: "pi_rpc",
        providerId: "pi",
        mode: "headless_clean",
      }),
    ).toMatchObject({ mode: "headless_clean", status: "enforced" });

    expect(
      resolveBackendIsolationOutcome({
        adapter: "codex_app_server",
        providerId: "codex",
        mode: "headless_clean",
      }),
    ).toMatchObject({ mode: "headless_clean", status: "enforced" });

    expect(
      resolveBackendIsolationOutcome({
        adapter: "claude_direct",
        providerId: "claude",
        mode: "headless_clean",
      }),
    ).toMatchObject({ mode: "headless_clean", status: "enforced" });

    expect(
      resolveBackendIsolationOutcome({
        adapter: "acp",
        providerId: "agy",
        mode: "headless_clean",
        acpIsolationSupported: true,
      }),
    ).toMatchObject({ mode: "headless_clean", status: "enforced" });

    expect(
      resolveBackendIsolationOutcome({
        adapter: "acp",
        providerId: "gemini",
        mode: "headless_clean",
        acpIsolationSupported: false,
      }),
    ).toMatchObject({ mode: "headless_clean", status: "unsupported" });

    expect(
      resolveBackendIsolationOutcome({
        adapter: "acp",
        providerId: "opencode",
        mode: "headless_clean",
      }),
    ).toMatchObject({ mode: "headless_clean", status: "unsupported" });

    const unknownOutcome = resolveBackendIsolationOutcome({
      adapter: "custom_adapter",
      providerId: "custom",
      mode: "headless_clean",
    });
    expect(unknownOutcome.mode).toBe("headless_clean");
    expect(unknownOutcome.status).toBe("unsupported");
    expect(unknownOutcome.detail.length).toBeGreaterThan(0);
  });
});

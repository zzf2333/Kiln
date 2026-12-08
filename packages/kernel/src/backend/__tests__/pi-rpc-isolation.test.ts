import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ProviderEntry } from "@kiln/protocol";
import { describe, expect, it } from "vitest";
import { PiRpcBackend } from "../pi-rpc.js";
import type { SpawnProcessFn } from "../stdio-rpc.js";
import type { BackendRunSpec } from "../types.js";

const HEADLESS_ISOLATION_FLAGS = [
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
] as const;

function createProvider(args: string[] = []): ProviderEntry {
  return {
    id: "pi",
    label: "Pi",
    adapter: "pi_rpc",
    enabled: true,
    command: "pi",
    args,
    env: {},
    custom_models: [],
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
          stdout.write(
            `${JSON.stringify({
              id: req.id,
              type: "response",
              command: req.type,
              success: true,
              data: req.type === "get_state" ? { sessionId: "pi-sess-1" } : {},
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
): Promise<string[]> {
  const { capturedArgs, spawnFn } = createRecordingSpawnFn();
  const backend = new PiRpcBackend({
    provider: createProvider(providerArgs),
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
});

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ProviderEntry, RunEvent } from "@kiln/protocol";
import { extractPiToolResultDetail } from "../pi-models.js";
import { PI_WORKER_TOOL_HYGIENE_PROMPT, PiRpcBackend } from "../pi-rpc.js";
import type { BackendRunSpec } from "../types.js";

let fixtureDir = "";
let piScript = "";
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeProvider(overrides: Partial<ProviderEntry> = {}): ProviderEntry {
  return {
    id: "pi",
    label: "Pi",
    adapter: "pi_rpc",
    command: "pi",
    args: ["--mode", "rpc"],
    env: {},
    custom_models: [],
    enabled: true,
    ...overrides,
  };
}

function makeRunSpec(overrides: Partial<BackendRunSpec> & { cwd: string }): BackendRunSpec {
  return {
    runId: "run-eff-1",
    taskId: "task-eff-1",
    role: "worker",
    agent: "pi",
    model: "openai/gpt-5.4",
    prompt: "Check repo",
    freshContext: true,
    ...overrides,
  };
}

async function collectEvents(
  backend: PiRpcBackend,
  sessionRef: Awaited<ReturnType<PiRpcBackend["start"]>>,
): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const ev of backend.events(sessionRef)) {
    events.push(ev);
  }
  return events;
}

beforeAll(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-pi-eff-fixtures-"));
  piScript = path.join(fixtureDir, "pi-rpc-mock.mjs");

  fs.writeFileSync(
    piScript,
    `
let buf = "";
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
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
    if (msg.type === "get_state") {
      send({ id: msg.id, type: "response", success: true, data: { sessionId: "pi-sess-1" } });
    } else if (msg.type === "get_session_stats") {
      send({
        id: msg.id,
        type: "response",
        success: true,
        data: { contextUsage: { tokens: 24500, contextWindow: 200000 } },
      });
    } else if (msg.type === "prompt") {
      send({ id: msg.id, type: "response", success: true, data: {} });
      const prompt = String(msg.message ?? "");
      if (prompt.includes("CASE_AUTO_COMPACTION_END")) {
        send({
          type: "auto_compaction_end",
          result: { tokensBefore: 150800, tokensAfter: 24500 },
          aborted: false,
        });
      } else if (prompt.includes("CASE_COMPACTION_END_ESTIMATED")) {
        send({
          type: "compaction_end",
          reason: "threshold",
          result: { tokensBefore: 149600, estimatedTokensAfter: 21000 },
          aborted: false,
          willRetry: false,
        });
      } else if (prompt.includes("CASE_COMPACTION_ABORTED_AND_FAILED")) {
        send({
          type: "auto_compaction_end",
          result: { tokensBefore: 100000, tokensAfter: 20000 },
          aborted: true,
        });
        send({
          type: "compaction_end",
          reason: "overflow",
          result: undefined,
          aborted: false,
          willRetry: false,
          errorMessage: "Compaction failed",
        });
      }
      send({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: {
            input: 1200,
            cacheRead: 300,
            cacheWrite: 100,
            output: 250,
            reasoning: 40,
            cost: { total: 0.012 },
          },
        },
      });
      send({ type: "agent_end", messages: [] });
    }
  }
});
`,
    "utf8",
  );
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  if (fixtureDir) {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});

describe("PiRpcBackend worker tool-hygiene & compaction telemetry", () => {
  it("injects --append-system-prompt for writable worker runs and omits it for read-only and verifier roles", async () => {
    const cwd = makeTempDir("kiln-pi-args-");
    const spawnCalls: Array<readonly string[]> = [];

    const createBackend = (providerOverrides: Partial<ProviderEntry> = {}) => {
      const backend = new PiRpcBackend({
        provider: makeProvider(providerOverrides),
        spawnFn: (_command, args, opts) => {
          spawnCalls.push([...args]);
          return spawn(process.execPath, [piScript], opts);
        },
      });
      cleanups.push(() => backend.dispose());
      return backend;
    };

    // 1. Writable worker receives --append-system-prompt with hygiene rules
    const workerBackend = createBackend();
    const workerSession = await workerBackend.start(makeRunSpec({ cwd, role: "worker" }));
    const workerEvents = await collectEvents(workerBackend, workerSession);
    const workerArgs = spawnCalls.at(-1)!;
    const promptFlagIdx = workerArgs.indexOf("--append-system-prompt");
    expect(promptFlagIdx).toBeGreaterThanOrEqual(0);
    expect(workerArgs[promptFlagIdx + 1]).toBe(PI_WORKER_TOOL_HYGIENE_PROMPT);
    expect(workerArgs).not.toContain("--exclude-tools");
    expect(workerArgs).not.toContain("--no-mcp");

    // Verify RunUsage V2 turn-delta accounting remains intact
    const usageEvent = workerEvents.find((ev) => ev.kind === "usage");
    expect(usageEvent).toBeDefined();
    if (usageEvent?.kind === "usage") {
      expect(usageEvent.uncachedInputTokens).toBe(1200);
      expect(usageEvent.cacheReadTokens).toBe(300);
      expect(usageEvent.cacheWriteTokens).toBe(100);
      expect(usageEvent.inputTokens).toBe(1500);
      expect(usageEvent.outputTokens).toBe(250);
    }

    // 2. Read-only reviewer preserves --tools read,grep,find,ls --no-mcp without --append-system-prompt
    const reviewerBackend = createBackend();
    const reviewerSession = await reviewerBackend.start(makeRunSpec({ cwd, role: "reviewer" }));
    await collectEvents(reviewerBackend, reviewerSession);
    const reviewerArgs = spawnCalls.at(-1)!;
    expect(reviewerArgs).toContain("--tools");
    expect(reviewerArgs).toContain("read,grep,find,ls");
    expect(reviewerArgs).toContain("--no-mcp");
    expect(reviewerArgs).not.toContain("--append-system-prompt");

    // 3. Explicit readOnly flag on worker also skips --append-system-prompt and enforces read-only tools
    const roWorkerBackend = createBackend();
    const roWorkerSession = await roWorkerBackend.start(
      makeRunSpec({ cwd, role: "worker", readOnly: true }),
    );
    await collectEvents(roWorkerBackend, roWorkerSession);
    const roWorkerArgs = spawnCalls.at(-1)!;
    expect(roWorkerArgs).toContain("--tools");
    expect(roWorkerArgs).toContain("--no-mcp");
    expect(roWorkerArgs).not.toContain("--append-system-prompt");

    // 4. Verifier preserves --exclude-tools edit without --append-system-prompt
    const verifierBackend = createBackend();
    const verifierSession = await verifierBackend.start(makeRunSpec({ cwd, role: "verifier" }));
    await collectEvents(verifierBackend, verifierSession);
    const verifierArgs = spawnCalls.at(-1)!;
    const excludeIdx = verifierArgs.indexOf("--exclude-tools");
    expect(excludeIdx).toBeGreaterThanOrEqual(0);
    expect(verifierArgs[excludeIdx + 1]).toBe("edit");
    expect(verifierArgs).not.toContain("--append-system-prompt");

    // 5. Does not duplicate --append-system-prompt if provider.args already specifies it
    const customArgsBackend = createBackend({
      args: ["--mode", "rpc", "--append-system-prompt", "operator-custom"],
    });
    const customSession = await customArgsBackend.start(makeRunSpec({ cwd, role: "worker" }));
    await collectEvents(customArgsBackend, customSession);
    const customArgs = spawnCalls.at(-1)!;
    expect(customArgs.filter((a) => a === "--append-system-prompt")).toHaveLength(1);
    expect(customArgs).toContain("operator-custom");
    expect(customArgs).not.toContain(PI_WORKER_TOOL_HYGIENE_PROMPT);
  });

  it("wires auto_compaction_end and compaction_end events onto TurnEventQueue and ignores aborted/failed ones", async () => {
    const cwd = makeTempDir("kiln-pi-compact-");
    const backend = new PiRpcBackend({
      provider: makeProvider(),
      spawnFn: (_command, _args, opts) => spawn(process.execPath, [piScript], opts),
    });
    cleanups.push(() => backend.dispose());

    // auto_compaction_end
    const s1 = await backend.start(makeRunSpec({ cwd, prompt: "CASE_AUTO_COMPACTION_END" }));
    const ev1 = await collectEvents(backend, s1);
    const comp1 = ev1.filter((e) => e.kind === "compaction");
    expect(comp1).toHaveLength(1);
    expect(comp1[0]).toMatchObject({
      kind: "compaction",
      tokensBefore: 150800,
      tokensAfter: 24500,
      source: "provider",
    });

    // compaction_end with estimatedTokensAfter
    const s2 = await backend.start(makeRunSpec({ cwd, prompt: "CASE_COMPACTION_END_ESTIMATED" }));
    const ev2 = await collectEvents(backend, s2);
    const comp2 = ev2.filter((e) => e.kind === "compaction");
    expect(comp2).toHaveLength(1);
    expect(comp2[0]).toMatchObject({
      kind: "compaction",
      tokensBefore: 149600,
      tokensAfter: 21000,
      source: "provider",
    });

    // aborted or error-without-result compaction events are ignored
    const s3 = await backend.start(
      makeRunSpec({ cwd, prompt: "CASE_COMPACTION_ABORTED_AND_FAILED" }),
    );
    const ev3 = await collectEvents(backend, s3);
    const comp3 = ev3.filter((e) => e.kind === "compaction");
    expect(comp3).toHaveLength(0);
  });

  it("preserves both head errors and tail summary within 600 chars in extractPiToolResultDetail", () => {
    const shortRes = extractPiToolResultDetail("ok short output", undefined);
    expect(shortRes.detail).toBe("ok short output");

    const head = "ERROR_HEADER: TypeScript check failed in src/index.ts\n" + "H".repeat(220);
    const middle = "\n" + "M".repeat(2_000) + "\n";
    const tail = "T".repeat(220) + "\nSUMMARY: 3 failed, exit code 1";
    const longOutput = head + middle + tail;

    const extracted = extractPiToolResultDetail(
      {
        details: { exitCode: 1 },
        content: [{ type: "text", text: longOutput }],
      },
      undefined,
    );

    expect(extracted.exitCode).toBe(1);
    expect(extracted.detail).toBeDefined();
    expect(extracted.detail!.length).toBeLessThanOrEqual(600);
    expect(extracted.detail!).toContain("ERROR_HEADER: TypeScript check failed");
    expect(extracted.detail!).toContain("SUMMARY: 3 failed, exit code 1");
    expect(extracted.detail!).toContain("omitted");
  });
});

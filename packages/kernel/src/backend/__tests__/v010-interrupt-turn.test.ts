import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import type { ProvidersConfig, RunEvent } from "@kiln/protocol";
import { AcpBackend } from "../acp/index.js";
import { ClaudeDirectBackend } from "../claude-direct.js";
import { CompositeBackend } from "../composite-backend.js";
import { FakeBackend } from "../fake-backend.js";
import type { ExecutionBackend, BackendRunSpec } from "../types.js";

let fixtureDir = "";
let codexScript = "";
let piScript = "";
let acpScript = "";
let acpHangScript = "";
let claudeScript = "";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function collectUntilExit(
  backend: ExecutionBackend,
  sessionRef: Awaited<ReturnType<ExecutionBackend["start"]>>,
): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const ev of backend.events(sessionRef)) {
    events.push(ev);
  }
  return events;
}

function makeRunSpec(overrides: Partial<BackendRunSpec> & { cwd: string }): BackendRunSpec {
  return {
    runId: "run-int-1",
    taskId: "t-int-1",
    role: "worker",
    agent: "codex",
    model: "gpt-5.4",
    prompt: "HANG_FOR_INTERRUPT",
    freshContext: false,
    ...overrides,
  };
}

beforeAll(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-v010-interrupt-fixtures-"));
  codexScript = path.join(fixtureDir, "codex-int.mjs");
  piScript = path.join(fixtureDir, "pi-int.mjs");
  acpScript = path.join(fixtureDir, "acp-int.mjs");
  acpHangScript = path.join(fixtureDir, "acp-hang.mjs");
  claudeScript = path.join(fixtureDir, "claude-int.mjs");

  fs.writeFileSync(
    codexScript,
    `
let buf = "";
let turnCount = 0;
let activeTurnId = null;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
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
    if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "codex-int" } });
    else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "th-int-1" } } });
    else if (msg.method === "turn/start") {
      turnCount += 1;
      activeTurnId = "turn-" + turnCount;
      send({ id: msg.id, result: { turn: { id: activeTurnId } } });
      const text = String(msg.params?.input?.[0]?.text ?? "");
      if (text.includes("HANG_FOR_INTERRUPT")) {
        send({ method: "item/agentMessage/delta", params: { delta: "working..." } });
      } else {
        send({ method: "item/agentMessage/delta", params: { delta: "resumed:" + text } });
        send({ method: "turn/completed", params: { threadId: "th-int-1", turn: { id: activeTurnId, status: "completed" } } });
      }
    } else if (msg.method === "turn/interrupt") {
      send({ id: msg.id, result: {} });
      send({ method: "turn/completed", params: { threadId: "th-int-1", turn: { id: msg.params?.turnId ?? activeTurnId, status: "interrupted" } } });
    }
  }
});
`,
    "utf8",
  );

  fs.writeFileSync(
    piScript,
    `
let buf = "";
let activeHang = false;
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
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
    if (msg.type === "get_state") send({ id: msg.id, type: "response", success: true, data: { sessionId: "pi-int-1" } });
    else if (msg.type === "prompt") {
      const text = String(msg.message ?? "");
      send({ id: msg.id, type: "response", success: true, data: {} });
      if (text.includes("HANG_FOR_INTERRUPT")) {
        activeHang = true;
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi hanging" } });
      } else {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi-resumed:" + text } });
        send({ type: "agent_end", messages: [] });
      }
    } else if (msg.type === "get_session_stats") {
      send({ id: msg.id, type: "response", success: true, data: {} });
    } else if (msg.type === "abort") {
      send({ id: msg.id, type: "response", success: true, data: {} });
      if (activeHang) {
        activeHang = false;
        send({ type: "agent_end", messages: [] });
      }
    }
  }
});
`,
    "utf8",
  );

  const makeAcp = (ignoreCancel: boolean) => `
let buf = "";
let pendingPromptId = null;
function send(o) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n"); }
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
      send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "acp-int", version: "1.0" }, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({ id: msg.id, result: { sessionId: "acp-int-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, models: { currentModelId: "gemini-2.5-flash", availableModels: [{ modelId: "gemini-2.5-flash", name: "Gemini" }] } } });
    } else if (msg.method === "session/prompt") {
      const text = String(msg.params?.prompt?.[0]?.text ?? "");
      if (text.includes("HANG_FOR_INTERRUPT")) {
        pendingPromptId = msg.id;
        send({ method: "session/update", params: { sessionId: "acp-int-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp hanging" } } } });
      } else {
        send({ method: "session/update", params: { sessionId: "acp-int-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp-resumed:" + text } } } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      }
    } else if (msg.method === "session/cancel") {
      ${ignoreCancel ? "// Intentionally ignore cancel to exercise Fail-Closed timeout." : `if (pendingPromptId !== null) { const pid = pendingPromptId; pendingPromptId = null; send({ id: pid, result: { stopReason: "cancelled" } }); }`}
    }
  }
});
`;
  fs.writeFileSync(acpScript, makeAcp(false), "utf8");
  fs.writeFileSync(acpHangScript, makeAcp(true), "utf8");

  fs.writeFileSync(
    claudeScript,
    `
let buf = "";
function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }
const rIdx = process.argv.indexOf("--resume");
const resumedId = rIdx !== -1 ? process.argv[rIdx + 1] : null;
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
    if (msg.type === "user") {
      const text = String(msg.message?.content ?? "");
      send({ type: "system", subtype: "init", session_id: resumedId || "claude-int-sess-99" });
      if (text.includes("HANG_FOR_INTERRUPT")) {
        send({ type: "assistant", message: { content: [{ type: "text", text: "claude waiting" }] } });
      } else {
        send({ type: "assistant", message: { content: [{ type: "text", text: "claude-resumed(" + resumedId + "):" + text }] } });
        send({ type: "result", is_error: false, session_id: resumedId || "claude-int-sess-99", usage: { input_tokens: 10, output_tokens: 5 } });
      }
    }
  }
});
`,
    "utf8",
  );
});

afterAll(() => {
  if (fixtureDir) {
    fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("v0.0.10 ExecutionBackend.interruptTurn adapters & Fail-Closed fallback", () => {
  it("supports reusable interruptTurn and non_reusable Fail-Closed behavior on FakeBackend", async () => {
    const cwd = makeTempDir("kiln-fake-int-");
    const reusable = new FakeBackend({
      defaultTurnScript: [{ kind: "wait_for_cancel" }],
    });
    cleanups.push(() => reusable.dispose());

    const ref = await reusable.start(makeRunSpec({ cwd }));
    const evPromise = collectUntilExit(reusable, ref);
    await new Promise((r) => setTimeout(r, 20));

    const res = await reusable.interruptTurn(ref, { timeoutMs: 1_000 });
    expect(res).toEqual({ interrupted: true, sessionReusable: true });
    const evs = await evPromise;
    expect(evs.at(-1)).toMatchObject({ kind: "exit", reason: "cancelled" });
    expect(await reusable.probe(ref)).toMatchObject({ alive: true, status: "idle" });

    reusable.enqueueScript([
      { kind: "message", text: "follow-up ok", delta: false },
      { kind: "exit", reason: "completed" },
    ]);
    await reusable.send(ref, "redirect now");
    const evs2 = await collectUntilExit(reusable, ref);
    expect(evs2.some((e) => e.kind === "message" && e.text === "follow-up ok")).toBe(true);

    const nonReusable = new FakeBackend({
      interruptTurnBehavior: "non_reusable",
      defaultTurnScript: [{ kind: "wait_for_cancel" }],
    });
    cleanups.push(() => nonReusable.dispose());
    const ref2 = await nonReusable.start(makeRunSpec({ cwd }));
    const ev2Promise = collectUntilExit(nonReusable, ref2);
    await new Promise((r) => setTimeout(r, 20));
    expect(await nonReusable.interruptTurn(ref2)).toEqual({
      interrupted: true,
      sessionReusable: false,
    });
    await ev2Promise;
    expect(await nonReusable.probe(ref2)).toMatchObject({ alive: false, status: "closed" });
  });

  it("interrupts CodexAppServerBackend, PiRpcBackend, and CompositeBackend cleanly without killing session", async () => {
    const cwd = makeTempDir("kiln-codex-pi-int-");
    const cfg: ProvidersConfig = {
      schema_version: 1,
      providers: [
        {
          id: "codex",
          label: "Codex",
          adapter: "codex_app_server",
          enabled: true,
          command: process.execPath,
          args: [codexScript],
          env: {},
          custom_models: [],
        },
        {
          id: "pi",
          label: "Pi",
          adapter: "pi_rpc",
          enabled: true,
          command: process.execPath,
          args: [piScript, "--mode", "rpc"],
          env: {},
          custom_models: [],
        },
      ],
    };
    const composite = new CompositeBackend({ initialConfig: cfg });
    cleanups.push(() => composite.dispose());

    const codexRef = await composite.start(makeRunSpec({ cwd, agent: "codex", model: "gpt-5.4" }));
    const codexEvP = collectUntilExit(composite, codexRef);
    await new Promise((r) => setTimeout(r, 30));
    const codexRes = await composite.interruptTurn(codexRef, { timeoutMs: 2_000 });
    expect(codexRes).toEqual({ interrupted: true, sessionReusable: true });
    await codexEvP;
    expect(await composite.probe(codexRef)).toMatchObject({ alive: true, status: "idle" });
    await composite.send(codexRef, "hello codex");
    const codexEv2 = await collectUntilExit(composite, codexRef);
    expect(
      codexEv2.some((e) => e.kind === "message" && e.text.includes("resumed:hello codex")),
    ).toBe(true);

    const piRef = await composite.start(
      makeRunSpec({ cwd, agent: "pi", model: "magpie/group/fast" }),
    );
    const piEvP = collectUntilExit(composite, piRef);
    await new Promise((r) => setTimeout(r, 30));
    const piRes = await composite.interruptTurn(piRef, { timeoutMs: 2_000 });
    expect(piRes).toEqual({ interrupted: true, sessionReusable: true });
    await piEvP;
    await composite.send(piRef, "hello pi");
    const piEv2 = await collectUntilExit(composite, piRef);
    expect(piEv2.some((e) => e.kind === "message" && e.text.includes("pi-resumed:hello pi"))).toBe(
      true,
    );
  });

  it("handles AcpBackend session/cancel reuse and Fail-Closed timeout process termination", async () => {
    const cwd = makeTempDir("kiln-acp-int-");
    const acp = new AcpBackend({
      provider: {
        id: "agy",
        label: "Agy",
        adapter: "acp",
        enabled: true,
        command: process.execPath,
        args: [acpScript],
        env: {},
        custom_models: [],
      },
    });
    cleanups.push(() => acp.dispose());

    const ref = await acp.start(makeRunSpec({ cwd, agent: "agy", model: "gemini-2.5-flash" }));
    const evP = collectUntilExit(acp, ref);
    await new Promise((r) => setTimeout(r, 30));
    expect(await acp.interruptTurn(ref, { timeoutMs: 2_000 })).toEqual({
      interrupted: true,
      sessionReusable: true,
    });
    await evP;
    await acp.send(ref, "after acp cancel");
    const ev2 = await collectUntilExit(acp, ref);
    expect(
      ev2.some((e) => e.kind === "message" && e.text.includes("acp-resumed:after acp cancel")),
    ).toBe(true);

    const acpHanging = new AcpBackend({
      provider: {
        id: "agy-hang",
        label: "Agy Hang",
        adapter: "acp",
        enabled: true,
        command: process.execPath,
        args: [acpHangScript],
        env: {},
        custom_models: [],
      },
    });
    cleanups.push(() => acpHanging.dispose());

    const hangRef = await acpHanging.start(
      makeRunSpec({ cwd, agent: "agy-hang", model: "gemini-2.5-flash" }),
    );
    const hangEvP = collectUntilExit(acpHanging, hangRef);
    await new Promise((r) => setTimeout(r, 30));
    expect(await acpHanging.interruptTurn(hangRef, { timeoutMs: 80 })).toEqual({
      interrupted: true,
      sessionReusable: false,
    });
    const hangEvs = await hangEvP;
    expect(hangEvs.at(-1)).toMatchObject({ kind: "exit", reason: "cancelled" });
    expect(await acpHanging.probe(hangRef)).toMatchObject({ alive: false, status: "closed" });
  });

  it("preserves ClaudeDirectBackend providerSessionId across interruptTurn so send() resumes with --resume", async () => {
    const cwd = makeTempDir("kiln-claude-int-");
    const claude = new ClaudeDirectBackend({
      provider: {
        id: "claude",
        label: "Claude",
        adapter: "claude_direct",
        enabled: true,
        command: process.execPath,
        args: [claudeScript],
        env: {},
        custom_models: [],
      },
    });
    cleanups.push(() => claude.dispose());

    const ref = await claude.start(
      makeRunSpec({ cwd, agent: "claude", model: "claude-sonnet-4-6" }),
    );
    const collected: RunEvent[] = [];
    const evP = (async () => {
      for await (const ev of claude.events(ref)) {
        collected.push(ev);
      }
      return collected;
    })();
    const readyDeadline = Date.now() + 3_000;
    while (!collected.some((e) => e.kind === "session_bound") && Date.now() < readyDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const res = await claude.interruptTurn(ref, { timeoutMs: 1_500 });
    expect(res).toEqual({ interrupted: true, sessionReusable: true });
    await evP;
    expect(await claude.probe(ref)).toMatchObject({ alive: true, status: "idle" });

    await claude.send(ref, "continue claude");
    const ev2 = await collectUntilExit(claude, ref);
    expect(
      ev2.some(
        (e) =>
          e.kind === "message" &&
          e.text.includes("claude-resumed(claude-int-sess-99):continue claude"),
      ),
    ).toBe(true);
  });
});

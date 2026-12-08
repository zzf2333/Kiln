import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES, type TaskAttachment } from "@kiln/protocol";
import { buildAcpPromptBlocks } from "../acp/acp-turn-helpers.js";
import {
  buildClaudeUserContent,
  buildCodexTurnInput,
  buildPiPromptPayload,
} from "../attachment-input.js";
import { ClaudeDirectBackend } from "../claude-direct.js";
import { CodexAppServerBackend } from "../codex-app-server.js";
import { PiRpcBackend } from "../pi-rpc.js";
import { selectUnsentTurnAttachments } from "../../server/chat-attachments.js";

let fixtureDir = "";
let pngPath = "";
let oversizePath = "";
let codexScript = "";
let claudeScript = "";
let piScript = "";
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const expectedBase64 = pngBytes.toString("base64");

beforeAll(() => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-backend-attachments-"));
  pngPath = path.join(fixtureDir, "sample.png");
  fs.writeFileSync(pngPath, pngBytes);
  oversizePath = path.join(fixtureDir, "oversize.png");
  fs.writeFileSync(oversizePath, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41));

  codexScript = path.join(fixtureDir, "codex-att.mjs");
  fs.writeFileSync(
    codexScript,
    `
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("codex-cli 0.170.0-test"); process.exit(0); }
const logFile = process.env.ATT_LOG_FILE;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "codex-test" } }) + "\\n");
    } else if (msg.method === "thread/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-1" } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      fs.appendFileSync(logFile, JSON.stringify(msg.params.input) + "\\n");
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-1" } } }) + "\\n");
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } }) + "\\n");
    }
  }
});
`,
    "utf8",
  );

  claudeScript = path.join(fixtureDir, "claude-att.mjs");
  fs.writeFileSync(
    claudeScript,
    `
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("2.1.0-test"); process.exit(0); }
const logFile = process.env.ATT_LOG_FILE;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      fs.appendFileSync(logFile, JSON.stringify(msg.message.content) + "\\n");
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cs-1" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ok" }) + "\\n");
    }
  }
});
`,
    "utf8",
  );

  piScript = path.join(fixtureDir, "pi-att.mjs");
  fs.writeFileSync(
    piScript,
    `
import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("1.7.0-test"); process.exit(0); }
const logFile = process.env.ATT_LOG_FILE;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "get_state") {
      process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "pi-1" } }) + "\\n");
    } else if (msg.type === "prompt") {
      fs.appendFileSync(logFile, JSON.stringify({ message: msg.message, images: msg.images }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
    }
  }
});
`,
    "utf8",
  );
});

afterAll(() => {
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
});

describe("Multimodal image attachment serialization across all CLI backends & ChatService", () => {
  it("validates file existence/size and builds protocol-exact payloads for Codex, Claude, Pi, and ACP", () => {
    const missing = {
      path: path.join(fixtureDir, "missing.png"),
      mimeType: "image/png" as const,
      filename: "missing.png",
    };
    const oversize = {
      path: oversizePath,
      mimeType: "image/png" as const,
      filename: "oversize.png",
    };
    const valid = {
      path: pngPath,
      mimeType: "image/png" as const,
      filename: "sample.png",
    };

    expect(buildCodexTurnInput("hi", [missing, oversize, valid])).toEqual([
      { type: "text", text: "hi" },
      { type: "localImage", path: pngPath },
    ]);
    expect(buildClaudeUserContent("hi", [])).toBe("hi");
    expect(buildClaudeUserContent("hi", [missing, oversize, valid])).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: expectedBase64 } },
      { type: "text", text: "hi" },
    ]);
    expect(buildPiPromptPayload("hi", [missing, oversize])).toEqual({
      type: "prompt",
      message: "hi",
    });
    expect(buildPiPromptPayload("hi", [valid])).toEqual({
      type: "prompt",
      message: "hi",
      images: [{ type: "image", data: expectedBase64, mimeType: "image/png" }],
    });
    expect(buildAcpPromptBlocks("hi", true, [valid])).toEqual([
      { type: "text", text: "hi" },
      { type: "image", mimeType: "image/png", data: expectedBase64 },
    ]);
    expect(buildAcpPromptBlocks("hi", false, [valid])).toEqual([{ type: "text", text: "hi" }]);
  });

  it("delivers image attachments through live stdio protocols of CodexAppServerBackend, ClaudeDirectBackend, and PiRpcBackend", async () => {
    const attachment = { path: pngPath, mimeType: "image/png" as const, filename: "sample.png" };

    // 1. Codex
    const codexLog = path.join(fixtureDir, "codex.log");
    const codex = new CodexAppServerBackend({
      provider: {
        id: "codex",
        label: "Codex",
        adapter: "codex_app_server",
        enabled: true,
        command: process.execPath,
        args: [codexScript],
        env: { ATT_LOG_FILE: codexLog },
        custom_models: [],
      },
      kilnHome: path.join(fixtureDir, "codex-home"),
    });
    const cRef = await codex.start({
      runId: "r-c",
      taskId: "t-c",
      role: "intake",
      agent: "codex",
      model: "gpt-5.4",
      cwd: fixtureDir,
      prompt: "inspect codex image",
      freshContext: false,
      attachments: [attachment],
    });
    for await (const _ev of codex.events(cRef)) {
      // drain
    }
    await codex.send(cRef, "follow up text only");
    for await (const _ev of codex.events(cRef)) {
      // drain
    }
    await codex.dispose();
    const codexLines = fs
      .readFileSync(codexLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(codexLines[0]).toEqual([
      { type: "text", text: "inspect codex image" },
      { type: "localImage", path: pngPath },
    ]);
    expect(codexLines[1]).toEqual([{ type: "text", text: "follow up text only" }]);

    // 2. Claude Direct
    const claudeLog = path.join(fixtureDir, "claude.log");
    const claude = new ClaudeDirectBackend({
      provider: {
        id: "claude",
        label: "Claude",
        adapter: "claude_direct",
        enabled: true,
        command: process.execPath,
        args: [claudeScript],
        env: { ATT_LOG_FILE: claudeLog },
        custom_models: [],
      },
    });
    const clRef = await claude.start({
      runId: "r-cl",
      taskId: "t-cl",
      role: "intake",
      agent: "claude",
      model: "claude-sonnet-4-6",
      cwd: fixtureDir,
      prompt: "inspect claude image",
      freshContext: false,
      attachments: [attachment],
    });
    for await (const _ev of claude.events(clRef)) {
      // drain
    }
    await claude.dispose();
    const claudePayload = JSON.parse(fs.readFileSync(claudeLog, "utf8").trim());
    expect(claudePayload).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: expectedBase64 } },
      { type: "text", text: "inspect claude image" },
    ]);

    // 3. Pi RPC
    const piLog = path.join(fixtureDir, "pi.log");
    const pi = new PiRpcBackend({
      provider: {
        id: "pi",
        label: "Pi",
        adapter: "pi_rpc",
        enabled: true,
        command: process.execPath,
        args: [piScript, "--mode", "rpc"],
        env: { ATT_LOG_FILE: piLog },
        custom_models: [],
      },
      kilnHome: path.join(fixtureDir, "pi-home"),
    });
    const pRef = await pi.start({
      runId: "r-pi",
      taskId: "t-pi",
      role: "worker",
      agent: "pi",
      model: "group/work",
      cwd: fixtureDir,
      prompt: "inspect pi image",
      freshContext: true,
      attachments: [attachment],
    });
    for await (const _ev of pi.events(pRef)) {
      // drain
    }
    await pi.dispose();
    const piPayload = JSON.parse(fs.readFileSync(piLog, "utf8").trim());
    expect(piPayload).toEqual({
      message: "inspect pi image",
      images: [{ type: "image", data: expectedBase64, mimeType: "image/png" }],
    });
  });

  it("tracks per-turn unsent attachments incrementally in selectUnsentTurnAttachments", () => {
    const a1: TaskAttachment = {
      id: "att-1",
      filename: "first.png",
      mime_type: "image/png",
      size_bytes: 120,
      sha256: "a".repeat(64),
      rel_path: "drafts/d-1/attachments/att-1.png",
      added_at: "2026-12-08T01:00:00.000Z",
    };
    const a2: TaskAttachment = {
      id: "att-2",
      filename: "second.png",
      mime_type: "image/png",
      size_bytes: 140,
      sha256: "b".repeat(64),
      rel_path: "drafts/d-1/attachments/att-2.png",
      added_at: "2026-12-08T01:01:00.000Z",
    };
    expect(selectUnsentTurnAttachments([a1], [])).toEqual([a1]);
    expect(
      selectUnsentTurnAttachments([a1], [{ who: "me", text: "t1", attachments: [a1] }]),
    ).toEqual([]);
    expect(
      selectUnsentTurnAttachments([a1, a2], [{ who: "me", text: "t1", attachments: [a1] }]),
    ).toEqual([a2]);
  });
});

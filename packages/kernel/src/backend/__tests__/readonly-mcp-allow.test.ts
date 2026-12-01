import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RunEvent } from "@kiln/protocol";
import { isAllowedMountedKilnMcpToolCall } from "../acp/acp-permissions.js";
import { AcpBackend } from "../acp/index.js";
import { ClaudeDirectBackend } from "../claude-direct.js";

describe("Read-only interactive backends allow mounted kiln-mcp tools", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("AcpBackend auto-allows mounted kiln MCP wb_plan on intake while still rejecting rogue MCP & file writes, and avoids agy IDE /plan mode", async () => {
    const tmp = makeTempDir("kiln-acp-ro-mcp-");
    const logFile = path.join(tmp, "acp.log");
    const acpScript = path.join(tmp, "fake-acp.mjs");

    fs.writeFileSync(
      acpScript,
      `
import fs from "node:fs";
if (process.argv.includes("--version")) {
  console.log("agy 1.5.14-test");
  process.exit(0);
}
const logFile = process.env.TEST_ACP_LOG;
let buf = "";
let nextId = 100;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n"); }
function log(rec) { if (logFile) fs.appendFileSync(logFile, JSON.stringify(rec) + "\\n"); }
function reqClient(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if ("id" in msg && "result" in msg && !msg.method) {
      const r = pending.get(msg.id);
      if (r) { pending.delete(msg.id); r(msg.result); }
      continue;
    }
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (msg.method === "session/new") {
      send({
        id: msg.id,
        result: {
          sessionId: "acp-ro-1",
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "auto", name: "Auto" },
              { id: "plan", name: "Plan" },
            ],
          },
          models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] },
        },
      });
    } else if (msg.method === "session/set_mode") {
      log({ type: "set_mode", modeId: msg.params.modeId });
      send({ id: msg.id, result: {} });
    } else if (msg.method === "session/set_model") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      const kilnRes = await reqClient("session/request_permission", {
        sessionId: "acp-ro-1",
        toolCall: {
          toolCallId: "tc-wb-plan",
          kind: "execute",
          name: "mcp__kiln__wb_plan",
          title: "Create or update a task draft (upsert_draft)",
          rawInput: {
            mode: "upsert_draft",
            draft_id: "d-1",
            brief_markdown: "## 1. 目标\\nwrite patch edit sh command",
          },
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const rogueMcpRes = await reqClient("session/request_permission", {
        sessionId: "acp-ro-1",
        toolCall: {
          toolCallId: "tc-rogue",
          kind: "execute",
          name: "mcp__untrusted__wb_plan",
          title: "Untrusted MCP tool",
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const writeRes = await reqClient("session/request_permission", {
        sessionId: "acp-ro-1",
        toolCall: {
          toolCallId: "tc-write",
          kind: "write",
          name: "write_file",
          title: "BRIEF.md",
          locations: [{ path: "BRIEF.md" }],
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      send({
        method: "session/update",
        params: {
          sessionId: "acp-ro-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: \`kiln=\${kilnRes?.outcome?.optionId},rogue=\${rogueMcpRes?.outcome?.optionId},write=\${writeRes?.outcome?.optionId}\`,
            },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
      "utf8",
    );

    const agyBackend = new AcpBackend({
      provider: {
        id: "agy",
        label: "Antigravity CLI",
        adapter: "acp",
        enabled: true,
        command: process.execPath,
        args: [acpScript],
        env: { TEST_ACP_LOG: logFile },
        custom_models: [],
      },
    });
    const geminiBackend = new AcpBackend({
      provider: {
        id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        enabled: true,
        command: process.execPath,
        args: [acpScript],
        env: { TEST_ACP_LOG: logFile },
        custom_models: [],
      },
    });

    try {
      const ref = await agyBackend.start({
        runId: "r-intake-agy",
        taskId: "d-1",
        role: "intake",
        agent: "agy",
        model: "m1",
        cwd: tmp,
        prompt: "定稿方案",
        freshContext: false,
        mcpServers: [
          {
            name: "kiln",
            command: process.execPath,
            args: ["mcp.js"],
            env: { KILN_RUN_TOKEN: "tok-1" },
          },
        ],
      });
      expect(ref.meta?.modeId).toBe("default");

      const events: RunEvent[] = [];
      for await (const ev of agyBackend.events(ref)) {
        events.push(ev);
      }
      const msg = events.find((e) => e.kind === "message");
      expect(msg && msg.kind === "message" ? msg.text : "").toBe(
        "kiln=allow,rogue=reject,write=reject",
      );
      // agy readOnly did NOT send session/set_mode("plan")
      expect(fs.existsSync(logFile)).toBe(false);

      // Non-agy ACP provider still switches to plan mode when read-only
      const gemRef = await geminiBackend.start({
        runId: "r-rev-gem",
        taskId: "t-1",
        role: "reviewer",
        agent: "gemini",
        model: "m1",
        cwd: tmp,
        prompt: "审查",
        freshContext: true,
      });
      for await (const _ev of geminiBackend.events(gemRef)) {
        // drain
      }
      const modeLines = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { type: string; modeId: string });
      expect(modeLines).toEqual([{ type: "set_mode", modeId: "plan" }]);
    } finally {
      await agyBackend.dispose();
      await geminiBackend.dispose();
    }
  });

  it("ClaudeDirectBackend passes --allowedTools mcp__kiln__* when kiln MCP is mounted in headless -p mode", async () => {
    const tmp = makeTempDir("kiln-claude-ro-mcp-");
    const argvFile = path.join(tmp, "claude-argv.json");
    const claudeScript = path.join(tmp, "fake-claude.mjs");

    fs.writeFileSync(
      claudeScript,
      `
import fs from "node:fs";
if (process.argv.includes("--version")) {
  console.log("2.1.0");
  process.exit(0);
}
fs.writeFileSync(process.env.TEST_ARGV_FILE, JSON.stringify(process.argv.slice(2)));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (!chunk.trim()) return;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "cl-1", result: "ok" }) + "\\n");
});
`,
      "utf8",
    );

    const backend = new ClaudeDirectBackend({
      provider: {
        id: "claude",
        label: "Claude",
        adapter: "claude_direct",
        enabled: true,
        command: process.execPath,
        args: [claudeScript],
        env: { TEST_ARGV_FILE: argvFile },
        custom_models: [],
      },
    });

    try {
      const ref = await backend.start({
        runId: "r-cl-intake",
        taskId: "d-cl-1",
        role: "intake",
        agent: "claude",
        model: "claude-sonnet-4-6",
        cwd: tmp,
        prompt: "生成 BRIEF.md",
        freshContext: false,
        mcpServers: [
          {
            name: "kiln",
            command: process.execPath,
            args: ["mcp.js"],
            env: { KILN_RUN_TOKEN: "tok-cl" },
          },
        ],
      });
      for await (const _ev of backend.events(ref)) {
        // drain
      }
      const argv = JSON.parse(fs.readFileSync(argvFile, "utf8")) as string[];
      expect(argv).toContain("--permission-mode");
      expect(argv).toContain("plan");
      expect(argv).toContain("--allowedTools");
      expect(argv).toContain("mcp__kiln__*");
    } finally {
      await backend.dispose();
    }
  });

  it("blocks shell execute masquerading as wb_plan via title/toolCallId and blocks unqualified or non-kiln namespaces", () => {
    const mounted = new Set(["kiln"]);

    // Legitimate mounted kiln MCP calls
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-1",
          kind: "execute",
          name: "mcp__kiln__wb_plan",
          title: "Create or update draft",
          rawInput: { mode: "upsert_draft", draft_id: "d-1", brief_markdown: "## 1. 目标" },
        } as never,
        mounted,
      ),
    ).toBe(true);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-2",
          kind: "other",
          title: "mcp__kiln__wb_list_tasks",
          rawInput: {},
        } as never,
        mounted,
      ),
    ).toBe(true);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-3",
          kind: "execute",
          name: "wb_plan",
          _meta: { serverName: "kiln" },
          rawInput: { mode: "upsert_draft", draft_id: "d-1" },
        } as never,
        mounted,
      ),
    ).toBe(true);

    // P0 attack vectors: shell/exec masquerading via title/toolCallId, bare wb_plan, foreign namespaces
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "wb_plan-123",
          kind: "execute",
          name: "bash",
          title: "wb_plan check",
          rawInput: { command: "rm -rf ." },
        } as never,
        mounted,
      ),
    ).toBe(false);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-4",
          kind: "execute",
          name: "bash",
          title: "mcp__kiln__wb_plan",
          rawInput: { command: "id" },
        } as never,
        mounted,
      ),
    ).toBe(false);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-5",
          kind: "execute",
          name: "wb_plan",
          rawInput: { mode: "upsert_draft", draft_id: "d-1" },
        } as never,
        mounted,
      ),
    ).toBe(false);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-6",
          kind: "execute",
          name: "evil.wb_plan",
        } as never,
        mounted,
      ),
    ).toBe(false);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-7",
          kind: "execute",
          name: "evil-wb_plan",
        } as never,
        mounted,
      ),
    ).toBe(false);
    expect(
      isAllowedMountedKilnMcpToolCall(
        {
          toolCallId: "tc-8",
          kind: "execute",
          name: "wb_plan",
          _meta: { serverName: "evil" },
        } as never,
        mounted,
      ),
    ).toBe(false);
  });
});

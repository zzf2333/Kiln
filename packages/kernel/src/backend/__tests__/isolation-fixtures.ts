import fs from "node:fs";
import path from "node:path";

export function writeFakeCodexScript(dir: string): string {
  const filePath = path.join(dir, "fake-codex-iso.mjs");
  fs.writeFileSync(
    filePath,
    `
import fs from "node:fs";
if (process.argv.includes("--version")) {
  console.log("codex-cli 0.170.0-test");
  process.exit(0);
}
fs.appendFileSync(process.env.TEST_CODEX_LOG, JSON.stringify({ CODEX_HOME: process.env.CODEX_HOME ?? null }) + "\\n");
let buf = "";
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ id: msg.id, result: {} });
    else if (msg.method === "model/list") send({ id: msg.id, result: { data: [{ id: "gpt-5.4", displayName: "GPT-5.4" }] } });
    else if (msg.method === "account/rateLimits/read") send({ id: msg.id, result: { rateLimits: null } });
    else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "th-1" } } });
    else if (msg.method === "turn/start") {
      send({ id: msg.id, result: { turn: { id: "tu-1" } } });
      send({ method: "turn/completed", params: { threadId: "th-1", turn: { id: "tu-1", status: "completed" } } });
    }
  }
});
`,
    "utf8",
  );
  return filePath;
}

export function writeFakeClaudeScript(dir: string): string {
  const filePath = path.join(dir, "fake-claude-iso.mjs");
  fs.writeFileSync(
    filePath,
    `
import fs from "node:fs";
if (process.argv.includes("--version")) {
  console.log("2.1.0");
  process.exit(0);
}
const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf("--mcp-config");
const mcpConfigPath = mcpIdx !== -1 ? argv[mcpIdx + 1] : null;
const mcpContent = mcpConfigPath && fs.existsSync(mcpConfigPath) ? fs.readFileSync(mcpConfigPath, "utf8") : null;
const mcpMode = mcpConfigPath && fs.existsSync(mcpConfigPath) ? (fs.statSync(mcpConfigPath).mode & 0o777) : null;
fs.appendFileSync(process.env.TEST_CLAUDE_LOG, JSON.stringify({ argv, mcpConfigPath, mcpContent, mcpMode }) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const text = String(msg.message?.content ?? "");
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-iso-1" }) + "\\n");
    if (text.includes("HANG_FOR_SOFT_INTERRUPT")) continue;
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", session_id: "cl-iso-1", result: "ok" }) + "\\n");
    if (text.includes("EXIT_AFTER_TURN")) setTimeout(() => process.exit(0), 10);
  }
});
`,
    "utf8",
  );
  return filePath;
}

export function writeFakeAcpScript(dir: string): string {
  const filePath = path.join(dir, "fake-acp-iso.mjs");
  fs.writeFileSync(
    filePath,
    `
import fs from "node:fs";
if (process.argv.includes("--version")) {
  console.log("acp-test 1.0.0");
  process.exit(0);
}
fs.appendFileSync(process.env.TEST_ACP_ARGV_LOG, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
let buf = "";
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n"); }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });
    } else if (msg.method === "session/new") {
      send({
        id: msg.id,
        result: {
          sessionId: "acp-s-1",
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }] },
        },
      });
    } else if (msg.method === "session/prompt") {
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`,
    "utf8",
  );
  return filePath;
}

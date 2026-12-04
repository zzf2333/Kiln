import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function createFixtureGitRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "test"), { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "accept@kiln.local"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Kiln Accept"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    `${JSON.stringify(
      {
        name: "kiln-accept-fixture",
        private: true,
        type: "module",
        scripts: { test: "node --test test/*.test.mjs" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "math.mjs"),
    "export function add(a, b) {\n  return a + b;\n}\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "test", "math.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\ntest("add", () => assert.equal(add(1, 2), 3));\n',
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

export function writeMockCodexAgentScript(scriptPath) {
  const src = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.99.0-accept-gate\\n");
  process.exit(0);
}

let buf = "";
let turnCount = 0;
let activeTurnId = null;
let threadId = null;
let threadCwd = process.cwd();
let mcpToken = "";
let mcpSocketPath = "";
let slowInterrupt = false;
let pendingHold = false;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function extractMcpConfig(params) {
  const servers = params?.config?.mcp_servers;
  if (!servers || typeof servers !== "object") return;
  for (const cfg of Object.values(servers)) {
    if (!cfg || typeof cfg !== "object") continue;
    if (cfg.env?.KILN_RUN_TOKEN) mcpToken = String(cfg.env.KILN_RUN_TOKEN);
    if (cfg.env?.KILN_SOCK_PATH) {
      mcpSocketPath = String(cfg.env.KILN_SOCK_PATH);
    } else if (Array.isArray(cfg.args)) {
      const idx = cfg.args.indexOf("--socket");
      if (idx !== -1 && cfg.args[idx + 1]) mcpSocketPath = String(cfg.args[idx + 1]);
    }
  }
}

function callKilnMcp(tool, payload) {
  return new Promise((resolve, reject) => {
    const rawBody = JSON.stringify(payload ?? {});
    const req = http.request(
      {
        socketPath: mcpSocketPath,
        path: "/rpc/mcp/" + tool,
        method: "POST",
        headers: {
          Authorization: "Bearer " + mcpToken,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Content-Length": Buffer.byteLength(rawBody),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = text ? JSON.parse(text) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
            else reject(new Error(tool + " -> " + res.statusCode + ": " + text));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    req.write(rawBody);
    req.end();
  });
}

function makeReceiptMd(fm, body) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (Array.isArray(v)) {
      lines.push(k + ":");
      for (const item of v) lines.push("  - " + JSON.stringify(item));
    } else {
      lines.push(k + ": " + (typeof v === "string" ? JSON.stringify(v) : String(v)));
    }
  }
  lines.push("---", body);
  return lines.join("\\n");
}

async function handleTurnStart(msg) {
  turnCount += 1;
  activeTurnId = "turn-" + turnCount;
  send({ id: msg.id, result: { turn: { id: activeTurnId } } });
  send({
    method: "thread/tokenUsage/updated",
    params: {
      tokenUsage: {
        total: { inputTokens: turnCount * 1000, cachedInputTokens: turnCount * 600, outputTokens: turnCount * 120 },
        last: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 120, totalTokens: 1120 },
        modelContextWindow: 200000,
      },
    },
  });

  const promptText = String(msg.params?.input?.[0]?.text ?? "");
  const ctx = await callKilnMcp("wb_get_context", {});
  const title = String(ctx?.card?.title ?? "");
  const role = String(ctx?.role ?? "worker");
  const taskId = String(ctx?.taskId ?? "");
  const runId = String(ctx?.runId ?? "");
  const runDirName = String(ctx?.run?.dirName ?? "");
  const contractVersion = Number(ctx?.contract_version ?? 1);

  if (title.includes("[SLOW_INTERRUPT_600MS]") || promptText.includes("[SLOW_INTERRUPT_600MS]")) {
    slowInterrupt = true;
  }
  if (
    turnCount === 1 &&
    (title.includes("[HOLD_FOR_STEER]") ||
      title.includes("[SLOW_INTERRUPT_600MS]") ||
      (title.includes("[CRASH_ONCE]") && runDirName === "001-implement"))
  ) {
    pendingHold = true;
    send({ method: "item/agentMessage/delta", params: { delta: "执行中等待交互或崩溃信号..." } });
    return;
  }

  pendingHold = false;
  if (
    title.includes("[HOLD_FOR_STEER]") &&
    (!promptText.includes("保留顶部注释") || !promptText.includes("立即完成导出"))
  ) {
    send({
      method: "turn/completed",
      params: {
        threadId,
        turn: {
          id: activeTurnId,
          status: "failed",
          error: { message: "Merged steers missing in turn prompt" },
        },
      },
    });
    return;
  }
  if (role === "worker") {
    let headRef = "HEAD";
    try {
      headRef = execFileSync("git", ["rev-parse", "HEAD"], { cwd: threadCwd, encoding: "utf8" }).trim();
    } catch {}
    const targetFile = path.join(threadCwd, "src", "math.mjs");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const prev = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, "utf8") : "";
    fs.writeFileSync(targetFile, prev + "\\n// accept-gate " + taskId + " " + runId + "\\n", "utf8");
    const md = makeReceiptMd(
      {
        run_id: runId,
        contract_version: contractVersion,
        outcome: "completed",
        input_ref: headRef,
        output_ref: "HEAD",
        changed_paths: ["src/math.mjs"],
        accept_result: "pass",
        is_bugfix: false,
        complexity_escalate: false,
      },
      "## 改动说明\\n完成任务 " + taskId + "\\n\\n## 验证命令与真实输出\\nnpm test -> exit 0\\n\\n## 未完成或待决问题\\n无",
    );
    await callKilnMcp("wb_submit_receipt", { markdown: md });
  }
  send({ method: "item/agentMessage/delta", params: { delta: "已完成本轮执行并提交回执。" } });
  send({ method: "turn/completed", params: { threadId, turn: { id: activeTurnId, status: "completed" } } });
}

process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { serverInfo: { name: "codex-accept-mock", version: "0.99.0" } } });
    } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
      threadId = msg.params?.threadId || "thread-" + randomUUID().slice(0, 8);
      if (msg.params?.cwd) threadCwd = String(msg.params.cwd);
      extractMcpConfig(msg.params);
      send({ id: msg.id, result: { thread: { id: threadId } } });
    } else if (msg.method === "model/list") {
      send({ id: msg.id, result: { data: [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }] }] } });
    } else if (msg.method === "turn/start") {
      void handleTurnStart(msg);
    } else if (msg.method === "turn/interrupt") {
      const reply = () => {
        const t = activeTurnId;
        pendingHold = false;
        activeTurnId = null;
        send({ id: msg.id, result: {} });
        if (t) send({ method: "turn/completed", params: { threadId, turn: { id: t, status: "interrupted" } } });
      };
      if (slowInterrupt) setTimeout(reply, 450);
      else reply();
    } else if (msg.id !== undefined) {
      send({ id: msg.id, result: {} });
    }
  }
});
`;
  fs.writeFileSync(scriptPath, src, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(scriptPath, 0o755);
}

export function writeElectronBrowserProbeScript(probePath) {
  const src = `import { app, BrowserWindow } from "electron";
import readline from "node:readline";

app.dock?.hide();
let win = null;
const pageErrors = [];
let crashed = false;

function respond(obj) {
  process.stdout.write("AG_JSON:" + JSON.stringify(obj) + "\\n");
}

async function waitForExpr(expr, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await win.webContents.executeJavaScript("Boolean(" + expr + ")", true);
    if (res) return res;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out in BrowserWindow waitForExpr: " + String(expr).slice(0, 140));
}

async function runCmd(cmd) {
  if (crashed) throw new Error("Renderer crashed earlier");
  if (cmd.op === "j1_workflow") {
    await win.loadURL(cmd.baseUrl + "/#view=workflow");
    await waitForExpr(\`(() => { const b = document.querySelector('[data-wf-quick-fill-btn="true"]'); return Boolean(b && !b.disabled); })()\`, 15000);
    await win.webContents.executeJavaScript(\`document.querySelector('[data-wf-quick-fill-btn="true"]').click()\`, true);
    await waitForExpr(\`Array.from(document.querySelectorAll("button")).some(b => b.textContent?.includes("保存工作流 *"))\`, 5000);
    await win.webContents.executeJavaScript(\`Array.from(document.querySelectorAll("button")).find(b => b.textContent?.includes("保存工作流")).click()\`, true);
    await waitForExpr(\`Array.from(document.querySelectorAll("button")).some(b => b.textContent?.trim() === "保存工作流")\`, 10000);
    return { ok: true, pageErrors: pageErrors.length };
  }
  if (cmd.op === "j2_board_done") {
    await win.loadURL(cmd.baseUrl + "/#view=board");
    await waitForExpr(\`document.body.innerText.includes(\${JSON.stringify(cmd.title)}) && document.body.innerText.includes("✓ 门禁通过")\`, 25000);
    return { ok: true, pageErrors: pageErrors.length };
  }
  if (cmd.op === "j3_steer_merge") {
    await win.loadURL(cmd.baseUrl + "/?v=" + Date.now() + "#view=detail&task=" + encodeURIComponent(cmd.taskId));
    await waitForExpr(\`(() => { const inp = document.querySelector('input[aria-label="中途纠偏指令"]'); return Boolean(inp && !inp.disabled); })()\`, 15000);
    const typeAndEnter = async (text, shiftKey) => {
      await win.webContents.executeJavaScript(\`
        (() => {
          const inp = document.querySelector('input[aria-label="中途纠偏指令"]');
          inp.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(inp, \${JSON.stringify(text)});
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        })()
      \`, true);
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter", modifiers: shiftKey ? ["shift"] : [] });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter", modifiers: shiftKey ? ["shift"] : [] });
    };
    await typeAndEnter("保留顶部注释", true);
    await waitForExpr(\`document.body.innerText.includes("保留顶部注释")\`, 8000);
    await waitForExpr(\`(() => { const inp = document.querySelector('input[aria-label="中途纠偏指令"]'); return Boolean(inp && !inp.disabled); })()\`, 5000);
    await typeAndEnter("立即完成导出", false);
    await waitForExpr(\`document.body.innerText.includes("已完成") && document.body.innerText.includes("1 次执行") && document.body.innerText.includes("立即完成导出")\`, 25000);
    const runBtnCount = await win.webContents.executeJavaScript(\`document.querySelectorAll('.flow-runs-nav button.run').length\`, true);
    if (runBtnCount !== 1) throw new Error("Expected exactly 1 run (001-implement), found " + runBtnCount);
    return { ok: true, pageErrors: pageErrors.length };
  }
  if (cmd.op === "j4_pause_race") {
    await win.loadURL(cmd.baseUrl + "/?v=" + Date.now() + "#view=detail&task=" + encodeURIComponent(cmd.taskId));
    await waitForExpr(\`(() => { const inp = document.querySelector('input[aria-label="中途纠偏指令"]'); return Boolean(inp && !inp.disabled); })()\`, 15000);
    await win.webContents.executeJavaScript(\`
      (() => {
        const inp = document.querySelector('input[aria-label="中途纠偏指令"]');
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(inp, "慢中断竞态");
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      })()
    \`, true);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
    await new Promise((r) => setTimeout(r, 80));
    await win.webContents.executeJavaScript(\`
      (() => {
        const btn = Array.from(document.querySelectorAll("button")).find(b => b.textContent?.trim() === "暂停");
        if (btn) btn.click();
        else throw new Error("Pause button missing");
      })()
    \`, true);
    await new Promise((r) => setTimeout(r, 850));
    const text = await win.webContents.executeJavaScript('document.body.innerText', true);
    if (!text.includes("已暂停")) throw new Error("Expected UI paused state after slow-interrupt pause race");
    return { ok: true, pageErrors: pageErrors.length };
  }
  if (cmd.op === "goto_board") {
    await win.loadURL(cmd.baseUrl + "/#view=board");
    await waitForExpr(\`document.body.innerText.includes(\${JSON.stringify(cmd.doneTitle)})\`, 10000);
    return { ok: true };
  }
  if (cmd.op === "j5_post_crash_board") {
    await win.webContents.reloadIgnoringCache();
    await waitForExpr(\`(() => { const t = document.body.innerText; return t.includes(\${JSON.stringify(cmd.doneTitle)}) && t.includes(\${JSON.stringify(cmd.steerTitle)}) && t.includes(\${JSON.stringify(cmd.crashTitle)}) && t.includes(\${JSON.stringify(cmd.pauseTitle)}) && t.includes("已暂停"); })()\`, 15000);
    if (pageErrors.length > 0) throw new Error("Page errors captured: " + pageErrors.join("; "));
    return { ok: true, pageErrors: pageErrors.length };
  }
  throw new Error("Unknown command op: " + cmd.op);
}

app.whenReady().then(() => {
  win = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { contextIsolation: true } });
  win.webContents.on("render-process-gone", (_e, details) => {
    crashed = true;
    pageErrors.push("render-process-gone: " + details.reason);
  });
  win.webContents.on("console-message", (_e, level, msg) => {
    if (level >= 3 && !msg.includes("Failed to load resource")) pageErrors.push(msg);
  });
  win.webContents.executeJavaScript("window.addEventListener('error', e => console.error('window.error:' + e.message))").catch(() => {});
  respond({ ready: true });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    try {
      const cmd = JSON.parse(line);
      if (cmd.op === "quit") {
        respond({ ok: true });
        app.quit();
        return;
      }
      respond(await runCmd(cmd));
    } catch (err) {
      respond({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
});
`;
  fs.writeFileSync(probePath, src, "utf8");
}

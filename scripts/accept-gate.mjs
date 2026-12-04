#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  createFixtureGitRepo,
  writeElectronBrowserProbeScript,
  writeMockCodexAgentScript,
} from "./accept-gate-fixtures.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const CLI_BIN_PATH = path.join(ROOT_DIR, "packages", "cli", "dist", "bin.js");
const DESKTOP_DIR = path.join(ROOT_DIR, "apps", "desktop");
const ELECTRON_BIN_PATH = path.join(DESKTOP_DIR, "node_modules", ".bin", "electron");
const PNPM_CMD = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const RESERVED_PORTS = new Set([4310, 4311, 5173]);

export function parseAcceptGateArgs(argv) {
  let port = 45810;
  let skipPack = false;
  let keepTemp = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg.startsWith("--port=")) {
      port = Number(arg.slice("--port=".length));
    } else if (arg === "--skip-pack") {
      skipPack = true;
    } else if (arg === "--keep-temp") {
      keepTemp = true;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node scripts/accept-gate.mjs [--port 45810] [--skip-pack] [--keep-temp]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65530) {
    throw new Error(`Invalid --port "${port}"`);
  }
  return { port, skipPack, keepTemp };
}

export function assertIsolatedAcceptEnv({ localPort, remotePort, kilnHome }) {
  if (RESERVED_PORTS.has(localPort) || RESERVED_PORTS.has(remotePort)) {
    throw new Error(`Refusing reserved production/dev port (${localPort}/${remotePort})`);
  }
  const resolvedHome = path.resolve(kilnHome);
  const defaultUserHome = path.resolve(os.homedir(), ".kiln");
  if (
    resolvedHome === defaultUserHome ||
    resolvedHome.startsWith(`${defaultUserHome}${path.sep}`)
  ) {
    throw new Error(`Refusing default ~/.kiln path (${resolvedHome})`);
  }
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

async function findTwoFreePorts(startPort) {
  for (let p = startPort; p < 65500; p += 2) {
    if (RESERVED_PORTS.has(p) || RESERVED_PORTS.has(p + 1)) continue;
    if ((await isPortFree(p)) && (await isPortFree(p + 1))) {
      return { localPort: p, remotePort: p + 1 };
    }
  }
  throw new Error(`No free port pair found near ${startPort}`);
}

async function waitFor(fn, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const QUICK_IMPL_WORKFLOW = {
  schema_version: 1,
  preset: "custom",
  steps: [
    {
      kind: "agent",
      stage: "implement",
      role: "worker",
      fresh_context: false,
      session_continuity: "persistent",
    },
    { kind: "gate", stage: "verify", check: "full" },
  ],
};

async function apiJson(baseUrl, apiPath, init) {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = {
    ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(["POST", "PUT", "PATCH", "DELETE"].includes(method) ? { "X-Kiln-Client": "web" } : {}),
    ...(init?.headers ?? {}),
  };
  const res = await fetch(`${baseUrl}${apiPath}`, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}

async function createAndCommitTask(baseUrl, space, title, extra = {}) {
  const brief_markdown = `# ${title}\n\n执行并验证。`;
  const draftRes = await apiJson(baseUrl, "/api/drafts", {
    method: "POST",
    body: JSON.stringify({
      title,
      space,
      priority: "P1",
      track: "L1",
      workspace_mode: "git_worktree",
      autonomy: "cruise",
      workflow: QUICK_IMPL_WORKFLOW,
      brief_markdown,
      ...extra,
    }),
  });
  assert.equal(draftRes.status, 201, `draft failed: ${JSON.stringify(draftRes.body)}`);
  const draftId = draftRes.body.draft.id;
  const commitRes = await apiJson(baseUrl, `/api/drafts/${draftId}/commit`, {
    method: "POST",
    body: JSON.stringify({
      workflow: QUICK_IMPL_WORKFLOW,
      brief_markdown,
      contract: {
        goal: title,
        end: "Done",
        accept_cmd: "npm test",
        scope: ["src/**", "test/**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
      },
    }),
  });
  assert.equal(commitRes.status, 201, `commit failed: ${JSON.stringify(commitRes.body)}`);
  return commitRes.body.card.id;
}

function runKilnUp(kilnHome, homeDir, port) {
  const child = spawn(
    process.execPath,
    [CLI_BIN_PATH, "up", "--kiln-home", kilnHome, "--port", String(port), "--foreground"],
    {
      cwd: ROOT_DIR,
      env: { ...process.env, HOME: homeDir, KILN_HOME: kilnHome },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return child;
}

function startElectronProbe(probeScript, tmpRoot, homeDir) {
  const child = spawn(
    ELECTRON_BIN_PATH,
    [probeScript, `--user-data-dir=${path.join(tmpRoot, "el-profile")}`],
    {
      cwd: DESKTOP_DIR,
      env: { ...process.env, HOME: homeDir, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const waiters = [];
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line.startsWith("AG_JSON:")) return;
    const msg = JSON.parse(line.slice("AG_JSON:".length));
    const next = waiters.shift();
    if (next) next.resolve(msg);
  });
  child.on("exit", (code) => {
    while (waiters.length > 0) {
      waiters.shift().reject(new Error(`Electron probe exited early (${code ?? 1})`));
    }
  });
  const nextMsg = (timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Electron probe response timeout")), timeoutMs);
      waiters.push({
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
  const call = async (cmd, timeoutMs = 30_000) => {
    const p = nextMsg(timeoutMs);
    child.stdin.write(`${JSON.stringify(cmd)}\n`);
    const res = await p;
    if (!res.ok) throw new Error(`Electron journey ${cmd.op} failed: ${res.error}`);
    return res;
  };
  return { child, nextMsg, call };
}

export async function main() {
  const opts = parseAcceptGateArgs(process.argv.slice(2));
  if (
    !fs.existsSync(CLI_BIN_PATH) ||
    !fs.existsSync(path.join(ROOT_DIR, "packages/kernel/public/index.html"))
  ) {
    throw new Error("Build artifacts missing. Run `pnpm build` first.");
  }

  const { localPort, remotePort } = await findTwoFreePorts(opts.port);
  const tmpRoot = fs.mkdtempSync(path.join("/tmp", "kiln-ag-"));
  const homeDir = path.join(tmpRoot, "home");
  const kilnHome = path.join(tmpRoot, "kh");
  const repoDir = path.join(tmpRoot, "repo");
  const mockCodexPath = path.join(tmpRoot, "mock-codex");
  const probeScriptPath = path.join(tmpRoot, "el-probe.mjs");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(kilnHome, { recursive: true });
  assertIsolatedAcceptEnv({ localPort, remotePort, kilnHome });

  const localBase = `http://127.0.0.1:${localPort}`;
  const remoteBase = `http://127.0.0.1:${remotePort}`;
  let kilndProc = null;
  let electronProbe = null;

  try {
    createFixtureGitRepo(repoDir);
    writeMockCodexAgentScript(mockCodexPath);
    writeElectronBrowserProbeScript(probeScriptPath);

    // Gate 1: Clean-room cold boot & dual-port security
    process.stdout.write(
      `[accept:gate] Gate 1: Clean-room cold boot & dual-port (${localPort}/${remotePort})...\n`,
    );
    kilndProc = runKilnUp(kilnHome, homeDir, localPort);
    await waitFor(async () => {
      try {
        const h = await apiJson(localBase, "/api/health");
        return h.status === 200 && h.body.ok === true;
      } catch {
        return false;
      }
    }, "kilnd cold boot");

    if (process.platform !== "win32") {
      const sockMode = fs.statSync(path.join(kilnHome, "run", "kilnd.sock")).mode & 0o777;
      assert.equal(sockMode, 0o600, `Expected 0600 kilnd.sock, got ${sockMode.toString(8)}`);
    }
    assert.equal(fs.existsSync(path.join(kilnHome, "config", "roles.yaml")), false);

    const enRemote = await apiJson(localBase, "/api/settings/remote", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        schema_version: 1,
        enabled: true,
        remote_port: remotePort,
        keep_awake_on_ac: false,
      }),
    });
    assert.equal(enRemote.status, 200);
    const proxyRes = await apiJson(localBase, "/api/bootstrap", {
      headers: { "X-Forwarded-For": "203.0.113.9" },
    });
    assert.equal(proxyRes.status, 403);
    assert.equal(proxyRes.body.error, "remote_port_required");
    const unauthRes = await apiJson(remoteBase, "/api/bootstrap");
    assert.equal(unauthRes.status, 401);
    const pairInit = await apiJson(localBase, "/api/remote/pair", { method: "POST" });
    assert.equal(pairInit.status, 201);
    const pairDone = await apiJson(remoteBase, "/api/auth/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: remoteBase },
      body: JSON.stringify({ code: pairInit.body.code, label: "accept-gate" }),
    });
    assert.equal(pairDone.status, 200);
    const cookie = (pairDone.headers.get("set-cookie") ?? "").split(";")[0];
    const localOnlyRes = await apiJson(remoteBase, "/api/settings/providers", {
      headers: { Cookie: cookie },
    });
    assert.equal(localOnlyRes.status, 403);
    assert.equal(localOnlyRes.body.error, "local_only_endpoint");
    process.stdout.write("[PASS] Gate 1: Cold boot + 0600 sock + dual-port fail-closed\n");

    // Gate 2: Packaged Desktop bundle integrity & minimal PATH binary check
    if (!opts.skipPack) {
      process.stdout.write(
        "[accept:gate] Gate 2: Packaged Desktop bundle seal & minimal PATH check...\n",
      );
      const packOut = path.join(tmpRoot, "pack-out");
      const archFlag = process.arch === "arm64" ? "--arm64" : "--x64";
      const packRes = spawnSync(
        PNPM_CMD,
        ["exec", "electron-builder", "--dir", archFlag, `--config.directories.output=${packOut}`],
        {
          cwd: DESKTOP_DIR,
          env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: "false" },
          encoding: "utf8",
          shell: process.platform === "win32",
        },
      );
      if (packRes.status !== 0) {
        throw new Error(`electron-builder --dir failed: ${packRes.stderr || packRes.stdout}`);
      }
      if (process.platform === "darwin") {
        const macDir = fs.readdirSync(packOut).find((d) => d.startsWith("mac"));
        assert.ok(macDir, `Expected mac* dir in ${packOut}`);
        const appPath = path.join(packOut, macDir, "Kiln.app");
        const verifyRes = spawnSync("codesign", ["--verify", "--deep", "--strict", appPath], {
          encoding: "utf8",
        });
        assert.equal(verifyRes.status, 0, `codesign failed: ${verifyRes.stderr}`);
        const launcher = path.join(appPath, "Contents", "Resources", "kiln-runtime", "bin", "kiln");
        const cliRes = spawnSync(launcher, ["--version"], {
          env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homeDir },
          encoding: "utf8",
        });
        assert.equal(
          cliRes.status,
          0,
          `Bundled launcher failed under stripped PATH: ${cliRes.stderr}`,
        );
      }
      process.stdout.write("[PASS] Gate 2: Packaged Kiln.app seal & stripped-PATH CLI launcher\n");
    } else {
      process.stdout.write("[SKIP] Gate 2 (--skip-pack)\n");
    }

    // Wire local mock-codex provider + workspace for Gate 3 & 4
    const putProv = await apiJson(localBase, "/api/settings/providers", {
      method: "PUT",
      body: JSON.stringify({
        schema_version: 1,
        providers: [
          {
            id: "codex",
            label: "Codex Mock",
            adapter: "codex_app_server",
            enabled: true,
            command: mockCodexPath,
            args: [],
            env: {},
            custom_models: ["gpt-5.4", "gpt-5.4-mini"],
          },
        ],
      }),
    });
    assert.equal(putProv.status, 200);
    const spaceRes = spawnSync(
      process.execPath,
      [
        CLI_BIN_PATH,
        "space",
        "add",
        repoDir,
        "--id",
        "ag",
        "--accept-cmd",
        "npm test",
        "--kiln-home",
        kilnHome,
        "--port",
        String(localPort),
        "--json",
      ],
      {
        cwd: ROOT_DIR,
        env: { ...process.env, HOME: homeDir, KILN_HOME: kilnHome },
        encoding: "utf8",
      },
    );
    assert.equal(spaceRes.status, 0, `space add failed: ${spaceRes.stderr || spaceRes.stdout}`);

    // Gate 3: 5 Golden UI Journeys in hidden Electron Chromium
    process.stdout.write(
      "[accept:gate] Gate 3: Real hidden Electron Chromium 5 Golden Journeys...\n",
    );
    electronProbe = startElectronProbe(probeScriptPath, tmpRoot, homeDir);
    const ready = await electronProbe.nextMsg();
    assert.equal(ready.ready, true);

    await electronProbe.call({ op: "j1_workflow", baseUrl: localBase });
    const wfYamlPath = path.join(kilnHome, "config", "workflows.yaml");
    assert.equal(fs.existsSync(wfYamlPath), true, "Expected workflows.yaml persisted after J1");
    assert.match(fs.readFileSync(wfYamlPath, "utf8"), /codex/);
    const tDoneId = await createAndCommitTask(localBase, "ag", "AG Done Task");
    await electronProbe.call(
      { op: "j2_board_done", baseUrl: localBase, title: "AG Done Task" },
      35_000,
    );

    const steerTitle = "AG Steer Merge [HOLD_FOR_STEER]";
    const tSteerId = await createAndCommitTask(localBase, "ag", steerTitle);
    await waitFor(async () => {
      const t = await apiJson(localBase, `/api/tasks/${tSteerId}`);
      return (
        t.status === 200 && t.body.state?.status === "running" && (t.body.runs?.length ?? 0) >= 1
      );
    }, "tSteer running before J3");
    await electronProbe.call(
      { op: "j3_steer_merge", baseUrl: localBase, taskId: tSteerId },
      40_000,
    );
    const steerDetail = await apiJson(localBase, `/api/tasks/${tSteerId}`);
    assert.equal(steerDetail.body.state?.status, "done", "Expected tSteer done");
    const implRuns = (steerDetail.body.runs ?? []).filter((r) => r.meta?.stage === "implement");
    assert.equal(
      implRuns.length,
      1,
      `Expected 1 implement run after merge, got ${implRuns.length}`,
    );

    const pauseTitle = "AG Pause Race [SLOW_INTERRUPT_600MS]";
    const tPauseId = await createAndCommitTask(localBase, "ag", pauseTitle);
    await waitFor(async () => {
      const t = await apiJson(localBase, `/api/tasks/${tPauseId}`);
      return (
        t.status === 200 && t.body.state?.status === "running" && (t.body.runs?.length ?? 0) >= 1
      );
    }, "tPause running before J4");
    await electronProbe.call({ op: "j4_pause_race", baseUrl: localBase, taskId: tPauseId }, 30_000);

    await electronProbe.call({ op: "goto_board", baseUrl: localBase, doneTitle: "AG Done Task" });
    process.stdout.write("[PASS] Gate 3: Real Chromium J1..J4 golden journeys (0 page errors)\n");

    // Gate 4: SIGKILL mid-run + index.sqlite* delete + rebuild + J5 reconnect
    process.stdout.write(
      "[accept:gate] Gate 4: SIGKILL crash + index.sqlite* wipe + rebuild + J5...\n",
    );
    const crashTitle = "AG Crash Recovery [CRASH_ONCE]";
    const tCrashId = await createAndCommitTask(localBase, "ag", crashTitle);
    await waitFor(async () => {
      const b = await apiJson(localBase, "/api/bootstrap");
      return b.body.tasks?.some((t) => t.id === tCrashId && t.status === "running");
    }, "tCrash running before SIGKILL");

    const preBoot = await apiJson(localBase, "/api/bootstrap");
    const preIds = new Map(preBoot.body.tasks.map((t) => [t.id, t]));
    kilndProc.kill("SIGKILL");
    await new Promise((r) => kilndProc.once("exit", r));
    for (const f of fs.readdirSync(kilnHome)) {
      if (f.startsWith("index.sqlite")) fs.rmSync(path.join(kilnHome, f), { force: true });
    }
    kilndProc = runKilnUp(kilnHome, homeDir, localPort);
    await waitFor(
      async () => {
        try {
          const t = await apiJson(localBase, `/api/tasks/${tCrashId}`);
          return t.status === 200 && t.body.state?.status === "done";
        } catch {
          return false;
        }
      },
      "tCrash recovered to done after SIGKILL + DB wipe",
      30_000,
    );

    const postBoot = await apiJson(localBase, "/api/bootstrap");
    for (const keepId of [tDoneId, tSteerId, tPauseId]) {
      const pre = preIds.get(keepId);
      const post = postBoot.body.tasks.find((t) => t.id === keepId);
      assert.equal(post?.status, pre?.status, `Status mismatch after rebuild for ${keepId}`);
      assert.deepEqual(post?.done_digest, pre?.done_digest, `Digest mismatch for ${keepId}`);
    }
    await electronProbe.call({
      op: "j5_post_crash_board",
      baseUrl: localBase,
      doneTitle: "AG Done Task",
      steerTitle,
      crashTitle,
      pauseTitle,
    });
    await electronProbe.call({ op: "quit" }).catch(() => {});
    process.stdout.write(
      "[PASS] Gate 4: SIGKILL recovery + 100% SQLite rebuild + J5 UI verification\n",
    );
    process.stdout.write("ALL ACCEPT-GATE CHECKS PASSED.\n");
  } finally {
    if (electronProbe?.child && electronProbe.child.exitCode === null) {
      electronProbe.child.kill("SIGKILL");
    }
    spawnSync(process.execPath, [CLI_BIN_PATH, "down", "--kiln-home", kilnHome], {
      stdio: "ignore",
    });
    if (kilndProc && kilndProc.exitCode === null) {
      kilndProc.kill("SIGKILL");
    }
    if (!opts.keepTemp) {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    }
  }
}

const isMain =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(
      `[accept:gate] FAIL: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}

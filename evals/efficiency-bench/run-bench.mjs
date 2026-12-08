#!/usr/bin/env node
import crypto from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import {
  cloneBaselineRepo,
  importWorkspaceDeps,
  preseedS2AcceptProbe,
  writeKilnShim,
  writePinnedConfigs,
} from "./lib/bench-config.mjs";

const execFileAsync = promisify(execFile);

const BENCH_DIR = import.meta.dirname;
const WORKTREE_ROOT = path.resolve(BENCH_DIR, "../..");
const ALL_TIERS = ["S1", "S2", "S3"];

const PROBE_BY_TIER = {
  S1: "probes/s1-verify.mjs",
  S2: "probes/s2-verify.mjs",
  S3: "probes/s3-verify.mjs",
};

function printHelp() {
  console.log(`Usage: node evals/efficiency-bench/run-bench.mjs [options]

Options:
  --tiers <csv>         Comma-separated tiers to run (default: S1,S2,S3)
  --scratch-dir <dir>   Scratch root (default: KILN_BENCH_SCRATCH_DIR or <tmpdir>/kiln-bench-runs)
  --label <run-label>   Run label subdirectory (default: bench-<timestamp>)
  --baseline <path>     Optional baseline summary.json for CompositeGain vs R0
  --prev-best <path>    Optional prior-best summary.json for NetGain vs best
  --timeout-sec <sec>   Per-tier execution timeout in seconds (default: 3600)
  --preflight-only      Verify SHA256SUMS, CLIs, and baseline probe failure without running kilnd
  -h, --help            Show help`);
}

function verifyChecksums(stageLabel) {
  try {
    execFileSync("shasum", ["-a", "256", "-c", "SHA256SUMS"], {
      cwd: BENCH_DIR,
      stdio: "pipe",
      encoding: "utf8",
    });
    console.log(`[OK] SHA256SUMS verified (${stageLabel})`);
  } catch (err) {
    const out =
      err && typeof err === "object"
        ? `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim()
        : String(err);
    throw new Error(`SHA256SUMS verification failed (${stageLabel}): ${out}`);
  }
}

function checkToolingAvailability() {
  const piOut = execFileSync("pi", ["--list-models", "group/work"], {
    encoding: "utf8",
    stdio: "pipe",
  });
  if (!piOut.includes("group/work")) {
    throw new Error(`Expected pi --list-models group/work to include group/work, got:\n${piOut}`);
  }
  const agyVer = execFileSync("agy", ["--version"], {
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
  console.log(`[OK] pi group/work available; agy ${agyVer}`);
}

function runProbeExpectFailure(relProbe, repoDir) {
  const probePath = path.join(BENCH_DIR, relProbe);
  try {
    execFileSync(process.execPath, [probePath, repoDir], {
      cwd: repoDir,
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch {
    console.log(`[OK] Baseline a6950f9 failed as expected on ${relProbe}`);
    return;
  }
  throw new Error(`Frozen probe ${relProbe} unexpectedly PASSED on baseline a6950f9!`);
}

async function allocateEphemeralPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

async function waitForKilndHealthy(baseUrl, child, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`kilnd exited prematurely with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for kilnd at ${baseUrl}/api/health`);
}

async function stopKilnd(child, cliBinPath, kilnHome) {
  if (!child || child.exitCode !== null) {
    return;
  }
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 4_000)),
  ]);
  if (child.exitCode === null) {
    try {
      await execFileAsync(process.execPath, [cliBinPath, "down", "--kiln-home", kilnHome], {
        timeout: 4_000,
      });
    } catch {
      // ignore
    }
  }
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
  }
}

async function pollTaskTreeUntilDone(baseUrl, parentTaskId, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1_000;
  let lastSnapshot = "";
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/bootstrap`);
    if (!res.ok) {
      throw new Error(`GET /api/bootstrap failed with HTTP ${res.status}`);
    }
    const boot = await res.json();
    const tasks = Array.isArray(boot.tasks) ? boot.tasks : [];
    const parent = tasks.find((t) => t.id === parentTaskId);
    if (!parent) {
      throw new Error(`Task "${parentTaskId}" missing from /api/bootstrap`);
    }
    const children = tasks.filter((t) => t.parent_id === parentTaskId);
    const tracked = [parent, ...children];

    const summary = tracked
      .map((t) => `${t.id}:${t.status}(${t.stage ?? "-"}#${t.round ?? 0})`)
      .join(" | ");
    if (summary !== lastSnapshot) {
      console.log(`  [poll] ${summary}`);
      lastSnapshot = summary;
    }

    for (const t of tracked) {
      if (t.status === "cancelled") {
        throw new Error(`Task "${t.id}" entered cancelled state`);
      }
      if (t.status === "waiting") {
        throw new Error(
          `Task "${t.id}" entered waiting state: ${t.waiting_reason ?? "unknown_reason"}`,
        );
      }
    }

    if (parent.status === "done" && children.every((c) => c.status === "done")) {
      return { parent, children };
    }

    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`Timed out after ${timeoutSec}s waiting for "${parentTaskId}" tree to finish`);
}

function computeGain(tiersResults, baselineMap) {
  if (!baselineMap) return null;
  let product = 1;
  let count = 0;
  for (const r of tiersResults) {
    const base = baselineMap[r.tier];
    if (!base || base.active_wall_ms <= 0 || base.raw_tokens <= 0) {
      return null;
    }
    const tRatio = r.metrics.active_wall_ms / base.active_wall_ms;
    const rRatio = r.metrics.raw_tokens / base.raw_tokens;
    product *= tRatio * rRatio;
    count += 1;
  }
  if (count === 0) return null;
  return (1 - product ** (1 / (2 * count))) * 100;
}

function loadBaselineMap(filePath) {
  if (!filePath) return null;
  const parsed = JSON.parse(fs.readFileSync(path.resolve(filePath), "utf8"));
  const map = {};
  for (const entry of parsed.tiers ?? []) {
    map[entry.tier] = entry.metrics;
  }
  return map;
}

async function runSingleTier(tier, scratchRunDir, timeoutSec, deps, cliBinPath) {
  const taskDef = JSON.parse(
    fs.readFileSync(path.join(BENCH_DIR, "tasks", `${tier}.json`), "utf8"),
  );
  const tierDir = path.join(scratchRunDir, tier);
  const repoDir = path.join(tierDir, "repo");
  const realKilnHome = path.join(tierDir, "kiln-home");
  const binDir = path.join(tierDir, "bin");
  if (fs.existsSync(tierDir)) {
    const oldS2Probe = path.join(
      realKilnHome,
      "tasks",
      "s2-rework",
      "accept_probes",
      "s2-repro-pitfall.mjs",
    );
    if (fs.existsSync(oldS2Probe)) {
      fs.chmodSync(oldS2Probe, 0o644);
    }
    fs.rmSync(tierDir, { recursive: true, force: true });
  }
  fs.mkdirSync(tierDir, { recursive: true });
  fs.mkdirSync(realKilnHome, { recursive: true });

  // macOS limits Unix domain socket paths (sun_path) to 104 bytes; mount a short /tmp symlink when needed.
  let socketAliasDir = null;
  let kilnHome = realKilnHome;
  if (path.join(realKilnHome, "run", "kilnd.sock").length >= 96) {
    const shortHash = crypto.createHash("sha256").update(tierDir).digest("hex").slice(0, 8);
    socketAliasDir = path.join("/tmp", `kb-${shortHash}`);
    fs.rmSync(socketAliasDir, { recursive: true, force: true });
    fs.symlinkSync(tierDir, socketAliasDir, "dir");
    kilnHome = path.join(socketAliasDir, "kiln-home");
  }

  console.log(`\n=== Preparing ${tier} (${taskDef.id}) ===`);
  cloneBaselineRepo(repoDir);
  writeKilnShim(binDir, cliBinPath);
  writePinnedConfigs(kilnHome, repoDir, deps);
  if (tier === "S2") {
    preseedS2AcceptProbe(BENCH_DIR, kilnHome, deps.yaml);
  }

  const port = await allocateEphemeralPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logDir = path.join(kilnHome, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const daemonLogPath = path.join(logDir, "bench-kilnd.log");
  const logFd = fs.openSync(daemonLogPath, "a");

  const daemonEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    KILN_HOME: kilnHome,
    KILN_PORT: String(port),
  };

  const child = spawn(
    process.execPath,
    [
      cliBinPath,
      "up",
      "--foreground",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--kiln-home",
      kilnHome,
    ],
    {
      cwd: WORKTREE_ROOT,
      env: daemonEnv,
      stdio: ["ignore", logFd, logFd],
    },
  );

  let terminalError = null;
  let treeState = null;

  try {
    await waitForKilndHealthy(baseUrl, child);
    console.log(`[OK] kilnd healthy at ${baseUrl} for ${tier}`);

    const doctorOut = execFileSync(
      process.execPath,
      [cliBinPath, "doctor", "--kiln-home", kilnHome, "--port", String(port), "--json"],
      { encoding: "utf8", env: daemonEnv, stdio: "pipe" },
    );
    const doctorJson = JSON.parse(doctorOut);
    if (!doctorJson.ok) {
      throw new Error(`kiln doctor failed for ${tier}: ${doctorOut}`);
    }
    console.log(`[OK] kiln doctor passed for ${tier}`);

    const expressRes = await fetch(`${baseUrl}/api/tasks/express`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: taskDef.id,
        title: taskDef.title,
        space: "ink-hud",
        preset: taskDef.preset,
        autonomy: taskDef.autonomy ?? "cruise",
        priority: taskDef.priority ?? "P1",
        scope: taskDef.scope,
        accept_cmd: taskDef.accept_cmd,
        prompt: taskDef.prompt,
      }),
    });
    if (!expressRes.ok) {
      const errText = await expressRes.text();
      throw new Error(`POST /api/tasks/express failed (${expressRes.status}): ${errText}`);
    }
    console.log(`[OK] Dispatched ${taskDef.id} (${taskDef.preset})`);

    treeState = await pollTaskTreeUntilDone(baseUrl, taskDef.id, timeoutSec);
  } catch (err) {
    terminalError = err instanceof Error ? err.message : String(err);
  } finally {
    await stopKilnd(child, cliBinPath, kilnHome);
    fs.closeSync(logFd);
  }

  let diagnoseReport = null;
  let diagnoseError = null;
  try {
    const diagOut = execFileSync(
      process.execPath,
      [cliBinPath, "diagnose", taskDef.id, "--kiln-home", realKilnHome, "--json"],
      { encoding: "utf8", stdio: "pipe" },
    );
    diagnoseReport = JSON.parse(diagOut);
  } catch (err) {
    diagnoseError = err instanceof Error ? err.message : String(err);
  } finally {
    if (socketAliasDir) {
      fs.rmSync(socketAliasDir, { recursive: true, force: true });
    }
  }

  const probeRel = PROBE_BY_TIER[tier];
  let probeExitCode = 1;
  let probeOutput = "";
  try {
    probeOutput = execFileSync(process.execPath, [path.join(BENCH_DIR, probeRel), repoDir], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: "pipe",
    });
    probeExitCode = 0;
  } catch (err) {
    probeExitCode =
      err && typeof err === "object" && typeof err.status === "number" ? err.status : 1;
    probeOutput =
      err && typeof err === "object"
        ? `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim()
        : String(err);
  }

  const treeSummary = diagnoseReport?.tree_summary ?? diagnoseReport?.summary ?? null;
  const metrics = {
    active_wall_ms: treeSummary?.wall_ms ?? 0,
    llm_wait_ms: treeSummary?.llm_wait_ms ?? 0,
    tool_exec_ms: treeSummary?.tool_exec_ms ?? 0,
    raw_tokens: treeSummary?.raw_tokens ?? 0,
    effective_tokens: treeSummary?.effective_tokens ?? 0,
    cost_usd: treeSummary?.cost_usd ?? 0,
    turns: treeSummary?.turns ?? 0,
    total_tool_calls: treeSummary?.total_tool_calls ?? 0,
    bash_ratio: treeSummary?.bash_ratio ?? 0,
    compaction_count: treeSummary?.compaction_count ?? 0,
    hot_rework_hit_rate: treeSummary?.hot_rework_hit_rate ?? null,
    rework_wasted_tokens: treeSummary?.rework_wasted_tokens ?? 0,
    root_cause_tag_counts: treeSummary?.root_cause_tag_counts ?? {},
    children_count: Array.isArray(diagnoseReport?.children) ? diagnoseReport.children.length : 0,
  };

  const passed = terminalError === null && probeExitCode === 0;
  return {
    tier,
    taskId: taskDef.id,
    preset: taskDef.preset,
    passed,
    terminalError,
    diagnoseError,
    probe: probeRel,
    probeExitCode,
    probeOutput,
    childrenIds: treeState ? treeState.children.map((c) => c.id) : [],
    metrics,
    diagnoseReport,
    kilnHome: realKilnHome,
    repoDir,
    daemonLogPath,
  };
}

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: {
      tiers: { type: "string", default: "S1,S2,S3" },
      "scratch-dir": {
        type: "string",
        default: process.env.KILN_BENCH_SCRATCH_DIR ?? path.join(os.tmpdir(), "kiln-bench-runs"),
      },
      label: { type: "string", default: `bench-${Date.now()}` },
      baseline: { type: "string" },
      "prev-best": { type: "string" },
      "timeout-sec": { type: "string", default: "3600" },
      "preflight-only": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  if (parsed.values.help) {
    printHelp();
    return;
  }

  const tiers = parsed.values.tiers
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  for (const t of tiers) {
    if (!ALL_TIERS.includes(t)) {
      throw new Error(`Unknown tier "${t}". Expected subset of ${ALL_TIERS.join(", ")}`);
    }
  }
  const timeoutSec = Number(parsed.values["timeout-sec"]);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
    throw new Error(`Invalid --timeout-sec: ${parsed.values["timeout-sec"]}`);
  }

  const scratchRoot = path.resolve(parsed.values["scratch-dir"]);
  const runLabel = parsed.values.label.trim();
  if (!runLabel || runLabel.includes("/") || runLabel.includes("..")) {
    throw new Error(`Invalid --label "${runLabel}"`);
  }
  const scratchRunDir = path.join(scratchRoot, runLabel);
  fs.mkdirSync(scratchRunDir, { recursive: true });

  verifyChecksums("pre-run");
  checkToolingAvailability();

  if (parsed.values["preflight-only"]) {
    const baselineRepo = path.join(scratchRunDir, "baseline-repo");
    cloneBaselineRepo(baselineRepo);
    runProbeExpectFailure("probes/s1-verify.mjs", baselineRepo);
    runProbeExpectFailure("probes/s2-repro-pitfall.mjs", baselineRepo);
    runProbeExpectFailure("probes/s2-verify.mjs", baselineRepo);
    runProbeExpectFailure("probes/s3-verify.mjs", baselineRepo);
    verifyChecksums("post-preflight");
    console.log(
      `\n[PREFLIGHT PASS] All baseline checks and probe failures verified in ${scratchRunDir}`,
    );
    return;
  }

  const cliBinPath = path.join(WORKTREE_ROOT, "packages/cli/dist/bin.js");
  if (!fs.existsSync(cliBinPath)) {
    throw new Error(`Built Kiln CLI missing at ${cliBinPath}. Run pnpm build first.`);
  }

  const deps = await importWorkspaceDeps(WORKTREE_ROOT);
  const baselineMap = loadBaselineMap(parsed.values.baseline);
  const prevBestMap = loadBaselineMap(parsed.values["prev-best"]);

  const tierResults = [];
  for (const tier of tiers) {
    const res = await runSingleTier(tier, scratchRunDir, timeoutSec, deps, cliBinPath);
    tierResults.push(res);
  }

  verifyChecksums("post-run");

  const passCount = tierResults.filter((r) => r.passed).length;
  const passRate = tierResults.length > 0 ? passCount / tierResults.length : 0;
  const totals = tierResults.reduce(
    (acc, r) => ({
      active_wall_ms: acc.active_wall_ms + r.metrics.active_wall_ms,
      raw_tokens: acc.raw_tokens + r.metrics.raw_tokens,
      effective_tokens: acc.effective_tokens + r.metrics.effective_tokens,
      cost_usd: acc.cost_usd + r.metrics.cost_usd,
      turns: acc.turns + r.metrics.turns,
      compaction_count: acc.compaction_count + r.metrics.compaction_count,
      rework_wasted_tokens: acc.rework_wasted_tokens + r.metrics.rework_wasted_tokens,
    }),
    {
      active_wall_ms: 0,
      raw_tokens: 0,
      effective_tokens: 0,
      cost_usd: 0,
      turns: 0,
      compaction_count: 0,
      rework_wasted_tokens: 0,
    },
  );

  const netGainVsR0Pct = computeGain(tierResults, baselineMap);
  const netGainVsPrevBestPct = computeGain(tierResults, prevBestMap);

  const summary = {
    label: runLabel,
    timestamp: new Date().toISOString(),
    tiers_requested: tiers,
    pass_rate: passRate,
    totals,
    net_gain_vs_r0_pct: netGainVsR0Pct,
    net_gain_vs_prev_best_pct: netGainVsPrevBestPct,
    tiers: tierResults,
  };

  const summaryPath = path.join(scratchRunDir, "summary.json");
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

  console.log(`\n=== Benchmark Summary (${runLabel}) ===`);
  console.log(`Pass rate: ${passCount}/${tierResults.length} (${(passRate * 100).toFixed(1)}%)`);
  for (const r of tierResults) {
    console.log(
      `- ${r.tier} (${r.taskId}): passed=${r.passed} wall=${(r.metrics.active_wall_ms / 1000).toFixed(1)}s raw=${r.metrics.raw_tokens} turns=${r.metrics.turns} compactions=${r.metrics.compaction_count} cost=$${r.metrics.cost_usd.toFixed(4)}`,
    );
  }
  console.log(`Summary written to: ${summaryPath}`);
  if (passRate < 1.0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  process.exitCode = 1;
});

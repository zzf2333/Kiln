import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunMetaSchema, TaskCardSchema, isGateReportPassed, type TaskCard } from "@kiln/protocol";
import { buildRunOverviewSummary } from "../../server/tui-launcher.js";
import { evaluateWorkerStageOutcome } from "../../state/escalation.js";
import { computeDoneCardDigest } from "../../store/done-digest.js";
import { KilnStore, writeFileAtomic, writeYamlAtomic } from "../../store/index.js";
import { archiveVerifierProbes, runFrozenAcceptProbes, runVerificationGate } from "../index.js";

function makeTempDir(prefix = "kiln-fp-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGitRepo(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "README.md"), "# Probe Demo\n", "utf8");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
}

function makeTaskCard(id: string): TaskCard {
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: "Frozen Probe Gate Test",
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: "Verify frozen accept probes",
      end: "app.mjs passes frozen probes",
      accept_cmd: "node -e 'process.exit(0)'",
      accept_files_hash: `sha256:${"0".repeat(64)}`,
      scope: ["app.mjs"],
      require_review: false,
      deliver: { mode: "merge_main", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_tokens: 200_000,
    },
    created_at: "2026-12-05T10:00:00Z",
    updated_at: "2026-12-05T10:00:00Z",
  });
}

describe("accept-probes integrity and gate runner integration", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("enforces fail-closed integrity on traversal, extensions, tamper, corrupt manifest, and contract bumps", async () => {
    const root = makeTempDir("kiln-fp-sec-");
    tempDirs.push(root);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: root,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    const card = makeTaskCard("t-sec-1");
    store.createTask(card, "# Brief\n");

    const runDir = "001-accept-run-1";
    const evDir = store.paths.runEvidenceDir(card.id, runDir);
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(evDir, "bad.py"), "print('nope')\n", "utf8");
    const badRes = archiveVerifierProbes({
      store,
      taskId: card.id,
      runDirName: runDir,
      runId: "run-1",
      contractVersion: 1,
      runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
      probeFiles: ["../escape.mjs", "evidence/bad.py", "evidence/missing.mjs"],
    });
    expect(badRes.archived).toEqual([]);
    expect(badRes.rejected.map((r) => r.reason)).toEqual([
      "probe_path_escape",
      "unsupported_probe_extension",
      "probe_file_missing",
    ]);
    expect(fs.existsSync(store.paths.acceptProbesDir(card.id))).toBe(false);

    fs.writeFileSync(
      path.join(evDir, "check.mjs"),
      'if (process.env.KILN_TASK_ID !== "t-sec-1") process.exit(2);\n',
      "utf8",
    );
    const goodRes = archiveVerifierProbes({
      store,
      taskId: card.id,
      runDirName: runDir,
      runId: "run-1",
      contractVersion: 1,
      runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
      probeFiles: ["evidence/check.mjs"],
    });
    expect(goodRes.archived).toHaveLength(1);
    expect(goodRes.rejected).toEqual([]);

    const repoDir = path.join(root, "ws");
    fs.mkdirSync(repoDir, { recursive: true });
    const passRun = await runFrozenAcceptProbes({
      store,
      taskId: card.id,
      contractVersion: 1,
      cwd: repoDir,
    });
    expect(passRun).toMatchObject({ hasProbes: true, probesOk: true });

    const bumpedRun = await runFrozenAcceptProbes({
      store,
      taskId: card.id,
      contractVersion: 2,
      cwd: repoDir,
    });
    expect(bumpedRun).toEqual({ hasProbes: false, probesOk: true, results: [] });

    const archivedPath = path.join(store.paths.acceptProbesDir(card.id), goodRes.archived[0]!);
    fs.writeFileSync(archivedPath, 'console.log("pwned");\n', "utf8");
    const tamperRun = await runFrozenAcceptProbes({
      store,
      taskId: card.id,
      contractVersion: 1,
      cwd: repoDir,
    });
    expect(tamperRun.hasProbes).toBe(true);
    expect(tamperRun.probesOk).toBe(false);
    expect(tamperRun.results[0]?.output).toContain("sha256 mismatch");

    fs.writeFileSync(store.paths.acceptProbeManifestYaml(card.id), "schema_version: 999\n", "utf8");
    const corruptRun = await runFrozenAcceptProbes({
      store,
      taskId: card.id,
      contractVersion: 1,
      cwd: repoDir,
    });
    expect(corruptRun.hasProbes).toBe(true);
    expect(corruptRun.probesOk).toBe(false);
    expect(corruptRun.results[0]?.output).toContain("invalid manifest");

    const corruptArchive = archiveVerifierProbes({
      store,
      taskId: card.id,
      runDirName: runDir,
      runId: "run-1",
      contractVersion: 1,
      runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
      probeFiles: ["evidence/check.mjs"],
    });
    expect(corruptArchive.rejected[0]?.reason).toBe("manifest_corrupted");
  });

  it("blocks GATE.yaml and maps evaluateWorkerStageOutcome to gate_frozen_probes_failed", async () => {
    const root = makeTempDir("kiln-fp-gate-");
    tempDirs.push(root);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: root,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    const card = makeTaskCard("t-gate-probe");
    store.createTask(card, "# Brief\n");

    const runDir = "001-accept-r1";
    const evDir = store.paths.runEvidenceDir(card.id, runDir);
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(evDir, "fail.mjs"), 'console.error("boom"); process.exit(3);\n');
    archiveVerifierProbes({
      store,
      taskId: card.id,
      runDirName: runDir,
      runId: "run-acc-1",
      contractVersion: 1,
      runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
      probeFiles: ["evidence/fail.mjs"],
    });

    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);
    fs.writeFileSync(path.join(repoPath, "app.mjs"), "console.log('hi');\n", "utf8");
    execFileSync("git", ["add", "app.mjs"], { cwd: repoPath });
    execFileSync("git", ["commit", "-m", "add app"], { cwd: repoPath });

    const implDir = "002-implement-r2";
    fs.mkdirSync(store.paths.runDir(card.id, implDir), { recursive: true });
    const runMeta = RunMetaSchema.parse({
      schema_version: 1,
      run_id: "run-impl-2",
      task_id: card.id,
      stage: "implement",
      round: 2,
      role: "worker",
      contract_version: 1,
      backend_id: "mock",
      agent: "codex",
      model: "gpt-5.4",
      session_ref: { backendId: "mock", sessionId: "s-1" },
      started_at: new Date().toISOString(),
    });
    const receiptRaw = `---\nrun_id: "run-impl-2"\ncontract_version: 1\noutcome: completed\ninput_ref: HEAD~1\noutput_ref: HEAD\nchanged_paths:\n  - app.mjs\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nok\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`;
    writeYamlAtomic(store.paths.runYaml(card.id, implDir), runMeta, RunMetaSchema);
    writeFileAtomic(store.paths.receiptMd(card.id, implDir), receiptRaw);
    const gateRes = await runVerificationGate(store, {
      taskId: card.id,
      runDirName: implDir,
      worktreePath: repoPath,
      inputRef: "HEAD~1",
      now: new Date().toISOString(),
    });
    expect(gateRes.passed).toBe(false);
    expect(gateRes.report.accept_exit_code).toBe(0);
    expect(gateRes.report.probes_ok).toBe(false);

    const outcome = evaluateWorkerStageOutcome(
      card,
      {
        run_id: "run-impl-2",
        contract_version: 1,
        outcome: "completed",
        input_ref: "HEAD~1",
        output_ref: "HEAD",
        changed_paths: ["app.mjs"],
        accept_result: "pass",
        is_bugfix: false,
        complexity_escalate: false,
      },
      gateRes.report,
      { stageRetries: 0, reviewRounds: 0, advisorCalls: 0, totalTokens: 0 },
    );
    expect(outcome.action).toBe("retry_stage");
    if (outcome.action === "retry_stage") {
      expect(outcome.reason).toContain("gate_frozen_probes_failed");
    }

    expect(isGateReportPassed(gateRes.report)).toBe(false);
    const overview = buildRunOverviewSummary({
      card,
      meta: runMeta,
      receipt: receiptRaw,
      gate: gateRes.report,
      events: [],
      usageTurns: [],
      pricing: null,
      dirName: implDir,
      activeRunId: null,
      taskStatus: "running",
    });
    expect(overview.ioSummary.gatePassed).toBe(false);
    expect(overview.ioSummary.outputVerdict).toBe("退回");
    expect(overview.ioSummary.outputSummary).toContain("冻结探针未通过");
    expect(overview.antiDriftSummary.gate_proof.accept_ok).toBe(false);
    expect(overview.antiDriftSummary.alignment_points.join("\n")).toContain("probes=未通过");

    const digest = computeDoneCardDigest(store, card.id, { inputTokens: 0, cachedInputTokens: 0 });
    expect(digest?.gate_passed).toBe(false);
  });
});

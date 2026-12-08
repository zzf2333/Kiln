import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskDiagnoseReportSchema } from "@kiln/protocol";
import { KilnPaths, KilnStore, openSqliteDatabase } from "../../store/index.js";
import { diagnoseTask } from "../task-diagnose.js";

const tempDirs: string[] = [];

function makeTempKilnHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-diagnose-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeNdjson(filePath: string, records: readonly unknown[]): void {
  writeText(
    filePath,
    records.map((r) => JSON.stringify(r)).join("\n") + (records.length > 0 ? "\n" : ""),
  );
}

function makeCardYaml(id: string, opts?: { parent?: string | null; space?: string }): string {
  return [
    "schema_version: 1",
    `id: ${id}`,
    `title: Task ${id}`,
    `space: ${opts?.space ?? "local"}`,
    "priority: P2",
    "track: L2",
    "workspace_mode: git_worktree",
    `parent: ${opts?.parent ?? "null"}`,
    "depends_on: []",
    "contract_version: 1",
    "contract:",
    "  goal: Verify diagnose metrics",
    "  end: All metrics accurate",
    "  accept_cmd: pnpm test",
    "  accept_files_hash: sha256:abc",
    "  scope: [src/**]",
    "  deliver: { mode: manual }",
    "limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 3, max_tokens: 1000000 }",
    "created_at: 2026-12-08T00:00:00.000Z",
    "updated_at: 2026-12-08T00:10:00.000Z",
    "",
  ].join("\n");
}

function makeRunYaml(opts: {
  runId: string;
  taskId: string;
  stage: string;
  round: number;
  role: string;
  agent: string;
  model: string;
  startedAt: string;
  sessionPath?: string;
  sessionReused?: boolean;
  inputRef?: string;
}): string {
  return [
    "schema_version: 1",
    `run_id: ${opts.runId}`,
    `task_id: ${opts.taskId}`,
    `stage: ${opts.stage}`,
    `round: ${opts.round}`,
    `role: ${opts.role}`,
    "contract_version: 1",
    "backend_id: composite",
    `agent: ${opts.agent}`,
    `model: ${opts.model}`,
    "session_ref:",
    "  backendId: composite",
    `  sessionId: ${opts.agent}:1`,
    ...(opts.sessionPath ? ["  meta:", `    providerSessionPath: ${opts.sessionPath}`] : []),
    ...(opts.sessionReused ? ["session_reused: true", "session_resume_mode: warm_memory"] : []),
    ...(opts.inputRef ? [`input_ref: ${opts.inputRef}`] : []),
    `started_at: ${opts.startedAt}`,
    "",
  ].join("\n");
}

function makeWorkerReceipt(runId: string, inputRef = "a", outputRef = "b"): string {
  return [
    "---",
    `run_id: ${runId}`,
    "contract_version: 1",
    "outcome: completed",
    `input_ref: ${inputRef}`,
    `output_ref: ${outputRef}`,
    "changed_paths: [a.ts]",
    "accept_result: pass",
    "---",
    "## 改动说明\nok\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n",
  ].join("\n");
}

describe("diagnoseTask", () => {
  it("opens index.sqlite read-only without WAL/SHM writes and tolerates truncated NDJSON + corrupt sqlite", () => {
    const kilnHome = makeTempKilnHome();
    const store = new KilnStore({ kilnHome });
    store.close();
    const paths = new KilnPaths(kilnHome);
    for (const suffix of ["-wal", "-shm"])
      fs.rmSync(`${paths.indexSqlite}${suffix}`, { force: true });

    writeText(paths.cardYaml("t-ro"), makeCardYaml("t-ro"));
    writeNdjson(paths.stateEventsNdjson("t-ro"), [
      { type: "queued", at: "2026-12-08T00:00:00.000Z" },
      { type: "done", at: "2026-12-08T00:05:00.000Z" },
    ]);
    writeText(
      paths.runYaml("t-ro", "001-implement"),
      makeRunYaml({
        runId: "run-ro-1",
        taskId: "t-ro",
        stage: "implement",
        round: 1,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:01:00.000Z",
      }),
    );
    writeText(
      paths.runEventsNdjson("t-ro", "001-implement"),
      [
        JSON.stringify({
          kind: "usage",
          at: "2026-12-08T00:01:10.000Z",
          turnId: "t1",
          agent: "pi",
          model: "gpt-5",
          inputTokens: 1000,
          cachedInputTokens: 200,
          outputTokens: 100,
        }),
        JSON.stringify({ kind: "exit", at: "2026-12-08T00:01:20.000Z", reason: "completed" }),
        '{"kind":"thinking","at":"2026-12-08T00:01',
      ].join("\n"),
    );

    const beforeStat = fs.statSync(paths.indexSqlite);
    const report = diagnoseTask({ kilnHome, taskId: "t-ro" });
    const afterStat = fs.statSync(paths.indexSqlite);

    expect(TaskDiagnoseReportSchema.parse(report).task_id).toBe("t-ro");
    expect(fs.existsSync(`${paths.indexSqlite}-wal`)).toBe(false);
    expect(fs.existsSync(`${paths.indexSqlite}-shm`)).toBe(false);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(report.warnings.some((w) => w.includes("SQLite"))).toBe(false);
    expect(report.warnings.some((w) => w.includes("truncated trailing"))).toBe(true);

    // Pre-existing uncheckpointed -wal/-shm pair must remain untouched
    const walDb = openSqliteDatabase(paths.indexSqlite);
    walDb.pragmaExec("journal_mode = WAL");
    walDb.pragmaExec("wal_autocheckpoint = 0");
    walDb.exec(
      "INSERT OR REPLACE INTO usage_turns (run_id, turn_id, task_id, agent, model, input_tokens, cached_input_tokens, output_tokens, recorded_at) VALUES ('run-wal', 'tw1', 't-ro', 'pi', 'gpt-5', 500, 0, 50, '2026-12-08T00:02:00.000Z')",
    );
    const walBefore = fs.statSync(`${paths.indexSqlite}-wal`);
    const shmBefore = fs.statSync(`${paths.indexSqlite}-shm`);
    expect(walBefore.size).toBeGreaterThan(0);
    const walReport = diagnoseTask({ kilnHome, taskId: "t-ro" });
    const walAfter = fs.statSync(`${paths.indexSqlite}-wal`);
    const shmAfter = fs.statSync(`${paths.indexSqlite}-shm`);
    expect(walReport.summary.raw_tokens).toBe(1100);
    expect(walReport.warnings.some((w) => w.includes("SQLite"))).toBe(false);
    expect(walAfter.mtimeMs).toBe(walBefore.mtimeMs);
    expect(walAfter.size).toBe(walBefore.size);
    expect(shmAfter.mtimeMs).toBe(shmBefore.mtimeMs);
    expect(shmAfter.size).toBe(shmBefore.size);
    walDb.close();

    fs.writeFileSync(paths.indexSqlite, "not-a-sqlite-db", "utf8");
    const fallbackReport = diagnoseTask({ kilnHome, taskId: "t-ro" });
    expect(fallbackReport.summary.raw_tokens).toBe(1100);
    expect(fallbackReport.warnings.some((w) => w.includes("SQLite"))).toBe(true);

    const tempDb = path.join(kilnHome, "ro-check.sqlite");
    const rw = openSqliteDatabase(tempDb);
    rw.exec("CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);");
    rw.close();
    const ro = openSqliteDatabase(tempDb, { readOnly: true });
    expect(() => ro.exec("INSERT INTO items VALUES (2)")).toThrow();
    expect(ro.prepare("SELECT id FROM items").all()).toEqual([{ id: 1 }]);
    ro.close();
  });

  it("computes interval union wall split, turn dedup, bash cat dumps, and layered compactions", () => {
    const kilnHome = makeTempKilnHome();
    const paths = new KilnPaths(kilnHome);
    writeText(paths.cardYaml("t-metrics"), makeCardYaml("t-metrics"));
    writeNdjson(paths.stateEventsNdjson("t-metrics"), [
      { type: "queued", at: "2026-12-08T00:00:00.000Z" },
      { type: "done", at: "2026-12-08T00:05:00.000Z" },
    ]);

    const sharedSessionPath = path.join(
      paths.agentHome("pi"),
      "sessions",
      "2026-12-08T00-01-00-000Z_sess-shared.jsonl",
    );
    writeNdjson(sharedSessionPath, [
      { type: "compaction", timestamp: "2026-12-08T00:01:05.000Z", tokensBefore: 140000 },
      { type: "compaction", timestamp: "2026-12-08T00:01:08.000Z", tokensBefore: 145000 },
      { type: "compaction", timestamp: "2026-12-08T00:02:05.000Z", tokensBefore: 142000 },
    ]);

    writeText(
      paths.runYaml("t-metrics", "001-implement"),
      makeRunYaml({
        runId: "run-1",
        taskId: "t-metrics",
        stage: "implement",
        round: 1,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:01:00.000Z",
        sessionPath: sharedSessionPath,
      }),
    );
    writeNdjson(paths.runEventsNdjson("t-metrics", "001-implement"), [
      {
        kind: "tool",
        at: "2026-12-08T00:01:01.000Z",
        name: "bash",
        target: "cat src/a.ts",
        phase: "start",
      },
      {
        kind: "tool",
        at: "2026-12-08T00:01:02.000Z",
        name: "bash",
        target: "cat > tmp.ts <<'EOF'\nhi\nEOF",
        phase: "start",
      },
      {
        kind: "tool",
        at: "2026-12-08T00:01:04.000Z",
        name: "bash",
        target: "cat src/a.ts",
        phase: "end",
      },
      {
        kind: "tool",
        at: "2026-12-08T00:01:06.000Z",
        name: "bash",
        target: "cat > tmp.ts <<'EOF'\nhi\nEOF",
        phase: "end",
      },
      {
        kind: "compaction",
        at: "2026-12-08T00:01:07.000Z",
        tokensBefore: 120000,
        source: "provider",
      },
      { kind: "file_write", at: "2026-12-08T00:01:08.000Z", path: "src/a.ts" },
      {
        kind: "usage",
        at: "2026-12-08T00:01:08.000Z",
        turnId: "turn-1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 50,
      },
      {
        kind: "usage",
        at: "2026-12-08T00:01:09.000Z",
        turnId: "turn-1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 2000,
        cachedInputTokens: 500,
        outputTokens: 150,
      },
      {
        kind: "context_window",
        at: "2026-12-08T00:01:09.000Z",
        usedTokens: 90000,
        contextWindowTokens: 200000,
        percent: 45,
      },
      { kind: "exit", at: "2026-12-08T00:01:10.000Z", reason: "completed" },
    ]);

    writeText(
      paths.runYaml("t-metrics", "002-implement"),
      makeRunYaml({
        runId: "run-2",
        taskId: "t-metrics",
        stage: "implement",
        round: 2,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:02:00.000Z",
        sessionPath: sharedSessionPath,
        sessionReused: true,
      }),
    );
    writeText(paths.handoffMd("t-metrics", "002-implement"), "# HANDOFF (热返工)\n");
    writeNdjson(paths.runEventsNdjson("t-metrics", "002-implement"), [
      { kind: "file_write", at: "2026-12-08T00:02:03.000Z", path: "src/a.ts" },
      { kind: "file_write", at: "2026-12-08T00:02:04.000Z", path: "src/b.ts" },
      {
        kind: "usage",
        at: "2026-12-08T00:02:08.000Z",
        turnId: "turn-2",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 4000,
        cachedInputTokens: 3000,
        outputTokens: 200,
      },
      { kind: "exit", at: "2026-12-08T00:02:10.000Z", reason: "completed" },
    ]);

    writeText(
      paths.runYaml("t-metrics", "003-advise"),
      makeRunYaml({
        runId: "run-3",
        taskId: "t-metrics",
        stage: "advise",
        round: 1,
        role: "advisor",
        agent: "agy",
        model: "gemini-4-carbon",
        startedAt: "2026-12-08T00:03:00.000Z",
      }),
    );
    writeNdjson(paths.runEventsNdjson("t-metrics", "003-advise"), [
      {
        kind: "usage",
        at: "2026-12-08T00:03:05.000Z",
        turnId: "a1",
        agent: "agy",
        model: "gemini-4-carbon",
        inputTokens: 100_000,
        cachedInputTokens: 50_000,
        outputTokens: 500,
      },
      {
        kind: "usage",
        at: "2026-12-08T00:03:09.000Z",
        turnId: "a2",
        agent: "agy",
        model: "gemini-4-carbon",
        inputTokens: 40_000,
        cachedInputTokens: 10_000,
        outputTokens: 500,
      },
      { kind: "exit", at: "2026-12-08T00:03:10.000Z", reason: "completed" },
    ]);

    writeNdjson(paths.chatUsageNdjson, [
      {
        run_id: "chat-resolver-1",
        task_id: "t-metrics",
        stage: null,
        roster_role: "resolver",
        session_reused: false,
        event: {
          kind: "usage",
          at: "2026-12-08T00:04:00.000Z",
          turnId: "c1",
          agent: "agy",
          model: "gemini-4-carbon",
          inputTokens: 5000,
          cachedInputTokens: 1000,
          outputTokens: 300,
        },
      },
    ]);

    const report = diagnoseTask({ kilnHome, taskId: "t-metrics" });
    const [r1, r2, r3] = report.runs;

    expect(r1!.wall_ms).toBe(10_000);
    expect(r1!.tool_exec_ms).toBe(5_000);
    expect(r1!.llm_wait_ms).toBe(5_000);
    expect(r1!.turns).toBe(1);
    expect(r1!.raw_tokens).toBe(2150);
    expect(r1!.effective_tokens).toBe(1650);
    expect(r1!.bash_calls).toBe(2);
    expect(r1!.bash_cat_dump_calls).toBe(1);
    expect(r1!.compaction_count).toBe(1);
    expect(r1!.compaction_source).toBe("run_events");
    expect(r1!.peak_context_tokens).toBe(90_000);
    expect(r1!.peak_context_percent).toBe(45);

    expect(r2!.compaction_count).toBe(1);
    expect(r2!.compaction_source).toBe("provider_session");
    expect(r2!.handoff_warm_mode).toBe("warm_rework");

    expect(r3!.compaction_count).toBe(1);
    expect(r3!.compaction_source).toBe("usage_drop_heuristic");

    expect(report.summary.hot_rework_hit_rate).toBe(1);
    expect(report.summary.net_code_survival_rate.method).toBe("file_write_proxy");
    expect(report.summary.net_code_survival_rate.numerator).toBe(2);
    expect(report.summary.net_code_survival_rate.denominator).toBe(3);
    expect(report.summary.net_code_survival_rate.rate).toBeCloseTo(2 / 3, 5);
    expect(report.summary.chat_overhead_usage.raw_tokens).toBe(5300);
    expect(report.summary.total_usage.raw_tokens).toBe(report.summary.runs_usage.raw_tokens + 5300);
  });

  it("detects root-cause tags, wasted tokens, git_diff survival, and parent-child tree aggregation", () => {
    const kilnHome = makeTempKilnHome();
    const paths = new KilnPaths(kilnHome);

    const repoDir = path.join(kilnHome, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repoDir });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    fs.writeFileSync(
      path.join(repoDir, "a.ts"),
      "export const a = 2;\nexport const b = 3;\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "step1"], { cwd: repoDir });
    const step1Sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    fs.writeFileSync(
      path.join(repoDir, "a.ts"),
      "export const a = 1;\nexport const c = 4;\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "final"], { cwd: repoDir });
    const finalSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    writeText(
      paths.spaceFile("my-space"),
      `schema_version: 1\nid: my-space\nname: My Space\nrepo_path: ${repoDir}\ndefault_branch: main\n`,
    );
    writeText(paths.cardYaml("t-parent"), makeCardYaml("t-parent", { space: "my-space" }));
    writeNdjson(paths.stateEventsNdjson("t-parent"), [
      { type: "queued", at: "2026-12-08T00:00:00.000Z" },
      { type: "done", at: "2026-12-08T00:10:00.000Z", deliver_ref: finalSha },
    ]);
    writeText(
      paths.acceptProbeManifestYaml("t-parent"),
      [
        "schema_version: 1",
        "contract_version: 1",
        "entries:",
        "  - id: p1",
        "    filename: p1.mjs",
        "    sha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "    runner: node",
        "    source_run_id: run-accept-0",
        "    created_at: 2026-12-08T00:00:00.000Z",
        "",
      ].join("\n"),
    );

    writeText(
      paths.runYaml("t-parent", "001-implement"),
      makeRunYaml({
        runId: "run-p-1",
        taskId: "t-parent",
        stage: "implement",
        round: 1,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:01:00.000Z",
        inputRef: baseSha,
      }),
    );
    writeText(
      paths.gateYaml("t-parent", "001-implement"),
      [
        "schema_version: 1",
        "run_id: run-p-1",
        "contract_version: 1",
        "schema_ok: true",
        "scope_ok: true",
        "artifacts_ok: true",
        "out_of_scope_paths: []",
        "frozen_files_changed: []",
        "accept_exit_code: 0",
        "accept_duration_ms: 100",
        "probes_ok: false",
        "probe_results: [{ name: p1, exit_code: 1, duration_ms: 50, timed_out: false, output: fail }]",
        "escalated_to_l2: false",
        "checked_at: 2026-12-08T00:02:00.000Z",
        "",
      ].join("\n"),
    );
    writeText(paths.receiptMd("t-parent", "001-implement"), "invalid receipt");
    writeNdjson(paths.runEventsNdjson("t-parent", "001-implement"), [
      {
        kind: "stall_warning",
        at: "2026-12-08T00:01:30.000Z",
        phase: "soft_warning",
        silentSec: 60,
      },
      {
        kind: "usage",
        at: "2026-12-08T00:01:40.000Z",
        turnId: "u1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 500,
      },
      { kind: "exit", at: "2026-12-08T00:02:00.000Z", reason: "completed" },
    ]);

    writeText(
      paths.runYaml("t-parent", "002-implement"),
      makeRunYaml({
        runId: "run-p-2",
        taskId: "t-parent",
        stage: "implement",
        round: 2,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:03:00.000Z",
        inputRef: step1Sha,
      }),
    );
    writeText(
      paths.gateYaml("t-parent", "002-implement"),
      "schema_version: 1\nrun_id: run-p-2\ncontract_version: 1\nschema_ok: true\nscope_ok: true\nartifacts_ok: true\nout_of_scope_paths: []\nfrozen_files_changed: []\naccept_exit_code: 0\naccept_duration_ms: 100\nprobes_ok: true\nescalated_to_l2: false\nchecked_at: 2026-12-08T00:04:00.000Z\n",
    );
    writeText(
      paths.receiptMd("t-parent", "002-implement"),
      makeWorkerReceipt("run-p-2", step1Sha, finalSha),
    );
    writeNdjson(paths.runEventsNdjson("t-parent", "002-implement"), [
      {
        kind: "usage",
        at: "2026-12-08T00:03:30.000Z",
        turnId: "u2",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 2000,
        cachedInputTokens: 1000,
        outputTokens: 200,
      },
      { kind: "exit", at: "2026-12-08T00:04:00.000Z", reason: "completed" },
    ]);

    writeText(paths.cardYaml("t-child-1"), makeCardYaml("t-child-1", { parent: "t-parent" }));
    writeNdjson(paths.stateEventsNdjson("t-child-1"), [
      { type: "queued", at: "2026-12-08T00:05:00.000Z" },
      { type: "done", at: "2026-12-08T00:06:00.000Z" },
    ]);
    writeText(
      paths.runYaml("t-child-1", "001-implement"),
      makeRunYaml({
        runId: "run-c-1",
        taskId: "t-child-1",
        stage: "implement",
        round: 1,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:05:00.000Z",
      }),
    );
    writeText(paths.receiptMd("t-child-1", "001-implement"), makeWorkerReceipt("run-c-1"));
    writeNdjson(paths.runEventsNdjson("t-child-1", "001-implement"), [
      {
        kind: "usage",
        at: "2026-12-08T00:05:30.000Z",
        turnId: "c1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 3000,
        cachedInputTokens: 0,
        outputTokens: 400,
      },
      { kind: "exit", at: "2026-12-08T00:06:00.000Z", reason: "completed" },
    ]);

    const fullReport = diagnoseTask({ kilnHome, taskId: "t-parent" });
    expect(fullReport.runs[0]!.root_cause_tags).toEqual([
      "回执格式错",
      "门禁失忆",
      "探针未明",
      "超时挂死",
    ]);
    expect(fullReport.summary.failed_run_tokens).toBe(1500);
    expect(fullReport.summary.rework_wasted_tokens).toBe(1500);
    expect(fullReport.summary.net_code_survival_rate.method).toBe("git_diff");
    expect(fullReport.summary.net_code_survival_rate.rate).toBeGreaterThan(0);
    expect(fullReport.summary.net_code_survival_rate.rate).toBeLessThan(1);

    expect(fullReport.children).toHaveLength(1);
    expect(fullReport.children[0]!.task_id).toBe("t-child-1");
    expect(fullReport.tree_summary.raw_tokens).toBe(1500 + 2200 + 3400);
    expect(fullReport.tree_summary.run_count).toBe(3);

    const noChildren = diagnoseTask({ kilnHome, taskId: "t-parent", includeChildren: false });
    expect(noChildren.children).toEqual([]);
    expect(noChildren.tree_summary.raw_tokens).toBe(1500 + 2200);
  });

  it("classifies invalid receipt with missing exit and missing GATE.yaml as failed and wasted", () => {
    const kilnHome = makeTempKilnHome();
    const paths = new KilnPaths(kilnHome);
    writeText(paths.cardYaml("t-invalid-receipt"), makeCardYaml("t-invalid-receipt"));
    writeNdjson(paths.stateEventsNdjson("t-invalid-receipt"), [
      { type: "queued", at: "2026-12-08T00:00:00.000Z" },
    ]);
    writeText(
      paths.runYaml("t-invalid-receipt", "001-implement"),
      makeRunYaml({
        runId: "run-ir-1",
        taskId: "t-invalid-receipt",
        stage: "implement",
        round: 1,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:01:00.000Z",
      }),
    );
    writeText(
      paths.receiptMd("t-invalid-receipt", "001-implement"),
      "broken receipt without frontmatter",
    );
    writeNdjson(paths.runEventsNdjson("t-invalid-receipt", "001-implement"), [
      {
        kind: "usage",
        at: "2026-12-08T00:01:15.000Z",
        turnId: "ir1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 1200,
        cachedInputTokens: 0,
        outputTokens: 300,
      },
    ]);

    const report = diagnoseTask({ kilnHome, taskId: "t-invalid-receipt" });
    expect(report.runs).toHaveLength(1);
    expect(report.runs[0]!.failed).toBe(true);
    expect(report.runs[0]!.wasted).toBe(true);
    expect(report.runs[0]!.root_cause_tags).toEqual(["回执格式错"]);
    expect(report.summary.failed_run_tokens).toBe(1500);
    expect(report.summary.rework_wasted_tokens).toBe(1500);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskDiagnoseReportSchema } from "@kiln/protocol";
import { KilnPaths } from "@kiln/kernel";
import { runCli } from "../commands.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-cli-diagnose-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function seedTask(kilnHome: string, taskId: string, parentId?: string): void {
  const paths = new KilnPaths(kilnHome);
  fs.mkdirSync(path.dirname(paths.cardYaml(taskId)), { recursive: true });
  fs.writeFileSync(
    paths.cardYaml(taskId),
    [
      "schema_version: 1",
      `id: ${taskId}`,
      `title: CLI Diagnose ${taskId}`,
      "space: local",
      "priority: P2",
      "track: L2",
      "workspace_mode: git_worktree",
      `parent: ${parentId ?? "null"}`,
      "depends_on: []",
      "contract_version: 1",
      "contract:",
      "  goal: Check CLI diagnose",
      "  end: Done",
      "  accept_cmd: pnpm test",
      "  accept_files_hash: sha256:abc",
      "  scope: [src/**]",
      "  deliver: { mode: manual }",
      "limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 3, max_tokens: 1000000 }",
      "created_at: 2026-12-08T00:00:00.000Z",
      "updated_at: 2026-12-08T00:02:00.000Z",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    paths.stateEventsNdjson(taskId),
    [
      JSON.stringify({ type: "queued", at: "2026-12-08T00:00:00.000Z" }),
      JSON.stringify({ type: "done", at: "2026-12-08T00:02:00.000Z" }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.mkdirSync(paths.runDir(taskId, "001-implement"), { recursive: true });
  fs.writeFileSync(
    paths.runYaml(taskId, "001-implement"),
    [
      "schema_version: 1",
      `run_id: run-${taskId}-1`,
      `task_id: ${taskId}`,
      "stage: implement",
      "round: 1",
      "role: worker",
      "contract_version: 1",
      "backend_id: composite",
      "agent: pi",
      "model: gpt-5",
      "session_ref: { backendId: composite, sessionId: pi:1 }",
      "started_at: 2026-12-08T00:00:10.000Z",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    paths.runEventsNdjson(taskId, "001-implement"),
    [
      JSON.stringify({
        kind: "usage",
        at: "2026-12-08T00:00:20.000Z",
        turnId: "t1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 1000,
        cachedInputTokens: 250,
        outputTokens: 100,
      }),
      JSON.stringify({ kind: "exit", at: "2026-12-08T00:00:30.000Z", reason: "completed" }),
    ].join("\n") + "\n",
    "utf8",
  );
  fs.writeFileSync(
    paths.receiptMd(taskId, "001-implement"),
    [
      "---",
      `run_id: run-${taskId}-1`,
      "contract_version: 1",
      "outcome: completed",
      "input_ref: a",
      "output_ref: b",
      "changed_paths: [src/a.ts]",
      "accept_result: pass",
      "---",
      "## 改动说明",
      "ok",
      "## 验证命令与真实输出",
      "ok",
      "## 未完成或待决问题",
      "无",
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("kiln diagnose CLI", () => {
  it("outputs validated JSON and human summary, supports --no-children and --home", async () => {
    const homeDir = makeTempDir();
    const kilnHome = path.join(homeDir, ".kiln");
    seedTask(kilnHome, "t-parent");
    seedTask(kilnHome, "t-child", "t-parent");

    const jsonRes = await runCli(["diagnose", "t-parent", "--kiln-home", kilnHome, "--json"]);
    expect(jsonRes.exitCode).toBe(0);
    const parsed = TaskDiagnoseReportSchema.parse(JSON.parse(jsonRes.stdout));
    expect(parsed.children).toHaveLength(1);
    expect(parsed.tree_summary.raw_tokens).toBe(2200);

    const noChildRes = await runCli([
      "diagnose",
      "t-parent",
      "--home",
      homeDir,
      "--no-children",
      "--json",
    ]);
    expect(noChildRes.exitCode).toBe(0);
    const parsedNoChild = TaskDiagnoseReportSchema.parse(JSON.parse(noChildRes.stdout));
    expect(parsedNoChild.children).toEqual([]);
    expect(parsedNoChild.tree_summary.raw_tokens).toBe(1100);

    const humanRes = await runCli(["diagnose", "t-parent", "--kiln-home", kilnHome]);
    expect(humanRes.exitCode).toBe(0);
    expect(humanRes.stdout).toContain("Kiln Diagnose: t-parent");
    expect(humanRes.stdout).toContain("Tree Summary (Parent + Children):");
    expect(humanRes.stdout).toContain("N/A (0 rework runs)");
    expect(humanRes.stdout).toContain("Child Subtasks (1):");
  });

  it("handles --help, missing task (exit 1), and invalid args (exit 2)", async () => {
    const kilnHome = makeTempDir();

    const helpRes = await runCli(["diagnose", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("Usage: kiln diagnose <task-id>");

    const missingTask = await runCli(["diagnose", "t-missing", "--kiln-home", kilnHome]);
    expect(missingTask.exitCode).toBe(1);
    expect(missingTask.stderr).toContain("not found");

    const noArg = await runCli(["diagnose"]);
    expect(noArg.exitCode).toBe(2);

    const badSegment = await runCli(["diagnose", "../escape", "--kiln-home", kilnHome]);
    expect(badSegment.exitCode).toBe(2);
  });

  it("renders isolation status and turn1_in telemetry while keeping legacy runs clean", async () => {
    const kilnHome = makeTempDir();
    seedTask(kilnHome, "t-iso");
    const paths = new KilnPaths(kilnHome);

    // Legacy 001-implement (no isolation_mode in RUN.yaml) keeps output free of isolation= but prints turn1_in=1.0K
    const legacyHuman = await runCli(["diagnose", "t-iso", "--kiln-home", kilnHome]);
    expect(legacyHuman.exitCode).toBe(0);
    expect(legacyHuman.stdout).toContain("turn1_in=1.0K");
    expect(legacyHuman.stdout).not.toContain("isolation=");

    // Add isolated enforced run + unsupported ACP run (no usage events)
    fs.mkdirSync(paths.runDir("t-iso", "002-review"), { recursive: true });
    fs.writeFileSync(
      paths.runYaml("t-iso", "002-review"),
      [
        "schema_version: 1",
        "run_id: run-t-iso-2",
        "task_id: t-iso",
        "stage: review",
        "round: 1",
        "role: reviewer",
        "contract_version: 1",
        "backend_id: composite",
        "agent: pi",
        "model: gpt-5",
        "session_ref: { backendId: composite, sessionId: pi:2 }",
        "isolation_mode: headless_clean",
        "isolation_status: enforced",
        "started_at: 2026-12-08T00:01:00.000Z",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      paths.runEventsNdjson("t-iso", "002-review"),
      [
        JSON.stringify({
          kind: "usage",
          at: "2026-12-08T00:01:10.000Z",
          turnId: "r1",
          agent: "pi",
          model: "gpt-5",
          inputTokens: 24_500,
          cachedInputTokens: 4_500,
          outputTokens: 200,
        }),
        JSON.stringify({ kind: "exit", at: "2026-12-08T00:01:20.000Z", reason: "completed" }),
      ].join("\n") + "\n",
      "utf8",
    );

    fs.mkdirSync(paths.runDir("t-iso", "003-accept"), { recursive: true });
    fs.writeFileSync(
      paths.runYaml("t-iso", "003-accept"),
      [
        "schema_version: 1",
        "run_id: run-t-iso-3",
        "task_id: t-iso",
        "stage: accept",
        "round: 1",
        "role: verifier",
        "contract_version: 1",
        "backend_id: composite",
        "agent: gemini",
        "model: gemini-2.5-pro",
        "session_ref: { backendId: composite, sessionId: gemini:3 }",
        "isolation_mode: headless_clean",
        "isolation_status: unsupported",
        "started_at: 2026-12-08T00:01:30.000Z",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      paths.runEventsNdjson("t-iso", "003-accept"),
      `${JSON.stringify({ kind: "exit", at: "2026-12-08T00:01:40.000Z", reason: "completed" })}\n`,
      "utf8",
    );

    const humanRes = await runCli(["diagnose", "t-iso", "--kiln-home", kilnHome]);
    expect(humanRes.exitCode).toBe(0);
    const lines = humanRes.stdout.split("\n");
    const run1Line = lines.find((l) => l.includes("001-implement")) ?? "";
    const run2Line = lines.find((l) => l.includes("002-review")) ?? "";
    const run3Line = lines.find((l) => l.includes("003-accept")) ?? "";

    expect(run1Line).not.toContain("isolation=");
    expect(run1Line).toContain("turn1_in=1.0K");
    expect(run2Line).toContain("isolation=headless_clean(enforced)");
    expect(run2Line).toContain("turn1_in=24.5K");
    expect(run3Line).toContain("isolation=headless_clean(unsupported)");
    expect(run3Line).not.toContain("turn1_in=");
  });
});

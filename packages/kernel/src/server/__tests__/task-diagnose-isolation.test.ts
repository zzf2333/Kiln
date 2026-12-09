import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskDiagnoseReportSchema } from "@kiln/protocol";
import { KilnPaths } from "../../store/index.js";
import { diagnoseTask } from "../task-diagnose.js";

const tempDirs: string[] = [];

function makeTempKilnHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-diagnose-iso-test-"));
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

function makeCardYaml(id: string): string {
  return [
    "schema_version: 1",
    `id: ${id}`,
    `title: Task ${id}`,
    "space: local",
    "priority: P2",
    "track: L2",
    "workspace_mode: git_worktree",
    "parent: null",
    "depends_on: []",
    "contract_version: 1",
    "contract:",
    "  goal: Verify diagnose isolation telemetry",
    "  end: All isolation metrics accurate",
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
  isolationMode?: "headless_clean" | "inherit_host";
  isolationStatus?: "enforced" | "partial" | "inherited" | "unsupported";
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
    ...(opts.isolationMode ? [`isolation_mode: ${opts.isolationMode}`] : []),
    ...(opts.isolationStatus ? [`isolation_status: ${opts.isolationStatus}`] : []),
    `started_at: ${opts.startedAt}`,
    "",
  ].join("\n");
}

describe("diagnoseTask isolation & Turn-1 input telemetry", () => {
  it("reports isolation_mode, isolation_status, and first_turn_input_tokens with null fallback for legacy runs", () => {
    const kilnHome = makeTempKilnHome();
    const paths = new KilnPaths(kilnHome);
    writeText(paths.cardYaml("t-iso-diag"), makeCardYaml("t-iso-diag"));
    writeNdjson(paths.stateEventsNdjson("t-iso-diag"), [
      { type: "queued", at: "2026-12-08T00:00:00.000Z" },
      { type: "done", at: "2026-12-08T00:05:00.000Z" },
    ]);

    // Run 1: enforced isolation + streaming turn-1 dedup + multi-turn (Turn 1 != Turn 2)
    writeText(
      paths.runYaml("t-iso-diag", "001-implement"),
      makeRunYaml({
        runId: "run-iso-1",
        taskId: "t-iso-diag",
        stage: "implement",
        round: 1,
        role: "worker",
        agent: "pi",
        model: "gpt-5",
        startedAt: "2026-12-08T00:01:00.000Z",
        isolationMode: "headless_clean",
        isolationStatus: "enforced",
      }),
    );
    writeNdjson(paths.runEventsNdjson("t-iso-diag", "001-implement"), [
      {
        kind: "usage",
        at: "2026-12-08T00:01:05.000Z",
        turnId: "t1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 12_000,
        cachedInputTokens: 2_000,
        outputTokens: 100,
      },
      {
        kind: "usage",
        at: "2026-12-08T00:01:08.000Z",
        turnId: "t1",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 18_500,
        cachedInputTokens: 3_500,
        uncachedInputTokens: 15_000,
        cacheReadTokens: 3_500,
        outputTokens: 300,
      },
      {
        kind: "usage",
        at: "2026-12-08T00:01:20.000Z",
        turnId: "t2",
        agent: "pi",
        model: "gpt-5",
        inputTokens: 42_000,
        cachedInputTokens: 18_000,
        outputTokens: 400,
      },
      { kind: "exit", at: "2026-12-08T00:01:30.000Z", reason: "completed" },
    ]);

    // Run 2: unsupported ACP isolation + zero usage events -> first_turn_input_tokens: null
    writeText(
      paths.runYaml("t-iso-diag", "002-review"),
      makeRunYaml({
        runId: "run-iso-2",
        taskId: "t-iso-diag",
        stage: "review",
        round: 1,
        role: "reviewer",
        agent: "gemini",
        model: "gemini-2.5-pro",
        startedAt: "2026-12-08T00:02:00.000Z",
        isolationMode: "headless_clean",
        isolationStatus: "unsupported",
      }),
    );
    writeNdjson(paths.runEventsNdjson("t-iso-diag", "002-review"), [
      { kind: "exit", at: "2026-12-08T00:02:10.000Z", reason: "completed" },
    ]);

    // Run 3: legacy RUN.yaml predating isolation telemetry -> isolation_* null, first_turn_input_tokens populated
    writeText(
      paths.runYaml("t-iso-diag", "003-accept"),
      makeRunYaml({
        runId: "run-iso-3",
        taskId: "t-iso-diag",
        stage: "accept",
        round: 1,
        role: "verifier",
        agent: "codex",
        model: "gpt-5.4",
        startedAt: "2026-12-08T00:03:00.000Z",
      }),
    );
    writeNdjson(paths.runEventsNdjson("t-iso-diag", "003-accept"), [
      {
        kind: "usage",
        at: "2026-12-08T00:03:10.000Z",
        turnId: "a1",
        agent: "codex",
        model: "gpt-5.4",
        inputTokens: 9_400,
        cachedInputTokens: 1_400,
        outputTokens: 150,
      },
      { kind: "exit", at: "2026-12-08T00:03:20.000Z", reason: "completed" },
    ]);

    const report = TaskDiagnoseReportSchema.parse(diagnoseTask({ kilnHome, taskId: "t-iso-diag" }));
    expect(report.runs).toHaveLength(3);

    expect(report.runs[0]!.isolation_mode).toBe("headless_clean");
    expect(report.runs[0]!.isolation_status).toBe("enforced");
    expect(report.runs[0]!.first_turn_input_tokens).toBe(18_500);

    expect(report.runs[1]!.isolation_mode).toBe("headless_clean");
    expect(report.runs[1]!.isolation_status).toBe("unsupported");
    expect(report.runs[1]!.first_turn_input_tokens).toBeNull();

    expect(report.runs[2]!.isolation_mode).toBeNull();
    expect(report.runs[2]!.isolation_status).toBeNull();
    expect(report.runs[2]!.first_turn_input_tokens).toBe(9_400);
  });
});

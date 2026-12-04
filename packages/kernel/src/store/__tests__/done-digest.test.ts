import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AcceptVerificationReportSchema,
  DoneCardEvidenceDigestSchema,
  GateReportSchema,
  type RunMeta,
  type TaskCard,
} from "@kiln/protocol";
import { KilnStore, writeYamlAtomic } from "../index.js";

function makeCard(id: string): TaskCard {
  return {
    schema_version: 1,
    id,
    title: `Task ${id}`,
    space: "kiln",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: `Goal for ${id}`,
      end: `End for ${id}`,
      accept_cmd: "pnpm test",
      accept_files_hash: "sha256:accept-hash",
      scope: ["packages/kernel/**"],
      deliver: { mode: "merge_main", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_tokens: 250_000,
    },
    created_at: "2026-12-04T09:00:00.000Z",
    updated_at: "2026-12-04T09:00:00.000Z",
  };
}

function makeRun(taskId: string, runId: string, overrides: Partial<RunMeta> = {}): RunMeta {
  return {
    schema_version: 1,
    run_id: runId,
    task_id: taskId,
    stage: "implement",
    round: 1,
    role: "worker",
    contract_version: 1,
    backend_id: "fake",
    agent: "codex",
    model: "gpt-5.4",
    session_ref: {
      backendId: "fake",
      sessionId: `sess-${runId}`,
    },
    started_at: "2026-12-04T09:00:00.000Z",
    ...overrides,
  };
}

describe("done_digest_json SQLite persistence & rebuild", () => {
  let kilnHome: string;

  beforeEach(() => {
    kilnHome = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-digest-test-"));
  });

  afterEach(() => {
    fs.rmSync(kilnHome, { recursive: true, force: true });
  });

  it("persists done_digest_json in SQLite, clears it on reopen, rebuilds it on wipe, and backfills legacy NULL rows on startup", () => {
    const store1 = new KilnStore({ kilnHome });
    store1.createTask(makeCard("t-digest"), "# Digest");
    store1.persistRunBeforeDispatch(
      makeRun("t-digest", "run-digest-1", { stage: "implement", round: 1 }),
      "001-implement",
    );
    writeYamlAtomic(
      store1.paths.gateYaml("t-digest", "001-implement"),
      {
        schema_version: 1,
        run_id: "run-digest-1",
        contract_version: 1,
        schema_ok: true,
        scope_ok: true,
        artifacts_ok: true,
        out_of_scope_paths: [],
        frozen_files_changed: [],
        accept_exit_code: 0,
        accept_duration_ms: 12,
        escalated_to_l2: false,
        checked_at: "2026-12-04T09:00:00.000Z",
      },
      GateReportSchema,
    );
    store1.recordRunEvent("t-digest", "001-implement", {
      kind: "usage",
      at: "2026-12-04T09:00:05.000Z",
      turnId: "turn-d1",
      agent: "codex",
      model: "gpt-5.4",
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 100,
    });
    store1.persistRunBeforeDispatch(
      makeRun("t-digest", "run-digest-2", { stage: "accept", round: 1, role: "verifier" }),
      "002-accept",
    );
    writeYamlAtomic(
      store1.paths.runAcceptReportYaml("t-digest", "002-accept"),
      {
        schema_version: 1,
        run_id: "run-digest-2",
        contract_version: 1,
        checked_at: "2026-12-04T09:00:10.000Z",
        entry_kind: "http_server",
        verdict: "pass",
        gate_ok: true,
        rejection_reasons: [],
        services: [],
        traffic: { observed: true, total_requests: 1, unique_paths: ["/"], error_responses: [] },
        evidence_files: [
          { rel_path: "evidence/screen.png", kind: "image", size_bytes: 128, valid: true },
        ],
        scenarios: [],
      },
      AcceptVerificationReportSchema,
    );
    store1.appendStateEvent("t-digest", {
      type: "done",
      at: "2026-12-04T09:00:20.000Z",
    });

    const rowDone = store1.getTaskIndex("t-digest");
    expect(rowDone?.status).toBe("done");
    expect(rowDone?.done_digest_json).toBeTruthy();
    expect(DoneCardEvidenceDigestSchema.parse(JSON.parse(rowDone!.done_digest_json!))).toEqual({
      gate_passed: true,
      evidence_count: 1,
      cache_saved_pct: 50,
    });

    // Legacy DB backfill on startup when done_digest_json is NULL
    store1.sqlite.updateTaskStatusAndPriority("t-digest", {
      done_digest_json: null,
      updated_at: "2026-12-04T09:00:21.000Z",
    });
    expect(store1.getTaskIndex("t-digest")?.done_digest_json).toBeNull();
    store1.close();

    const storeBackfill = new KilnStore({ kilnHome });
    expect(
      DoneCardEvidenceDigestSchema.parse(
        JSON.parse(storeBackfill.getTaskIndex("t-digest")!.done_digest_json!),
      ),
    ).toEqual({
      gate_passed: true,
      evidence_count: 1,
      cache_saved_pct: 50,
    });
    storeBackfill.close();

    // Full SQLite wipe -> rebuildIndexFromDisk restores done_digest_json
    const dbFile = path.join(kilnHome, "index.sqlite");
    fs.rmSync(dbFile, { force: true });
    fs.rmSync(`${dbFile}-wal`, { force: true });
    fs.rmSync(`${dbFile}-shm`, { force: true });

    const storeRebuilt = new KilnStore({ kilnHome });
    expect(
      DoneCardEvidenceDigestSchema.parse(
        JSON.parse(storeRebuilt.getTaskIndex("t-digest")!.done_digest_json!),
      ),
    ).toEqual({
      gate_passed: true,
      evidence_count: 1,
      cache_saved_pct: 50,
    });

    // Reopening a done task clears done_digest_json back to null
    storeRebuilt.appendStateEvent("t-digest", {
      type: "resumed",
      at: "2026-12-04T09:01:00.000Z",
      stage: "implement",
    });
    expect(storeRebuilt.getTaskIndex("t-digest")?.status).toBe("queued");
    expect(storeRebuilt.getTaskIndex("t-digest")?.done_digest_json).toBeNull();
    storeRebuilt.close();
  });
});

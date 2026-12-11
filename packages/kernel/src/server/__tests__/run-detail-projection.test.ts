import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskCardSchema, type RunEvent, type TaskCard } from "@kiln/protocol";
import { TaskStateMachine } from "../../state/index.js";
import { KilnStore, writeYamlAtomic } from "../../store/index.js";
import { KilndServer } from "../daemon.js";
import {
  compactRunEventsForDetail,
  loadProjectedTaskRuns,
  loadRawTaskRun,
} from "../run-detail-projection.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCard(id = "t-proj-1"): TaskCard {
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: "Projection Cache Test",
    space: "kiln",
    priority: "P2",
    track: "L2",
    workspace_mode: "scratch_dir",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: "goal",
      end: "end",
      accept_cmd: "echo ok",
      accept_files_hash: "sha256:abc",
      scope: ["src/**"],
      deliver: { mode: "manual", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 3,
    },
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("run-detail-projection cache, compaction, and on-demand raw endpoint", () => {
  it("compacts bulky tool:end details, delta messages, thinking pulses, and redundant usage/context_window while preserving anchors & exit", () => {
    const events: RunEvent[] = [
      { kind: "session_bound", at: "2026-12-10T00:00:00Z", providerSessionId: "s-1" },
      { kind: "thinking", at: "2026-12-10T00:00:01Z", chars: 20 },
      { kind: "thinking", at: "2026-12-10T00:00:02Z", chars: 30 },
      { kind: "message", at: "2026-12-10T00:00:03Z", text: "Hello ", delta: true },
      { kind: "message", at: "2026-12-10T00:00:04Z", text: "world!", delta: true },
      {
        kind: "tool",
        at: "2026-12-10T00:00:05Z",
        name: "read",
        target: "src/a.ts",
        phase: "end",
        isError: false,
        detail: "X".repeat(500),
      },
      {
        kind: "usage",
        at: "2026-12-10T00:00:06Z",
        turnId: "t1",
        agent: "pi",
        model: "m",
        inputTokens: 1000,
        cachedInputTokens: 0,
        outputTokens: 50,
      },
      {
        kind: "context_window",
        at: "2026-12-10T00:00:07Z",
        usedTokens: 1000,
        contextWindowTokens: 100000,
        percent: 1,
      },
      {
        kind: "context_window",
        at: "2026-12-10T00:00:08Z",
        usedTokens: 5000,
        contextWindowTokens: 100000,
        percent: 5,
      },
      { kind: "exit", at: "2026-12-10T00:00:09Z", reason: "completed" },
    ];

    const compacted = compactRunEventsForDetail(events, true);
    expect(compacted[0]?.kind).toBe("session_bound");
    expect(compacted.some((e) => e.kind === "usage")).toBe(false);
    expect(compacted.filter((e) => e.kind === "thinking")).toHaveLength(1);
    expect(compacted.filter((e) => e.kind === "context_window")).toEqual([
      expect.objectContaining({ usedTokens: 5000 }),
    ]);
    const msg = compacted.find((e) => e.kind === "message");
    expect(msg && msg.kind === "message" ? msg.text : "").toBe("Hello world!");
    const toolEnd = compacted.find((e) => e.kind === "tool");
    expect(toolEnd && toolEnd.kind === "tool" ? toolEnd.detail : "present").toBeUndefined();
    expect(compacted[compacted.length - 1]?.kind).toBe("exit");
  });

  it("caches per-run projection by mtime+size, invalidates immediately on disk write, and serves compact vs on-demand raw over HTTP", async () => {
    const home = makeTempDir("kiln-run-proj-");
    const server = new KilndServer({
      kilnHome: home,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: false,
      tokenSecret: "proj-test-secret-0123456789abcdef",
    });
    servers.push(server);
    await server.start();

    const store: KilnStore = server.store;
    const card = makeCard("t-proj-http");
    new TaskStateMachine(store).createTask(card, "# Brief");

    const runDir = store.paths.runDir(card.id, "001-implement");
    fs.mkdirSync(runDir, { recursive: true });
    writeYamlAtomic(store.paths.runYaml(card.id, "001-implement"), {
      schema_version: 1,
      run_id: "r-1",
      task_id: card.id,
      stage: "implement",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "fake",
      agent: "pi",
      model: "m",
      session_ref: { backendId: "fake", sessionId: "s-1" },
      cwd: home,
      started_at: "2026-12-10T00:00:00.000Z",
    });
    fs.writeFileSync(
      store.paths.handoffMd(card.id, "001-implement"),
      "# Giant Handoff\n" + "H".repeat(2000),
    );
    fs.writeFileSync(
      store.paths.runEventsNdjson(card.id, "001-implement"),
      [
        JSON.stringify({ kind: "thinking", at: "2026-12-10T00:00:01Z", chars: 10 }),
        JSON.stringify({ kind: "thinking", at: "2026-12-10T00:00:02Z", chars: 20 }),
        JSON.stringify({
          kind: "tool",
          at: "2026-12-10T00:00:03Z",
          name: "read",
          phase: "end",
          detail: "D".repeat(600),
        }),
        JSON.stringify({ kind: "exit", at: "2026-12-10T00:00:04Z", reason: "completed" }),
      ].join("\n") + "\n",
    );

    // 1. Default GET /api/tasks/:id returns compact projection (handoff omitted, hasHandoff=true)
    const compactRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}`),
    );
    expect(compactRes.status).toBe(200);
    const compactJson = (await compactRes.json()) as {
      runs: Array<{
        handoff: string | null;
        hasHandoff: boolean;
        events: RunEvent[];
        eventsCount: number;
        eventsTruncated: boolean;
      }>;
    };
    expect(compactJson.runs).toHaveLength(1);
    expect(compactJson.runs[0]!.handoff).toBeNull();
    expect(compactJson.runs[0]!.hasHandoff).toBe(true);
    expect(compactJson.runs[0]!.eventsCount).toBe(4);
    expect(compactJson.runs[0]!.eventsTruncated).toBe(true);
    expect(compactJson.runs[0]!.events.length).toBeLessThan(4);

    // 2. GET /api/tasks/:id?includeRaw=1 returns full handoff + full events
    const fullRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}?includeRaw=1`),
    );
    expect(fullRes.status).toBe(200);
    const fullJson = (await fullRes.json()) as typeof compactJson;
    expect(fullJson.runs[0]!.handoff).toContain("# Giant Handoff");
    expect(fullJson.runs[0]!.events).toHaveLength(4);
    expect(fullJson.runs[0]!.eventsTruncated).toBe(false);

    // 3. On-demand GET /api/tasks/:id/runs/:dirName returns full raw data & rejects unsafe segments
    const rawRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}/runs/001-implement`),
    );
    expect(rawRes.status).toBe(200);
    const rawJson = (await rawRes.json()) as {
      dirName: string;
      handoff: string | null;
      events: RunEvent[];
      eventsCount: number;
    };
    expect(rawJson.dirName).toBe("001-implement");
    expect(rawJson.handoff).toContain("# Giant Handoff");
    expect(rawJson.events).toHaveLength(4);
    expect(rawJson.eventsCount).toBe(4);

    const missingRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}/runs/999-missing`),
    );
    expect(missingRes.status).toBe(404);

    // 4. Writing a new receipt invalidates cache immediately
    fs.writeFileSync(store.paths.receiptMd(card.id, "001-implement"), "## Updated Receipt\nOK");
    const updated = loadProjectedTaskRuns({
      store,
      taskId: card.id,
      card,
      usageTurns: [],
      pricing: null,
      activeRunId: null,
      taskStatus: "queued",
      compact: true,
    });
    expect(updated.runs[0]?.receipt).toContain("Updated Receipt");
    expect(loadRawTaskRun(store, card.id, "001-implement")?.receipt).toContain("Updated Receipt");
  });
});

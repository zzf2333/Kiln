import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SpaceConfigSchema, type StageId, type StateEvent } from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import { computeFrozenSnapshot } from "../../gate/index.js";
import { deriveTaskStatus } from "../../store/index.js";
import { KilndServer } from "../daemon.js";
import {
  checkLeaseInvariant,
  createFuzzShardHarness,
  initFuzzGitRepo,
  makeFuzzCard,
  makeFuzzRoster,
  mulberry32,
  waitUntil,
  type FuzzHarness,
} from "./fuzz-oracle-helpers.js";

const TOTAL_SEEDS = Math.max(10, Number(process.env.KILN_FUZZ_SEEDS) || 60);
const SHARD_SIZE = 10;

const tempDirs: string[] = [];
const harnesses: FuzzHarness[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.dispose();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("v0.0.11 orchestrator schedule-fuzzing stateful property oracle", () => {
  const shardCount = Math.ceil(TOTAL_SEEDS / SHARD_SIZE);
  for (let shard = 0; shard < shardCount; shard += 1) {
    const startSeed = shard * SHARD_SIZE + 1;
    const endSeed = Math.min(TOTAL_SEEDS, (shard + 1) * SHARD_SIZE);

    it(`preserves all 5 global invariants across randomized concurrent schedules (seeds ${startSeed}..${endSeed})`, async () => {
      const root = makeTempDir(`kiln-fz-${shard}-`);
      const repo = initFuzzGitRepo(root);
      const h = await createFuzzShardHarness(root, shard, repo.repoPath, repo.baseCommit);
      harnesses.push(h);
      const { srv, fake } = h;

      const snap = computeFrozenSnapshot(repo.repoPath, [], 'node -e "process.exit(0)"');
      const fuzzTaskIds: string[] = [];

      for (let seed = startSeed; seed <= endSeed; seed += 1) {
        const rng = mulberry32(seed * 977 + 13);
        const taskId = `tfz-${seed}`;
        fuzzTaskIds.push(taskId);
        h.activeRngByTask.set(taskId, rng);
        const trace: string[] = [];
        h.activeTraceByTask.set(taskId, trace);
        h.turnCounterByTask.set(taskId, 0);

        srv.stateMachine.createTask(makeFuzzCard(taskId, snap.hash, seed), "# Fuzz brief");
        void srv.orchestrator.wake();

        await new Promise((r) => setTimeout(r, 2 + Math.floor(rng() * 8)));

        const steps = 3 + Math.floor(rng() * 3);
        const ctrlState: { last: "none" | "pause" | "resume" | "cancel" } = { last: "none" };
        const acceptedQueues: Array<{ id: string; message: string; stage?: StageId }> = [];

        const runOneAction = async (
          kind: "steerQ" | "steerI" | "pause" | "resume" | "cancel",
          step: number,
        ) => {
          if (kind === "steerQ") {
            const msg = `sq-${seed}-${step}`;
            try {
              const res = await srv.orchestrator.steerTask(taskId, {
                message: msg,
                interrupt: false,
              });
              trace.push(`steerQ(${res.state.status}:${res.steer.id})`);
              acceptedQueues.push({
                id: res.steer.id,
                message: msg,
                ...(res.steer.stage ? { stage: res.steer.stage } : {}),
              });
            } catch {
              trace.push("steerQ(409)");
            }
            return;
          }
          if (kind === "steerI") {
            try {
              const res = await srv.orchestrator.steerTask(taskId, {
                message: `si-${seed}-${step}`,
                interrupt: true,
              });
              trace.push(`steerI(${res.mode}:${res.state.status})`);
            } catch {
              trace.push("steerI(409)");
            }
            return;
          }
          const url = `http://127.0.0.1/api/tasks/${taskId}/${kind}`;
          const body = kind === "resume" ? {} : { reason: `fz-${kind}-${step}` };
          const r = await srv.app.request(
            new Request(url, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }),
          );
          if (r.status === 200) {
            ctrlState.last = kind;
            trace.push(`${kind}(200)`);
          } else {
            trace.push(`${kind}(${r.status})`);
          }
        };

        for (let step = 0; step < steps; step += 1) {
          const p = rng();
          if (p < 0.28) {
            const first = runOneAction("steerI", step);
            await new Promise((r) => setTimeout(r, Math.floor(rng() * 4)));
            const secondKind = rng() < 0.5 ? "steerQ" : rng() < 0.85 ? "pause" : "steerI";
            const second = runOneAction(secondKind, step + 100);
            await Promise.all([first, second]);
          } else {
            const kind =
              p < 0.52
                ? "steerQ"
                : p < 0.76
                  ? "steerI"
                  : p < 0.88
                    ? "pause"
                    : p < 0.96 || step < steps - 1
                      ? "resume"
                      : "cancel";
            await runOneAction(kind, step);
          }

          checkLeaseInvariant(
            srv,
            taskId,
            `[seed=${seed} after step=${step}] ${trace.join(" -> ")}`,
          );
          await new Promise((r) => setTimeout(r, 1 + Math.floor(rng() * 7)));
        }

        if (ctrlState.last === "pause") {
          await new Promise((r) => setTimeout(r, 80));
          const card = srv.store.readTaskCard(taskId);
          const evs = srv.store.readStateEvents(taskId);
          const cur = deriveTaskStatus(card, evs);
          expect(
            ["paused", "done", "cancelled"].includes(cur.status),
            `[seed=${seed}] pause monotonicity broken: ${cur.status}; trace=${trace.join(" -> ")}; events=${JSON.stringify(evs.map((e) => `${e.type}:${"stage" in e ? e.stage : ""}:${"reason" in e ? e.reason : ""}:${"steer_id" in e ? e.steer_id : ""}`))}`,
          ).toBe(true);
          if (cur.status === "paused") {
            expect(
              h.sseStatusByTask.get(taskId)?.at(-1),
              `[seed=${seed}] SSE bounced after pause`,
            ).toBe("paused");
          }
          checkLeaseInvariant(srv, taskId, `[seed=${seed} post-pause] ${trace.join(" -> ")}`);
          if (cur.status === "paused") {
            await srv.app.request(
              new Request(`http://127.0.0.1/api/tasks/${taskId}/resume`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({}),
              }),
            );
            trace.push("final-resume");
          }
        }

        if (ctrlState.last !== "cancel") {
          await waitUntil(
            () => {
              const st = deriveTaskStatus(
                srv.store.readTaskCard(taskId),
                srv.store.readStateEvents(taskId),
              ).status;
              return st === "done" || st === "waiting" || st === "cancelled";
            },
            `[seed=${seed}] quiesce trace=${trace.join(" -> ")}`,
            10_000,
          );
        } else {
          await waitUntil(
            () => {
              const st = deriveTaskStatus(
                srv.store.readTaskCard(taskId),
                srv.store.readStateEvents(taskId),
              ).status;
              return st === "cancelled" || st === "done";
            },
            `[seed=${seed}] cancel settle trace=${trace.join(" -> ")}`,
            5_000,
          );
        }

        const finalCard = srv.store.readTaskCard(taskId);
        const finalEvents = srv.store.readStateEvents(taskId);
        const finalDerived = deriveTaskStatus(finalCard, finalEvents);
        checkLeaseInvariant(srv, taskId, `[seed=${seed} final] ${trace.join(" -> ")}`);
        expect(
          ["done", "waiting", "cancelled"].includes(finalDerived.status),
          `[seed=${seed}] unexpected final status=${finalDerived.status}`,
        ).toBe(true);

        if (finalDerived.status === "done") {
          const absorbedIds = new Set<string>();
          for (const ev of finalEvents) {
            if (ev.type === "steered" && ev.absorbed_steer_ids) {
              for (const id of ev.absorbed_steer_ids) absorbedIds.add(id);
            }
          }
          const taskSessionIds = new Set(
            [...h.sessionMeta.entries()].filter(([, m]) => m.taskId === taskId).map(([sid]) => sid),
          );
          const sendsText = fake
            .getRecordedSends()
            .filter((s) => taskSessionIds.has(s.sessionRef.sessionId))
            .map((s) => s.message)
            .join("\n");
          const implHandoffs = fs
            .readdirSync(srv.store.paths.runsDir(taskId))
            .filter((d) => d.endsWith("-implement"))
            .map((d) => srv.store.paths.handoffMd(taskId, d))
            .filter((p) => fs.existsSync(p))
            .map((p) => fs.readFileSync(p, "utf8"))
            .join("\n");

          let lastExitNonImplIdx = -1;
          for (let i = finalEvents.length - 1; i >= 0; i -= 1) {
            const ev = finalEvents[i] as Extract<StateEvent, { type: "resumed" }>;
            if (ev.type === "resumed" && ev.stage !== "implement") {
              lastExitNonImplIdx = i;
              break;
            }
          }

          for (const q of acceptedQueues) {
            if (q.stage !== "implement") continue;
            const qIdx = finalEvents.findIndex(
              (ev) => ev.type === "steered" && ev.steer_id === q.id,
            );
            if (qIdx !== -1 && lastExitNonImplIdx !== -1 && qIdx < lastExitNonImplIdx) {
              const deliveredViaSend = absorbedIds.has(q.id) && sendsText.includes(q.message);
              const deliveredViaHandoff = implHandoffs.includes(q.message);
              expect(
                deliveredViaSend || deliveredViaHandoff,
                `[seed=${seed}] queued steer ${q.id} ("${q.message}") swallowed! trace=${trace.join(" -> ")}`,
              ).toBe(true);
            }
          }
        }
      }

      const beforeRebuild = fuzzTaskIds.map((id) => srv.store.getTaskIndex(id));
      srv.store.rebuildIndexFromDisk();
      const afterRebuild = fuzzTaskIds.map((id) => srv.store.getTaskIndex(id));
      expect(afterRebuild).toEqual(beforeRebuild);
    });
  }

  it("blocks persistRunBeforeDispatch and pre-lease probe resurrection on paused tasks (Seed 32)", async () => {
    const root = makeTempDir("kiln-fz-s32-");
    const repo = initFuzzGitRepo(root);
    const fake = new FakeBackend({ backendId: "fake", interruptTurnBehavior: "reusable" });
    const srv = new KilndServer({
      kilnHome: path.join(root, "kh"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "v011-seed32-secret-0123456789abcdef",
    });
    harnesses.push({
      srv,
      fake,
      activeRngByTask: new Map(),
      activeTraceByTask: new Map(),
      turnCounterByTask: new Map(),
      sessionMeta: new Map(),
      sseStatusByTask: new Map(),
      dispose: async () => srv.stop().catch(() => {}),
    });
    srv.backendRegistry.register(fake);
    srv.store.writeConfig("roster", makeFuzzRoster());
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repo.repoPath,
        default_branch: "main",
      }),
    );
    const snap = computeFrozenSnapshot(repo.repoPath, [], 'node -e "process.exit(0)"');
    srv.stateMachine.createTask(makeFuzzCard("t-s32-det", snap.hash, 1), "# Brief");
    srv.stateMachine.pauseTask("t-s32-det", "paused before dispatch");
    const res = srv.store.persistRunBeforeDispatch(
      {
        schema_version: 1,
        run_id: "run-s32-paused",
        task_id: "t-s32-det",
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: { backendId: "fake", sessionId: "s-s32" },
        cwd: repo.repoPath,
        started_at: new Date().toISOString(),
      },
      "001-implement",
    );
    expect(res.acquired).toBe(false);
    expect(srv.store.getTaskIndex("t-s32-det")?.status).toBe("paused");
    expect(srv.store.getStageLease("t-s32-det")).toBeNull();
  });
});

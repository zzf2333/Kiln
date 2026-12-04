import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { TaskCardSchema, type StateEvent, type TaskCard } from "@kiln/protocol";
import { HostBackupManifestSchema, type HostBackupManifest } from "./backup-manifest.js";
import { computeDoneDigestJson } from "./done-digest.js";
import { readNdjsonValidated, readYamlValidated } from "./fs-atomic.js";
import { assertSafeSegment, type KilnPaths } from "./paths.js";
import { KilnSqliteIndex } from "./sqlite.js";
import {
  ChatUsageDiskEntrySchema,
  deriveTaskStatus,
  isTerminalStatus,
  propagateEffectivePriorities,
  scanTaskRuns,
  toUsageTurnRow,
  type DerivedTaskState,
  type ScannedRun,
} from "./task-projection.js";

/**
 * Rebuilds a fresh `index.sqlite` inside a temporary SQLite file and atomically swaps it
 * into `paths.indexSqlite` on success (leaving existing index untouched if disk scan fails).
 */
export function rebuildKilnIndexFromDisk(
  paths: KilnPaths,
  readStateEvents: (taskId: string) => StateEvent[],
  currentSqlite: KilnSqliteIndex | null,
  onResetCurrent: () => void,
): KilnSqliteIndex {
  const cards = new Map<string, TaskCard>();
  const derivedByTask = new Map<string, DerivedTaskState>();
  const runsByTask = new Map<string, ScannedRun[]>();
  const hostLocksToRestore: Array<{
    taskId: string;
    canonicalPaths: string[];
    lockedAt: string;
  }> = [];

  if (fs.existsSync(paths.tasksDir)) {
    for (const entry of fs.readdirSync(paths.tasksDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const taskId = assertSafeSegment(entry.name, "taskId");
      const cardPath = paths.cardYaml(taskId);
      if (!fs.existsSync(cardPath)) {
        continue;
      }

      const card = readYamlValidated(cardPath, TaskCardSchema);
      if (card.id !== taskId) {
        throw new Error(`Corrupted task directory "${taskId}": card.yaml id is "${card.id}"`);
      }
      const stateEvents = readStateEvents(taskId);
      const derived = deriveTaskStatus(card, stateEvents);
      const runs = scanTaskRuns(paths, taskId);

      const manifestPath = paths.backupManifest(taskId);
      if (fs.existsSync(manifestPath)) {
        const rawManifest = fs.readFileSync(manifestPath, "utf8");
        const manifest: HostBackupManifest = HostBackupManifestSchema.parse(
          JSON.parse(rawManifest) as unknown,
        );
        if (manifest.task_id !== taskId) {
          throw new Error(
            `Corrupted backup manifest for "${taskId}": manifest task_id is "${manifest.task_id}"`,
          );
        }
        if (
          manifest.status === "staged_awaiting_approval" &&
          !isTerminalStatus(derived.status) &&
          manifest.files.length > 0
        ) {
          hostLocksToRestore.push({
            taskId,
            canonicalPaths: manifest.files.map((f) => f.target_canonical_path),
            lockedAt: manifest.updated_at,
          });
        }
      }

      cards.set(taskId, card);
      derivedByTask.set(taskId, derived);
      runsByTask.set(taskId, runs);
    }
  }

  const effectivePriorities = propagateEffectivePriorities(cards, derivedByTask);

  const dbPath = paths.indexSqlite;
  const chatUsageEntries = fs.existsSync(paths.chatUsageNdjson)
    ? readNdjsonValidated(paths.chatUsageNdjson, ChatUsageDiskEntrySchema)
    : [];
  const tmpDbPath = `${dbPath}.rebuild.${process.pid}.${randomUUID()}.tmp`;
  let tmpSqlite: KilnSqliteIndex | null = null;

  try {
    tmpSqlite = new KilnSqliteIndex(tmpDbPath);
    const sqlite = tmpSqlite;

    sqlite.transaction(() => {
      for (const [taskId, card] of cards) {
        const derived = derivedByTask.get(taskId);
        if (!derived) continue;
        const effectivePriority = effectivePriorities.get(taskId) ?? derived.priority;

        const sortedMetaRuns = [...(runsByTask.get(taskId) ?? [])]
          .filter((r) => r.runMeta !== null)
          .sort((a, b) => a.runDirName.localeCompare(b.runDirName));
        const latestMeta = sortedMetaRuns.at(-1)?.runMeta ?? null;

        sqlite.upsertTaskIndex({
          id: card.id,
          space: card.space,
          parent_id: card.parent ?? null,
          title: card.title,
          priority: derived.priority,
          effective_priority: effectivePriority,
          track: derived.track,
          workspace_mode: card.workspace_mode,
          status: derived.status,
          contract_version: derived.contractVersion,
          ...(latestMeta ? { last_agent: latestMeta.agent, last_model: latestMeta.model } : {}),
          created_at: card.created_at,
          updated_at: derived.updatedAt,
        });
      }

      for (const entry of chatUsageEntries) {
        if (entry.event.kind === "usage") {
          sqlite.upsertUsageTurn(
            toUsageTurnRow(
              {
                runId: entry.run_id,
                taskId: entry.task_id,
                stage: entry.stage ?? null,
                rosterRole: entry.roster_role ?? null,
                sessionReused: Boolean(entry.session_reused),
              },
              entry.event,
            ),
          );
        }
      }

      for (const [taskId, runs] of runsByTask) {
        const derived = derivedByTask.get(taskId);
        if (!derived) continue;

        for (const run of runs) {
          if (run.runMeta) {
            for (const ev of run.events) {
              if (ev.kind === "usage") {
                sqlite.upsertUsageTurn({
                  run_id: run.runMeta.run_id,
                  turn_id: ev.turnId,
                  task_id: taskId,
                  agent: ev.agent,
                  model: ev.model,
                  input_tokens: ev.inputTokens,
                  cached_input_tokens: ev.cachedInputTokens ?? 0,
                  output_tokens: ev.outputTokens,
                  cache_write_tokens: ev.cacheWriteTokens ?? 0,
                  reasoning_tokens: ev.reasoningTokens ?? 0,
                  provider_cost_usd: ev.providerCostUsd ?? null,
                  cost_source: ev.costSource ?? null,
                  stage: run.runMeta.stage,
                  roster_role: run.runMeta.roster_role ?? null,
                  session_reused: run.runMeta.session_reused ? 1 : 0,
                  recorded_at: ev.at,
                });
              }
            }
          }

          if (
            derived.status === "running" &&
            derived.activeRunId !== null &&
            run.runMeta !== null &&
            run.runMeta.run_id === derived.activeRunId &&
            run.runMeta.contract_version === derived.contractVersion
          ) {
            const lastEvent = run.events.at(-1);
            const heartbeatAt = lastEvent ? lastEvent.at : run.runMeta.started_at;
            sqlite.acquireStageLease({
              task_id: taskId,
              run_id: run.runMeta.run_id,
              stage: run.runMeta.stage,
              round: run.runMeta.round,
              contract_version: run.runMeta.contract_version,
              session_ref: JSON.stringify(run.runMeta.session_ref),
              started_at: run.runMeta.started_at,
              heartbeat_at: heartbeatAt,
            });
            if (run.hasReceipt) {
              sqlite.completeStageLease(
                taskId,
                run.runMeta.run_id,
                run.runMeta.contract_version,
                heartbeatAt,
              );
            }
          }
        }
      }

      for (const [taskId, derived] of derivedByTask) {
        if (derived.status === "done") {
          const digestJson = computeDoneDigestJson(paths, sqlite, taskId);
          if (digestJson !== null) {
            sqlite.updateTaskStatusAndPriority(taskId, {
              done_digest_json: digestJson,
              updated_at: derived.updatedAt,
            });
          }
        }
      }

      for (const entry of hostLocksToRestore) {
        const lockRes = sqlite.acquireHostPathLocks(
          entry.taskId,
          entry.canonicalPaths,
          entry.lockedAt,
        );
        if (!lockRes.acquired) {
          throw new Error(
            `Conflicting host_path_locks during rebuild for task "${entry.taskId}": ${JSON.stringify(lockRes.conflicts)}`,
          );
        }
      }
    });

    sqlite.prepareForAtomicMove();
    tmpSqlite = null;

    if (currentSqlite) {
      currentSqlite.close();
      onResetCurrent();
    }

    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.renameSync(tmpDbPath, dbPath);
    fs.rmSync(`${tmpDbPath}-wal`, { force: true });
    fs.rmSync(`${tmpDbPath}-shm`, { force: true });

    return new KilnSqliteIndex(dbPath);
  } catch (error) {
    if (tmpSqlite) {
      try {
        tmpSqlite.close();
      } catch {
        // Ignore secondary close errors during cleanup.
      }
    }
    for (const cleanupPath of [tmpDbPath, `${tmpDbPath}-wal`, `${tmpDbPath}-shm`]) {
      try {
        fs.rmSync(cleanupPath, { force: true });
      } catch {
        // Preserve primary rebuild error if temporary file cleanup fails.
      }
    }
    throw error;
  }
}

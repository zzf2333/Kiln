import fs from "node:fs";
import {
  AcceptVerificationReportSchema,
  DoneCardEvidenceDigestSchema,
  GateReportSchema,
  RunMetaSchema,
  type DoneCardEvidenceDigest,
} from "@kiln/protocol";
import { readYamlOptional } from "./fs-atomic.js";
import { assertSafeSegment, type KilnPaths } from "./paths.js";
import type { KilnSqliteIndex } from "./sqlite.js";

/**
 * Computes compact gate/evidence/cache summary for a finished (`done`) task from disk facts
 * and already-indexed token totals.
 */
export function computeDoneCardDigest(
  store: { paths: KilnPaths },
  taskId: string,
  taskUsage: { inputTokens: number; cachedInputTokens: number },
): DoneCardEvidenceDigest | undefined {
  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return undefined;
  }
  const dirNames = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => assertSafeSegment(e.name, "runDirName"))
    .sort((a, b) => a.localeCompare(b));

  let gatePassed = true;
  let hasGate = false;
  let evidenceCount = 0;

  for (let i = dirNames.length - 1; i >= 0; i -= 1) {
    const dir = dirNames[i]!;
    if (!hasGate) {
      const gate = readYamlOptional(store.paths.gateYaml(taskId, dir), GateReportSchema);
      if (gate) {
        hasGate = true;
        gatePassed =
          gate.schema_ok && gate.scope_ok && gate.artifacts_ok && gate.accept_exit_code === 0;
      }
    }
    if (evidenceCount === 0) {
      const acceptReport = readYamlOptional(
        store.paths.runAcceptReportYaml(taskId, dir),
        AcceptVerificationReportSchema,
      );
      if (acceptReport) {
        evidenceCount = acceptReport.evidence_files.filter((f) => f.valid).length;
      }
    }
    if (hasGate && evidenceCount > 0) {
      break;
    }
  }

  if (!hasGate && evidenceCount === 0 && taskUsage.cachedInputTokens <= 0) {
    return undefined;
  }

  const cacheSavedPct =
    taskUsage.inputTokens > 0 && taskUsage.cachedInputTokens > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((taskUsage.cachedInputTokens / taskUsage.inputTokens) * 100)),
        )
      : undefined;

  return {
    gate_passed: gatePassed,
    evidence_count: evidenceCount,
    ...(cacheSavedPct !== undefined ? { cache_saved_pct: cacheSavedPct } : {}),
  };
}

/**
 * Parses persisted `tasks_index.done_digest_json` without touching disk.
 */
export function parseStoredDoneDigest(
  rawJson: string | null | undefined,
): DoneCardEvidenceDigest | undefined {
  if (!rawJson) {
    return undefined;
  }
  try {
    const parsed = DoneCardEvidenceDigestSchema.safeParse(JSON.parse(rawJson) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Serializes `DoneCardEvidenceDigest` for `tasks_index.done_digest_json`, or `null` if none.
 */
export function computeDoneDigestJson(
  paths: KilnPaths,
  sqlite: Pick<KilnSqliteIndex, "getTaskTotalTokens">,
  taskId: string,
): string | null {
  const usage = sqlite.getTaskTotalTokens(taskId);
  const digest = computeDoneCardDigest({ paths }, taskId, {
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.cached_input_tokens,
  });
  return digest ? JSON.stringify(digest) : null;
}

function readLatestAgentModelFromRuns(
  paths: KilnPaths,
  taskId: string,
): { agent: string; model: string } | null {
  const runsDir = paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return null;
  }
  const dirNames = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => assertSafeSegment(e.name, "runDirName"))
    .sort((a, b) => a.localeCompare(b));
  for (let i = dirNames.length - 1; i >= 0; i -= 1) {
    const meta = readYamlOptional(paths.runYaml(taskId, dirNames[i]!), RunMetaSchema);
    if (meta) {
      return { agent: meta.agent, model: meta.model };
    }
  }
  return null;
}

/**
 * One-shot startup backfill for existing `done` / historical rows created before derived columns existed.
 */
export function backfillMissingDoneDigests(paths: KilnPaths, sqlite: KilnSqliteIndex): void {
  const rows = sqlite.listTaskIndices();
  const missing = rows.filter(
    (row) =>
      (row.status === "done" && row.done_digest_json === null) ||
      (row.status !== "queued" && (row.last_agent === null || row.last_model === null)),
  );
  if (missing.length === 0) {
    return;
  }
  sqlite.transaction(() => {
    for (const row of missing) {
      const digestJson =
        row.status === "done" && row.done_digest_json === null
          ? computeDoneDigestJson(paths, sqlite, row.id)
          : undefined;
      const latestRun =
        row.last_agent === null || row.last_model === null
          ? readLatestAgentModelFromRuns(paths, row.id)
          : null;
      if ((digestJson !== undefined && digestJson !== null) || latestRun !== null) {
        sqlite.updateTaskStatusAndPriority(row.id, {
          ...(digestJson !== undefined && digestJson !== null
            ? { done_digest_json: digestJson }
            : {}),
          ...(latestRun ? { last_agent: latestRun.agent, last_model: latestRun.model } : {}),
          updated_at: row.updated_at,
        });
      }
    }
  });
}

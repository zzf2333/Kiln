import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  PricingConfigSchema,
  RunEventSchema,
  RunMetaSchema,
  SpaceConfigSchema,
  StateEventSchema,
  TaskCardSchema,
  type AcceptVerificationReport,
  type GateReport,
  type PricingConfig,
  type RunEvent,
  type RunMeta,
  type SpaceConfig,
  type StageId,
  type StateEvent,
  type TaskCard,
} from "@kiln/protocol";
import { assertSafeSegment, KilnPaths } from "./paths.js";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite-driver.js";
import type { TaskIndexRow, UsageTurnRow } from "./sqlite-schema.js";
import { ChatUsageDiskEntrySchema } from "./task-projection.js";

const BoardDiskEntrySchema = z.object({
  seq: z.number().int().positive(),
  at: z.string().trim().min(1),
  stage: z.string().trim().min(1),
  role: z.string().trim().min(1).optional(),
  run_id: z.string().trim().min(1).optional(),
  kind: z.string().trim().min(1),
  status: z.enum(["ok", "fail", "info"]),
  summary: z.string().trim().min(1),
  refs: z.array(z.string().trim().min(1)).optional(),
  details: z.array(z.string().trim().min(1)).optional(),
});
export type DiagnoseBoardEntry = z.infer<typeof BoardDiskEntrySchema>;

export interface ProviderSessionCompaction {
  timestampMs: number;
  tokensBefore?: number;
}

export interface DiagnosedRunDiskData {
  runDirName: string;
  runMeta: RunMeta | null;
  events: RunEvent[];
  gate: GateReport | null;
  acceptReport: AcceptVerificationReport | null;
  receiptRaw: string | null;
  handoffHeader: string | null;
  rateLimited: boolean;
  providerSessionCompactions: ProviderSessionCompaction[] | null;
}

export interface ChatUsageDiskRecord {
  run_id: string;
  task_id: string;
  stage: StageId | null;
  roster_role: string | null;
  session_reused: boolean;
  event: Extract<RunEvent, { kind: "usage" }>;
}

export interface SqliteDiagnoseCrossCheck {
  available: boolean;
  taskRow: TaskIndexRow | null;
  usageTurnCount: number;
  chatOverheadTurns: UsageTurnRow[];
}

export interface TaskDiagnoseDiskBundle {
  kilnHome: string;
  taskId: string;
  card: TaskCard;
  stateEvents: StateEvent[];
  boardEntries: DiagnoseBoardEntry[];
  runs: DiagnosedRunDiskData[];
  chatUsageEntries: ChatUsageDiskRecord[];
  pricing: PricingConfig | null;
  space: SpaceConfig | null;
  worktreePath: string | null;
  hasActiveFrozenProbes: boolean;
  warnings: string[];
  sqliteCrossCheck: SqliteDiagnoseCrossCheck;
}

function readTextOptional(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function readYamlSafe<T>(
  filePath: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  warnings: string[],
  label: string,
): T | null {
  const raw = readTextOptional(filePath);
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    warnings.push(
      `Failed to parse YAML (${label}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  const res = schema.safeParse(parsed);
  if (!res.success) {
    warnings.push(
      `Schema validation warning (${label}): ${res.error.issues[0]?.message ?? "invalid"}`,
    );
    return null;
  }
  return res.data;
}

function readNdjsonResilient<T>(
  filePath: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  warnings: string[],
  label: string,
): T[] {
  const content = readTextOptional(filePath);
  if (content === null) {
    return [];
  }

  const rawLines = content.split(/\r?\n/);
  let lastNonEmptyIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i -= 1) {
    if ((rawLines[i] ?? "").trim().length > 0) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  const items: T[] = [];
  let skippedInvalidCount = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line === undefined || line.trim().length === 0) {
      continue;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(line);
    } catch {
      if (i === lastNonEmptyIdx) {
        warnings.push(`Ignored truncated trailing NDJSON line in ${label}`);
      } else {
        skippedInvalidCount += 1;
      }
      continue;
    }

    const res = schema.safeParse(rawJson);
    if (!res.success) {
      if (i === lastNonEmptyIdx) {
        warnings.push(`Ignored invalid trailing NDJSON record in ${label}`);
      } else {
        skippedInvalidCount += 1;
      }
      continue;
    }

    items.push(res.data);
  }

  if (skippedInvalidCount > 0) {
    warnings.push(`Skipped ${skippedInvalidCount} malformed NDJSON line(s) in ${label}`);
  }

  return items;
}

function readHandoffHeader(handoffPath: string): string | null {
  const raw = readTextOptional(handoffPath);
  if (raw === null) {
    return null;
  }
  return raw.split(/\r?\n/).slice(0, 6).join("\n");
}

function resolveProviderSessionPath(
  paths: KilnPaths,
  runMeta: RunMeta | null,
  events: readonly RunEvent[],
): string | null {
  let rawPath = runMeta?.session_ref?.meta?.providerSessionPath;
  let sessionId = runMeta?.session_ref?.meta?.providerSessionId;

  if (!rawPath || !sessionId) {
    for (const ev of events) {
      if (ev.kind === "session_bound") {
        if (!rawPath && ev.providerSessionPath) {
          rawPath = ev.providerSessionPath;
        }
        if (!sessionId && ev.providerSessionId) {
          sessionId = ev.providerSessionId;
        }
        if (rawPath && sessionId) break;
      }
    }
  }

  if (rawPath && fs.existsSync(rawPath)) {
    return rawPath;
  }

  const piSessionsDir = path.join(paths.agentHome("pi"), "sessions");
  if (rawPath) {
    const byBasename = path.join(piSessionsDir, path.basename(rawPath));
    if (fs.existsSync(byBasename)) {
      return byBasename;
    }
  }

  if (sessionId && fs.existsSync(piSessionsDir)) {
    try {
      const suffix = `_${sessionId}.jsonl`;
      for (const entry of fs.readdirSync(piSessionsDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(suffix)) {
          return path.join(piSessionsDir, entry.name);
        }
      }
    } catch {
      // Best-effort lookup only.
    }
  }

  return null;
}

function parseProviderSessionCompactions(
  sessionPath: string,
  cache: Map<string, ProviderSessionCompaction[]>,
): ProviderSessionCompaction[] {
  const cached = cache.get(sessionPath);
  if (cached !== undefined) {
    return cached;
  }

  const content = readTextOptional(sessionPath);
  if (content === null) {
    cache.set(sessionPath, []);
    return [];
  }

  const compactions: ProviderSessionCompaction[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const rec = obj as Record<string, unknown>;
    if (rec.type !== "compaction") continue;

    let timestampMs = NaN;
    if (typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp)) {
      timestampMs = rec.timestamp;
    } else if (typeof rec.timestamp === "string") {
      timestampMs = Date.parse(rec.timestamp);
    }
    if (!Number.isFinite(timestampMs)) continue;

    const tokensBefore =
      typeof rec.tokensBefore === "number" &&
      Number.isInteger(rec.tokensBefore) &&
      rec.tokensBefore >= 0
        ? rec.tokensBefore
        : undefined;

    compactions.push({
      timestampMs,
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    });
  }

  cache.set(sessionPath, compactions);
  return compactions;
}

function hasActiveFrozenProbesOnDisk(paths: KilnPaths, taskId: string): boolean {
  const manifestRaw = readTextOptional(paths.acceptProbeManifestYaml(taskId));
  if (manifestRaw === null) {
    return false;
  }
  try {
    const parsed = parseYaml(manifestRaw) as { entries?: unknown } | null;
    return Boolean(parsed && Array.isArray(parsed.entries) && parsed.entries.length > 0);
  } catch {
    return false;
  }
}

function readSqliteCrossCheckReadOnly(
  paths: KilnPaths,
  taskId: string,
  warnings: string[],
): SqliteDiagnoseCrossCheck {
  const empty: SqliteDiagnoseCrossCheck = {
    available: false,
    taskRow: null,
    usageTurnCount: 0,
    chatOverheadTurns: [],
  };

  if (!fs.existsSync(paths.indexSqlite)) {
    return empty;
  }

  let db: SqliteDatabase | null = null;
  try {
    // Use immutable=1 URI with readOnly=true so SQLite never creates or touches -wal/-shm files.
    const uri = `${pathToFileURL(paths.indexSqlite).href}?immutable=1`;
    db = openSqliteDatabase(uri, { readOnly: true });

    const taskStmt = db.prepare(`SELECT * FROM tasks_index WHERE id = ?`);
    let taskRow: TaskIndexRow | null = null;
    try {
      taskRow = (taskStmt.get(taskId) as TaskIndexRow | undefined) ?? null;
    } finally {
      taskStmt.finalize();
    }

    const countStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM usage_turns WHERE task_id = ?`);
    let usageTurnCount = 0;
    try {
      const row = countStmt.get(taskId) as { cnt?: unknown } | undefined;
      usageTurnCount = typeof row?.cnt === "number" ? row.cnt : Number(row?.cnt ?? 0);
    } finally {
      countStmt.finalize();
    }

    const chatStmt = db.prepare(
      `SELECT * FROM usage_turns WHERE task_id = ? AND stage IS NULL ORDER BY recorded_at ASC, run_id ASC, turn_id ASC`,
    );
    let chatOverheadTurns: UsageTurnRow[] = [];
    try {
      chatOverheadTurns = chatStmt.all(taskId) as unknown as UsageTurnRow[];
    } finally {
      chatStmt.finalize();
    }

    return {
      available: true,
      taskRow,
      usageTurnCount,
      chatOverheadTurns,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`SQLite read-only cross-check unavailable (using disk files): ${msg}`);
    return empty;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only fallback.
    }
  }
}

/**
 * Loads all task artifacts from disk strictly read-only (zero writes, zero SQLite WAL/SHM creation),
 * with optional immutable read-only `index.sqlite` cross-check.
 */
export function readTaskDiagnoseDiskBundle(
  kilnHomeInput: string | undefined,
  taskIdInput: string,
): TaskDiagnoseDiskBundle {
  const paths = new KilnPaths(kilnHomeInput);
  const taskId = assertSafeSegment(taskIdInput, "taskId");
  const cardPath = paths.cardYaml(taskId);
  if (!fs.existsSync(cardPath)) {
    throw new Error(`Task "${taskId}" not found at ${cardPath}`);
  }

  const warnings: string[] = [];
  const cardRaw = readTextOptional(cardPath);
  if (cardRaw === null) {
    throw new Error(`Task "${taskId}" not found at ${cardPath}`);
  }
  const card = TaskCardSchema.parse(parseYaml(cardRaw));

  const stateEvents = readNdjsonResilient(
    paths.stateEventsNdjson(taskId),
    StateEventSchema,
    warnings,
    `${taskId}/state_events.ndjson`,
  );

  const boardEntries = readNdjsonResilient(
    path.join(paths.taskDir(taskId), "board.ndjson"),
    BoardDiskEntrySchema,
    warnings,
    `${taskId}/board.ndjson`,
  );

  const runsDir = paths.runsDir(taskId);
  const runDirNames = fs.existsSync(runsDir)
    ? fs
        .readdirSync(runsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => assertSafeSegment(e.name, "runDirName"))
        .sort()
    : [];

  const sessionCache = new Map<string, ProviderSessionCompaction[]>();
  const runs: DiagnosedRunDiskData[] = [];

  for (const runDirName of runDirNames) {
    const runMeta = readYamlSafe(
      paths.runYaml(taskId, runDirName),
      RunMetaSchema,
      warnings,
      `${taskId}/runs/${runDirName}/RUN.yaml`,
    );
    const events = readNdjsonResilient(
      paths.runEventsNdjson(taskId, runDirName),
      RunEventSchema,
      warnings,
      `${taskId}/runs/${runDirName}/events.ndjson`,
    );
    const gate = readYamlSafe(
      paths.gateYaml(taskId, runDirName),
      GateReportSchema,
      warnings,
      `${taskId}/runs/${runDirName}/GATE.yaml`,
    );
    const acceptReport = readYamlSafe(
      paths.runAcceptReportYaml(taskId, runDirName),
      AcceptVerificationReportSchema,
      warnings,
      `${taskId}/runs/${runDirName}/ACCEPT_REPORT.yaml`,
    );
    const receiptRaw = readTextOptional(paths.receiptMd(taskId, runDirName));
    const handoffHeader = readHandoffHeader(paths.handoffMd(taskId, runDirName));
    const rateLimited = fs.existsSync(path.join(paths.runDir(taskId, runDirName), "RATE_LIMITED"));

    const sessionPath = resolveProviderSessionPath(paths, runMeta, events);
    const providerSessionCompactions =
      sessionPath !== null ? parseProviderSessionCompactions(sessionPath, sessionCache) : null;

    runs.push({
      runDirName,
      runMeta,
      events,
      gate,
      acceptReport,
      receiptRaw,
      handoffHeader,
      rateLimited,
      providerSessionCompactions,
    });
  }

  const allChatUsage = readNdjsonResilient(
    paths.chatUsageNdjson,
    ChatUsageDiskEntrySchema,
    warnings,
    "usage/chat-usage.ndjson",
  );
  const chatUsageEntries: ChatUsageDiskRecord[] = [];
  for (const entry of allChatUsage) {
    if (entry.task_id === taskId && entry.event.kind === "usage") {
      chatUsageEntries.push({
        run_id: entry.run_id,
        task_id: entry.task_id,
        stage: entry.stage ?? null,
        roster_role: entry.roster_role ?? null,
        session_reused: Boolean(entry.session_reused),
        event: entry.event,
      });
    }
  }

  const pricing = readYamlSafe(
    paths.configFile("pricing"),
    PricingConfigSchema,
    warnings,
    "config/pricing.yaml",
  );
  const space = readYamlSafe(
    paths.spaceFile(card.space),
    SpaceConfigSchema,
    warnings,
    `spaces/${card.space}/space.yaml`,
  );

  const candidateWorktree = path.join(paths.workspaceDir(taskId), "worktree");
  const worktreePath = fs.existsSync(candidateWorktree) ? candidateWorktree : null;
  const hasActiveFrozenProbes = hasActiveFrozenProbesOnDisk(paths, taskId);
  const sqliteCrossCheck = readSqliteCrossCheckReadOnly(paths, taskId, warnings);

  return {
    kilnHome: paths.home,
    taskId,
    card,
    stateEvents,
    boardEntries,
    runs,
    chatUsageEntries,
    pricing,
    space,
    worktreePath,
    hasActiveFrozenProbes,
    warnings,
    sqliteCrossCheck,
  };
}

/**
 * Discovers all descendant child task IDs under `<kilnHome>/tasks/*` whose `card.parent`
 * links recursively to `parentTaskId`, cycle-guarded and purely read-only.
 */
export function discoverChildTaskIdsReadOnly(
  kilnHomeInput: string | undefined,
  parentTaskId: string,
): string[] {
  const paths = new KilnPaths(kilnHomeInput);
  const rootParent = assertSafeSegment(parentTaskId, "taskId");
  if (!fs.existsSync(paths.tasksDir)) {
    return [];
  }

  const childrenByParent = new Map<string, string[]>();
  for (const entry of fs.readdirSync(paths.tasksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    let childId: string;
    try {
      childId = assertSafeSegment(entry.name, "taskId");
    } catch {
      continue;
    }
    const raw = readTextOptional(paths.cardYaml(childId));
    if (raw === null) continue;
    try {
      const parsed = parseYaml(raw) as { id?: unknown; parent?: unknown } | null;
      if (!parsed || typeof parsed !== "object") continue;
      const parentVal =
        typeof parsed.parent === "string" && parsed.parent.length > 0 ? parsed.parent : null;
      if (parentVal === null) continue;
      const effectiveId =
        typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : childId;
      const list = childrenByParent.get(parentVal) ?? [];
      list.push(effectiveId);
      childrenByParent.set(parentVal, list);
    } catch {
      continue;
    }
  }

  for (const list of childrenByParent.values()) {
    list.sort();
  }

  const result: string[] = [];
  const visited = new Set<string>([rootParent]);
  const queue: string[] = [...(childrenByParent.get(rootParent) ?? [])];

  while (queue.length > 0) {
    const nextId = queue.shift()!;
    if (visited.has(nextId)) continue;
    visited.add(nextId);
    result.push(nextId);
    const grandChildren = childrenByParent.get(nextId);
    if (grandChildren) {
      queue.push(...grandChildren);
    }
  }

  return result;
}

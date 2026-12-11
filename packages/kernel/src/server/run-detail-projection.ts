import fs from "node:fs";
import path from "node:path";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  RunEventSchema,
  RunMetaSchema,
  type AcceptVerificationReport,
  type GateReport,
  type PricingConfig,
  type RunEvent,
  type RunMeta,
  type TaskCard,
  type TaskStatus,
} from "@kiln/protocol";
import {
  assertSafeSegment,
  readNdjsonValidated,
  readYamlOptional,
  type KilnStore,
  type UsageTurnRow,
} from "../store/index.js";
import { buildRunOverviewSummary } from "./tui-launcher.js";

const MAX_CACHE_ENTRIES = 256;
const MAX_COMPACT_MESSAGE_CHARS = 600;
const MAX_COMPACT_TOOL_EVENTS_HISTORICAL = 40;
const MAX_COMPACT_TOOL_EVENTS_LATEST = 100;

interface CachedRunFiles {
  fingerprint: string;
  meta: RunMeta | null;
  handoff: string | null;
  receipt: string | null;
  gate: GateReport | null;
  acceptReport: AcceptVerificationReport | null;
  events: RunEvent[];
  compactHistoricalEvents: RunEvent[];
  compactLatestEvents: RunEvent[];
  startedAt: string | undefined;
  endedAt: string | null;
}

const runProjectionCache = new Map<string, CachedRunFiles>();

function statFileStamp(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return "0:0";
    }
    throw err;
  }
}

function readOptionalText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Compacts raw `RunEvent[]` for lightweight Web UI detail hydration while preserving
 * every signal consumed by stage ledgers, burn steps, stall banners, and context-window bars.
 */
export function compactRunEventsForDetail(
  fullEvents: readonly RunEvent[],
  isLatestRun: boolean,
): RunEvent[] {
  if (fullEvents.length === 0) return [];

  let lastContextWindowIdx = -1;
  for (let i = fullEvents.length - 1; i >= 0; i -= 1) {
    if (fullEvents[i]!.kind === "context_window") {
      lastContextWindowIdx = i;
      break;
    }
  }

  const maxToolEvents = isLatestRun
    ? MAX_COMPACT_TOOL_EVENTS_LATEST
    : MAX_COMPACT_TOOL_EVENTS_HISTORICAL;

  // Identify indices of the last `maxToolEvents` tool events so early tool spam is trimmed
  // while recent tool steps stay intact for summaries and live burn rendering.
  const keptToolIndices = new Set<number>();
  let seenTools = 0;
  for (let i = fullEvents.length - 1; i >= 0 && seenTools < maxToolEvents; i -= 1) {
    if (fullEvents[i]!.kind === "tool") {
      keptToolIndices.add(i);
      seenTools += 1;
    }
  }

  const out: RunEvent[] = [];
  for (let i = 0; i < fullEvents.length; i += 1) {
    const ev = fullEvents[i]!;
    const isAnchor = i === 0;

    if (ev.kind === "usage" && !isAnchor) {
      continue;
    }
    if (ev.kind === "context_window" && i !== lastContextWindowIdx && !isAnchor) {
      continue;
    }
    if (ev.kind === "thinking") {
      const prev = out[out.length - 1];
      if (prev && prev.kind === "thinking") {
        out[out.length - 1] = {
          ...ev,
          chars: (prev.chars ?? 0) + (ev.chars ?? 0),
        };
      } else {
        out.push({ ...ev });
      }
      continue;
    }
    if (ev.kind === "message" && ev.delta) {
      const prev = out[out.length - 1];
      if (prev && prev.kind === "message") {
        const combined = `${prev.text}${ev.text}`;
        out[out.length - 1] = {
          ...prev,
          at: ev.at,
          text:
            combined.length > MAX_COMPACT_MESSAGE_CHARS
              ? combined.slice(-MAX_COMPACT_MESSAGE_CHARS)
              : combined,
        };
      } else {
        out.push({
          ...ev,
          text:
            ev.text.length > MAX_COMPACT_MESSAGE_CHARS
              ? ev.text.slice(-MAX_COMPACT_MESSAGE_CHARS)
              : ev.text,
        });
      }
      continue;
    }
    if (ev.kind === "tool") {
      if (!isAnchor && !keptToolIndices.has(i)) {
        continue;
      }
      if (ev.phase === "end" && ev.detail !== undefined && ev.detail.length > 240) {
        const { detail: _omitted, ...rest } = ev;
        out.push(rest);
      } else {
        out.push({ ...ev });
      }
      continue;
    }
    out.push({ ...ev });
  }

  return out;
}

function readCachedRunFiles(store: KilnStore, taskId: string, runDirName: string): CachedRunFiles {
  const safeTaskId = assertSafeSegment(taskId, "taskId");
  const safeDir = assertSafeSegment(runDirName, "runDirName");
  const absRunDir = path.resolve(store.paths.runDir(safeTaskId, safeDir));

  const runYamlPath = store.paths.runYaml(safeTaskId, safeDir);
  const handoffPath = store.paths.handoffMd(safeTaskId, safeDir);
  const receiptPath = store.paths.receiptMd(safeTaskId, safeDir);
  const gatePath = store.paths.gateYaml(safeTaskId, safeDir);
  const acceptReportPath = store.paths.runAcceptReportYaml(safeTaskId, safeDir);
  const eventsPath = store.paths.runEventsNdjson(safeTaskId, safeDir);

  const fingerprint = [
    statFileStamp(runYamlPath),
    statFileStamp(handoffPath),
    statFileStamp(receiptPath),
    statFileStamp(gatePath),
    statFileStamp(acceptReportPath),
    statFileStamp(eventsPath),
  ].join("|");

  const existing = runProjectionCache.get(absRunDir);
  if (existing && existing.fingerprint === fingerprint) {
    // Refresh LRU order
    runProjectionCache.delete(absRunDir);
    runProjectionCache.set(absRunDir, existing);
    return existing;
  }

  const meta = readYamlOptional(runYamlPath, RunMetaSchema);
  const handoff = readOptionalText(handoffPath);
  const receipt = readOptionalText(receiptPath);
  const gate = readYamlOptional(gatePath, GateReportSchema);
  const acceptReport = readYamlOptional(acceptReportPath, AcceptVerificationReportSchema);
  const events = readNdjsonValidated(eventsPath, RunEventSchema);
  const exitEv = [...events].reverse().find((e) => e.kind === "exit");

  const entry: CachedRunFiles = {
    fingerprint,
    meta,
    handoff,
    receipt,
    gate,
    acceptReport,
    events,
    compactHistoricalEvents: compactRunEventsForDetail(events, false),
    compactLatestEvents: compactRunEventsForDetail(events, true),
    startedAt: meta?.started_at ?? events[0]?.at,
    endedAt: exitEv ? exitEv.at : null,
  };

  runProjectionCache.set(absRunDir, entry);
  if (runProjectionCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = runProjectionCache.keys().next().value;
    if (oldestKey !== undefined) {
      runProjectionCache.delete(oldestKey);
    }
  }
  return entry;
}

export function loadProjectedTaskRuns(params: {
  store: KilnStore;
  taskId: string;
  card: TaskCard;
  usageTurns: readonly UsageTurnRow[];
  pricing: PricingConfig | null;
  activeRunId: string | null;
  taskStatus: TaskStatus;
  spaceRepoPath?: string;
  compact: boolean;
}): {
  runs: Array<Record<string, unknown>>;
  runMetas: RunMeta[];
  latestMeta: RunMeta | null;
} {
  const { store, taskId, card, usageTurns, pricing, activeRunId, taskStatus, spaceRepoPath } =
    params;
  const runs: Array<Record<string, unknown>> = [];
  const runMetas: RunMeta[] = [];
  let latestMeta: RunMeta | null = null;

  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return { runs, runMetas, latestMeta };
  }

  const dirNames = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => assertSafeSegment(entry.name, "runDirName"))
    .sort((a, b) => a.localeCompare(b));

  for (let idx = 0; idx < dirNames.length; idx += 1) {
    const runDirName = dirNames[idx]!;
    const isLatest = idx === dirNames.length - 1;
    const cached = readCachedRunFiles(store, taskId, runDirName);
    if (cached.meta) {
      latestMeta = cached.meta;
      runMetas.push(cached.meta);
    }

    const overview = buildRunOverviewSummary({
      card,
      meta: cached.meta,
      receipt: cached.receipt,
      gate: cached.gate,
      events: cached.events,
      usageTurns: [...usageTurns],
      pricing,
      dirName: runDirName,
      activeRunId,
      taskStatus,
      spaceRepoPath,
    });

    const compactEvents = isLatest ? cached.compactLatestEvents : cached.compactHistoricalEvents;
    const exposedEvents = params.compact ? [...compactEvents] : [...cached.events];

    runs.push({
      dirName: runDirName,
      meta: cached.meta,
      handoff: params.compact ? null : cached.handoff,
      hasHandoff: cached.handoff !== null && cached.handoff.length > 0,
      receipt: cached.receipt,
      gate: cached.gate,
      ...(cached.acceptReport ? { acceptReport: cached.acceptReport } : {}),
      events: exposedEvents,
      eventsCount: cached.events.length,
      eventsTruncated: params.compact && compactEvents.length < cached.events.length,
      ...(cached.startedAt ? { startedAt: cached.startedAt } : {}),
      endedAt: cached.endedAt,
      ...overview,
    });
  }

  return { runs, runMetas, latestMeta };
}

export function loadRawTaskRun(
  store: KilnStore,
  taskId: string,
  runDirName: string,
): {
  dirName: string;
  handoff: string | null;
  receipt: string | null;
  events: RunEvent[];
  eventsCount: number;
} | null {
  const safeTaskId = assertSafeSegment(taskId, "taskId");
  const safeDir = assertSafeSegment(runDirName, "runDirName");
  const absRunDir = store.paths.runDir(safeTaskId, safeDir);
  if (!fs.existsSync(absRunDir)) {
    return null;
  }
  const cached = readCachedRunFiles(store, safeTaskId, safeDir);
  return {
    dirName: safeDir,
    handoff: cached.handoff,
    receipt: cached.receipt,
    events: [...cached.events],
    eventsCount: cached.events.length,
  };
}

export function resolveRawTaskRunHttpResult(
  store: KilnStore,
  taskId: string,
  rawDirName: string,
):
  | { status: 200; body: NonNullable<ReturnType<typeof loadRawTaskRun>> }
  | { status: 400 | 404; body: { error: string; message: string } } {
  let dirName: string;
  try {
    dirName = assertSafeSegment(rawDirName, "runDirName");
  } catch (err) {
    return {
      status: 400,
      body: {
        error: "invalid_run_dir",
        message: err instanceof Error ? err.message : "Invalid runDirName",
      },
    };
  }
  const rawRun = loadRawTaskRun(store, taskId, dirName);
  if (!rawRun) {
    return {
      status: 404,
      body: { error: "run_not_found", message: `Run "${dirName}" not found for task "${taskId}"` },
    };
  }
  return { status: 200, body: rawRun };
}

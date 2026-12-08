import path from "node:path";
import { ROLE_IDS, STAGE_IDS } from "@kiln/protocol";
import { z } from "zod";
import { appendNdjsonLine, readNdjsonValidated } from "../store/fs-atomic.js";

export const TASK_BOARD_FILENAME = "board.ndjson";

export const TASK_BOARD_STAGES = [...STAGE_IDS, "gate", "system"] as const;
export type TaskBoardStage = (typeof TASK_BOARD_STAGES)[number];

export const TASK_BOARD_ROLES = [...ROLE_IDS, "kernel"] as const;
export type TaskBoardRole = (typeof TASK_BOARD_ROLES)[number];

export const TASK_BOARD_KINDS = [
  "plan",
  "implement",
  "gate",
  "accept",
  "review",
  "advise",
  "decision",
] as const;
export type TaskBoardKind = (typeof TASK_BOARD_KINDS)[number];

export const TASK_BOARD_STATUSES = ["ok", "fail", "info"] as const;
export type TaskBoardStatus = (typeof TASK_BOARD_STATUSES)[number];

export const TaskBoardEntrySchema = z.object({
  seq: z.number().int().positive(),
  at: z.string().trim().min(1),
  stage: z.enum(TASK_BOARD_STAGES),
  role: z.enum(TASK_BOARD_ROLES).optional(),
  run_id: z.string().trim().min(1).optional(),
  kind: z.enum(TASK_BOARD_KINDS),
  status: z.enum(TASK_BOARD_STATUSES),
  summary: z.string().trim().min(1),
  refs: z.array(z.string().trim().min(1)).optional(),
  details: z.array(z.string().trim().min(1)).optional(),
});
export type TaskBoardEntry = z.infer<typeof TaskBoardEntrySchema>;

export const TaskBoardEntryInputSchema = TaskBoardEntrySchema.omit({
  seq: true,
  at: true,
}).extend({
  at: z.string().trim().min(1).optional(),
});
export type TaskBoardEntryInput = z.input<typeof TaskBoardEntryInputSchema>;

export interface ReadTaskBoardOptions {
  /** Return only entries with `entry.seq > sinceSeq`. */
  sinceSeq?: number;
  /**
   * Maximum number of entries to return.
   * When `sinceSeq` is provided, takes the oldest `limit` entries after `sinceSeq`;
   * otherwise takes the most recent `limit` entries (still ordered ascending by `seq`).
   */
  limit?: number;
}

export interface FormatTaskBoardDigestOptions {
  /** Hard character cap for the formatted digest (default: 4_000). */
  maxChars?: number;
  /** Maximum number of recent entries to consider before folding older ones. */
  maxEntries?: number;
  /** Optional path to `<taskDir>/board.ndjson` for on-demand expansion pointers. */
  diskPath?: string;
}

const DEFAULT_DIGEST_MAX_CHARS = 4_000;
const MAX_DETAIL_LINES_PER_ENTRY = 3;
const MAX_DETAIL_LINE_CHARS = 180;

/**
 * Resolves the canonical append-only NDJSON path `<taskDir>/board.ndjson`.
 */
export function taskBoardPath(taskDir: string): string {
  return path.join(taskDir, TASK_BOARD_FILENAME);
}

function normalizeInlineText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

/**
 * Appends a validated entry to `<taskDir>/board.ndjson` with a strictly monotonic `#seq`.
 * Uses `appendNdjsonLine` (fsync-backed) so persisted entries comply with atomic persistence rules.
 */
export function appendTaskBoardEntry(
  taskDir: string,
  entryWithoutSeq: TaskBoardEntryInput,
): TaskBoardEntry {
  const parsedInput = TaskBoardEntryInputSchema.parse(entryWithoutSeq);
  const filePath = taskBoardPath(taskDir);
  const existing = readNdjsonValidated(filePath, TaskBoardEntrySchema);
  let maxSeq = 0;
  for (const item of existing) {
    if (item.seq > maxSeq) {
      maxSeq = item.seq;
    }
  }

  const record: TaskBoardEntry = TaskBoardEntrySchema.parse({
    seq: maxSeq + 1,
    at: parsedInput.at ?? new Date().toISOString(),
    stage: parsedInput.stage,
    ...(parsedInput.role !== undefined ? { role: parsedInput.role } : {}),
    ...(parsedInput.run_id !== undefined ? { run_id: parsedInput.run_id } : {}),
    kind: parsedInput.kind,
    status: parsedInput.status,
    summary: parsedInput.summary,
    ...(parsedInput.refs !== undefined && parsedInput.refs.length > 0
      ? { refs: parsedInput.refs }
      : {}),
    ...(parsedInput.details !== undefined && parsedInput.details.length > 0
      ? { details: parsedInput.details }
      : {}),
  });

  appendNdjsonLine(filePath, record);
  return record;
}

/**
 * Reads validated entries from `<taskDir>/board.ndjson` in ascending `#seq` order.
 * Returns `[]` when the board file does not exist yet.
 */
export function readTaskBoardEntries(
  taskDir: string,
  opts?: ReadTaskBoardOptions,
): TaskBoardEntry[] {
  const filePath = taskBoardPath(taskDir);
  const all = readNdjsonValidated(filePath, TaskBoardEntrySchema).sort((a, b) => a.seq - b.seq);

  const filtered =
    opts?.sinceSeq !== undefined ? all.filter((entry) => entry.seq > opts.sinceSeq!) : all;

  if (opts?.limit === undefined) {
    return filtered;
  }
  if (opts.limit <= 0) {
    return [];
  }
  if (opts.sinceSeq !== undefined) {
    return filtered.slice(0, opts.limit);
  }
  return filtered.slice(-opts.limit);
}

function formatEntryHeader(entry: TaskBoardEntry): string {
  const summary = normalizeInlineText(entry.summary);
  const refsPart =
    entry.refs && entry.refs.length > 0
      ? ` (refs: ${entry.refs.map((r) => normalizeInlineText(r)).join(", ")})`
      : "";
  return `#${entry.seq} [${entry.kind}/${entry.status}] ${summary}${refsPart}`;
}

function formatEntryBlock(entry: TaskBoardEntry, includeDetails: boolean): string {
  const header = formatEntryHeader(entry);
  if (!includeDetails || !entry.details || entry.details.length === 0) {
    return header;
  }
  const detailLines = entry.details
    .slice(0, MAX_DETAIL_LINES_PER_ENTRY)
    .map((line) => `  - ${truncateWithEllipsis(normalizeInlineText(line), MAX_DETAIL_LINE_CHARS)}`);
  const remaining = entry.details.length - detailLines.length;
  if (remaining > 0) {
    detailLines.push(`  - ... (+${remaining} more)`);
  }
  return [header, ...detailLines].join("\n");
}

function buildFoldNotice(folded: readonly TaskBoardEntry[], diskPath?: string): string {
  if (folded.length === 0) return "";
  const firstSeq = folded[0]!.seq;
  const lastSeq = folded[folded.length - 1]!.seq;
  const seqRange = firstSeq === lastSeq ? `#${firstSeq}` : `#${firstSeq}..#${lastSeq}`;
  return diskPath
    ? `[... 已折叠较早 ${folded.length} 条记录（${seqRange}），完整消息板按需读取：${diskPath} ...]`
    : `[... 已折叠较早 ${folded.length} 条记录（${seqRange}）...]`;
}

/**
 * Formats task board entries into crisp `#seq [kind/status] ... (refs: ...)` lines for HANDOFF.md
 * so downstream stages cite `#seq` references instead of duplicating multi-KB blobs.
 */
export function formatTaskBoardDigestForHandoff(
  entries: readonly TaskBoardEntry[],
  opts?: FormatTaskBoardDigestOptions,
): string {
  if (entries.length === 0) {
    return "";
  }
  const maxChars = opts?.maxChars ?? DEFAULT_DIGEST_MAX_CHARS;
  if (maxChars <= 0) {
    return "";
  }

  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const maxEntries = opts?.maxEntries;
  let candidateStartIdx = 0;
  if (maxEntries !== undefined) {
    if (maxEntries <= 0) {
      return "";
    }
    if (sorted.length > maxEntries) {
      candidateStartIdx = sorted.length - maxEntries;
    }
  }

  // Try full rendering (headers + bounded details) from candidateStartIdx first.
  const tryAssemble = (startIdx: number, detailsFromIdx: number): string => {
    const folded = sorted.slice(0, startIdx);
    const notice = buildFoldNotice(folded, opts?.diskPath);
    const blocks = sorted
      .slice(startIdx)
      .map((entry, offset) => formatEntryBlock(entry, startIdx + offset >= detailsFromIdx));
    return [notice, ...blocks].filter(Boolean).join("\n");
  };

  // 1. All candidates with details.
  const fullAttempt = tryAssemble(candidateStartIdx, candidateStartIdx);
  if (fullAttempt.length <= maxChars) {
    return fullAttempt;
  }

  // 2. Keep details only on the latest entry, compact headers for earlier candidates.
  const compactOlderDetailsAttempt = tryAssemble(candidateStartIdx, sorted.length - 1);
  if (compactOlderDetailsAttempt.length <= maxChars) {
    return compactOlderDetailsAttempt;
  }

  // 3. Compact headers only across all candidates.
  const headersOnlyAttempt = tryAssemble(candidateStartIdx, sorted.length);
  if (headersOnlyAttempt.length <= maxChars) {
    return headersOnlyAttempt;
  }

  // 4. Progressively fold oldest entries while keeping the newest entries intact.
  for (let startIdx = candidateStartIdx + 1; startIdx < sorted.length; startIdx += 1) {
    const withLatestDetail = tryAssemble(startIdx, sorted.length - 1);
    if (withLatestDetail.length <= maxChars) {
      return withLatestDetail;
    }
    const headersOnly = tryAssemble(startIdx, sorted.length);
    if (headersOnly.length <= maxChars) {
      return headersOnly;
    }
  }

  // 5. Even the newest entry alone exceeds maxChars: emit truncated newest entry (plus short notice if it fits).
  const newestHeader = formatEntryHeader(sorted[sorted.length - 1]!);
  if (sorted.length > 1) {
    const shortNotice = buildFoldNotice(sorted.slice(0, sorted.length - 1));
    const remainingForNewest = maxChars - shortNotice.length - 1;
    if (remainingForNewest >= 32) {
      return `${shortNotice}\n${truncateWithEllipsis(newestHeader, remainingForNewest)}`;
    }
  }
  return truncateWithEllipsis(newestHeader, maxChars);
}

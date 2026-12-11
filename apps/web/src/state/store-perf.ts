import type { RunEvent } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse } from "../api/types";

export const MAX_LIVE_RUN_EVENTS = 200;
export const MAX_UNPINNED_TASK_DETAILS = 16;
export const LIVE_USAGE_RELOAD_THROTTLE_MS = 10_000;
export const RUN_EVENT_BATCH_MS = 100;
const MAX_COALESCED_MESSAGE_CHARS = 4_000;

export interface LiveRatesSnapshot {
  ratesByTask: Record<string, number>;
  liveTotals: { costUsd: number; tokPerSec: number } | null;
}

export const EMPTY_LIVE_RATES: LiveRatesSnapshot = { ratesByTask: {}, liveTotals: null };
export const NOOP_UNSUBSCRIBE = (): void => {};

export function areLiveRatesEqual(
  prev: LiveRatesSnapshot,
  nextRates: Readonly<Record<string, number>>,
  nextTotals: { costUsd: number; tokPerSec: number } | null,
): boolean {
  if (
    (prev.liveTotals === null) !== (nextTotals === null) ||
    (prev.liveTotals &&
      nextTotals &&
      (prev.liveTotals.costUsd !== nextTotals.costUsd ||
        prev.liveTotals.tokPerSec !== nextTotals.tokPerSec))
  ) {
    return false;
  }
  const prevKeys = Object.keys(prev.ratesByTask);
  const nextKeys = Object.keys(nextRates);
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of nextKeys) {
    if (prev.ratesByTask[key] !== nextRates[key]) return false;
  }
  return true;
}

/**
 * Appends a streaming `RunEvent` into a bounded in-memory run event array:
 * - Coalesces consecutive `message(delta: true)` chunks into the previous message (capped at 4 KiB).
 * - Coalesces consecutive `thinking` heartbeats in place.
 * - Preserves `events[0]` (timestamp anchor) while keeping the newest tail up to `maxEvents`.
 */
export function appendCappedRunEvent(
  events: readonly RunEvent[],
  nextEvent: RunEvent,
  maxEvents = MAX_LIVE_RUN_EVENTS,
): RunEvent[] {
  if (events.length > 0) {
    const last = events[events.length - 1]!;
    if (nextEvent.kind === "message" && nextEvent.delta && last.kind === "message") {
      const mergedText =
        last.text.length >= MAX_COALESCED_MESSAGE_CHARS
          ? `${last.text.slice(-(MAX_COALESCED_MESSAGE_CHARS - nextEvent.text.length))}${nextEvent.text}`
          : `${last.text}${nextEvent.text}`;
      const out = events.slice(0, -1);
      out.push({
        ...last,
        at: nextEvent.at,
        text:
          mergedText.length > MAX_COALESCED_MESSAGE_CHARS
            ? mergedText.slice(-MAX_COALESCED_MESSAGE_CHARS)
            : mergedText,
      });
      return out;
    }
    if (nextEvent.kind === "thinking" && last.kind === "thinking") {
      const out = events.slice(0, -1);
      out.push({
        ...nextEvent,
        chars: (last.chars ?? 0) + (nextEvent.chars ?? 0),
      });
      return out;
    }
  }

  if (events.length < maxEvents) {
    return [...events, nextEvent];
  }

  // Keep events[0] as timestamp anchor and retain newest (maxEvents - 1) tail entries.
  const keepTail = Math.max(1, maxEvents - 1);
  return [events[0]!, ...events.slice(-(keepTail - 1)), nextEvent];
}

/**
 * Collects the active task plus its parent and all sibling/child slices so active-family
 * details are pinned and never evicted mid-render (preventing parent-card fetch loops).
 */
export function collectPinnedTaskFamilyIds(
  tasks: readonly BootstrapTask[],
  activeTaskId: string | null,
): Set<string> {
  const pinned = new Set<string>();
  if (!activeTaskId) return pinned;
  pinned.add(activeTaskId);

  const active = tasks.find((t) => t.id === activeTaskId);
  const rootParentId = active?.parent_id ?? activeTaskId;
  pinned.add(rootParentId);

  for (const t of tasks) {
    if (t.parent_id === activeTaskId || t.parent_id === rootParentId) {
      pinned.add(t.id);
    }
  }
  return pinned;
}

/**
 * Prunes `taskDetails` by LRU order while keeping every ID in `pinnedIds` intact.
 */
export function pruneTaskDetailsLru(
  details: Readonly<Record<string, TaskDetailResponse>>,
  accessOrder: readonly string[],
  pinnedIds: ReadonlySet<string>,
  maxUnpinned = MAX_UNPINNED_TASK_DETAILS,
): { nextDetails: Record<string, TaskDetailResponse>; nextOrder: string[] } {
  const unpinnedOrdered: string[] = [];
  for (const id of accessOrder) {
    if (id in details && !pinnedIds.has(id)) {
      unpinnedOrdered.push(id);
    }
  }
  for (const id of Object.keys(details)) {
    if (!pinnedIds.has(id) && !unpinnedOrdered.includes(id)) {
      unpinnedOrdered.push(id);
    }
  }

  if (unpinnedOrdered.length <= maxUnpinned) {
    return {
      nextDetails: { ...details },
      nextOrder: accessOrder.filter((id) => id in details),
    };
  }

  const evictCount = unpinnedOrdered.length - maxUnpinned;
  const toEvict = new Set(unpinnedOrdered.slice(0, evictCount));
  const nextDetails: Record<string, TaskDetailResponse> = {};
  for (const [id, val] of Object.entries(details)) {
    if (!toEvict.has(id)) {
      nextDetails[id] = val;
    }
  }
  const nextOrder = accessOrder.filter((id) => id in nextDetails);
  return { nextDetails, nextOrder };
}

export function applyRunEventBatchToTaskDetails(
  taskDetails: Readonly<Record<string, TaskDetailResponse>>,
  batch: ReadonlyArray<{ taskId: string; runId: string; event: RunEvent }>,
): Record<string, TaskDetailResponse> | null {
  if (batch.length === 0) return null;

  let nextDetails: Record<string, TaskDetailResponse> | null = null;
  for (const item of batch) {
    const currentMap = nextDetails ?? taskDetails;
    const detail = currentMap[item.taskId];
    if (!detail) continue;

    let matched = false;
    const nextRuns = detail.runs.map((run) => {
      if (run.meta?.run_id !== item.runId) return run;
      matched = true;
      const nextEvents = appendCappedRunEvent(run.events, item.event);
      const nextEventsCount = run.eventsCount + 1;
      return {
        ...run,
        events: nextEvents,
        eventsCount: nextEventsCount,
        eventsTruncated: Boolean(run.eventsTruncated) || nextEvents.length < nextEventsCount,
      };
    });
    if (!matched) continue;

    if (!nextDetails) {
      nextDetails = { ...taskDetails };
    }
    nextDetails[item.taskId] = { ...detail, runs: nextRuns };
  }
  return nextDetails;
}

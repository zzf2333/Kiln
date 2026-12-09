import path from "node:path";
import type { BackendIsolationMode, SessionRef, StageId } from "@kiln/protocol";
import type { ExecutionBackend } from "../backend/index.js";
import { realpathCanonical } from "../store/fs-atomic.js";

export const DEFAULT_WARM_CACHE_TTL_MS = 300_000;
export const WAITING_WARM_CACHE_TTL_MS = 900_000;
export const DEFAULT_CROSS_STAGE_REWORK_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_IDLE_WARM_SESSIONS = 6;
export const WARM_CONTEXT_PERCENT_LIMIT = 60;
export const WARM_MAX_CONSECUTIVE_REUSES = 10;

const DEFAULT_STAGE_SLOT = "implement:default";

/**
 * Builds the deterministic stage-slot key so each `(taskId, stageSlot)` keeps an isolated
 * session (`plan` and regular `advise` share `plan_advise`).
 */
export function buildStageSessionSlotKey(stage: StageId, stepIndex?: number | null): string {
  if (stage === "plan" || stage === "advise") {
    return "plan_advise";
  }
  return `${stage}:${stepIndex ?? "default"}`;
}

export interface WarmSessionEntry {
  taskId: string;
  stageSlot?: string;
  sessionRef: SessionRef;
  sessionKey: string;
  backend: ExecutionBackend;
  backendId: string;
  agent: string;
  model: string;
  cwd: string;
  rosterRoleId: string | undefined;
  contractVersion: number;
  stepIndex?: number | null;
  stepLabel?: string | undefined;
  customInstructions?: string | undefined;
  isolationMode?: BackendIsolationMode | undefined;
  lastRunId: string;
  reuseCount: number;
  lastContextPercent: number | null;
  lastUsedAtMs: number;
}

export interface WarmSessionMatchQuery {
  taskId: string;
  stageSlot?: string;
  backendId: string;
  agent: string;
  model: string;
  cwd: string;
  rosterRoleId: string | undefined;
  contractVersion: number;
  stepIndex?: number | null;
  stepLabel?: string | undefined;
  customInstructions?: string | undefined;
  isolationMode?: BackendIsolationMode | undefined;
}

export interface WarmSessionTakeOptions {
  contextPercentLimit?: number;
}

export interface WarmSessionPeekSummary {
  taskId: string;
  stageSlot: string;
  lastRunId: string;
  reuseCount: number;
  lastContextPercent: number | null;
  lastUsedAtMs: number;
  grantedTtlMs: number;
  preservedForRework: boolean;
}

interface StoredWarmEntry extends WarmSessionEntry {
  stageSlot: string;
  poolKey: string;
  grantedTtlMs: number;
  preservedForRework: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Bounded LRU pool of idle stage-scoped sessions keyed by `(taskId, stageSlot)`
 * so rework, planning/advising, verify, and review turns can resume via `backend.send()`.
 */
export class WarmSessionPool {
  private readonly entries = new Map<string, StoredWarmEntry>();
  private readonly maxIdleSessions: number;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly realpathFn: (cwd: string) => string;

  constructor(options?: {
    maxIdleSessions?: number;
    now?: () => number;
    platform?: NodeJS.Platform;
    realpathFn?: (cwd: string) => string;
  }) {
    this.maxIdleSessions = options?.maxIdleSessions ?? DEFAULT_MAX_IDLE_WARM_SESSIONS;
    this.now = options?.now ?? (() => Date.now());
    this.platform = options?.platform ?? process.platform;
    this.realpathFn = options?.realpathFn ?? realpathCanonical;
  }

  private buildPoolKey(taskId: string, stageSlot?: string): string {
    return `${taskId}::${stageSlot ?? DEFAULT_STAGE_SLOT}`;
  }

  private normalizeWarmCwd(cwd: string): string {
    try {
      return this.realpathFn(cwd);
    } catch {
      return path.resolve(cwd);
    }
  }

  private normalizeWarmCwdForMatch(cwd: string): string {
    const canonical = this.normalizeWarmCwd(cwd);
    if (this.platform !== "win32") return canonical;

    const windowsCwd = canonical.replaceAll("/", "\\").toLowerCase();
    if (/^[a-z]:\\+$/.test(windowsCwd)) return windowsCwd.slice(0, 3);
    return windowsCwd.replace(/\\+$/, "");
  }

  private clearTimer(entry: StoredWarmEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private closeEntryQuietly(entry: StoredWarmEntry): void {
    this.clearTimer(entry);
    void entry.backend.cancel(entry.sessionRef).catch(() => {});
  }

  private isEntryExpired(entry: StoredWarmEntry, nowMs: number, minTtlMs?: number): boolean {
    const effectiveTtl =
      minTtlMs !== undefined ? Math.max(minTtlMs, entry.grantedTtlMs) : entry.grantedTtlMs;
    return nowMs - entry.lastUsedAtMs > effectiveTtl;
  }

  private scheduleIdleTimer(poolKey: string, stored: StoredWarmEntry, ttlMs: number): void {
    this.clearTimer(stored);
    const boundedTtl = Math.max(1_000, ttlMs);
    stored.grantedTtlMs = boundedTtl;
    const timer = setTimeout(() => {
      const current = this.entries.get(poolKey);
      if (current === stored) {
        this.entries.delete(poolKey);
        this.closeEntryQuietly(stored);
      }
    }, boundedTtl);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    stored.idleTimer = timer;
  }

  park(entry: WarmSessionEntry, ttlMs: number = DEFAULT_WARM_CACHE_TTL_MS): void {
    const stageSlot = entry.stageSlot ?? DEFAULT_STAGE_SLOT;
    const poolKey = this.buildPoolKey(entry.taskId, stageSlot);
    const existing = this.entries.get(poolKey);
    if (existing) {
      this.entries.delete(poolKey);
      if (existing.sessionRef.sessionId !== entry.sessionRef.sessionId) {
        this.closeEntryQuietly(existing);
      } else {
        this.clearTimer(existing);
      }
    }

    const boundedTtl = Math.max(1_000, ttlMs);
    const stored: StoredWarmEntry = {
      ...entry,
      stageSlot,
      poolKey,
      grantedTtlMs: boundedTtl,
      preservedForRework: boundedTtl >= DEFAULT_CROSS_STAGE_REWORK_TTL_MS,
      cwd: this.normalizeWarmCwd(entry.cwd),
      idleTimer: null,
    };
    this.scheduleIdleTimer(poolKey, stored, boundedTtl);
    this.entries.set(poolKey, stored);

    while (this.entries.size > this.maxIdleSessions) {
      let oldestNonPreservedKey: string | null = null;
      let oldestNonPreservedMs = Infinity;
      let oldestAnyKey: string | null = null;
      let oldestAnyMs = Infinity;
      for (const [key, item] of this.entries) {
        if (item.lastUsedAtMs < oldestAnyMs) {
          oldestAnyMs = item.lastUsedAtMs;
          oldestAnyKey = key;
        }
        if (!item.preservedForRework && item.lastUsedAtMs < oldestNonPreservedMs) {
          oldestNonPreservedMs = item.lastUsedAtMs;
          oldestNonPreservedKey = key;
        }
      }
      const evictKey = oldestNonPreservedKey ?? oldestAnyKey;
      if (!evictKey) break;
      const evicted = this.entries.get(evictKey);
      this.entries.delete(evictKey);
      if (evicted) {
        this.closeEntryQuietly(evicted);
      }
    }
  }

  /**
   * Refreshes an active parked session's idle TTL from `nowMs`, returning `false` if missing or expired.
   */
  refreshTtl(
    taskId: string,
    stageSlot: string = DEFAULT_STAGE_SLOT,
    ttlMs: number = DEFAULT_CROSS_STAGE_REWORK_TTL_MS,
    nowMs: number = this.now(),
  ): boolean {
    const poolKey = this.buildPoolKey(taskId, stageSlot);
    const entry = this.entries.get(poolKey);
    if (!entry) {
      return false;
    }
    if (this.isEntryExpired(entry, nowMs)) {
      this.entries.delete(poolKey);
      this.closeEntryQuietly(entry);
      return false;
    }
    const boundedTtl = Math.max(1_000, ttlMs);
    entry.lastUsedAtMs = nowMs;
    if (boundedTtl >= DEFAULT_CROSS_STAGE_REWORK_TTL_MS) {
      entry.preservedForRework = true;
    }
    this.scheduleIdleTimer(poolKey, entry, boundedTtl);
    return true;
  }

  /**
   * Preserves a sleeping `implement` session across downstream `accept`/`review` stages
   * without shortening any already-granted longer TTL.
   */
  preserveForRework(
    taskId: string,
    stageSlot: string = DEFAULT_STAGE_SLOT,
    ttlMs: number = DEFAULT_CROSS_STAGE_REWORK_TTL_MS,
    nowMs: number = this.now(),
  ): boolean {
    const poolKey = this.buildPoolKey(taskId, stageSlot);
    const entry = this.entries.get(poolKey);
    if (!entry) {
      return false;
    }
    if (this.isEntryExpired(entry, nowMs)) {
      this.entries.delete(poolKey);
      this.closeEntryQuietly(entry);
      return false;
    }
    const targetTtl = Math.max(1_000, entry.grantedTtlMs, ttlMs);
    entry.lastUsedAtMs = nowMs;
    entry.preservedForRework = true;
    this.scheduleIdleTimer(poolKey, entry, targetTtl);
    return true;
  }

  /**
   * Non-destructively inspects metadata for a live parked session without removing it from the pool.
   */
  peekWarmEntry(
    taskId: string,
    stageSlot: string = DEFAULT_STAGE_SLOT,
    nowMs: number = this.now(),
    ttlMs?: number,
  ): WarmSessionPeekSummary | null {
    const poolKey = this.buildPoolKey(taskId, stageSlot);
    const entry = this.entries.get(poolKey);
    if (!entry) {
      return null;
    }
    if (this.isEntryExpired(entry, nowMs, ttlMs)) {
      this.entries.delete(poolKey);
      this.closeEntryQuietly(entry);
      return null;
    }
    return {
      taskId: entry.taskId,
      stageSlot: entry.stageSlot,
      lastRunId: entry.lastRunId,
      reuseCount: entry.reuseCount,
      lastContextPercent: entry.lastContextPercent,
      lastUsedAtMs: entry.lastUsedAtMs,
      grantedTtlMs: entry.grantedTtlMs,
      preservedForRework: entry.preservedForRework,
    };
  }

  /**
   * Non-destructively reads the parked session's latest context utilization percentage.
   */
  peekContextPercent(
    taskId: string,
    stageSlot: string = DEFAULT_STAGE_SLOT,
    nowMs: number = this.now(),
    ttlMs?: number,
  ): number | null {
    return this.peekWarmEntry(taskId, stageSlot, nowMs, ttlMs)?.lastContextPercent ?? null;
  }

  /**
   * Returns whether a live, cross-stage preserved rework session exists for `(taskId, stageSlot)`.
   * When `stageSlot` is omitted, checks any preserved `implement:` slot for `taskId`.
   */
  hasPreservedReworkSession(
    taskId: string,
    stageSlot?: string,
    nowMs: number = this.now(),
  ): boolean {
    if (stageSlot !== undefined) {
      const poolKey = this.buildPoolKey(taskId, stageSlot);
      const entry = this.entries.get(poolKey);
      if (!entry) return false;
      if (this.isEntryExpired(entry, nowMs)) {
        this.entries.delete(poolKey);
        this.closeEntryQuietly(entry);
        return false;
      }
      return entry.preservedForRework;
    }

    const taskPrefix = `${taskId}::`;
    for (const [poolKey, entry] of Array.from(this.entries.entries())) {
      if (!poolKey.startsWith(taskPrefix)) continue;
      if (this.isEntryExpired(entry, nowMs)) {
        this.entries.delete(poolKey);
        this.closeEntryQuietly(entry);
        continue;
      }
      if (entry.stageSlot.startsWith("implement:") && entry.preservedForRework) {
        return true;
      }
    }
    return false;
  }

  hasWarmSession(
    taskId: string,
    nowMs: number = this.now(),
    ttlMs: number = DEFAULT_WARM_CACHE_TTL_MS,
    stage?: StageId,
  ): boolean {
    const taskPrefix = `${taskId}::`;
    const slotPrefix =
      stage === undefined
        ? null
        : stage === "plan" || stage === "advise"
          ? "plan_advise"
          : `${stage}:`;

    for (const [poolKey, entry] of Array.from(this.entries.entries())) {
      if (!poolKey.startsWith(taskPrefix)) {
        continue;
      }
      if (nowMs - entry.lastUsedAtMs > Math.max(ttlMs, entry.grantedTtlMs)) {
        this.entries.delete(poolKey);
        this.closeEntryQuietly(entry);
        continue;
      }
      if (slotPrefix === null) {
        return true;
      }
      if (
        slotPrefix === "plan_advise"
          ? entry.stageSlot === "plan_advise"
          : entry.stageSlot.startsWith(slotPrefix)
      ) {
        return true;
      }
    }
    return false;
  }

  takeMatching(
    query: WarmSessionMatchQuery,
    nowMs: number = this.now(),
    ttlMs: number = DEFAULT_WARM_CACHE_TTL_MS,
    options?: WarmSessionTakeOptions,
  ): WarmSessionEntry | null {
    const stageSlot = query.stageSlot ?? DEFAULT_STAGE_SLOT;
    const poolKey = this.buildPoolKey(query.taskId, stageSlot);
    const entry = this.entries.get(poolKey);
    if (!entry) {
      return null;
    }
    this.entries.delete(poolKey);
    this.clearTimer(entry);

    const expired = this.isEntryExpired(entry, nowMs, ttlMs);
    const isPlanAdviseSlot = stageSlot === "plan_advise";
    const mismatch =
      entry.backendId !== query.backendId ||
      entry.agent !== query.agent ||
      entry.model !== query.model ||
      this.normalizeWarmCwdForMatch(entry.cwd) !== this.normalizeWarmCwdForMatch(query.cwd) ||
      entry.contractVersion !== query.contractVersion ||
      (query.isolationMode !== undefined &&
        entry.isolationMode !== undefined &&
        entry.isolationMode !== query.isolationMode) ||
      (!isPlanAdviseSlot &&
        (entry.rosterRoleId !== query.rosterRoleId ||
          (entry.stepIndex ?? null) !== (query.stepIndex ?? null) ||
          (entry.stepLabel ?? "") !== (query.stepLabel ?? "") ||
          (entry.customInstructions ?? "") !== (query.customInstructions ?? "")));
    const contextPercentLimit = options?.contextPercentLimit ?? WARM_CONTEXT_PERCENT_LIMIT;
    const overWatermark =
      (entry.lastContextPercent !== null && entry.lastContextPercent >= contextPercentLimit) ||
      entry.reuseCount >= WARM_MAX_CONSECUTIVE_REUSES;

    if (expired || mismatch || overWatermark) {
      this.closeEntryQuietly(entry);
      return null;
    }

    const {
      idleTimer: _omittedTimer,
      poolKey: _omittedKey,
      grantedTtlMs: _omittedTtl,
      preservedForRework: _omittedPreserved,
      ...plain
    } = entry;
    return plain;
  }

  evictStageSlot(taskId: string, stageSlot: string): void {
    const poolKey = this.buildPoolKey(taskId, stageSlot);
    const entry = this.entries.get(poolKey);
    if (!entry) {
      return;
    }
    this.entries.delete(poolKey);
    this.closeEntryQuietly(entry);
  }

  evictTask(taskId: string): void {
    const prefix = `${taskId}::`;
    for (const [poolKey, entry] of Array.from(this.entries.entries())) {
      if (!poolKey.startsWith(prefix)) {
        continue;
      }
      this.entries.delete(poolKey);
      this.closeEntryQuietly(entry);
    }
  }

  async evictAll(): Promise<void> {
    const all = Array.from(this.entries.values());
    this.entries.clear();
    await Promise.allSettled(
      all.map(async (entry) => {
        this.clearTimer(entry);
        await entry.backend.cancel(entry.sessionRef).catch(() => {});
      }),
    );
  }
}

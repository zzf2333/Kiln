import path from "node:path";
import type { SessionRef, StageId } from "@kiln/protocol";
import type { ExecutionBackend } from "../backend/index.js";
import { realpathCanonical } from "../store/fs-atomic.js";

export const DEFAULT_WARM_CACHE_TTL_MS = 300_000;
export const WAITING_WARM_CACHE_TTL_MS = 900_000;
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
}

interface StoredWarmEntry extends WarmSessionEntry {
  stageSlot: string;
  poolKey: string;
  grantedTtlMs: number;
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
      cwd: this.normalizeWarmCwd(entry.cwd),
      idleTimer: null,
    };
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
    this.entries.set(poolKey, stored);

    while (this.entries.size > this.maxIdleSessions) {
      let oldestKey: string | null = null;
      let oldestMs = Infinity;
      for (const [key, item] of this.entries) {
        if (item.lastUsedAtMs < oldestMs) {
          oldestMs = item.lastUsedAtMs;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      const evicted = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (evicted) {
        this.closeEntryQuietly(evicted);
      }
    }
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
  ): WarmSessionEntry | null {
    const stageSlot = query.stageSlot ?? DEFAULT_STAGE_SLOT;
    const poolKey = this.buildPoolKey(query.taskId, stageSlot);
    const entry = this.entries.get(poolKey);
    if (!entry) {
      return null;
    }
    this.entries.delete(poolKey);
    this.clearTimer(entry);

    const expired = nowMs - entry.lastUsedAtMs > Math.max(ttlMs, entry.grantedTtlMs);
    const isPlanAdviseSlot = stageSlot === "plan_advise";
    const mismatch =
      entry.backendId !== query.backendId ||
      entry.agent !== query.agent ||
      entry.model !== query.model ||
      this.normalizeWarmCwdForMatch(entry.cwd) !== this.normalizeWarmCwdForMatch(query.cwd) ||
      entry.contractVersion !== query.contractVersion ||
      (!isPlanAdviseSlot &&
        (entry.rosterRoleId !== query.rosterRoleId ||
          (entry.stepIndex ?? null) !== (query.stepIndex ?? null) ||
          (entry.stepLabel ?? "") !== (query.stepLabel ?? "") ||
          (entry.customInstructions ?? "") !== (query.customInstructions ?? "")));
    const overWatermark =
      (entry.lastContextPercent !== null &&
        entry.lastContextPercent >= WARM_CONTEXT_PERCENT_LIMIT) ||
      entry.reuseCount >= WARM_MAX_CONSECUTIVE_REUSES;

    if (expired || mismatch || overWatermark) {
      this.closeEntryQuietly(entry);
      return null;
    }

    const {
      idleTimer: _omittedTimer,
      poolKey: _omittedKey,
      grantedTtlMs: _omittedTtl,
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

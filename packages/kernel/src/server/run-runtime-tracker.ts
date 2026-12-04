export interface WarmStepMeta {
  stepIndex: number | null;
  stepLabel?: string;
  customInstructions?: string;
}

export interface AuxiliaryReceiptEntry {
  taskId: string;
  contractVersion: number;
  rawMarkdown?: string;
}

interface RunRuntimeEntry {
  advisorPreRunDirtySig?: string;
  testFirstLockPreHead?: string;
  latestContextPercent?: number;
  sessionKey?: string;
  reuseCount?: number;
  warmStepMeta?: WarmStepMeta;
  auxiliaryReceipt?: AuxiliaryReceiptEntry;
}

/**
 * Unified per-`runId` transient runtime state tracker replacing parallel `*ByRunId` / `*Signatures`
 * maps inside `KilnOrchestrator`, guaranteeing single-call cleanup (`clearRun`).
 */
export class RunRuntimeTracker {
  private readonly entries = new Map<string, RunRuntimeEntry>();
  private readonly activeSteerLockTasks = new Set<string>();

  private ensureEntry(runId: string): RunRuntimeEntry {
    let entry = this.entries.get(runId);
    if (!entry) {
      entry = {};
      this.entries.set(runId, entry);
    }
    return entry;
  }

  private pruneIfEmpty(runId: string, entry: RunRuntimeEntry): void {
    if (
      entry.advisorPreRunDirtySig === undefined &&
      entry.testFirstLockPreHead === undefined &&
      entry.latestContextPercent === undefined &&
      entry.sessionKey === undefined &&
      entry.reuseCount === undefined &&
      entry.warmStepMeta === undefined &&
      entry.auxiliaryReceipt === undefined
    ) {
      this.entries.delete(runId);
    }
  }

  setAdvisorPreRunDirtySig(runId: string, signature: string): void {
    this.ensureEntry(runId).advisorPreRunDirtySig = signature;
  }

  getAdvisorPreRunDirtySig(runId: string): string | undefined {
    return this.entries.get(runId)?.advisorPreRunDirtySig;
  }

  deleteAdvisorPreRunDirtySig(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    delete entry.advisorPreRunDirtySig;
    this.pruneIfEmpty(runId, entry);
  }

  setTestFirstLockPreHead(runId: string, head: string): void {
    this.ensureEntry(runId).testFirstLockPreHead = head;
  }

  getTestFirstLockPreHead(runId: string): string | undefined {
    return this.entries.get(runId)?.testFirstLockPreHead;
  }

  deleteTestFirstLockPreHead(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    delete entry.testFirstLockPreHead;
    this.pruneIfEmpty(runId, entry);
  }

  setContextPercent(runId: string, pct: number): void {
    this.ensureEntry(runId).latestContextPercent = pct;
  }

  getContextPercent(runId: string): number | undefined {
    return this.entries.get(runId)?.latestContextPercent;
  }

  setSessionKey(runId: string, sessionKey: string): void {
    this.ensureEntry(runId).sessionKey = sessionKey;
  }

  getSessionKey(runId: string): string | undefined {
    return this.entries.get(runId)?.sessionKey;
  }

  setReuseCount(runId: string, count: number): void {
    this.ensureEntry(runId).reuseCount = count;
  }

  getReuseCount(runId: string): number | undefined {
    return this.entries.get(runId)?.reuseCount;
  }

  setWarmStepMeta(runId: string, meta: WarmStepMeta): void {
    this.ensureEntry(runId).warmStepMeta = meta;
  }

  getWarmStepMeta(runId: string): WarmStepMeta | undefined {
    return this.entries.get(runId)?.warmStepMeta;
  }

  setAuxiliaryReceipt(runId: string, receipt: AuxiliaryReceiptEntry): void {
    this.ensureEntry(runId).auxiliaryReceipt = receipt;
  }

  getAuxiliaryReceipt(runId: string): AuxiliaryReceiptEntry | undefined {
    return this.entries.get(runId)?.auxiliaryReceipt;
  }

  deleteAuxiliaryReceipt(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    delete entry.auxiliaryReceipt;
    this.pruneIfEmpty(runId, entry);
  }

  /**
   * Clears warm-session tracking fields (`sessionKey`, `reuseCount`, `warmStepMeta`,
   * `latestContextPercent`) while keeping read-only signatures unless `clearRun` is called.
   */
  clearWarmTracking(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    delete entry.latestContextPercent;
    delete entry.sessionKey;
    delete entry.reuseCount;
    delete entry.warmStepMeta;
    this.pruneIfEmpty(runId, entry);
  }

  /**
   * Clears all transient runtime metadata associated with `runId` (preserving
   * `advisorPreRunDirtySig` only when explicitly requested for fallback mutation checks).
   */
  clearRun(runId: string, options?: { preserveReadOnlySignature?: boolean }): void {
    if (!options?.preserveReadOnlySignature) {
      this.entries.delete(runId);
      return;
    }
    const entry = this.entries.get(runId);
    if (!entry) return;
    const savedSig = entry.advisorPreRunDirtySig;
    if (savedSig === undefined) {
      this.entries.delete(runId);
      return;
    }
    this.entries.set(runId, { advisorPreRunDirtySig: savedSig });
  }

  tryAcquireTaskSteerLock(taskId: string): boolean {
    if (this.activeSteerLockTasks.has(taskId)) {
      return false;
    }
    this.activeSteerLockTasks.add(taskId);
    return true;
  }

  releaseTaskSteerLock(taskId: string): void {
    this.activeSteerLockTasks.delete(taskId);
  }

  clearAll(): void {
    this.entries.clear();
    this.activeSteerLockTasks.clear();
  }
}

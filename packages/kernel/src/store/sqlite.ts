import path from "node:path";
import type { TaskStatus } from "@kiln/protocol";
import { ensureDir } from "./fs-atomic.js";
import {
  openSqliteDatabase,
  type SqliteDatabase,
  type SqliteRuntimeKind,
  type SqliteStatement,
} from "./sqlite-driver.js";
import {
  SCHEMA_SQL,
  type AcquireHostPathLocksResult,
  type AcquireStageLeaseInput,
  type AcquireStageLeaseResult,
  type HostPathLockConflict,
  type HostPathLockRow,
  type LeaseState,
  type SqlitePragmaSettings,
  type StageLeaseRow,
  type TaskIndexRow,
  type TaskStatusAndPriorityPatch,
  type TaskTokenTotals,
  type UsageTurnRow,
} from "./sqlite-schema.js";

export type {
  AcquireHostPathLocksResult,
  AcquireStageLeaseInput,
  AcquireStageLeaseResult,
  HostPathLockConflict,
  HostPathLockRow,
  LeaseState,
  SqlitePragmaSettings,
  StageLeaseRow,
  TaskIndexRow,
  TaskStatusAndPriorityPatch,
  TaskTokenTotals,
  UsageTurnRow,
};

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer, got: ${value}`);
  }
}

/**
 * Synchronous SQLite derived index & concurrency lock layer (`index.sqlite`).
 * Always enforces WAL, `synchronous = NORMAL`, and `foreign_keys = ON`.
 */
export class KilnSqliteIndex {
  private readonly db: SqliteDatabase;
  private closed = false;

  private readonly upsertTaskStmt: SqliteStatement;
  private readonly getTaskStmt: SqliteStatement;
  private readonly selectLeaseByTaskStmt: SqliteStatement;
  private readonly upsertLeaseStmt: SqliteStatement;
  private readonly completeLeaseStmt: SqliteStatement;
  private readonly releaseOrExpireLeaseStmt: SqliteStatement;
  private readonly expireActiveByTaskStmt: SqliteStatement;
  private readonly listActiveLeasesStmt: SqliteStatement;
  private readonly selectHostLockStmt: SqliteStatement;
  private readonly upsertHostLockStmt: SqliteStatement;
  private readonly deleteHostLocksByTaskStmt: SqliteStatement;
  private readonly upsertUsageTurnStmt: SqliteStatement;
  private readonly sumTaskUsageStmt: SqliteStatement;

  constructor(dbPath: string) {
    ensureDir(path.dirname(dbPath));
    this.db = openSqliteDatabase(dbPath);
    this.db.pragmaExec("journal_mode = WAL");
    this.db.pragmaExec("synchronous = NORMAL");
    this.db.pragmaExec("foreign_keys = ON");
    this.db.exec(SCHEMA_SQL);
    this.migrateTasksIndexColumns();
    this.migrateUsageTurnsColumns();

    this.upsertTaskStmt = this.db.prepare(`
      INSERT INTO tasks_index (
        id, space, parent_id, title, priority, effective_priority,
        track, workspace_mode, status, contract_version, done_digest_json, last_agent, last_model, created_at, updated_at
      ) VALUES (
        @id, @space, @parent_id, @title, @priority, @effective_priority,
        @track, @workspace_mode, @status, @contract_version, @done_digest_json, @last_agent, @last_model, @created_at, @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        space = excluded.space,
        parent_id = excluded.parent_id,
        title = excluded.title,
        priority = excluded.priority,
        effective_priority = excluded.effective_priority,
        track = excluded.track,
        workspace_mode = excluded.workspace_mode,
        status = excluded.status,
        contract_version = excluded.contract_version,
        done_digest_json = excluded.done_digest_json,
        last_agent = excluded.last_agent,
        last_model = excluded.last_model,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    `);

    this.getTaskStmt = this.db.prepare(`SELECT * FROM tasks_index WHERE id = ?`);

    this.selectLeaseByTaskStmt = this.db.prepare(`SELECT * FROM stage_leases WHERE task_id = ?`);

    this.upsertLeaseStmt = this.db.prepare(`
      INSERT INTO stage_leases (
        task_id, run_id, stage, round, contract_version,
        session_ref, state, started_at, heartbeat_at
      ) VALUES (
        @task_id, @run_id, @stage, @round, @contract_version,
        @session_ref, 'active', @started_at, @heartbeat_at
      )
      ON CONFLICT(task_id) DO UPDATE SET
        run_id = excluded.run_id,
        stage = excluded.stage,
        round = excluded.round,
        contract_version = excluded.contract_version,
        session_ref = excluded.session_ref,
        state = 'active',
        started_at = excluded.started_at,
        heartbeat_at = excluded.heartbeat_at
    `);

    this.completeLeaseStmt = this.db.prepare(`
      UPDATE stage_leases
      SET state = 'completed', heartbeat_at = @now
      WHERE task_id = @taskId
        AND run_id = @runId
        AND contract_version = @contractVersion
        AND state = 'active'
    `);

    this.releaseOrExpireLeaseStmt = this.db.prepare(`
      UPDATE stage_leases
      SET state = @state, heartbeat_at = @now
      WHERE task_id = @taskId
        AND run_id = @runId
        AND state = 'active'
    `);

    this.expireActiveByTaskStmt = this.db.prepare(`
      UPDATE stage_leases
      SET state = @state, heartbeat_at = @now
      WHERE task_id = @taskId
        AND state = 'active'
    `);

    this.listActiveLeasesStmt = this.db.prepare(
      `SELECT * FROM stage_leases WHERE state = 'active' ORDER BY started_at ASC`,
    );

    this.selectHostLockStmt = this.db.prepare(
      `SELECT canonical_path, task_id, locked_at FROM host_path_locks WHERE canonical_path = ?`,
    );

    this.upsertHostLockStmt = this.db.prepare(`
      INSERT INTO host_path_locks (canonical_path, task_id, locked_at)
      VALUES (@canonical_path, @task_id, @locked_at)
      ON CONFLICT(canonical_path) DO UPDATE SET
        locked_at = excluded.locked_at
      WHERE host_path_locks.task_id = excluded.task_id
    `);

    this.deleteHostLocksByTaskStmt = this.db.prepare(
      `DELETE FROM host_path_locks WHERE task_id = ?`,
    );

    this.upsertUsageTurnStmt = this.db.prepare(`
      INSERT INTO usage_turns (
        run_id, turn_id, task_id, agent, model,
        input_tokens, cached_input_tokens, output_tokens,
        cache_write_tokens, reasoning_tokens, provider_cost_usd, cost_source,
        stage, roster_role, session_reused,
        recorded_at
      ) VALUES (
        @run_id, @turn_id, @task_id, @agent, @model,
        @input_tokens, @cached_input_tokens, @output_tokens,
        @cache_write_tokens, @reasoning_tokens, @provider_cost_usd, @cost_source,
        @stage, @roster_role, @session_reused,
        @recorded_at
      )
      ON CONFLICT(run_id, turn_id) DO UPDATE SET
        task_id = excluded.task_id,
        agent = excluded.agent,
        model = excluded.model,
        input_tokens = excluded.input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        output_tokens = excluded.output_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        provider_cost_usd = excluded.provider_cost_usd,
        cost_source = excluded.cost_source,
        stage = excluded.stage,
        roster_role = excluded.roster_role,
        session_reused = excluded.session_reused,
        recorded_at = excluded.recorded_at
    `);

    this.sumTaskUsageStmt = this.db.prepare(`
      SELECT
        COALESCE(SUM(input_tokens), 0) AS input_tokens,
        COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
        COALESCE(SUM(output_tokens), 0) AS output_tokens
      FROM usage_turns
      WHERE task_id = ?
    `);
  }

  get driver(): SqliteRuntimeKind {
    return this.db.driver;
  }

  /**
   * Executes `fn` inside a synchronous SQLite transaction (`BEGIN IMMEDIATE` / `SAVEPOINT`).
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  getPragmaSettings(): SqlitePragmaSettings {
    const journalMode = String(this.db.pragmaSimple<string>("journal_mode") ?? "");
    const synchronous = Number(this.db.pragmaSimple<number>("synchronous") ?? 0);
    const foreignKeys = Number(this.db.pragmaSimple<number>("foreign_keys") ?? 0);
    return { journalMode, synchronous, foreignKeys };
  }

  upsertTaskIndex(
    row: Omit<TaskIndexRow, "done_digest_json" | "last_agent" | "last_model"> & {
      done_digest_json?: string | null;
      last_agent?: string | null;
      last_model?: string | null;
    },
  ): void {
    this.upsertTaskStmt.run({
      ...row,
      parent_id: row.parent_id ?? null,
      done_digest_json: row.done_digest_json ?? null,
      last_agent: row.last_agent ?? null,
      last_model: row.last_model ?? null,
    });
  }

  deleteTaskIndex(id: string, options?: { purgeUsage?: boolean }): void {
    const sqls =
      options?.purgeUsage === false
        ? [
            `DELETE FROM stage_leases WHERE task_id = ?`,
            `DELETE FROM host_path_locks WHERE task_id = ?`,
            `DELETE FROM tasks_index WHERE id = ?`,
          ]
        : [
            `DELETE FROM stage_leases WHERE task_id = ?`,
            `DELETE FROM host_path_locks WHERE task_id = ?`,
            `DELETE FROM usage_turns WHERE task_id = ?`,
            `DELETE FROM tasks_index WHERE id = ?`,
          ];
    this.db.transaction(() => {
      for (const sql of sqls) {
        const stmt = this.db.prepare(sql);
        try {
          stmt.run(id);
        } finally {
          stmt.finalize();
        }
      }
    });
  }

  getTaskIndex(id: string): TaskIndexRow | null {
    const row = this.getTaskStmt.get(id) as TaskIndexRow | undefined;
    return row ?? null;
  }

  listTaskIndices(filter?: { space?: string; status?: TaskStatus }): TaskIndexRow[] {
    const clauses: string[] = [];
    const params: Record<string, string> = {};

    if (filter?.space !== undefined) {
      clauses.push("space = @space");
      params.space = filter.space;
    }
    if (filter?.status !== undefined) {
      clauses.push("status = @status");
      params.status = filter.status;
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const stmt = this.db.prepare(
      `SELECT * FROM tasks_index ${whereClause} ORDER BY created_at ASC, id ASC`,
    );
    try {
      return (clauses.length > 0 ? stmt.all(params) : stmt.all()) as unknown as TaskIndexRow[];
    } finally {
      stmt.finalize();
    }
  }

  updateTaskStatusAndPriority(id: string, patch: TaskStatusAndPriorityPatch): boolean {
    const assignments: string[] = ["updated_at = @updated_at"];
    const params: Record<string, string | number | null> = {
      id,
      updated_at: patch.updated_at,
    };

    if (patch.status !== undefined) {
      assignments.push("status = @status");
      params.status = patch.status;
    }
    if (patch.priority !== undefined) {
      assignments.push("priority = @priority");
      params.priority = patch.priority;
    }
    if (patch.effective_priority !== undefined) {
      assignments.push("effective_priority = @effective_priority");
      params.effective_priority = patch.effective_priority;
    }
    if (patch.track !== undefined) {
      assignments.push("track = @track");
      params.track = patch.track;
    }
    if (patch.contract_version !== undefined) {
      assignments.push("contract_version = @contract_version");
      params.contract_version = patch.contract_version;
    }
    if ("done_digest_json" in patch && patch.done_digest_json !== undefined) {
      assignments.push("done_digest_json = @done_digest_json");
      params.done_digest_json = patch.done_digest_json;
    }
    if ("last_agent" in patch && patch.last_agent !== undefined) {
      assignments.push("last_agent = @last_agent");
      params.last_agent = patch.last_agent;
    }
    if ("last_model" in patch && patch.last_model !== undefined) {
      assignments.push("last_model = @last_model");
      params.last_model = patch.last_model;
    }

    const stmt = this.db.prepare(`UPDATE tasks_index SET ${assignments.join(", ")} WHERE id = @id`);
    try {
      const info = stmt.run(params);
      return info.changes > 0;
    } finally {
      stmt.finalize();
    }
  }

  /**
   * Acquires the single active stage lease for `task_id` atomically.
   * Rejects acquisition if another `run_id` already holds an active lease.
   */
  acquireStageLease(input: AcquireStageLeaseInput): AcquireStageLeaseResult {
    return this.transaction((): AcquireStageLeaseResult => {
      const task = this.getTaskStmt.get(input.task_id) as TaskIndexRow | undefined;
      if (!task) {
        throw new Error(`Cannot acquire stage lease for unknown task "${input.task_id}"`);
      }
      if (task.contract_version !== input.contract_version) {
        throw new Error(
          `Cannot acquire stage lease for run "${input.run_id}": contract_version ${input.contract_version} does not match current task contract_version ${task.contract_version}`,
        );
      }

      const existing = this.selectLeaseByTaskStmt.get(input.task_id) as StageLeaseRow | undefined;

      if (existing) {
        if (existing.state === "active" && existing.run_id !== input.run_id) {
          return { acquired: false, activeRunId: existing.run_id };
        }
        if (existing.run_id === input.run_id && existing.state !== "active") {
          throw new Error(
            `Cannot re-acquire run_id "${input.run_id}" in terminal lease state "${existing.state}"`,
          );
        }
      }

      this.upsertLeaseStmt.run(input);
      return { acquired: true };
    });
  }

  /**
   * Atomically transitions an active stage lease to `completed` only when
   * `task_id`, `run_id`, `contract_version`, and `state = 'active'` all match.
   */
  completeStageLease(
    taskId: string,
    runId: string,
    contractVersion: number,
    now: string,
  ): { committed: boolean } {
    return this.transaction((): { committed: boolean } => {
      const info = this.completeLeaseStmt.run({
        taskId,
        runId,
        contractVersion,
        now,
      });
      return { committed: info.changes === 1 };
    });
  }

  releaseOrExpireStageLease(
    taskId: string,
    runId: string,
    state: "expired" | "cancelled",
    now: string,
  ): { updated: boolean } {
    return this.transaction((): { updated: boolean } => {
      const info = this.releaseOrExpireLeaseStmt.run({
        taskId,
        runId,
        state,
        now,
      });
      return { updated: info.changes === 1 };
    });
  }

  /**
   * Expires (or cancels) any active stage lease held by `taskId` regardless of `run_id`.
   */
  expireActiveLeaseByTask(
    taskId: string,
    now: string,
    targetState: "expired" | "cancelled" = "expired",
  ): { updated: boolean } {
    return this.transaction((): { updated: boolean } => {
      const info = this.expireActiveByTaskStmt.run({
        taskId,
        state: targetState,
        now,
      });
      return { updated: info.changes === 1 };
    });
  }

  getStageLease(taskId: string): StageLeaseRow | null {
    const row = this.selectLeaseByTaskStmt.get(taskId) as StageLeaseRow | undefined;
    return row ?? null;
  }

  listActiveStageLeases(): StageLeaseRow[] {
    return this.listActiveLeasesStmt.all() as unknown as StageLeaseRow[];
  }

  /**
   * Atomically checks and acquires cross-task exclusive locks for all `canonicalPaths`.
   * Rolls back completely (inserts zero locks) if any path is held by another task.
   */
  acquireHostPathLocks(
    taskId: string,
    canonicalPaths: readonly string[],
    now: string,
  ): AcquireHostPathLocksResult {
    const uniquePaths = Array.from(new Set(canonicalPaths));
    if (uniquePaths.length === 0) {
      return { acquired: true };
    }

    return this.transaction((): AcquireHostPathLocksResult => {
      const conflicts: HostPathLockConflict[] = [];
      for (const canonicalPath of uniquePaths) {
        const existing = this.selectHostLockStmt.get(canonicalPath) as HostPathLockRow | undefined;
        if (existing && existing.task_id !== taskId) {
          conflicts.push({
            path: existing.canonical_path,
            heldByTaskId: existing.task_id,
          });
        }
      }

      if (conflicts.length > 0) {
        return { acquired: false, conflicts };
      }

      for (const canonicalPath of uniquePaths) {
        this.upsertHostLockStmt.run({
          canonical_path: canonicalPath,
          task_id: taskId,
          locked_at: now,
        });
      }

      return { acquired: true };
    });
  }

  releaseHostPathLocks(taskId: string): number {
    const info = this.deleteHostLocksByTaskStmt.run(taskId);
    return info.changes;
  }

  listHostPathLocks(taskId?: string): HostPathLockRow[] {
    if (taskId !== undefined) {
      const stmt = this.db.prepare(
        `SELECT * FROM host_path_locks WHERE task_id = ? ORDER BY canonical_path ASC`,
      );
      try {
        return stmt.all(taskId) as unknown as HostPathLockRow[];
      } finally {
        stmt.finalize();
      }
    }
    const stmt = this.db.prepare(`SELECT * FROM host_path_locks ORDER BY canonical_path ASC`);
    try {
      return stmt.all() as unknown as HostPathLockRow[];
    } finally {
      stmt.finalize();
    }
  }

  private migrateTasksIndexColumns(): void {
    const stmt = this.db.prepare("PRAGMA table_info(tasks_index)");
    const existingCols = new Set<string>();
    try {
      const rows = stmt.all() as Array<{ name?: unknown }>;
      for (const row of rows) {
        if (typeof row.name === "string") {
          existingCols.add(row.name);
        }
      }
    } finally {
      stmt.finalize();
    }
    for (const [colName, colDef] of [
      ["done_digest_json", "TEXT"],
      ["last_agent", "TEXT"],
      ["last_model", "TEXT"],
    ] as const) {
      if (!existingCols.has(colName)) {
        this.db.exec(`ALTER TABLE tasks_index ADD COLUMN ${colName} ${colDef}`);
      }
    }
  }

  private migrateUsageTurnsColumns(): void {
    const stmt = this.db.prepare("PRAGMA table_info(usage_turns)");
    const existingCols = new Set<string>();
    try {
      const rows = stmt.all() as Array<{ name?: unknown }>;
      for (const row of rows) {
        if (typeof row.name === "string") {
          existingCols.add(row.name);
        }
      }
    } finally {
      stmt.finalize();
    }

    const migrations: ReadonlyArray<readonly [string, string]> = [
      ["cache_write_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["reasoning_tokens", "INTEGER NOT NULL DEFAULT 0"],
      ["provider_cost_usd", "REAL"],
      ["cost_source", "TEXT"],
      ["stage", "TEXT"],
      ["roster_role", "TEXT"],
      ["session_reused", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [colName, colDef] of migrations) {
      if (!existingCols.has(colName)) {
        this.db.exec(`ALTER TABLE usage_turns ADD COLUMN ${colName} ${colDef}`);
      }
    }
  }

  /**
   * Idempotently inserts or overwrites per-turn token usage keyed by `(run_id, turn_id)`.
   * Rejects `cached_input_tokens > input_tokens` with `RangeError`.
   */
  upsertUsageTurn(row: UsageTurnRow): void {
    const cacheWriteTokens = row.cache_write_tokens ?? 0;
    const reasoningTokens = row.reasoning_tokens ?? 0;
    const providerCostUsd = row.provider_cost_usd ?? null;
    const costSource = row.cost_source ?? null;

    assertNonNegativeInt(row.input_tokens, "input_tokens");
    assertNonNegativeInt(row.cached_input_tokens, "cached_input_tokens");
    assertNonNegativeInt(row.output_tokens, "output_tokens");
    assertNonNegativeInt(cacheWriteTokens, "cache_write_tokens");
    assertNonNegativeInt(reasoningTokens, "reasoning_tokens");
    if (providerCostUsd !== null && (!Number.isFinite(providerCostUsd) || providerCostUsd < 0)) {
      throw new RangeError(
        `provider_cost_usd must be null or finite non-negative, got: ${providerCostUsd}`,
      );
    }

    if (row.cached_input_tokens > row.input_tokens) {
      throw new RangeError(
        `cached_input_tokens (${row.cached_input_tokens}) cannot exceed input_tokens (${row.input_tokens})`,
      );
    }

    this.upsertUsageTurnStmt.run({
      run_id: row.run_id,
      turn_id: row.turn_id,
      task_id: row.task_id,
      agent: row.agent,
      model: row.model,
      input_tokens: row.input_tokens,
      cached_input_tokens: row.cached_input_tokens,
      output_tokens: row.output_tokens,
      cache_write_tokens: cacheWriteTokens,
      reasoning_tokens: reasoningTokens,
      provider_cost_usd: providerCostUsd,
      cost_source: costSource,
      stage: row.stage ?? null,
      roster_role: row.roster_role ?? null,
      session_reused: row.session_reused ? 1 : 0,
      recorded_at: row.recorded_at,
    });
  }

  listUsageTurns(filter?: { taskId?: string; runId?: string }): UsageTurnRow[] {
    const clauses: string[] = [];
    const params: Record<string, string> = {};

    if (filter?.taskId !== undefined) {
      clauses.push("task_id = @taskId");
      params.taskId = filter.taskId;
    }
    if (filter?.runId !== undefined) {
      clauses.push("run_id = @runId");
      params.runId = filter.runId;
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const stmt = this.db.prepare(
      `SELECT * FROM usage_turns ${whereClause} ORDER BY recorded_at ASC, run_id ASC, turn_id ASC`,
    );
    try {
      return (clauses.length > 0 ? stmt.all(params) : stmt.all()) as unknown as UsageTurnRow[];
    } finally {
      stmt.finalize();
    }
  }

  getTaskTotalTokens(taskId: string): TaskTokenTotals {
    const row = this.sumTaskUsageStmt.get(taskId) as unknown as {
      input_tokens: number;
      cached_input_tokens: number;
      output_tokens: number;
    };

    return {
      input_tokens: Number(row.input_tokens),
      cached_input_tokens: Number(row.cached_input_tokens),
      output_tokens: Number(row.output_tokens),
      total_tokens: Number(row.input_tokens) + Number(row.output_tokens),
    };
  }

  prepareForAtomicMove(): void {
    if (!this.closed) {
      this.db.pragmaExec("wal_checkpoint(TRUNCATE)");
      this.db.pragmaExec("journal_mode = DELETE");
      this.close();
    }
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}

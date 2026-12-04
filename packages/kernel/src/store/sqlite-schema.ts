import type {
  CostSource,
  Priority,
  StageId,
  TaskStatus,
  Track,
  WorkspaceMode,
} from "@kiln/protocol";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks_index (
  id TEXT PRIMARY KEY,
  space TEXT NOT NULL,
  parent_id TEXT,
  title TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('P0','P1','P2','P3')),
  effective_priority TEXT NOT NULL CHECK (effective_priority IN ('P0','P1','P2','P3')),
  track TEXT NOT NULL CHECK (track IN ('L1','L2','L3')),
  workspace_mode TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','paused','waiting','external','done','cancelled')),
  contract_version INTEGER NOT NULL DEFAULT 1,
  done_digest_json TEXT,
  last_agent TEXT,
  last_model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_leases (
  task_id TEXT PRIMARY KEY REFERENCES tasks_index(id),
  run_id TEXT NOT NULL UNIQUE,
  stage TEXT NOT NULL,
  round INTEGER NOT NULL,
  contract_version INTEGER NOT NULL,
  session_ref TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active','completed','expired','cancelled')),
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS host_path_locks (
  canonical_path TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks_index(id),
  locked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_turns (
  run_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  provider_cost_usd REAL,
  cost_source TEXT,
  stage TEXT,
  roster_role TEXT,
  session_reused INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (run_id, turn_id)
);
`;

export interface TaskIndexRow {
  id: string;
  space: string;
  parent_id: string | null;
  title: string;
  priority: Priority;
  effective_priority: Priority;
  track: Track;
  workspace_mode: WorkspaceMode;
  status: TaskStatus;
  contract_version: number;
  done_digest_json: string | null;
  last_agent: string | null;
  last_model: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskStatusAndPriorityPatch {
  status?: TaskStatus;
  priority?: Priority;
  effective_priority?: Priority;
  track?: Track;
  contract_version?: number;
  done_digest_json?: string | null;
  last_agent?: string | null;
  last_model?: string | null;
  updated_at: string;
}

export type LeaseState = "active" | "completed" | "expired" | "cancelled";

export interface StageLeaseRow {
  task_id: string;
  run_id: string;
  stage: StageId;
  round: number;
  contract_version: number;
  session_ref: string;
  state: LeaseState;
  started_at: string;
  heartbeat_at: string;
}

export interface AcquireStageLeaseInput {
  task_id: string;
  run_id: string;
  stage: StageId;
  round: number;
  contract_version: number;
  session_ref: string;
  started_at: string;
  heartbeat_at: string;
}

export type AcquireStageLeaseResult = { acquired: true } | { acquired: false; activeRunId: string };

export interface HostPathLockRow {
  canonical_path: string;
  task_id: string;
  locked_at: string;
}

export interface HostPathLockConflict {
  path: string;
  heldByTaskId: string;
}

export type AcquireHostPathLocksResult =
  | { acquired: true }
  | { acquired: false; conflicts: HostPathLockConflict[] };

export interface UsageTurnRow {
  run_id: string;
  turn_id: string;
  task_id: string;
  agent: string;
  model: string;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  provider_cost_usd?: number | null;
  cost_source?: CostSource | null;
  stage?: StageId | null;
  roster_role?: string | null;
  session_reused?: number | null;
  recorded_at: string;
}

export interface TaskTokenTotals {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface SqlitePragmaSettings {
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
}

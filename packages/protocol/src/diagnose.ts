import { z } from "zod";
import { StageIdSchema, TaskStatusSchema, TrackSchema } from "./card-events.js";
import {
  BackendIsolationModeSchema,
  BackendIsolationStatusSchema,
  RoleIdSchema,
} from "./config.js";

export const DIAGNOSE_ROOT_CAUSE_TAGS = ["回执格式错", "门禁失忆", "探针未明", "超时挂死"] as const;

export const DiagnoseRootCauseTagSchema = z.enum(DIAGNOSE_ROOT_CAUSE_TAGS);
export type DiagnoseRootCauseTag = z.infer<typeof DiagnoseRootCauseTagSchema>;

export const DiagnoseCompactionSourceSchema = z.enum([
  "run_events",
  "provider_session",
  "usage_drop_heuristic",
  "none",
]);
export type DiagnoseCompactionSource = z.infer<typeof DiagnoseCompactionSourceSchema>;

export const DiagnoseSurvivalMethodSchema = z.enum(["git_diff", "file_write_proxy", "unavailable"]);
export type DiagnoseSurvivalMethod = z.infer<typeof DiagnoseSurvivalMethodSchema>;

export const DiagnoseWarmModeSchema = z.enum([
  "warm_receipt_repair",
  "warm_rework",
  "warm_generic",
]);
export type DiagnoseWarmMode = z.infer<typeof DiagnoseWarmModeSchema>;

export const DiagnoseRunStatusSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "rate_limited",
  "running",
  "unknown",
]);
export type DiagnoseRunStatus = z.infer<typeof DiagnoseRunStatusSchema>;

export const DiagnoseUsageSummarySchema = z.object({
  raw_tokens: z.number().int().nonnegative(),
  effective_tokens: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  cached_input_tokens: z.number().int().nonnegative(),
  uncached_input_tokens: z.number().int().nonnegative(),
  cache_write_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  reasoning_tokens: z.number().int().nonnegative(),
  cost_usd: z.number().finite().nonnegative(),
});
export type DiagnoseUsageSummary = z.infer<typeof DiagnoseUsageSummarySchema>;

export const DiagnoseNetCodeSurvivalSchema = z.object({
  rate: z.number().finite().min(0).max(1).nullable(),
  method: DiagnoseSurvivalMethodSchema,
  numerator: z.number().int().nonnegative(),
  denominator: z.number().int().nonnegative(),
});
export type DiagnoseNetCodeSurvival = z.infer<typeof DiagnoseNetCodeSurvivalSchema>;

export const DiagnoseRootCauseTagCountsSchema = z.object({
  回执格式错: z.number().int().nonnegative(),
  门禁失忆: z.number().int().nonnegative(),
  探针未明: z.number().int().nonnegative(),
  超时挂死: z.number().int().nonnegative(),
});
export type DiagnoseRootCauseTagCounts = z.infer<typeof DiagnoseRootCauseTagCountsSchema>;

export const RunDiagnoseEntrySchema = z.object({
  run_dir: z.string().min(1),
  run_id: z.string().min(1),
  task_id: z.string().min(1),
  stage: StageIdSchema,
  round: z.number().int().positive(),
  role: RoleIdSchema,
  roster_role: z.string().min(1).nullable(),
  agent: z.string().min(1),
  model: z.string().min(1),
  contract_version: z.number().int().positive(),
  status: DiagnoseRunStatusSchema,
  session_reused: z.boolean(),
  session_resume_mode: z.enum(["warm_memory", "disk_resume"]).nullable(),
  handoff_warm_mode: DiagnoseWarmModeSchema.nullable(),
  isolation_mode: BackendIsolationModeSchema.nullable().optional(),
  isolation_status: BackendIsolationStatusSchema.nullable().optional(),
  first_turn_input_tokens: z.number().int().nonnegative().nullable().optional(),
  wall_ms: z.number().int().nonnegative(),
  llm_wait_ms: z.number().int().nonnegative(),
  tool_exec_ms: z.number().int().nonnegative(),
  llm_wait_ratio: z.number().finite().min(0).max(1),
  tool_exec_ratio: z.number().finite().min(0).max(1),
  turns: z.number().int().nonnegative(),
  total_tool_calls: z.number().int().nonnegative(),
  tools_per_turn: z.number().finite().nonnegative(),
  bash_calls: z.number().int().nonnegative(),
  bash_ratio: z.number().finite().min(0).max(1),
  bash_cat_dump_calls: z.number().int().nonnegative(),
  compaction_count: z.number().int().nonnegative(),
  compaction_source: DiagnoseCompactionSourceSchema,
  peak_context_tokens: z.number().int().nonnegative(),
  peak_context_percent: z.number().finite().min(0).max(100).nullable(),
  raw_tokens: z.number().int().nonnegative(),
  effective_tokens: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  cached_input_tokens: z.number().int().nonnegative(),
  uncached_input_tokens: z.number().int().nonnegative(),
  cache_write_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  reasoning_tokens: z.number().int().nonnegative(),
  cost_usd: z.number().finite().nonnegative(),
  wasted: z.boolean(),
  failed: z.boolean(),
  root_cause_tags: z.array(DiagnoseRootCauseTagSchema),
});
export type RunDiagnoseEntry = z.infer<typeof RunDiagnoseEntrySchema>;

export const TaskDiagnoseSummarySchema = z.object({
  run_count: z.number().int().nonnegative(),
  wall_ms: z.number().int().nonnegative(),
  active_wall_ms: z.number().int().nonnegative(),
  task_span_ms: z.number().int().nonnegative(),
  llm_wait_ms: z.number().int().nonnegative(),
  tool_exec_ms: z.number().int().nonnegative(),
  llm_wait_ratio: z.number().finite().min(0).max(1),
  tool_exec_ratio: z.number().finite().min(0).max(1),
  turns: z.number().int().nonnegative(),
  total_tool_calls: z.number().int().nonnegative(),
  tools_per_turn: z.number().finite().nonnegative(),
  bash_calls: z.number().int().nonnegative(),
  bash_ratio: z.number().finite().min(0).max(1),
  bash_cat_dump_calls: z.number().int().nonnegative(),
  compaction_count: z.number().int().nonnegative(),
  peak_context_tokens: z.number().int().nonnegative(),
  peak_context_percent: z.number().finite().min(0).max(100).nullable(),
  runs_usage: DiagnoseUsageSummarySchema,
  chat_overhead_usage: DiagnoseUsageSummarySchema,
  total_usage: DiagnoseUsageSummarySchema,
  raw_tokens: z.number().int().nonnegative(),
  effective_tokens: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  cached_input_tokens: z.number().int().nonnegative(),
  uncached_input_tokens: z.number().int().nonnegative(),
  cache_write_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  reasoning_tokens: z.number().int().nonnegative(),
  cost_usd: z.number().finite().nonnegative(),
  hot_rework_hit_rate: z.number().finite().min(0).max(1).nullable(),
  hot_rework_hits: z.number().int().nonnegative(),
  total_rework_implement_runs: z.number().int().nonnegative(),
  net_code_survival_rate: DiagnoseNetCodeSurvivalSchema,
  rework_wasted_tokens: z.number().int().nonnegative(),
  rework_wasted_effective_tokens: z.number().int().nonnegative(),
  rework_wasted_cost_usd: z.number().finite().nonnegative(),
  rework_wasted_ratio: z.number().finite().min(0).max(1),
  failed_run_tokens: z.number().int().nonnegative(),
  root_cause_tag_counts: DiagnoseRootCauseTagCountsSchema,
});
export type TaskDiagnoseSummary = z.infer<typeof TaskDiagnoseSummarySchema>;

export const TaskDiagnoseChildSummarySchema = z.object({
  task_id: z.string().min(1),
  parent_id: z.string().min(1).nullable(),
  title: z.string().min(1),
  status: TaskStatusSchema,
  summary: TaskDiagnoseSummarySchema,
  runs: z.array(RunDiagnoseEntrySchema),
});
export type TaskDiagnoseChildSummary = z.infer<typeof TaskDiagnoseChildSummarySchema>;

export const TaskDiagnoseReportSchema = z.object({
  schema_version: z.literal(1),
  task_id: z.string().min(1),
  parent_id: z.string().min(1).nullable(),
  title: z.string().min(1),
  space: z.string().min(1),
  track: TrackSchema,
  status: TaskStatusSchema,
  contract_version: z.number().int().positive(),
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  runs: z.array(RunDiagnoseEntrySchema),
  summary: TaskDiagnoseSummarySchema,
  children: z.array(TaskDiagnoseChildSummarySchema),
  tree_summary: TaskDiagnoseSummarySchema,
  warnings: z.array(z.string()).default([]),
});
export type TaskDiagnoseReport = z.infer<typeof TaskDiagnoseReportSchema>;

import { z } from "zod";
import {
  DECISION_ACTIONS,
  PRIORITIES,
  STAGE_IDS,
  TASK_STATUSES,
  TRACKS,
  WORKSPACE_MODES,
} from "./constants.js";

export const TaskStatusSchema = z.enum(TASK_STATUSES);

export const PrioritySchema = z.enum(PRIORITIES);

export const TrackSchema = z.enum(TRACKS);

export const WorkspaceModeSchema = z.enum(WORKSPACE_MODES);

export const StageIdSchema = z.enum(STAGE_IDS);

export const DecisionActionSchema = z.enum(DECISION_ACTIONS);

export const StateEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("queued"), at: z.string().min(1) }),
  z.object({
    type: z.literal("running"),
    at: z.string().min(1),
    stage: StageIdSchema,
    step_index: z.number().int().nonnegative().optional(),
    round: z.number().int().positive(),
    run_id: z.string().min(1),
  }),
  z.object({
    type: z.literal("paused"),
    at: z.string().min(1),
    stage: StageIdSchema.optional(),
    step_index: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("resumed"),
    at: z.string().min(1),
    stage: StageIdSchema,
    step_index: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("waiting"),
    at: z.string().min(1),
    reason: z.string().min(1),
    decision_id: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("decided"),
    at: z.string().min(1),
    decision_id: z.string().min(1),
    action: DecisionActionSchema,
    target_stage: StageIdSchema.optional(),
    step_index: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("steered"),
    at: z.string().min(1),
    steer_id: z.string().min(1),
    message: z.string().min(1),
    interrupt: z.boolean().default(false),
    contract_version: z.number().int().positive(),
    stage: StageIdSchema.optional(),
    in_place_run_id: z.string().min(1).optional(),
    absorbed_steer_ids: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    type: z.literal("external"),
    at: z.string().min(1),
    detail: z.string().optional(),
  }),
  z.object({
    type: z.literal("done"),
    at: z.string().min(1),
    deliver_ref: z.string().optional(),
  }),
  z.object({
    type: z.literal("cancelled"),
    at: z.string().min(1),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("contract_updated"),
    at: z.string().min(1),
    from_version: z.number().int().positive(),
    to_version: z.number().int().positive(),
    affected_stages: z.array(StageIdSchema),
    amended_by: z.enum(["human", "advisor"]).optional(),
    rationale: z.string().optional(),
  }),
  z.object({
    type: z.literal("priority_changed"),
    at: z.string().min(1),
    from: PrioritySchema,
    to: PrioritySchema,
  }),
  z.object({
    type: z.literal("track_escalated"),
    at: z.string().min(1),
    from: TrackSchema,
    to: TrackSchema,
    reason: z.string().min(1),
  }),
  z.object({
    type: z.literal("checkpoint_rolled_back"),
    at: z.string().min(1),
    checkpoint_ref: z.string().min(1),
    commit_sha: z.string().min(1),
  }),
  z.object({
    type: z.literal("workflow_patched"),
    at: z.string().min(1),
    run_id: z.string().min(1),
    contract_version: z.number().int().positive(),
    preserved_prefix_steps: z.number().int().nonnegative(),
    new_total_steps: z.number().int().positive(),
    resume_stage: StageIdSchema,
    resume_step_index: z.number().int().nonnegative(),
    rationale: z.string().min(1),
  }),
  z.object({
    type: z.literal("subtasks_spawned"),
    at: z.string().min(1),
    run_id: z.string().min(1),
    contract_version: z.number().int().positive(),
    child_task_ids: z.array(z.string().min(1)).min(2),
    base_ref_sha: z.string().min(1).optional(),
    resume_stage: StageIdSchema,
    resume_step_index: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("stage_fast_forwarded"),
    at: z.string().min(1),
    contract_version: z.number().int().positive().optional(),
    skipped_stage: StageIdSchema,
    skipped_step_index: z.number().int().nonnegative().optional(),
    to_stage: StageIdSchema,
    to_step_index: z.number().int().nonnegative().optional(),
    reason: z.enum(["docs_only", "tests_only", "all_slices_reviewed"]),
    changed_paths: z.array(z.string()),
  }),
  z.object({
    type: z.literal("contract_tests_locked"),
    at: z.string().min(1),
    contract_version: z.number().int().positive(),
    run_id: z.string().min(1),
    test_files: z.array(z.string().min(1)),
    accept_files_hash: z.string().min(1),
    commit_sha: z.string().min(1).optional(),
  }),
]);
export type StateEvent = z.infer<typeof StateEventSchema>;

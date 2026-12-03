import { z } from "zod";
import { AutonomyModeSchema } from "./autonomy.js";
import { PrioritySchema, WorkspaceModeSchema } from "./card.js";

export { AutonomyModeSchema };

export const EXPRESS_PRESETS = ["quick", "standard_dev", "full_delivery"] as const;
export type ExpressPreset = (typeof EXPRESS_PRESETS)[number];
export const ExpressPresetSchema = z.enum(EXPRESS_PRESETS);

export const ExpressTaskRequestSchema = z.object({
  id: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).max(4000),
  title: z.string().trim().min(1).max(160).optional(),
  space: z.string().trim().min(1).optional(),
  priority: PrioritySchema.default("P1"),
  preset: ExpressPresetSchema.default("quick"),
  autonomy: AutonomyModeSchema.optional(),
  workspace_mode: WorkspaceModeSchema.optional(),
  scope: z.array(z.string().trim().min(1)).optional(),
  accept_cmd: z.string().trim().min(1).optional(),
  depends_on: z.array(z.string().trim().min(1)).optional(),
});
export type ExpressTaskRequest = z.infer<typeof ExpressTaskRequestSchema>;

export const DispatchTaskItemSchema = ExpressTaskRequestSchema.extend({
  key: z.string().trim().min(1).max(64).optional(),
  preset: ExpressPresetSchema.optional(),
  autonomy: AutonomyModeSchema.optional(),
});
export type DispatchTaskItem = z.infer<typeof DispatchTaskItemSchema>;

export const DispatchTasksRequestSchema = z.union([
  DispatchTaskItemSchema,
  z.object({
    space: z.string().trim().min(1).optional(),
    autonomy: AutonomyModeSchema.optional(),
    preset: ExpressPresetSchema.optional(),
    tasks: z.array(DispatchTaskItemSchema).min(1).max(24),
  }),
]);
export type DispatchTasksRequest = z.infer<typeof DispatchTasksRequestSchema>;

export const DoneCardEvidenceDigestSchema = z.object({
  gate_passed: z.boolean(),
  evidence_count: z.number().int().nonnegative(),
  cache_saved_pct: z.number().int().min(0).max(100).optional(),
});
export type DoneCardEvidenceDigest = z.infer<typeof DoneCardEvidenceDigestSchema>;

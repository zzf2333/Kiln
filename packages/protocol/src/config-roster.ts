import { z } from "zod";
import {
  BUILTIN_ROSTER_ROLE_IDS,
  REASONING_EFFORTS,
  ROSTER_EXECUTION_MODES,
  ROSTER_GROUPS,
  ROSTER_PERMISSIONS,
  ROSTER_TIER_HINTS,
  STAGE_IDS,
  VERIFIER_CAPABILITIES,
  type BuiltinRosterRoleId,
} from "./constants.js";
import { DEFAULT_ROSTER_SEED } from "./roster-defaults.js";

export const PROVIDER_OR_ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export const RosterGroupSchema = z.enum(ROSTER_GROUPS);
export const RosterPermissionSchema = z.enum(ROSTER_PERMISSIONS);
export const RosterExecutionModeSchema = z.enum(ROSTER_EXECUTION_MODES);
export const RosterTierHintSchema = z.enum(ROSTER_TIER_HINTS);
const RosterStageIdSchema = z.enum(STAGE_IDS);

export const RosterModelBindingSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1),
    backend_id: z.string().min(1).optional(),
    effort: ReasoningEffortSchema.optional(),
  })
  .strict();
export type RosterModelBinding = z.infer<typeof RosterModelBindingSchema>;

export const PmOrchestrationPolicySchema = z
  .object({
    enabled: z.boolean().default(true),
    allow_auto_tester: z.boolean().default(true),
    prefer_unthrottled: z.boolean().default(true),
    require_review_for_core: z.boolean().default(true),
    intake_auto_recon: z.boolean().optional(),
    plan_prefers_fast_exec: z.boolean().optional(),
  })
  .strict();
export type PmOrchestrationPolicy = z.infer<typeof PmOrchestrationPolicySchema>;

export const RosterEntrySchema = z
  .object({
    group: RosterGroupSchema,
    enabled: z.boolean(),
    name: z.string().min(1),
    stage: RosterStageIdSchema,
    secondary_stages: z.array(RosterStageIdSchema).default([]),
    perm: RosterPermissionSchema,
    traits: z.string().min(1),
    mode: RosterExecutionModeSchema.default("agent"),
    tier_hint: RosterTierHintSchema.optional(),
    primary: RosterModelBindingSchema.optional(),
    fallbacks: z.array(RosterModelBindingSchema).default([]),
    escalation_target: z
      .string()
      .regex(PROVIDER_OR_ROLE_ID_RE, "escalation_target must match ^[a-z0-9][a-z0-9_-]{0,47}$")
      .optional(),
    custom_instructions: z.string().trim().min(1).max(4000).optional(),
    avoid_same_as: z.union([RosterStageIdSchema, z.array(RosterStageIdSchema).min(1)]).optional(),
    allow_full_access_fallback: z.boolean().default(false),
    verifier_capabilities: z.array(z.enum(VERIFIER_CAPABILITIES)).min(1).optional(),
    builtin: z.boolean().default(false),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (
      (entry.mode === "agent" || entry.mode === "on_conflict") &&
      entry.enabled &&
      !entry.primary
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Enabled agent-mode roster entry requires a primary model binding",
        path: ["primary"],
      });
    }
  });
export type RosterEntry = z.infer<typeof RosterEntrySchema>;

export const RosterConfigSchema = z
  .object({
    schema_version: z.literal(2),
    heterogeneous_review: z.boolean().default(true),
    pm_orchestration: PmOrchestrationPolicySchema.default({
      enabled: true,
      allow_auto_tester: true,
      prefer_unthrottled: true,
      require_review_for_core: true,
    }),
    roster: z.record(
      z.string().regex(PROVIDER_OR_ROLE_ID_RE, "roster key must match ^[a-z0-9][a-z0-9_-]{0,47}$"),
      RosterEntrySchema,
    ),
  })
  .strict();
export type RosterConfig = z.infer<typeof RosterConfigSchema>;

export function createDefaultBuiltinRosterMetadata(): Record<BuiltinRosterRoleId, RosterEntry> {
  const out = {} as Record<BuiltinRosterRoleId, RosterEntry>;
  for (const id of BUILTIN_ROSTER_ROLE_IDS) {
    out[id] = RosterEntrySchema.parse({
      ...DEFAULT_ROSTER_SEED[id],
      secondary_stages: [...(DEFAULT_ROSTER_SEED[id].secondary_stages ?? [])],
      fallbacks: [],
      allow_full_access_fallback: false,
    });
  }
  return out;
}

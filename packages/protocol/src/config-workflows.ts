import { z } from "zod";
import { AutonomyModeSchema } from "./autonomy.js";
import {
  SLICE_REVIEW_POLICIES,
  VERIFIER_CAPABILITIES,
  type BuiltinRosterRoleId,
} from "./constants.js";
import {
  PROVIDER_OR_ROLE_ID_RE,
  RosterConfigSchema,
  RosterEntrySchema,
  createDefaultBuiltinRosterMetadata,
  type RosterConfig,
  type RosterEntry,
} from "./config-roster.js";
import {
  WORKFLOW_BINDING_KEYS,
  createDefaultWorkflowTemplates,
  flattenWorkflowSteps,
  type WorkflowBindingKey,
  type WorkflowNodeBinding,
  type WorkflowsConfig,
} from "./workflow-core.js";
import { WorkflowBlueprintSchema, WorkflowNodeBindingSchema } from "./workflow.js";

export const WorkflowTemplateSchema = z
  .object({
    id: z
      .string()
      .regex(PROVIDER_OR_ROLE_ID_RE, "template id must match ^[a-z0-9][a-z0-9_-]{0,47}$"),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(300).optional(),
    builtin: z.boolean().optional(),
    blueprint: WorkflowBlueprintSchema,
  })
  .strict();

function makeStageMapSchema<S extends z.ZodTypeAny>(s: S) {
  return z
    .object({
      intake: s.optional(),
      research: s.optional(),
      plan: s.optional(),
      implement: s.optional(),
      review: s.optional(),
      accept: s.optional(),
      advisor: s.optional(),
      resolver: s.optional(),
      triage: s.optional(),
      retro: s.optional(),
    })
    .strict();
}

const StageBindingsMapSchema = makeStageMapSchema(WorkflowNodeBindingSchema);
const StageFallbacksMapSchema = makeStageMapSchema(z.array(WorkflowNodeBindingSchema));
const StageBooleanMapSchema = makeStageMapSchema(z.boolean());

export const WorkflowsConfigSchema = z
  .object({
    schema_version: z.literal(1),
    default_template_id: z.string().min(1).default("standard_dev"),
    heterogeneous_review: z.boolean().default(false),
    stage_bindings: StageBindingsMapSchema.default({}),
    stage_fallbacks: StageFallbacksMapSchema.default({}),
    allow_full_access_fallback: StageBooleanMapSchema.default({}),
    disabled_stages: StageBooleanMapSchema.optional(),
    verifier_capabilities: z.array(z.enum(VERIFIER_CAPABILITIES)).min(1).default(["cli"]),
    deliver_mode: z.enum(["kernel", "on_conflict", "agent"]).default("kernel"),
    deliver_binding: WorkflowNodeBindingSchema.optional(),
    default_autonomy: AutonomyModeSchema.optional(),
    slice_review_policy: z.enum(SLICE_REVIEW_POLICIES).optional(),
    templates: z.array(WorkflowTemplateSchema).min(1),
  })
  .strict()
  .superRefine((val, ctx) => {
    const ids = new Set<string>();
    for (let i = 0; i < val.templates.length; i += 1) {
      const id = val.templates[i]!.id;
      if (ids.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate workflow template id "${id}"`,
          path: ["templates", i, "id"],
        });
      }
      ids.add(id);
    }
    if (!ids.has(val.default_template_id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `default_template_id "${val.default_template_id}" does not exist in templates`,
        path: ["default_template_id"],
      });
    }
  });

const WORKFLOW_BINDING_KEY_TO_ROSTER_ID: Readonly<Record<WorkflowBindingKey, BuiltinRosterRoleId>> =
  {
    intake: "pm",
    research: "researcher",
    plan: "architect",
    implement: "main_dev",
    review: "reviewer",
    accept: "verifier",
    advisor: "advisor",
    resolver: "resolver",
    triage: "triage",
    retro: "retro",
  };

function cloneNodeBinding(binding: WorkflowNodeBinding): WorkflowNodeBinding {
  return {
    provider: binding.provider,
    model: binding.model,
    ...(binding.backend_id !== undefined ? { backend_id: binding.backend_id } : {}),
    ...(binding.effort !== undefined ? { effort: binding.effort } : {}),
  };
}

/** Builds `WorkflowsConfig` defaults or migrates from `RosterConfig`. */
export function createDefaultWorkflowsConfig(roster?: RosterConfig | null): WorkflowsConfig {
  const templates = createDefaultWorkflowTemplates();
  if (!roster) {
    return WorkflowsConfigSchema.parse({
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      stage_bindings: {},
      stage_fallbacks: {},
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli"],
      deliver_mode: "kernel",
      templates,
    });
  }

  const stageBindings: Partial<Record<WorkflowBindingKey, WorkflowNodeBinding>> = {};
  const stageFallbacks: Partial<Record<WorkflowBindingKey, WorkflowNodeBinding[]>> = {};
  const allowFullAccess: Partial<Record<WorkflowBindingKey, boolean>> = {};

  for (const key of WORKFLOW_BINDING_KEYS) {
    const rosterId = WORKFLOW_BINDING_KEY_TO_ROSTER_ID[key];
    let entry = roster.roster[rosterId];
    if (key === "advisor" && (!entry || !entry.enabled || !entry.primary)) {
      const legacyArch = roster.roster.architect;
      if (
        legacyArch?.enabled &&
        legacyArch.secondary_stages.includes("advise") &&
        legacyArch.primary
      ) {
        entry = legacyArch;
      }
    }
    if (!entry) continue;
    if (entry.enabled && entry.primary) {
      stageBindings[key] = cloneNodeBinding(entry.primary);
    }
    if (entry.fallbacks.length > 0) {
      stageFallbacks[key] = entry.fallbacks.map(cloneNodeBinding);
    }
    if (entry.allow_full_access_fallback) {
      allowFullAccess[key] = true;
    }
  }

  const deliverer = roster.roster.deliverer;
  const deliverMode: "kernel" | "on_conflict" | "agent" = deliverer?.mode ?? "kernel";
  const deliverBinding = deliverer?.primary ? cloneNodeBinding(deliverer.primary) : undefined;
  const verifierCaps = roster.roster.verifier?.verifier_capabilities;

  return WorkflowsConfigSchema.parse({
    schema_version: 1,
    default_template_id: "standard_dev",
    heterogeneous_review: roster.heterogeneous_review,
    stage_bindings: stageBindings,
    stage_fallbacks: stageFallbacks,
    allow_full_access_fallback: allowFullAccess,
    verifier_capabilities: verifierCaps && verifierCaps.length > 0 ? [...verifierCaps] : ["cli"],
    deliver_mode: deliverMode,
    ...(deliverBinding !== undefined ? { deliver_binding: deliverBinding } : {}),
    templates,
  });
}

/** Projects single-source `WorkflowsConfig` back into `RosterConfig`. */
export function projectWorkflowsConfigToRoster(
  workflows: WorkflowsConfig,
  existingRoster?: RosterConfig | null,
): RosterConfig {
  const defaults = createDefaultBuiltinRosterMetadata();
  const nextRoster: Record<string, RosterEntry> = {};

  if (existingRoster) {
    for (const [id, entry] of Object.entries(existingRoster.roster)) {
      nextRoster[id] = {
        ...entry,
        secondary_stages: [...(entry.secondary_stages ?? [])],
        fallbacks: (entry.fallbacks ?? []).map(cloneNodeBinding),
        ...(entry.primary ? { primary: cloneNodeBinding(entry.primary) } : {}),
        ...(entry.verifier_capabilities
          ? { verifier_capabilities: [...entry.verifier_capabilities] }
          : {}),
      };
    }
  }

  for (const [id, entry] of Object.entries(defaults)) {
    if (!nextRoster[id]) {
      nextRoster[id] = {
        ...entry,
        secondary_stages: [...(entry.secondary_stages ?? [])],
        fallbacks: [],
      };
    }
  }

  const hasResearchStageInTemplates = workflows.templates.some((tpl) =>
    flattenWorkflowSteps(tpl.blueprint).some((n) => n.kind === "agent" && n.stage === "research"),
  );
  const advisorFallbackChain = [
    workflows.stage_bindings.plan,
    workflows.stage_bindings.review,
    workflows.stage_bindings.intake,
    workflows.stage_bindings.implement,
  ].filter((b): b is WorkflowNodeBinding => Boolean(b));

  for (const key of WORKFLOW_BINDING_KEYS) {
    const rosterId = WORKFLOW_BINDING_KEY_TO_ROSTER_ID[key];
    const base = nextRoster[rosterId] ?? defaults[rosterId];
    const advisorDisabled = key === "advisor" && workflows.disabled_stages?.advisor === true;
    const binding = advisorDisabled
      ? undefined
      : key === "advisor" && !workflows.stage_bindings.advisor
        ? advisorFallbackChain[0]
        : key === "research" && !workflows.stage_bindings.research && hasResearchStageInTemplates
          ? (workflows.stage_bindings.advisor ?? advisorFallbackChain[0])
          : workflows.stage_bindings[key];
    const fallbacks = advisorDisabled
      ? []
      : (workflows.stage_fallbacks[key] ?? []).map(cloneNodeBinding);
    if (key === "advisor" && !advisorDisabled && fallbacks.length === 0 && binding) {
      const seen = new Set<string>([`${binding.provider}::${binding.model}`]);
      for (const cand of advisorFallbackChain) {
        const k = `${cand.provider}::${cand.model}`;
        if (!seen.has(k)) {
          seen.add(k);
          fallbacks.push(cloneNodeBinding(cand));
          if (fallbacks.length >= 2) break;
        }
      }
    }
    const allowFullAccess = workflows.allow_full_access_fallback[key] ?? false;

    const updated: RosterEntry = {
      ...base,
      enabled: Boolean(binding),
      mode: "agent",
      fallbacks,
      allow_full_access_fallback: allowFullAccess,
      ...(key === "accept"
        ? {
            verifier_capabilities:
              workflows.verifier_capabilities.length > 0
                ? [...workflows.verifier_capabilities]
                : ["cli"],
          }
        : {}),
    };
    if (binding) updated.primary = cloneNodeBinding(binding);
    else delete updated.primary;
    nextRoster[rosterId] = RosterEntrySchema.parse(updated);
  }

  const deliverBase = nextRoster.deliverer ?? defaults.deliverer;
  const deliverPrimary =
    workflows.deliver_binding ??
    workflows.stage_bindings.advisor ??
    workflows.stage_bindings.implement ??
    workflows.stage_bindings.intake;
  const effectiveDeliverMode =
    workflows.deliver_mode !== "kernel" && deliverPrimary ? workflows.deliver_mode : "kernel";
  const deliverEntry: RosterEntry = {
    ...deliverBase,
    enabled: true,
    mode: effectiveDeliverMode,
    fallbacks: [],
    allow_full_access_fallback: false,
  };
  if (effectiveDeliverMode !== "kernel" && deliverPrimary)
    deliverEntry.primary = cloneNodeBinding(deliverPrimary);
  else delete deliverEntry.primary;
  nextRoster.deliverer = RosterEntrySchema.parse(deliverEntry);

  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: workflows.heterogeneous_review,
    ...(existingRoster?.pm_orchestration
      ? { pm_orchestration: { ...existingRoster.pm_orchestration } }
      : {}),
    roster: nextRoster,
  });
}

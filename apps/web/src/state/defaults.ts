import {
  DEFAULT_MAX_CARD_TOKENS,
  WORKFLOW_BINDING_KEYS,
  createDefaultWorkflowTemplates,
  type LimitsConfig,
  type RosterConfig,
  type WorkflowBindingKey,
  type WorkflowNodeBinding,
  type WorkflowsConfig,
} from "@kiln/protocol/web";

export const DEFAULT_LIMITS: LimitsConfig = {
  schema_version: 1,
  max_concurrent_slots: 5,
  p0_extra_slot: true,
  max_waiting_wip: 5,
  retries_per_stage: 2,
  review_rounds: 2,
  advisor_calls: 3,
  enforce_card_token_limit: false,
  max_card_tokens: DEFAULT_MAX_CARD_TOKENS,
};

export const DEFAULT_ROSTER: RosterConfig = {
  schema_version: 2,
  heterogeneous_review: true,
  pm_orchestration: {
    enabled: true,
    allow_auto_tester: true,
    prefer_unthrottled: true,
    require_review_for_core: true,
  },
  roster: {},
};

const BINDING_TO_ROSTER_KEY: Record<WorkflowBindingKey, string> = {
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

export function createFallbackWorkflowsConfig(roster?: RosterConfig | null): WorkflowsConfig {
  const stage_bindings: Partial<Record<WorkflowBindingKey, WorkflowNodeBinding>> = {};
  const stage_fallbacks: Partial<Record<WorkflowBindingKey, WorkflowNodeBinding[]>> = {};
  const allow_full_access_fallback: Partial<Record<WorkflowBindingKey, boolean>> = {};

  for (const key of WORKFLOW_BINDING_KEYS) {
    const rKey = BINDING_TO_ROSTER_KEY[key];
    const rEntry = roster?.roster?.[rKey];
    if (
      rEntry?.primary &&
      (key === "intake" ||
        key === "implement" ||
        key === "review" ||
        key === "accept" ||
        key === "advisor" ||
        rEntry.enabled)
    ) {
      stage_bindings[key] = {
        provider: rEntry.primary.provider,
        model: rEntry.primary.model,
        effort: rEntry.primary.effort,
      };
      if (rEntry.fallbacks && rEntry.fallbacks.length > 0) {
        stage_fallbacks[key] = rEntry.fallbacks.map((fb) => ({
          provider: fb.provider,
          model: fb.model,
          effort: fb.effort,
        }));
      }
      if (rEntry.allow_full_access_fallback) {
        allow_full_access_fallback[key] = true;
      }
    }
  }

  const deliverEntry = roster?.roster?.deliverer;
  const deliver_mode: WorkflowsConfig["deliver_mode"] =
    deliverEntry?.mode === "agent"
      ? "agent"
      : deliverEntry?.mode === "on_conflict"
        ? "on_conflict"
        : "kernel";

  return {
    schema_version: 1,
    default_template_id: "standard_dev",
    heterogeneous_review: roster?.heterogeneous_review ?? false,
    stage_bindings,
    stage_fallbacks,
    allow_full_access_fallback,
    verifier_capabilities: roster?.roster?.verifier?.verifier_capabilities
      ? [...roster.roster.verifier.verifier_capabilities]
      : ["cli"],
    deliver_mode,
    ...(deliverEntry?.primary
      ? {
          deliver_binding: {
            provider: deliverEntry.primary.provider,
            model: deliverEntry.primary.model,
            effort: deliverEntry.primary.effort,
          },
        }
      : {}),
    templates: createDefaultWorkflowTemplates(),
  };
}

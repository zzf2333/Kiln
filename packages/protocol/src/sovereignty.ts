export const HUMAN_REDLINE_KINDS = [
  "contract_or_scope_change",
  "host_or_external_effect",
  "budget_or_config_blocked",
  "security_guardrail_breach",
  "unresolved_major_disagreement",
] as const;

export type HumanRedlineKind = (typeof HUMAN_REDLINE_KINDS)[number];

export type DecisionSovereignty =
  | { owner: "advisor" }
  | { owner: "human"; redline: HumanRedlineKind };

const CONTRACT_OR_SCOPE_REDLINES: ReadonlySet<string> = new Set([
  "scope",
  "scope_change",
  "scope_clarification",
  "scope_expansion",
  "scope_ambiguity",
  "review_scope_clarification",
  "out_of_scope",
  "gate_scope_violation",
  "deliver_scope_violation",
  "goal_change",
  "contract_change",
  "product_direction",
  "requirement_change",
  "frozen_test_escalation",
  "frozen_files_changed",
  "human_accept",
  "plan_review",
  "copilot_plan_review",
  "subtask_split_approval",
]);

const HOST_OR_EXTERNAL_REDLINES: ReadonlySet<string> = new Set([
  "external_action",
  "external_action_approval",
  "external_deliver_pr",
  "external_deliver_cmd",
  "host_scoped_approval",
  "host_scoped_apply",
  "host_scoped_apply_error",
  "host_scoped_restore",
  "deliver_approval",
  "deliver_overnight_hold",
  "deliver_merge_conflict",
  "deliver_merge_blocked",
  "deliver_final_accept_failed",
  "deliver_conflict_verify_failed",
  "destructive_action",
  "production_write",
  "git_push",
  "release_publish",
]);

const BUDGET_OR_CONFIG_REDLINES: ReadonlySet<string> = new Set([
  "budget_exceeded",
  "max_tokens_exceeded",
  "max_raw_tokens_exceeded",
  "run_turns_exceeded",
  "max_total_implement_rounds_exceeded",
  "max_cost_usd_exceeded",
  "backend_policy",
  "backend_policy_blocked",
  "provider_cooldown",
  "dispatch_error",
  "verifier_capability_missing",
  "auth_required",
  "missing_credentials",
  "upstream_cancelled",
  "write_tool_spin",
]);

const SECURITY_GUARDRAIL_REDLINES: ReadonlySet<string> = new Set([
  "read_only_guardrail_escalation",
  "read_only_workspace_mutation",
  "verifier_workspace_mutation",
  "advisor_guardrail_escalation",
  "advisor_workspace_mutation",
  "advisor_invalid_workflow_patch",
  "advisor_invalid_target_stage",
  "advisor_invalid_contract_amendment",
]);

const MAJOR_DISAGREEMENT_REDLINES: ReadonlySet<string> = new Set([
  "advisor_escalation",
  "advisor_need_decision",
  "dual_synthesis_need_decision",
  "human_redline",
  "major_disagreement",
]);

function matchRedlineToken(token: string): HumanRedlineKind | null {
  const head =
    token
      .trim()
      .toLowerCase()
      .split(/[:(\s]/, 1)[0] ?? "";
  if (!head) {
    return null;
  }
  if (
    head === "scope" ||
    head.startsWith("scope_") ||
    head.endsWith("_scope_clarification") ||
    head.endsWith("_scope_violation") ||
    head.startsWith("frozen_") ||
    CONTRACT_OR_SCOPE_REDLINES.has(head)
  ) {
    return "contract_or_scope_change";
  }
  if (
    head.startsWith("host_scoped") ||
    head.startsWith("host_apply") ||
    head.startsWith("external_") ||
    head.startsWith("deliver_") ||
    HOST_OR_EXTERNAL_REDLINES.has(head)
  ) {
    return "host_or_external_effect";
  }
  if (head.startsWith("backend_policy") || BUDGET_OR_CONFIG_REDLINES.has(head)) {
    return "budget_or_config_blocked";
  }
  if (
    head.startsWith("read_only_") ||
    head.startsWith("advisor_invalid_") ||
    head.startsWith("advisor_requires_") ||
    SECURITY_GUARDRAIL_REDLINES.has(head)
  ) {
    return "security_guardrail_breach";
  }
  if (MAJOR_DISAGREEMENT_REDLINES.has(head)) {
    return "unresolved_major_disagreement";
  }
  return null;
}

/**
 * Inverts escalation sovereignty: defaults agent questions and blockers to `advisor`,
 * reserving human `waiting` exclusively for the 5 Human-Only Redlines.
 */
export function classifyDecisionSovereignty(input: {
  category?: string | null;
  reason?: string | null;
}): DecisionSovereignty {
  const redline = matchRedlineToken(input.category ?? "") ?? matchRedlineToken(input.reason ?? "");
  return redline !== null ? { owner: "human", redline } : { owner: "advisor" };
}

const ADVISOR_INHERITANCE_KEYS = ["plan", "review", "intake", "implement"] as const;

/**
 * Resolves the inherited workflow binding key for optional/derived stages (`advisor` inherits
 * from `plan -> review -> intake -> implement` unless explicitly disabled via `disabledStages`).
 */
export function resolveInheritedStageBindingSource<K extends string>(
  key: K,
  stageBindings: Readonly<Partial<Record<string, unknown>>>,
  inheritanceMap: Readonly<Record<string, readonly string[]>>,
  disabledStages?: Readonly<Partial<Record<string, boolean>>>,
): K | null {
  if (key === "advisor") {
    if (disabledStages?.advisor === true) return null;
    for (const candidate of ADVISOR_INHERITANCE_KEYS) {
      if (stageBindings[candidate]) return candidate as K;
    }
    return null;
  }
  if (key === "plan" || key === "research" || key === "triage" || key === "resolver") {
    if (stageBindings.advisor) return "advisor" as K;
  }
  if (key === "retro") {
    if (stageBindings.advisor) return "advisor" as K;
    if (stageBindings.review) return "review" as K;
  }
  const chainKey = key === "intake" ? "pm" : key === "implement" ? "main_dev" : key;
  for (const anc of inheritanceMap[chainKey] ?? []) {
    const mapped = anc === "main_dev" ? "implement" : anc === "reviewer" ? "review" : anc;
    if (stageBindings[mapped]) return mapped as K;
  }
  return null;
}

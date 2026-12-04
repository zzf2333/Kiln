import {
  RosterConfigSchema,
  createDefaultBuiltinRosterMetadata,
  type ReasoningEffort,
  type RoleId,
  type RosterConfig,
  type RosterEntry,
  type RosterModelBinding,
} from "@kiln/protocol";

export interface LegacyRoleFallbackInput {
  agent: string;
  model: string;
  backend_id?: string;
  reasoning_effort?: ReasoningEffort;
}

export interface LegacyRoleAssignmentInput {
  agent: string;
  model: string;
  backend_id?: string;
  reasoning_effort?: ReasoningEffort;
  fallback?: LegacyRoleFallbackInput;
  avoid_same_model_as?: RoleId;
  allow_full_access_fallback?: boolean;
}

export interface LegacyRolesInput {
  schema_version?: 1;
  heterogeneous_review?: boolean;
  roles: Partial<Record<RoleId, LegacyRoleAssignmentInput>>;
}

const LEGACY_TO_ROSTER_KEY: Readonly<Record<RoleId, string>> = {
  intake: "pm",
  worker: "main_dev",
  advisor: "advisor",
  reviewer: "reviewer",
  verifier: "verifier",
  triage: "triage",
  resolver: "resolver",
};

function toBinding(a: LegacyRoleAssignmentInput | LegacyRoleFallbackInput): RosterModelBinding {
  return {
    provider: a.agent,
    model: a.model,
    ...(a.backend_id ? { backend_id: a.backend_id } : {}),
    ...(a.reasoning_effort ? { effort: a.reasoning_effort } : {}),
  };
}

/**
 * Test-only helper migrating legacy `{ heterogeneous_review, roles: { ... } }` fixtures
 * into canonical `RosterConfig` while preserving all original bindings and fallbacks.
 */
export function makeRosterFromLegacyRoles(input: LegacyRolesInput): RosterConfig {
  const roster = createDefaultBuiltinRosterMetadata() as Record<string, RosterEntry>;

  for (const [legacyRole, assignment] of Object.entries(input.roles) as Array<
    [RoleId, LegacyRoleAssignmentInput | undefined]
  >) {
    if (!assignment) continue;
    const rosterKey = LEGACY_TO_ROSTER_KEY[legacyRole];
    const base = roster[rosterKey]!;
    roster[rosterKey] = {
      ...base,
      enabled: true,
      mode: "agent",
      primary: toBinding(assignment),
      fallbacks: assignment.fallback
        ? [
            toBinding({
              ...assignment.fallback,
              ...(assignment.fallback.backend_id === undefined &&
              assignment.backend_id !== undefined
                ? { backend_id: assignment.backend_id }
                : {}),
            }),
          ]
        : [],
      ...(assignment.avoid_same_model_as !== undefined
        ? {
            avoid_same_as:
              assignment.avoid_same_model_as === "worker"
                ? "implement"
                : assignment.avoid_same_model_as === "reviewer"
                  ? "review"
                  : assignment.avoid_same_model_as === "verifier"
                    ? "accept"
                    : assignment.avoid_same_model_as === "intake"
                      ? "intake"
                      : assignment.avoid_same_model_as === "triage"
                        ? "triage"
                        : assignment.avoid_same_model_as === "advisor"
                          ? "advise"
                          : "implement",
          }
        : {}),
      allow_full_access_fallback: assignment.allow_full_access_fallback ?? false,
    };
  }

  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: input.heterogeneous_review ?? true,
    pm_orchestration: {},
    roster,
  });
}

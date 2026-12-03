import { z } from "zod";
import { AutonomyModeSchema } from "./autonomy.js";
import { DEFAULT_ROSTER_SEED } from "./roster-defaults.js";
import {
  WORKFLOW_BINDING_KEYS,
  createDefaultWorkflowTemplates,
  flattenWorkflowSteps,
  type WorkflowBindingKey,
  type WorkflowNodeBinding,
  type WorkflowsConfig,
} from "./workflow-core.js";
import { WorkflowBlueprintSchema, WorkflowNodeBindingSchema } from "./workflow.js";
import {
  BUILTIN_ROSTER_ROLE_IDS,
  CORE_COGNITIVE_ROSTER_IDS,
  COST_SOURCES,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MAX_CARD_TOKENS,
  DEFAULT_REMOTE_PORT,
  DERIVED_ROSTER_INHERITANCE,
  PRIORITIES,
  PROVIDER_ADAPTER_KINDS,
  PROVIDER_USAGE_SCOPES,
  REASONING_EFFORTS,
  REMOTE_NOTIFICATION_CHANNELS,
  ROLE_IDS,
  ROSTER_EXECUTION_MODES,
  ROSTER_GROUPS,
  ROSTER_PERMISSIONS,
  ROSTER_TIER_HINTS,
  SHA256_HEX_RE,
  STAGE_IDS,
  TUI_TERMINAL_IDS,
  VERIFIER_CAPABILITIES,
  isReadOnlyRosterPermission,
  isWriteCapableRosterPermission,
  type BuiltinRosterRoleId,
  type CostSource,
  type Priority,
  type ProviderAdapterKind,
  type ProviderUsageScope,
  type ReasoningEffort,
  type RemoteNotificationChannel,
  type RoleId,
  type RosterExecutionMode,
  type RosterGroup,
  type RosterPermission,
  type RosterTierHint,
  type TuiTerminalId,
  type VerifierCapability,
} from "./constants.js";

export {
  BUILTIN_ROSTER_ROLE_IDS,
  CORE_COGNITIVE_ROSTER_IDS,
  COST_SOURCES,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MAX_CARD_TOKENS,
  DEFAULT_REMOTE_PORT,
  DERIVED_ROSTER_INHERITANCE,
  PROVIDER_ADAPTER_KINDS,
  PROVIDER_USAGE_SCOPES,
  REASONING_EFFORTS,
  REMOTE_NOTIFICATION_CHANNELS,
  ROLE_IDS,
  ROSTER_EXECUTION_MODES,
  ROSTER_GROUPS,
  ROSTER_PERMISSIONS,
  ROSTER_TIER_HINTS,
  SHA256_HEX_RE,
  TUI_TERMINAL_IDS,
  VERIFIER_CAPABILITIES,
  isReadOnlyRosterPermission,
  isWriteCapableRosterPermission,
  type BuiltinRosterRoleId,
  type CostSource,
  type ProviderAdapterKind,
  type ProviderUsageScope,
  type ReasoningEffort,
  type RemoteNotificationChannel,
  type RoleId,
  type RosterExecutionMode,
  type RosterGroup,
  type RosterPermission,
  type RosterTierHint,
  type TuiTerminalId,
  type VerifierCapability,
};

export const TuiTerminalIdSchema = z.enum(TUI_TERMINAL_IDS);

export const VerifierCapabilitySchema = z.enum(VERIFIER_CAPABILITIES);

export const RoleIdSchema = z.enum(ROLE_IDS);

export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);

export const RoleFallbackSchema = z.object({
  agent: z.string().min(1),
  model: z.string().min(1),
  backend_id: z.string().min(1).optional(),
  reasoning_effort: ReasoningEffortSchema.optional(),
});
export type RoleFallback = z.infer<typeof RoleFallbackSchema>;

export const RoleAssignmentSchema = z.object({
  agent: z.string().min(1),
  model: z.string().min(1),
  backend_id: z.string().min(1).optional(),
  reasoning_effort: ReasoningEffortSchema.optional(),
  fallback: RoleFallbackSchema.optional(),
  avoid_same_model_as: RoleIdSchema.optional(),
  allow_full_access_fallback: z.boolean().default(false),
});
export type RoleAssignment = z.infer<typeof RoleAssignmentSchema>;

export const RolesMapSchema = z
  .object({
    intake: RoleAssignmentSchema.optional(),
    worker: RoleAssignmentSchema.optional(),
    reviewer: RoleAssignmentSchema.optional(),
    verifier: RoleAssignmentSchema.optional(),
    triage: RoleAssignmentSchema.optional(),
    advisor: RoleAssignmentSchema.optional(),
    resolver: RoleAssignmentSchema.optional(),
  })
  .strict();

export const RolesConfigSchema = z.object({
  schema_version: z.literal(1),
  heterogeneous_review: z.boolean().default(true),
  roles: RolesMapSchema,
});
export type RolesConfig = z.infer<typeof RolesConfigSchema>;

export const LimitsConfigSchema = z.object({
  schema_version: z.literal(1),
  max_concurrent_slots: z.number().int().min(1).default(5),
  p0_extra_slot: z.boolean().default(true),
  max_waiting_wip: z.number().int().min(1).default(5),
  retries_per_stage: z.number().int().min(0).default(2),
  review_rounds: z.number().int().min(0).default(2),
  advisor_calls: z.number().int().min(0).default(1),
  max_card_tokens: z.number().int().min(1).default(DEFAULT_MAX_CARD_TOKENS),
  warm_cache_ttl_sec: z.number().int().min(30).max(3600).optional(),
  auto_retro_high_signal: z.boolean().optional(),
  max_card_cost_usd: z.number().finite().positive().optional(),
  daily_budget_usd: z.number().finite().positive().optional(),
  monthly_budget_usd: z.number().finite().positive().optional(),
  budget_soft_warning_ratio: z.number().finite().min(0.1).max(0.99).optional(),
  budget_exclude_subscription_providers: z.boolean().optional(),
  stall_timeout_sec: z.number().int().min(0).max(86_400).optional(),
  preferred_tui_terminal: TuiTerminalIdSchema.optional(),
});
export type LimitsConfig = z.infer<typeof LimitsConfigSchema>;

export const ModelPricingSchema = z.object({
  in: z.number().finite().nonnegative(),
  cached: z.number().finite().nonnegative(),
  cache_write: z.number().finite().nonnegative().optional(),
  out: z.number().finite().nonnegative(),
  context_window: z.number().int().positive().optional(),
});
export type ModelPricing = z.infer<typeof ModelPricingSchema>;

export const PRICING_SYNC_SOURCES = ["models.dev", "litellm", "builtin"] as const;
export type PricingSyncSource = (typeof PRICING_SYNC_SOURCES)[number];
export const PricingSyncSourceSchema = z.enum(PRICING_SYNC_SOURCES);

export const PricingSyncMetaSchema = z.object({
  source: PricingSyncSourceSchema,
  synced_at: z.string().min(1),
});
export type PricingSyncMeta = z.infer<typeof PricingSyncMetaSchema>;

export const PricingConfigSchema = z.object({
  schema_version: z.literal(1),
  models: z.record(z.string().min(1), ModelPricingSchema),
  custom_models: z.array(z.string().min(1)).optional(),
  sync: PricingSyncMetaSchema.optional(),
});
export type PricingConfig = z.infer<typeof PricingConfigSchema>;

interface ParsedHttpUrlLike {
  protocol: string;
  hostname: string;
  search: string;
  hash: string;
}

type GlobalUrlCtor = new (input: string) => ParsedHttpUrlLike;

function parseHttpOrHttpsUrl(raw: string): ParsedHttpUrlLike | null {
  const UrlCtor = (globalThis as { URL?: GlobalUrlCtor }).URL;
  if (typeof UrlCtor === "function") {
    try {
      const parsed = new UrlCtor(raw);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        parsed.hostname.length > 0
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }
  const fallbackMatch = /^(https?:)\/\/([^/?#\s]+)([^?#\s]*)(\?[^#\s]*)?(#\S*)?$/i.exec(raw);
  if (!fallbackMatch) {
    return null;
  }
  return {
    protocol: fallbackMatch[1]!.toLowerCase(),
    hostname: fallbackMatch[2]!,
    search: fallbackMatch[4] ?? "",
    hash: fallbackMatch[5] ?? "",
  };
}

function isValidHttpOrHttpsUrl(raw: string): boolean {
  return parseHttpOrHttpsUrl(raw) !== null;
}

export const PublicRemoteUrlSchema = z
  .string()
  .trim()
  .refine(isValidHttpOrHttpsUrl, {
    message: "public_url must be a valid https:// or http:// URL",
  })
  .refine(
    (raw) => {
      const parsed = parseHttpOrHttpsUrl(raw);
      return parsed !== null && parsed.search === "" && parsed.hash === "";
    },
    {
      message: "public_url must not contain query parameters or URL fragments",
    },
  );

export const RemoteNotificationChannelSchema = z.enum(REMOTE_NOTIFICATION_CHANNELS);

const RemoteNotificationPrioritySchema = z.enum(PRIORITIES);

const DEFAULT_NOTIFICATION_CONFIG = {
  enabled: false,
  channel: "webhook" as RemoteNotificationChannel,
  url: "",
  priorities: ["P0", "P1"] as Priority[],
};

export const RemoteNotificationsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    channel: RemoteNotificationChannelSchema.default("webhook"),
    url: z
      .string()
      .trim()
      .default("")
      .refine((v) => v === "" || isValidHttpOrHttpsUrl(v), {
        message: "notifications.url must be empty or a valid https:// or http:// URL",
      }),
    secret: z.string().min(1).optional(),
    priorities: z
      .array(RemoteNotificationPrioritySchema)
      .default(["P0", "P1"])
      .transform((arr) => Array.from(new Set(arr))),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && cfg.url.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "notifications.url is required when notifications are enabled",
        path: ["url"],
      });
    }
  });
export type RemoteNotificationsConfig = z.infer<typeof RemoteNotificationsConfigSchema>;

export const RemoteConfigSchema = z
  .object({
    schema_version: z.literal(1),
    enabled: z.boolean().default(false),
    remote_port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .refine((port) => port !== DEFAULT_LOCAL_PORT, {
        message: `remote_port must differ from default local port (${DEFAULT_LOCAL_PORT})`,
      })
      .default(DEFAULT_REMOTE_PORT),
    public_url: PublicRemoteUrlSchema.optional(),
    keep_awake_on_ac: z.boolean().default(false),
    notifications: RemoteNotificationsConfigSchema.default(() => ({
      ...DEFAULT_NOTIFICATION_CONFIG,
      priorities: [...DEFAULT_NOTIFICATION_CONFIG.priorities],
    })),
  })
  .strict();
export type RemoteConfig = z.infer<typeof RemoteConfigSchema>;

export function createDefaultRemoteConfig(): RemoteConfig {
  return RemoteConfigSchema.parse({ schema_version: 1 });
}

export const PairedDeviceSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    token_sha256: z
      .string()
      .regex(SHA256_HEX_RE, "token_sha256 must be a 64-char lowercase hex SHA-256 hash"),
    created_at: z.string().min(1),
    last_seen_at: z.string().min(1),
    last_user_agent: z.string().min(1).optional(),
    revoked_at: z.string().min(1).optional(),
  })
  .strict();
export type PairedDevice = z.infer<typeof PairedDeviceSchema>;

export const PublicPairedDeviceSchema = PairedDeviceSchema.omit({
  token_sha256: true,
});
export type PublicPairedDevice = z.infer<typeof PublicPairedDeviceSchema>;

export const DevicesConfigSchema = z
  .object({
    schema_version: z.literal(1),
    devices: z.array(PairedDeviceSchema).default([]),
  })
  .strict();
export type DevicesConfig = z.infer<typeof DevicesConfigSchema>;

export const PROVIDER_OR_ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const ProviderAdapterKindSchema = z.enum(PROVIDER_ADAPTER_KINDS);
export const ProviderUsageScopeSchema = z.enum(PROVIDER_USAGE_SCOPES);

export const ProviderUsageRuleSchema = z
  .object({
    scope: ProviderUsageScopeSchema.default("per_turn"),
    input_includes_cache: z.boolean().default(false),
    reasoning_included_in_output: z.boolean().default(true),
  })
  .strict();
export type ProviderUsageRule = z.infer<typeof ProviderUsageRuleSchema>;

export const ProviderQuotaPolicySchema = z
  .object({
    soft_daily_usd: z.number().finite().positive().optional(),
    soft_weekly_usd: z.number().finite().positive().optional(),
    soft_monthly_usd: z.number().finite().positive().optional(),
  })
  .strict();
export type ProviderQuotaPolicy = z.infer<typeof ProviderQuotaPolicySchema>;

export const ProviderEntrySchema = z
  .object({
    id: z
      .string()
      .regex(PROVIDER_OR_ROLE_ID_RE, "id must be 1-48 chars matching ^[a-z0-9][a-z0-9_-]{0,47}$"),
    label: z.string().min(1),
    adapter: ProviderAdapterKindSchema,
    enabled: z.boolean().default(true),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string().min(1), z.string()).default({}),
    custom_models: z.array(z.string().min(1)).default([]),
    billing_mode: z.enum(["api", "subscription"]).optional(),
    usage_rule: ProviderUsageRuleSchema.optional(),
    quota: ProviderQuotaPolicySchema.optional(),
  })
  .strict();
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>;

export const ProvidersConfigSchema = z
  .object({
    schema_version: z.literal(1),
    providers: z.array(ProviderEntrySchema).default([]),
  })
  .strict();
export type ProvidersConfig = z.infer<typeof ProvidersConfigSchema>;

export function createDefaultProvidersConfig(): ProvidersConfig {
  return ProvidersConfigSchema.parse({
    schema_version: 1,
    providers: [
      {
        id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        command: "codex",
        args: ["app-server"],
        usage_rule: {
          scope: "cumulative_thread",
          input_includes_cache: true,
          reasoning_included_in_output: true,
        },
      },
      {
        id: "pi",
        label: "Pi Coding Agent",
        adapter: "pi_rpc",
        command: "pi",
        args: ["--mode", "rpc"],
        usage_rule: {
          scope: "per_message",
          input_includes_cache: false,
          reasoning_included_in_output: true,
        },
      },
      {
        id: "agy",
        label: "Antigravity CLI",
        adapter: "acp",
        command: "agy",
        args: ["acp", "--stdio", "--disable-telemetry"],
        usage_rule: {
          scope: "per_turn",
          input_includes_cache: false,
          reasoning_included_in_output: true,
        },
      },
      {
        id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        command: "claude",
        args: ["-p", "--output-format", "stream-json", "--input-format", "stream-json"],
        usage_rule: {
          scope: "per_turn",
          input_includes_cache: false,
          reasoning_included_in_output: true,
        },
      },
      {
        id: "gemini",
        label: "Gemini CLI",
        adapter: "acp",
        command: "gemini",
        args: ["--experimental-acp"],
      },
      {
        id: "opencode",
        label: "OpenCode",
        adapter: "acp",
        command: "opencode",
        args: ["acp"],
      },
    ],
  });
}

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

const LEGACY_TO_ROSTER_KEY: Readonly<Record<RoleId, BuiltinRosterRoleId>> = {
  intake: "pm",
  worker: "main_dev",
  advisor: "advisor",
  reviewer: "reviewer",
  verifier: "verifier",
  triage: "triage",
  resolver: "resolver",
};

function toRosterBinding(assignment: RoleAssignment | RoleFallback): RosterModelBinding {
  return {
    provider: assignment.agent,
    model: assignment.model,
    ...(assignment.backend_id ? { backend_id: assignment.backend_id } : {}),
    ...(assignment.reasoning_effort ? { effort: assignment.reasoning_effort } : {}),
  };
}

function toLegacyAssignment(entry: RosterEntry, avoidSameAs?: RoleId): RoleAssignment | undefined {
  if (!entry.primary) {
    return undefined;
  }
  const fb = entry.fallbacks[0];
  return RoleAssignmentSchema.parse({
    agent: entry.primary.provider,
    model: entry.primary.model,
    ...(entry.primary.backend_id ? { backend_id: entry.primary.backend_id } : {}),
    ...(entry.primary.effort ? { reasoning_effort: entry.primary.effort } : {}),
    ...(fb
      ? {
          fallback: {
            agent: fb.provider,
            model: fb.model,
            ...(fb.backend_id ? { backend_id: fb.backend_id } : {}),
            ...(fb.effort ? { reasoning_effort: fb.effort } : {}),
          },
        }
      : {}),
    ...(avoidSameAs ? { avoid_same_model_as: avoidSameAs } : {}),
    allow_full_access_fallback: entry.allow_full_access_fallback,
  });
}

/**
 * Upgrades `v0.0.4` 7-role `roles.yaml` into `v0.0.5` `roster.yaml` without losing bindings.
 */
export function migrateRolesConfigToRoster(rolesConfig: RolesConfig): RosterConfig {
  const roster = createDefaultBuiltinRosterMetadata() as Record<string, RosterEntry>;

  for (const roleId of ROLE_IDS) {
    const legacy = rolesConfig.roles[roleId];
    if (!legacy) continue;
    const targetId = LEGACY_TO_ROSTER_KEY[roleId];
    const base = roster[targetId]!;
    roster[targetId] = RosterEntrySchema.parse({
      ...base,
      enabled: true,
      mode: "agent",
      primary: toRosterBinding(legacy),
      fallbacks: legacy.fallback ? [toRosterBinding(legacy.fallback)] : [],
      allow_full_access_fallback: legacy.allow_full_access_fallback,
    });
  }

  return RosterConfigSchema.parse({
    schema_version: 2,
    heterogeneous_review: rolesConfig.heterogeneous_review,
    pm_orchestration: {},
    roster,
  });
}

/**
 * Projects `v0.0.5` `roster.yaml` back into legacy 7-role `RolesConfig` for backward compatibility.
 */
export function deriveLegacyRolesConfigFromRoster(rosterConfig: RosterConfig): RolesConfig {
  const roles: Partial<Record<RoleId, RoleAssignment>> = {};
  for (const roleId of ROLE_IDS) {
    const rosterKey = LEGACY_TO_ROSTER_KEY[roleId];
    let entry = rosterConfig.roster[rosterKey];
    if (roleId === "advisor" && (!entry || !entry.enabled)) {
      const legacyArchitect = rosterConfig.roster.architect;
      if (legacyArchitect?.enabled && legacyArchitect.secondary_stages.includes("advise")) {
        entry = legacyArchitect;
      }
    }
    if (!entry || !entry.enabled) continue;
    const mapped = toLegacyAssignment(entry, roleId === "reviewer" ? "worker" : undefined);
    if (mapped) {
      roles[roleId] = mapped;
    }
  }
  return RolesConfigSchema.parse({
    schema_version: 1,
    heterogeneous_review: rosterConfig.heterogeneous_review,
    roles,
  });
}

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

const StageBindingsMapSchema = z
  .object({
    intake: WorkflowNodeBindingSchema.optional(),
    research: WorkflowNodeBindingSchema.optional(),
    plan: WorkflowNodeBindingSchema.optional(),
    implement: WorkflowNodeBindingSchema.optional(),
    review: WorkflowNodeBindingSchema.optional(),
    accept: WorkflowNodeBindingSchema.optional(),
    advisor: WorkflowNodeBindingSchema.optional(),
    resolver: WorkflowNodeBindingSchema.optional(),
    triage: WorkflowNodeBindingSchema.optional(),
    retro: WorkflowNodeBindingSchema.optional(),
  })
  .strict();

const StageFallbacksMapSchema = z
  .object({
    intake: z.array(WorkflowNodeBindingSchema).optional(),
    research: z.array(WorkflowNodeBindingSchema).optional(),
    plan: z.array(WorkflowNodeBindingSchema).optional(),
    implement: z.array(WorkflowNodeBindingSchema).optional(),
    review: z.array(WorkflowNodeBindingSchema).optional(),
    accept: z.array(WorkflowNodeBindingSchema).optional(),
    advisor: z.array(WorkflowNodeBindingSchema).optional(),
    resolver: z.array(WorkflowNodeBindingSchema).optional(),
    triage: z.array(WorkflowNodeBindingSchema).optional(),
    retro: z.array(WorkflowNodeBindingSchema).optional(),
  })
  .strict();

const StageBooleanMapSchema = z
  .object({
    intake: z.boolean().optional(),
    research: z.boolean().optional(),
    plan: z.boolean().optional(),
    implement: z.boolean().optional(),
    review: z.boolean().optional(),
    accept: z.boolean().optional(),
    advisor: z.boolean().optional(),
    resolver: z.boolean().optional(),
    triage: z.boolean().optional(),
    retro: z.boolean().optional(),
  })
  .strict();

export const WorkflowsConfigSchema = z
  .object({
    schema_version: z.literal(1),
    default_template_id: z.string().min(1).default("standard_dev"),
    heterogeneous_review: z.boolean().default(false),
    stage_bindings: StageBindingsMapSchema.default({}),
    stage_fallbacks: StageFallbacksMapSchema.default({}),
    allow_full_access_fallback: StageBooleanMapSchema.default({}),
    verifier_capabilities: z.array(z.enum(VERIFIER_CAPABILITIES)).min(1).default(["cli"]),
    deliver_mode: z.enum(["kernel", "on_conflict", "agent"]).default("kernel"),
    deliver_binding: WorkflowNodeBindingSchema.optional(),
    default_autonomy: AutonomyModeSchema.optional(),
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

/**
 * Builds `WorkflowsConfig` defaults or migrates seamlessly from an existing `RosterConfig`.
 */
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

/**
 * Projects single-source `WorkflowsConfig` back into `RosterConfig` (preserving any custom specialist
 * entries and `pm_orchestration` policy) so scheduler/PM/legacy `roles.yaml` remain in lockstep.
 */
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

  for (const key of WORKFLOW_BINDING_KEYS) {
    const rosterId = WORKFLOW_BINDING_KEY_TO_ROSTER_ID[key];
    const base = nextRoster[rosterId] ?? defaults[rosterId];
    const binding =
      key === "research" && !workflows.stage_bindings.research && hasResearchStageInTemplates
        ? (workflows.stage_bindings.advisor ??
          workflows.stage_bindings.intake ??
          workflows.stage_bindings.review ??
          workflows.stage_bindings.implement)
        : workflows.stage_bindings[key];
    const fallbacks = (workflows.stage_fallbacks[key] ?? []).map(cloneNodeBinding);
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
    if (binding) {
      updated.primary = cloneNodeBinding(binding);
    } else {
      delete updated.primary;
    }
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
  if (effectiveDeliverMode !== "kernel" && deliverPrimary) {
    deliverEntry.primary = cloneNodeBinding(deliverPrimary);
  } else {
    delete deliverEntry.primary;
  }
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

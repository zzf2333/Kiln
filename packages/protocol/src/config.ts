import { z } from "zod";
import { PROVIDER_OR_ROLE_ID_RE } from "./config-roster.js";
import {
  BACKEND_ISOLATION_MODES,
  BACKEND_ISOLATION_STATUSES,
  BUILTIN_ROSTER_ROLE_IDS,
  CORE_COGNITIVE_ROSTER_IDS,
  COST_SOURCES,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MAX_CARD_TOKENS,
  DEFAULT_REMOTE_PORT,
  DERIVED_ROSTER_INHERITANCE,
  PRIORITIES,
  PRICING_SYNC_SOURCES,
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
  type BackendIsolationMode,
  type BackendIsolationStatus,
  type BuiltinRosterRoleId,
  type CostSource,
  type Priority,
  type PricingSyncSource,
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
export * from "./config-roster.js";
export * from "./config-workflows.js";

export {
  BACKEND_ISOLATION_MODES,
  BACKEND_ISOLATION_STATUSES,
  BUILTIN_ROSTER_ROLE_IDS,
  CORE_COGNITIVE_ROSTER_IDS,
  COST_SOURCES,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MAX_CARD_TOKENS,
  DEFAULT_REMOTE_PORT,
  DERIVED_ROSTER_INHERITANCE,
  PRICING_SYNC_SOURCES,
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
  type BackendIsolationMode,
  type BackendIsolationStatus,
  type BuiltinRosterRoleId,
  type CostSource,
  type PricingSyncSource,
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

export const LimitsConfigSchema = z.object({
  schema_version: z.literal(1),
  max_concurrent_slots: z.number().int().min(1).default(5),
  p0_extra_slot: z.boolean().default(true),
  max_waiting_wip: z.number().int().min(1).default(5),
  retries_per_stage: z.number().int().min(0).default(2),
  review_rounds: z.number().int().min(0).default(2),
  advisor_calls: z.number().int().min(0).default(3),
  enforce_card_token_limit: z.boolean().optional(),
  max_card_tokens: z.number().int().min(1).default(DEFAULT_MAX_CARD_TOKENS),
  warm_cache_ttl_sec: z.number().int().min(30).max(3600).optional(),
  auto_retro_high_signal: z.boolean().optional(),
  max_card_cost_usd: z.number().finite().positive().optional(),
  daily_budget_usd: z.number().finite().positive().optional(),
  monthly_budget_usd: z.number().finite().positive().optional(),
  budget_soft_warning_ratio: z.number().finite().min(0.1).max(0.99).optional(),
  budget_exclude_subscription_providers: z.boolean().optional(),
  stall_timeout_sec: z.number().int().min(0).max(86_400).optional(),
  tool_stall_timeout_sec: z.number().int().min(0).max(86_400).optional(),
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

export const ProviderAdapterKindSchema = z.enum(PROVIDER_ADAPTER_KINDS);
export const ProviderUsageScopeSchema = z.enum(PROVIDER_USAGE_SCOPES);
export const BackendIsolationModeSchema = z.enum(BACKEND_ISOLATION_MODES);
export const BackendIsolationStatusSchema = z.enum(BACKEND_ISOLATION_STATUSES);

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
    isolation_mode: BackendIsolationModeSchema.optional(),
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

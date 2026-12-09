import type {
  BackendIsolationMode,
  BackendIsolationStatus,
  ProviderAdapterKind,
} from "@kiln/protocol";

export interface ResolveEffectiveIsolationModeParams {
  providerMode?: BackendIsolationMode;
  runSpecMode?: BackendIsolationMode;
  defaultMode?: BackendIsolationMode;
}

/**
 * Resolves the effective isolation mode for a backend run.
 * Explicit `provider.isolation_mode` in `providers.yaml` always wins over per-run defaults.
 */
export function resolveEffectiveIsolationMode(
  params: ResolveEffectiveIsolationModeParams = {},
): BackendIsolationMode {
  return params.providerMode ?? params.runSpecMode ?? params.defaultMode ?? "headless_clean";
}

export interface ResolveBackendIsolationOutcomeParams {
  adapter: ProviderAdapterKind | (string & {});
  providerId: string;
  mode: BackendIsolationMode;
  acpIsolationSupported?: boolean;
}

export interface BackendIsolationOutcome {
  mode: BackendIsolationMode;
  status: BackendIsolationStatus;
  detail: string;
}

/**
 * Classifies the truthful runtime isolation outcome for a provider adapter and effective mode.
 * Unverified ACP CLIs and unknown adapters are explicitly reported as `"unsupported"` rather than `"enforced"`.
 */
export function resolveBackendIsolationOutcome(
  params: ResolveBackendIsolationOutcomeParams,
): BackendIsolationOutcome {
  const { adapter, providerId, mode, acpIsolationSupported } = params;

  if (mode === "inherit_host") {
    return {
      mode,
      status: "inherited",
      detail: `Provider "${providerId}" (${adapter}) running in inherit_host mode.`,
    };
  }

  switch (adapter) {
    case "pi_rpc":
      return {
        mode,
        status: "enforced",
        detail: `Pi RPC provider "${providerId}" isolates host extensions, skills, prompt templates, themes, and context files via --no-* flags.`,
      };
    case "codex_app_server":
      return {
        mode,
        status: "enforced",
        detail: `Codex provider "${providerId}" isolates host customizations via a clean CODEX_HOME containing only auth and sanitized config.`,
      };
    case "claude_direct":
      return {
        mode,
        status: "enforced",
        detail: `Claude Direct provider "${providerId}" isolates user settings and ambient MCP servers via --setting-sources project and --strict-mcp-config.`,
      };
    case "acp":
      if (acpIsolationSupported === true) {
        return {
          mode,
          status: "enforced",
          detail: `ACP provider "${providerId}" enforces verified headless isolation flags.`,
        };
      }
      return {
        mode,
        status: "unsupported",
        detail: `ACP provider "${providerId}" has no verified headless isolation flags; host customizations may still load.`,
      };
    default:
      return {
        mode,
        status: "unsupported",
        detail: `Adapter "${adapter}" for provider "${providerId}" does not declare verified headless isolation.`,
      };
  }
}

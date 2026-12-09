import fs from "node:fs";
import path from "node:path";
import type { BackendCapabilities, BackendIsolationMode, ProviderEntry } from "@kiln/protocol";
import {
  CompositeBackend,
  resolveBackendIsolationOutcome,
  resolveEffectiveIsolationMode,
  type BackendIsolationOutcome,
  type ExecutionBackend,
  type McpStdioMountSpec,
} from "../backend/index.js";
import type { KilnStore } from "../store/index.js";

export interface McpCommandSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface CompiledBinaryDetectInput {
  isBun?: boolean;
  argv1?: string;
  moduleUrl?: string;
  bunMain?: string;
}

function isBunVirtualFsPath(value: string): boolean {
  return (
    value.includes("/$bunfs/") || value.includes("\\$bunfs\\") || /[\\/]~BUN[\\/]/i.test(value)
  );
}

/**
 * Detects whether the current process is executing from a standalone single-file
 * Bun-compiled binary (`bun build --compile`). Returns `false` in Node.js and in
 * uncompiled `bun run` dev sessions.
 */
export function isCompiledKilnBinary(input?: CompiledBinaryDetectInput): boolean {
  const bunRuntime = (globalThis as { Bun?: { main?: unknown } }).Bun;
  const isBun = input?.isBun ?? typeof bunRuntime !== "undefined";
  if (!isBun) {
    return false;
  }

  const argv1 = input?.argv1 ?? process.argv[1] ?? "";
  if (isBunVirtualFsPath(argv1)) {
    return true;
  }

  const moduleUrl = input?.moduleUrl ?? import.meta.url;
  if (isBunVirtualFsPath(moduleUrl)) {
    return true;
  }

  const bunMain = input?.bunMain ?? (typeof bunRuntime?.main === "string" ? bunRuntime.main : "");
  if (isBunVirtualFsPath(bunMain)) {
    return true;
  }

  return false;
}

/**
 * Resolves the `kiln-mcp` stdio command specification used when mounting MCP tools onto agent sessions.
 * In standalone compiled binaries, invokes `[process.execPath, "__mcp"]` in-process via the hidden CLI entrypoint.
 */
export function resolveMcpServerCommand(
  override?: McpCommandSpec,
  options?: {
    compiledBinary?: boolean;
    execPath?: string;
    electronRuntime?: boolean;
    searchStartDir?: string;
  },
): McpCommandSpec {
  if (override) {
    return {
      command: override.command,
      args: [...override.args],
      ...(override.env ? { env: { ...override.env } } : {}),
    };
  }

  const electronRuntime =
    options?.electronRuntime ?? Boolean((process.versions as { electron?: string }).electron);
  const attachElectronEnv = (spec: McpCommandSpec): McpCommandSpec =>
    electronRuntime
      ? {
          ...spec,
          env: {
            ...spec.env,
            ELECTRON_RUN_AS_NODE: "1",
          },
        }
      : spec;
  const execPath = options?.execPath ?? process.execPath;

  const compiled = options?.compiledBinary ?? isCompiledKilnBinary();
  if (compiled) {
    return {
      command: execPath,
      args: ["__mcp"],
    };
  }

  let current = options?.searchStartDir ?? import.meta.dirname;
  for (let i = 0; i < 6; i++) {
    const flatElectronMcp = path.join(current, "kiln-mcp.mjs");
    if (fs.existsSync(flatElectronMcp)) {
      return attachElectronEnv({ command: execPath, args: [flatElectronMcp] });
    }
    const candidate = path.join(current, "packages", "mcp", "dist", "bin.js");
    if (fs.existsSync(candidate)) {
      return attachElectronEnv({ command: execPath, args: [candidate] });
    }
    const siblingCandidate = path.join(current, "mcp", "dist", "bin.js");
    if (fs.existsSync(siblingCandidate)) {
      return attachElectronEnv({ command: execPath, args: [siblingCandidate] });
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return { command: "kiln-mcp", args: [] };
}

/**
 * Builds the stdio MCP mount entry for `kiln` with run-scoped auth and socket coordinates.
 */
export function buildKilnMcpMount(params: {
  mcpServerCommand: {
    command: string;
    args: readonly string[];
    env?: Record<string, string>;
  };
  runToken: string;
  socketPath: string;
  kilnHome: string;
}): McpStdioMountSpec {
  return {
    name: "kiln",
    command: params.mcpServerCommand.command,
    args: [...params.mcpServerCommand.args],
    env: {
      ...(params.mcpServerCommand.env ?? {}),
      KILN_RUN_TOKEN: params.runToken,
      KILN_SOCK_PATH: params.socketPath,
      KILN_HOME: params.kilnHome,
    },
  };
}

function findProviderEntryForRun(
  store: KilnStore,
  backend: ExecutionBackend,
  agent: string,
): ProviderEntry | undefined {
  const providersConfig =
    store.readConfig("providers") ??
    (backend instanceof CompositeBackend ? backend.getProvidersConfig() : null) ??
    store.readEffectiveProvidersConfig();
  return providersConfig.providers.find((p) => p.id === agent);
}

/**
 * Resolves effective isolation mode and truthful isolation outcome for any server-dispatched run
 * (orchestrator tasks, dual-synthesis brains, parallel verify/review, retro, or interactive chat).
 */
export function resolveServerRunIsolation(params: {
  store: KilnStore;
  backend: ExecutionBackend;
  agent: string;
  capabilities?: BackendCapabilities;
  defaultMode: BackendIsolationMode;
}): BackendIsolationOutcome {
  const providerEntry = findProviderEntryForRun(params.store, params.backend, params.agent);
  const mode = resolveEffectiveIsolationMode({
    ...(providerEntry?.isolation_mode !== undefined
      ? { providerMode: providerEntry.isolation_mode }
      : {}),
    runSpecMode: params.defaultMode,
  });
  return resolveBackendIsolationOutcome({
    adapter: providerEntry?.adapter ?? params.backend.backendId,
    providerId: providerEntry?.id ?? params.agent,
    mode,
    ...(params.capabilities?.headlessIsolation !== undefined
      ? { acpIsolationSupported: params.capabilities.headlessIsolation }
      : {}),
  });
}

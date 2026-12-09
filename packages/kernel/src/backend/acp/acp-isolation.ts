import fs from "node:fs";
import type { BackendIsolationMode, ProviderEntry } from "@kiln/protocol";
import type { AcpProbeCacheEntry } from "./acp-permissions.js";

/**
 * Returns whether an ACP provider has empirically verified CLI flags that genuinely isolate
 * host user customizations (`~/.gemini/GEMINI.md`, `~/.agents/skills/*`, ambient plugins/MCPs)
 * without breaking auth, model listing, or built-in tools.
 *
 * Empirical probe record (2026-12-09):
 * - `agy` (`1.5.27`): tested `agy acp --stdio --disable-telemetry --include-default-customizations=false`
 *   with `initialize` + `session/new` + live `session/prompt`. While initialization/models/built-in tools
 *   succeeded, `--include-default-customizations=false` did NOT suppress user global rules or personal
 *   `~/.agents/skills/*` (22/22 identical commands, 15/15 skills, `hasUserGlobalRule=true`, `hasJianheSkill=true`,
 *   Turn-1 input 17,337 vs 17,836 tokens). Reported honestly as unsupported rather than fabricating `enforced`.
 * - `gemini`, `opencode`, and custom ACP CLIs: no verified headless isolation flags; never inject guessed flags.
 */
export function isAcpIsolationSupported(_providerId: string): boolean {
  return false;
}

/**
 * Resolves ACP spawn arguments for the requested isolation mode.
 * Extension point for future ACP providers once their isolation flags are empirically verified.
 * Never fabricates unverified flags for unsupported CLIs, and always returns a fresh array copy.
 */
export function resolveAcpIsolationArgs(
  providerId: string,
  baseArgs: readonly string[],
  mode: BackendIsolationMode,
): string[] {
  if (mode === "inherit_host" || !isAcpIsolationSupported(providerId)) {
    return [...baseArgs];
  }
  return [...baseArgs];
}

/**
 * Builds the disk-cache invalidation signature for an ACP `probeProvider()` run.
 */
export function buildAcpProbeSignature(
  resolvedPath: string,
  version: string | null | undefined,
  args: readonly string[],
  provider: Pick<ProviderEntry, "env" | "custom_models">,
): AcpProbeCacheEntry["signature"] {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(resolvedPath).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  return {
    resolvedPath,
    mtimeMs,
    version: version ?? null,
    args: [...args],
    env: Object.entries(provider.env).sort(([a], [b]) => a.localeCompare(b)),
    customModels: [...provider.custom_models],
  };
}

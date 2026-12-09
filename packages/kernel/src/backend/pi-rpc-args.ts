import fs from "node:fs";
import path from "node:path";
import type { BackendIsolationMode } from "@kiln/protocol";
import { resolveEffectiveIsolationMode } from "./isolation.js";
import { stripConflictingPiFlags, type PiDiscoveredModel } from "./pi-models.js";
import { SessionResumeUnavailableError, type BackendRunSpec } from "./types.js";

export interface BuildPiSessionArgsOptions {
  providerId: string;
  providerArgs: readonly string[];
  discoveredModels: readonly PiDiscoveredModel[] | null;
  kilnHome?: string;
  runSpec: BackendRunSpec;
  isReadOnly: boolean;
  isolationMode?: BackendIsolationMode;
}

export interface BuildPiProbeArgsOptions {
  providerArgs: readonly string[];
  isolationMode?: BackendIsolationMode;
}

function hasPiFlag(
  args: readonly string[],
  exactFlags: readonly string[],
  valueFlags: readonly string[] = [],
): boolean {
  for (const arg of args) {
    if (arg === "--") {
      break;
    }
    if (exactFlags.includes(arg)) {
      return true;
    }
    for (const vf of valueFlags) {
      if (arg.startsWith(`${vf}=`)) {
        return true;
      }
    }
  }
  return false;
}

function appendPiHeadlessIsolationArgs(
  args: string[],
  providerArgs: readonly string[],
  isolationMode: BackendIsolationMode,
): void {
  if (isolationMode !== "headless_clean") {
    return;
  }

  // Isolate headless Pi subprocesses from host ~/.pi/agent/* and personal AGENTS.md unless explicitly configured.
  if (
    !hasPiFlag(providerArgs, ["--extension", "-e", "--no-extensions", "-ne"], ["--extension", "-e"])
  ) {
    args.push("--no-extensions");
  }
  if (!hasPiFlag(providerArgs, ["--skill", "--no-skills", "-ns"], ["--skill"])) {
    args.push("--no-skills");
  }
  if (
    !hasPiFlag(
      providerArgs,
      ["--prompt-template", "--no-prompt-templates", "-np"],
      ["--prompt-template"],
    )
  ) {
    args.push("--no-prompt-templates");
  }
  if (
    !hasPiFlag(providerArgs, ["--theme", "--use-theme", "--no-themes"], ["--theme", "--use-theme"])
  ) {
    args.push("--no-themes");
  }
  if (!hasPiFlag(providerArgs, ["--no-context-files", "-nc"])) {
    args.push("--no-context-files");
  }
}

export function buildPiProbeArgs(options: BuildPiProbeArgsOptions): string[] {
  const { providerArgs, isolationMode = "headless_clean" } = options;
  const args = stripConflictingPiFlags(providerArgs.length > 0 ? providerArgs : ["--mode", "rpc"]);
  appendPiHeadlessIsolationArgs(args, providerArgs, isolationMode);
  if (!args.includes("--no-session")) {
    args.push("--no-session");
  }
  return args;
}

export function buildPiSessionArgs(options: BuildPiSessionArgsOptions): string[] {
  const { providerId, providerArgs, discoveredModels, kilnHome, runSpec, isReadOnly } = options;
  const isolationMode =
    options.isolationMode ?? resolveEffectiveIsolationMode({ runSpecMode: runSpec.isolationMode });
  const args = stripConflictingPiFlags(providerArgs.length > 0 ? providerArgs : ["--mode", "rpc"]);

  const matched = discoveredModels?.find(
    (m) => m.fullId === runSpec.model || m.modelId === runSpec.model,
  );
  if (matched?.provider) {
    args.push("--provider", matched.provider, "--model", matched.modelId);
  } else if (runSpec.model.includes("/")) {
    const slash = runSpec.model.indexOf("/");
    const prov = runSpec.model.slice(0, slash).trim();
    const mod = runSpec.model.slice(slash + 1).trim();
    if (prov && mod) {
      args.push("--provider", prov, "--model", mod);
    } else {
      args.push("--model", runSpec.model);
    }
  } else {
    args.push("--model", runSpec.model);
  }

  if (runSpec.reasoningEffort) {
    args.push("--thinking", runSpec.reasoningEffort);
  }

  if (isReadOnly) {
    args.push("--tools", "read,grep,find,ls", "--no-mcp");
  } else if (runSpec.role === "verifier") {
    args.push("--exclude-tools", "edit");
  }

  appendPiHeadlessIsolationArgs(args, providerArgs, isolationMode);

  const hasExplicitSessionFlag =
    providerArgs.includes("--session") ||
    providerArgs.includes("--session-dir") ||
    providerArgs.includes("--no-session");
  if (!hasExplicitSessionFlag) {
    const resumePath = runSpec.resumeSession?.providerSessionPath?.trim();
    const resumeId = runSpec.resumeSession?.providerSessionId?.trim();
    if (resumePath) {
      if (!fs.existsSync(resumePath)) {
        throw new SessionResumeUnavailableError(
          providerId,
          `Pi session file does not exist: ${resumePath}`,
        );
      }
      args.push("--session", resumePath);
    } else if (resumeId) {
      args.push("--session", resumeId);
    } else if (runSpec.persistSession === true || !runSpec.freshContext) {
      if (kilnHome) {
        const sessionDir = path.join(path.resolve(kilnHome), "agent-homes", "pi", "sessions");
        fs.mkdirSync(sessionDir, {
          recursive: true,
          ...(process.platform !== "win32" ? { mode: 0o700 } : {}),
        });
        args.push("--session-dir", sessionDir);
      }
    } else {
      args.push("--no-session");
    }
  }

  return args;
}

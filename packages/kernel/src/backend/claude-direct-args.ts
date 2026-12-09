import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BackendCapabilities, BackendIsolationMode } from "@kiln/protocol";
import { writeFileAtomic } from "../store/index.js";
import type { BackendModeDescriptor, BackendModelDescriptor, BackendRunSpec } from "./types.js";

export const CLAUDE_DIRECT_CAPABILITIES: BackendCapabilities = {
  interactiveChat: true,
  approvals: false,
  mcpInjection: true,
  usageCacheBreakdown: true,
  interrupt: true,
  imageInput: true,
  cacheWriteTelemetry: true,
  contextWindowTelemetry: false,
  nativeQuotaWindow: false,
  readOnlySandbox: true,
  warmSessionReuse: true,
  headlessIsolation: true,
};

export const CLAUDE_MODES: readonly BackendModeDescriptor[] = [
  { id: "plan", label: "Plan (read-only)" },
  { id: "acceptEdits", label: "Accept edits" },
];

export const DEFAULT_CLAUDE_MODELS: readonly BackendModelDescriptor[] = [
  {
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    thinkingOptions: ["low", "medium", "high"],
  },
  { id: "claude-opus-4-6", label: "Claude Opus 4.6", thinkingOptions: ["low", "medium", "high"] },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", thinkingOptions: ["low", "medium", "high"] },
];

export function mergeClaudeCustomModels(
  base: readonly BackendModelDescriptor[],
  customModels: readonly string[],
): BackendModelDescriptor[] {
  const out = base.map((m) => ({ ...m, thinkingOptions: [...m.thinkingOptions] }));
  const seen = new Set(out.map((m) => m.id));
  for (const raw of customModels) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id, thinkingOptions: [] });
  }
  return out;
}

function hasClaudeFlag(args: readonly string[], flag: string): boolean {
  for (const arg of args) {
    if (arg === "--") {
      break;
    }
    if (arg === flag || arg.startsWith(`${flag}=`)) {
      return true;
    }
  }
  return false;
}

export function stripConflictingClaudeFlags(baseArgs: readonly string[]): string[] {
  const cleaned: string[] = [];
  const skipWithVal = new Set(["--permission-mode", "--model", "--mcp-config", "--resume"]);
  for (let i = 0; i < baseArgs.length; i++) {
    const arg = baseArgs[i]!;
    if (skipWithVal.has(arg)) {
      i += 1;
      continue;
    }
    cleaned.push(arg);
  }
  if (!cleaned.includes("-p") && !cleaned.includes("--print")) {
    cleaned.push("-p");
  }
  if (!cleaned.includes("--output-format")) {
    cleaned.push("--output-format", "stream-json");
  }
  if (!cleaned.includes("--input-format")) {
    cleaned.push("--input-format", "stream-json");
  }
  if (!cleaned.includes("--verbose")) {
    cleaned.push("--verbose");
  }
  return cleaned;
}

/**
 * Builds CLI arguments for `claude -p`.
 * NEVER injects `--bare`, which disables OAuth/keychain login for Claude Pro/Max users.
 * In `headless_clean` mode, isolates host user settings via `--setting-sources project`
 * and ambient MCP servers via `--strict-mcp-config` paired with `--mcp-config <path>`.
 */
export function buildClaudeCliArgs(
  baseArgs: readonly string[],
  runSpec: BackendRunSpec,
  isReadOnly: boolean,
  mcpConfigPath: string | null,
  resumeSessionId: string | null,
  isolationMode: BackendIsolationMode = "headless_clean",
): string[] {
  const args = stripConflictingClaudeFlags(baseArgs);
  args.push("--model", runSpec.model);
  args.push("--permission-mode", isReadOnly ? "plan" : "acceptEdits");
  if (isolationMode === "headless_clean") {
    if (!hasClaudeFlag(baseArgs, "--setting-sources")) {
      args.push("--setting-sources", "project");
    }
    if (mcpConfigPath && !hasClaudeFlag(baseArgs, "--strict-mcp-config")) {
      args.push("--strict-mcp-config");
    }
  }
  if (mcpConfigPath) {
    args.push("--mcp-config", mcpConfigPath);
    const allowedMcpPatterns = (runSpec.mcpServers ?? [])
      .map((s) => s.name.trim())
      .filter((name) => /^[a-zA-Z0-9_-]+$/.test(name))
      .map((name) => `mcp__${name}__*`);
    if (allowedMcpPatterns.length > 0 && !args.includes("--allowedTools")) {
      args.push("--allowedTools", allowedMcpPatterns.join(","));
    }
  }
  if (resumeSessionId) {
    args.push("--resume", resumeSessionId);
  }
  return args;
}

export function writeTempClaudeMcpConfig(
  runSpec: BackendRunSpec,
  isolationMode: BackendIsolationMode = "headless_clean",
): string | null {
  const hasMountedServers = Boolean(runSpec.mcpServers && runSpec.mcpServers.length > 0);
  if (!hasMountedServers && isolationMode !== "headless_clean") {
    return null;
  }
  const mcpServers: Record<
    string,
    { command: string; args: string[]; env?: Record<string, string> }
  > = {};
  for (const s of runSpec.mcpServers ?? []) {
    mcpServers[s.name] = {
      command: s.command,
      args: [...(s.args ?? [])],
      ...(s.env ? { env: { ...s.env } } : {}),
    };
  }
  const filePath = path.join(os.tmpdir(), `kiln-claude-mcp-${randomUUID()}.json`);
  writeFileAtomic(filePath, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });
  return filePath;
}

export function removeTempClaudeMcpConfig(filePath: string | null): void {
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

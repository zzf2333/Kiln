import type { BackendModeDescriptor, BackendModelDescriptor, BackendRunSpec } from "./types.js";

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

export function buildClaudeCliArgs(
  baseArgs: readonly string[],
  runSpec: BackendRunSpec,
  isReadOnly: boolean,
  mcpConfigPath: string | null,
  resumeSessionId: string | null,
): string[] {
  const args = stripConflictingClaudeFlags(baseArgs);
  args.push("--model", runSpec.model);
  args.push("--permission-mode", isReadOnly ? "plan" : "acceptEdits");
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

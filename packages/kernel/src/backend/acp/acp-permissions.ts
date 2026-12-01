import fs from "node:fs";
import path from "node:path";
import type {
  NewSessionResponse,
  PermissionOption,
  RequestPermissionOutcome,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { MCP_TOOL_NAMES, type BackendCapabilities } from "@kiln/protocol";
import { assertSafeSegment, writeFileAtomic } from "../../store/index.js";
import {
  isFullAccessMode,
  selectSafeModeId,
  type BackendModeDescriptor,
  type BackendModelDescriptor,
} from "../types.js";

export interface AcpProbeCacheEntry {
  schemaVersion: 1;
  signature: {
    resolvedPath: string;
    mtimeMs: number;
    version: string | null;
    args: string[];
    env: Array<[string, string]>;
    customModels: string[];
  };
  capabilities: BackendCapabilities;
  modes: BackendModeDescriptor[];
  defaultModeId: string | null;
  models: BackendModelDescriptor[];
  cachedAt: string;
}

export function readAcpProbeCache(
  kilnHome: string | undefined,
  providerId: string,
  expectedSigJson: string,
): AcpProbeCacheEntry | null {
  if (!kilnHome) return null;
  const safeId = assertSafeSegment(providerId, "providerId");
  const cacheFile = path.join(path.resolve(kilnHome), "cache", `acp-probe-${safeId}.json`);
  try {
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<AcpProbeCacheEntry> | null;
    if (
      !parsed ||
      parsed.schemaVersion !== 1 ||
      !parsed.signature ||
      JSON.stringify(parsed.signature) !== expectedSigJson ||
      !parsed.capabilities ||
      typeof parsed.capabilities !== "object" ||
      Array.isArray(parsed.capabilities) ||
      !Array.isArray(parsed.modes) ||
      !parsed.modes.every(
        (m) =>
          Boolean(m) &&
          typeof m === "object" &&
          typeof m.id === "string" &&
          typeof m.label === "string",
      ) ||
      !Array.isArray(parsed.models) ||
      !parsed.models.every(
        (m) =>
          Boolean(m) &&
          typeof m === "object" &&
          typeof m.id === "string" &&
          typeof m.label === "string" &&
          Array.isArray(m.thinkingOptions) &&
          m.thinkingOptions.every((opt) => typeof opt === "string"),
      )
    ) {
      return null;
    }
    return parsed as AcpProbeCacheEntry;
  } catch {
    return null;
  }
}

export function writeAcpProbeCache(
  kilnHome: string | undefined,
  providerId: string,
  entry: AcpProbeCacheEntry,
): void {
  if (!kilnHome) return;
  const safeId = assertSafeSegment(providerId, "providerId");
  const cacheFile = path.join(path.resolve(kilnHome), "cache", `acp-probe-${safeId}.json`);
  try {
    writeFileAtomic(cacheFile, `${JSON.stringify(entry, null, 2)}\n`);
  } catch {
    // Best-effort cache persistence.
  }
}

export interface ExtendedNewSessionResponse extends NewSessionResponse {
  models?: {
    currentModelId?: string | null;
    availableModels?: Array<{
      modelId?: string;
      id?: string;
      name?: string;
      label?: string;
      description?: string;
    }>;
  } | null;
}

export function getDefaultAcpArgs(providerId: string): string[] {
  switch (providerId) {
    case "agy":
      return ["acp", "--stdio", "--disable-telemetry"];
    case "gemini":
      return ["--experimental-acp"];
    default:
      return ["acp"];
  }
}

export const MUTATING_KIND_SET = new Set(["write", "edit", "delete", "move", "execute"]);
const FILE_MUTATING_KIND_SET = new Set(["write", "edit", "delete", "move"]);
const SHELL_INPUT_KEYS = ["command", "cmd", "script", "shell", "executable", "argv", "args"];
const MUTATING_KEYWORD_RE =
  /(?:^|[^a-z0-9])(write|edit|create|delete|remove|unlink|patch|move|rename|mkdir|bash|zsh|sh|shell|exec|command|terminal)(?:$|[^a-z0-9])/i;
const KILN_MCP_TOOL_SET = new Set<string>(MCP_TOOL_NAMES);
const EXPLICIT_KILN_QUALIFIED_TOOL_RE =
  /^(?:mcp__kiln__|kiln(?:__|[/:.-]))(wb_get_context|wb_list_tasks|wb_read_ledger|wb_plan|wb_ask_decision|wb_submit_receipt|wb_propose_ledger)$/i;
const BARE_KILN_TOOL_RE =
  /^(wb_get_context|wb_list_tasks|wb_read_ledger|wb_plan|wb_ask_decision|wb_submit_receipt|wb_propose_ledger)$/i;
const TITLE_KILN_QUALIFIED_RE =
  /^(?:(?:call|run|invoke|tool)\s*:?\s*)?(?:mcp__kiln__|kiln(?:__|[/:]))\s*(wb_get_context|wb_list_tasks|wb_read_ledger|wb_plan|wb_ask_decision|wb_submit_receipt|wb_propose_ledger)$/i;

function splitCamelCase(input: string): string {
  return input.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

export function extractCandidateWritePaths(toolCall: ToolCallUpdate | undefined): string[] {
  const candidates: string[] = [];
  if (!toolCall) {
    return candidates;
  }
  for (const loc of toolCall.locations ?? []) {
    if (typeof loc?.path === "string" && loc.path.trim().length > 0) {
      candidates.push(loc.path.trim());
    }
  }
  if (toolCall.rawInput && typeof toolCall.rawInput === "object") {
    const raw = toolCall.rawInput as Record<string, unknown>;
    for (const key of ["path", "filePath", "file_path", "target", "file", "destination", "dest"]) {
      const val = raw[key];
      if (typeof val === "string" && val.trim().length > 0) {
        candidates.push(val.trim());
      }
    }
  }
  return candidates;
}

/**
 * Checks whether an ACP permission prompt targets one of Kiln's own 7 whitelisted MCP tools
 * (`wb_*`) on a session where `kiln` MCP was explicitly mounted by `kilnd`.
 * Role-level authorization and workspace immutability remain enforced by `kilnd` via HMAC `KILN_RUN_TOKEN`.
 */
export function isAllowedMountedKilnMcpToolCall(
  toolCall: ToolCallUpdate | undefined,
  mountedMcpNames: ReadonlySet<string>,
): boolean {
  if (!toolCall || !mountedMcpNames.has("kiln")) {
    return false;
  }
  const rawKind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";
  if (FILE_MUTATING_KIND_SET.has(rawKind)) {
    return false;
  }
  if (extractCandidateWritePaths(toolCall).length > 0) {
    return false;
  }
  if (toolCall.rawInput !== undefined && toolCall.rawInput !== null) {
    if (typeof toolCall.rawInput !== "object" || Array.isArray(toolCall.rawInput)) {
      return false;
    }
    const rawObj = toolCall.rawInput as Record<string, unknown>;
    if (SHELL_INPUT_KEYS.some((k) => k in rawObj && rawObj[k] !== undefined)) {
      return false;
    }
  }

  const record = toolCall as Record<string, unknown>;
  const meta =
    record._meta && typeof record._meta === "object"
      ? (record._meta as Record<string, unknown>)
      : null;

  const serverCandidates = [
    record.serverName,
    record.mcpServer,
    meta?.serverName,
    meta?.mcpServer,
    meta?.server,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (serverCandidates.some((s) => s.trim().toLowerCase() !== "kiln")) {
    return false;
  }
  const hasExplicitKilnServerMeta = serverCandidates.some((s) => s.trim().toLowerCase() === "kiln");

  const structuredNames = [record.name, meta?.toolName, meta?.name].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (structuredNames.length > 0) {
    return structuredNames.every((rawName) => {
      const trimmed = rawName.trim();
      const qualifiedMatch = EXPLICIT_KILN_QUALIFIED_TOOL_RE.exec(trimmed);
      if (qualifiedMatch?.[1]) {
        return KILN_MCP_TOOL_SET.has(qualifiedMatch[1].toLowerCase());
      }
      if (hasExplicitKilnServerMeta) {
        const bareMatch = BARE_KILN_TOOL_RE.exec(trimmed);
        if (bareMatch?.[1]) {
          return KILN_MCP_TOOL_SET.has(bareMatch[1].toLowerCase());
        }
      }
      return false;
    });
  }

  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  if (!title) {
    return false;
  }
  const titleMatch = TITLE_KILN_QUALIFIED_RE.exec(title);
  return Boolean(titleMatch?.[1] && KILN_MCP_TOOL_SET.has(titleMatch[1].toLowerCase()));
}

export function classifyAcpPermissionToolCall(params: {
  toolCall: ToolCallUpdate | undefined;
  canonicalCwd: string;
  canonicalAllowedWriteRoots: readonly string[];
}): {
  isMutating: boolean;
  outOfRoot: boolean;
  action: string;
  detail: string;
} {
  const { toolCall, canonicalCwd, canonicalAllowedWriteRoots } = params;
  const isMutating = isWriteOrExecuteToolCall(toolCall);
  const candidatePaths = extractCandidateWritePaths(toolCall);
  const outOfRoot =
    isMutating &&
    candidatePaths.some((p) => !isPathInsideRoots(p, canonicalCwd, canonicalAllowedWriteRoots));
  const rawKind = typeof toolCall?.kind === "string" ? toolCall.kind.toLowerCase() : "";
  const action = outOfRoot
    ? "outside_scope"
    : isMutating
      ? MUTATING_KIND_SET.has(rawKind)
        ? rawKind
        : "file_write"
      : rawKind || "read";
  const record = toolCall as Record<string, unknown> | undefined;
  const detail =
    candidatePaths[0] ??
    toolCall?.title ??
    (typeof record?.name === "string" ? record.name : undefined) ??
    JSON.stringify(toolCall ?? {});
  return { isMutating, outOfRoot, action, detail };
}

export function isWriteOrExecuteToolCall(toolCall: ToolCallUpdate | undefined): boolean {
  if (!toolCall) {
    return true;
  }
  const rawKind = typeof toolCall.kind === "string" ? toolCall.kind.trim() : "";
  const kind = rawKind.toLowerCase();
  // Fail closed when `kind` is absent or stripped by @agentclientprotocol/sdk's `defaultOnError`
  // on non-standard values (e.g. "write_file" / "run_shell").
  if (!kind || MUTATING_KIND_SET.has(kind)) {
    return true;
  }
  const record = toolCall as Record<string, unknown>;
  const title = String(toolCall.title ?? "");
  const name = String(record.name ?? "");
  const rawInput = toolCall.rawInput !== undefined ? JSON.stringify(toolCall.rawInput) : "";
  return MUTATING_KEYWORD_RE.test(splitCamelCase(`${rawKind} ${title} ${name} ${rawInput}`));
}

function resolveCanonicalCandidatePath(resolved: string): string {
  try {
    return fs.realpathSync(resolved);
  } catch {
    const missingSegments: string[] = [];
    let probe = resolved;
    while (true) {
      const parent = path.dirname(probe);
      if (parent === probe) {
        return resolved;
      }
      missingSegments.push(path.basename(probe));
      probe = parent;
      try {
        const canonicalAncestor = fs.realpathSync(probe);
        return path.join(canonicalAncestor, ...missingSegments.reverse());
      } catch {
        // Keep walking upward until an existing ancestor directory is found.
      }
    }
  }
}

export function isPathInsideRoots(
  candidatePath: string,
  cwd: string,
  allowedRoots: readonly string[],
): boolean {
  const resolved = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(cwd, candidatePath);

  const canonicalTarget = resolveCanonicalCandidatePath(resolved);

  return allowedRoots.some((root) => {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    return canonicalTarget === root || canonicalTarget.startsWith(prefix);
  });
}

export function pickAllowOption(options: readonly PermissionOption[]): RequestPermissionOutcome {
  const hit =
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => String(o.kind).startsWith("allow")) ??
    options[0];
  return hit ? { outcome: "selected", optionId: hit.optionId } : { outcome: "cancelled" };
}

export function pickRejectOption(options: readonly PermissionOption[]): RequestPermissionOutcome {
  const hit =
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => String(o.kind).startsWith("reject")) ??
    options.find((o) => /reject|deny|cancel/i.test(`${o.optionId} ${o.name}`));
  return hit ? { outcome: "selected", optionId: hit.optionId } : { outcome: "cancelled" };
}

export function toBackendModes(res: ExtendedNewSessionResponse): BackendModeDescriptor[] {
  const rawModes = res.modes?.availableModes ?? [];
  return rawModes.map((m) => {
    const desc: BackendModeDescriptor = {
      id: m.id,
      label: m.name || m.id,
      ...(m.description ? { description: m.description } : {}),
    };
    if (isFullAccessMode(desc)) {
      desc.isFullAccess = true;
    }
    return desc;
  });
}

export function toBackendModels(res: ExtendedNewSessionResponse): BackendModelDescriptor[] {
  const rawModels = res.models?.availableModels ?? [];
  const models: BackendModelDescriptor[] = [];
  const seen = new Set<string>();
  for (const m of rawModels) {
    const id = (m.modelId ?? m.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: (m.name ?? m.label ?? id).trim() || id,
      ...(m.description ? { description: m.description } : {}),
      thinkingOptions: [],
    });
  }
  return models;
}

export function mergeCustomModels(
  discovered: readonly BackendModelDescriptor[],
  customModels: readonly string[],
): BackendModelDescriptor[] {
  const out = discovered.map((m) => ({
    ...m,
    thinkingOptions: [...m.thinkingOptions],
  }));
  const seen = new Set(out.map((m) => m.id));
  for (const raw of customModels) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id, thinkingOptions: [] });
  }
  return out;
}

export function selectAcpSessionModeId(
  providerId: string,
  isReadOnly: boolean,
  modeDescs: readonly BackendModeDescriptor[],
  allowFullAccessFallback?: boolean,
): string | undefined {
  if (!isReadOnly) {
    return selectSafeModeId(providerId, modeDescs, { allowFullAccessFallback });
  }
  if (providerId === "agy") {
    // On Antigravity CLI, switching to `plan` activates IDE `/plan` artifact slash rules (`DO NOT execute...`).
    // Keep safe permission-gated `read-only` or `default` mode; mutating calls remain blocked by `handlePermissionRequest` + git tree guard.
    const agySafe =
      modeDescs.find((m) => m.id === "read-only") ??
      modeDescs.find((m) => m.id === "default" && !isFullAccessMode(m));
    if (agySafe) {
      return agySafe.id;
    }
    return selectSafeModeId(providerId, modeDescs, { allowFullAccessFallback });
  }
  const readOnlyMode = modeDescs.find((m) => m.id === "plan" || m.id === "read-only");
  if (readOnlyMode) {
    return readOnlyMode.id;
  }
  return selectSafeModeId(providerId, modeDescs, { allowFullAccessFallback });
}

export function isReadableInsideCwd(rawPath: string, canonicalCwd: string): string | null {
  if (!rawPath || rawPath.includes("\0")) {
    return null;
  }
  const resolved = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(canonicalCwd, rawPath);
  try {
    const realTarget = fs.realpathSync(resolved);
    const prefix = canonicalCwd.endsWith(path.sep) ? canonicalCwd : `${canonicalCwd}${path.sep}`;
    if (realTarget === canonicalCwd || realTarget.startsWith(prefix)) {
      return realTarget;
    }
    return null;
  } catch {
    return null;
  }
}

export function sliceLineRange(
  content: string,
  line?: number | null,
  limit?: number | null,
): string {
  if (!line && !limit) {
    return content;
  }
  const lines = content.split("\n");
  const startIdx = Math.max(0, (line ?? 1) - 1);
  const endIdx = limit && limit > 0 ? startIdx + limit : lines.length;
  return lines.slice(startIdx, endIdx).join("\n");
}

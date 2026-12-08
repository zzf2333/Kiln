import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BackendCapabilities } from "@kiln/protocol";
import type { BackendModelDescriptor } from "./types.js";

export const PI_RPC_CAPABILITIES: BackendCapabilities = {
  interactiveChat: true,
  approvals: false,
  mcpInjection: false,
  usageCacheBreakdown: true,
  interrupt: true,
  imageInput: true,
  cacheWriteTelemetry: true,
  contextWindowTelemetry: true,
  nativeQuotaWindow: false,
  readOnlySandbox: true,
  warmSessionReuse: true,
};

export interface PiDiscoveredModel {
  fullId: string;
  provider?: string;
  modelId: string;
  baseUrl?: string;
  descriptor: BackendModelDescriptor;
}

export function readPiProviderBaseUrls(env: NodeJS.ProcessEnv): Map<string, string> {
  const out = new Map<string, string>();
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const modelsJsonPath = path.join(agentDir, "models.json");
  try {
    if (!fs.existsSync(modelsJsonPath)) {
      return out;
    }
    const parsed = JSON.parse(fs.readFileSync(modelsJsonPath, "utf8")) as {
      providers?: Record<string, { baseUrl?: unknown }>;
    } | null;
    if (!parsed?.providers || typeof parsed.providers !== "object") {
      return out;
    }
    for (const [provName, cfg] of Object.entries(parsed.providers)) {
      if (cfg && typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()) {
        out.set(provName, cfg.baseUrl.trim());
      }
    }
  } catch {
    // Ignore malformed local models.json
  }
  return out;
}

export function parsePiAvailableModels(
  raw: unknown,
  providerBaseUrls: ReadonlyMap<string, string> = new Map(),
): PiDiscoveredModel[] {
  const obj = raw as { models?: unknown; data?: { models?: unknown } } | null;
  const rawList = Array.isArray(obj?.models)
    ? obj.models
    : Array.isArray(obj?.data?.models)
      ? obj.data.models
      : [];

  const results: PiDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
    if (!rawId) continue;

    const fullId = provider && !rawId.includes("/") ? `${provider}/${rawId}` : rawId;
    if (seen.has(fullId)) continue;
    seen.add(fullId);

    const directBaseUrl = typeof rec.baseUrl === "string" ? rec.baseUrl.trim() : "";
    const baseUrl = directBaseUrl || (provider ? providerBaseUrls.get(provider) : undefined);

    const reasoning = rec.reasoning === true;
    const thinkingOptions: BackendModelDescriptor["thinkingOptions"] = reasoning
      ? ["low", "medium", "high"]
      : [];

    results.push({
      fullId,
      ...(provider ? { provider } : {}),
      modelId: rawId,
      ...(baseUrl ? { baseUrl } : {}),
      descriptor: {
        id: fullId,
        label: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : fullId,
        thinkingOptions,
      },
    });
  }
  return results;
}

export function mergePiModels(
  discovered: readonly PiDiscoveredModel[],
  customModels: readonly string[],
): BackendModelDescriptor[] {
  const out = discovered.map((d) => ({
    ...d.descriptor,
    thinkingOptions: [...d.descriptor.thinkingOptions],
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

export function extractPiRawUsage(rawUsage: unknown) {
  if (!rawUsage || typeof rawUsage !== "object") {
    return null;
  }
  const u = rawUsage as Record<string, unknown>;
  const costObj = u.cost as { total?: unknown } | undefined;
  const providerCost =
    typeof costObj?.total === "number" && Number.isFinite(costObj.total) && costObj.total >= 0
      ? costObj.total
      : undefined;

  return {
    inputTokens: typeof u.input === "number" ? u.input : undefined,
    cachedReadTokens: typeof u.cacheRead === "number" ? u.cacheRead : undefined,
    cacheWriteTokens: typeof u.cacheWrite === "number" ? u.cacheWrite : undefined,
    outputTokens: typeof u.output === "number" ? u.output : undefined,
    reasoningTokens: typeof u.reasoning === "number" ? u.reasoning : undefined,
    ...(providerCost !== undefined
      ? { providerCostUsd: providerCost, costSource: "provider_reported" as const }
      : {}),
  };
}

export function stripConflictingPiFlags(baseArgs: readonly string[]): string[] {
  const cleaned: string[] = [];
  const skipWithVal = new Set(["--provider", "--model", "--thinking", "--tools"]);
  for (let i = 0; i < baseArgs.length; i++) {
    const arg = baseArgs[i]!;
    if (skipWithVal.has(arg)) {
      i += 1;
      continue;
    }
    if (arg === "--no-mcp") {
      continue;
    }
    cleaned.push(arg);
  }
  if (!cleaned.includes("--mode")) {
    cleaned.unshift("--mode", "rpc");
  }
  return cleaned;
}

const MAX_PI_TOOL_DETAIL_CHARS = 600;
const PI_DETAIL_HEAD_SHARE = 0.4;

function formatPiToolDetailHeadTail(joined: string): string {
  if (joined.length <= MAX_PI_TOOL_DETAIL_CHARS) {
    return joined;
  }
  const maxMarkerLen = `\n... [omitted ${joined.length} chars] ...\n`.length;
  const available = MAX_PI_TOOL_DETAIL_CHARS - maxMarkerLen;
  if (available <= 0) {
    return joined.slice(0, MAX_PI_TOOL_DETAIL_CHARS);
  }
  const headLen = Math.floor(available * PI_DETAIL_HEAD_SHARE);
  const tailLen = available - headLen;
  const head = headLen > 0 ? joined.slice(0, headLen) : "";
  const tail = tailLen > 0 ? joined.slice(joined.length - tailLen) : "";
  const omitted = joined.length - head.length - tail.length;
  return `${head}\n... [omitted ${omitted} chars] ...\n${tail}`;
}

export function extractPiToolResultDetail(
  result: unknown,
  rawError: unknown,
): {
  detail?: string;
  exitCode?: number;
} {
  let exitCode: number | undefined;
  const textParts: string[] = [];

  if (typeof result === "string") {
    textParts.push(result);
  } else if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    const details =
      rec.details && typeof rec.details === "object"
        ? (rec.details as Record<string, unknown>)
        : null;
    if (typeof details?.exitCode === "number" && Number.isInteger(details.exitCode)) {
      exitCode = details.exitCode;
    } else if (typeof rec.exitCode === "number" && Number.isInteger(rec.exitCode)) {
      exitCode = rec.exitCode;
    }
    if (Array.isArray(rec.content)) {
      for (const block of rec.content) {
        if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string" && b.text.trim().length > 0) {
            textParts.push(b.text.trim());
          }
        }
      }
    }
    if (typeof rec.error === "string" && rec.error.trim().length > 0) {
      textParts.push(rec.error.trim());
    }
    if (typeof rec.message === "string" && rec.message.trim().length > 0) {
      textParts.push(rec.message.trim());
    }
  }
  if (typeof rawError === "string" && rawError.trim().length > 0) {
    textParts.push(rawError.trim());
  }

  const joined = textParts.join("\n").trim();
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(joined.length > 0 ? { detail: formatPiToolDetailHeadTail(joined) } : {}),
  };
}

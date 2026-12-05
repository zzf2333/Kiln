import type { ModelPricing } from "@kiln/protocol";

/**
 * Curated offline baseline (USD per 1M tokens) used only when remote/user pricing catalogs
 * are unreachable or missing a specific model. Kept strictly in kernel (never bundled to web).
 */
export const BUILTIN_MODEL_PRICING: Record<string, ModelPricing> = {
  "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10 },
  "gpt-6.2-astra": { in: 8, cached: 0.4, out: 40 },
  "gpt-6.1-sol": { in: 2, cached: 0.1, out: 10 },
  "gpt-6.1-terra": { in: 1, cached: 0.05, out: 5 },
  "gpt-6-sol": { in: 2, cached: 0.2, out: 10 },
  "gpt-6-astra": { in: 10, cached: 1, out: 50 },
  "gpt-6-luna": { in: 0.1, cached: 0.01, out: 0.5 },
  "gpt-5.6-sol": { in: 4, cached: 0.4, out: 20 },
  "gpt-5.6-terra": { in: 2, cached: 0.2, out: 12 },
  "gpt-5.6-luna": { in: 0.2, cached: 0.02, out: 1.2 },
  "gpt-5.4": { in: 2.5, cached: 0.25, out: 15 },
  "gpt-5.4-mini": { in: 0.75, cached: 0.075, out: 4.5 },
  "gpt-5.4-nano": { in: 0.2, cached: 0.02, out: 1.25 },
  "gpt-5.3-codex": { in: 1.75, cached: 0.175, out: 14 },
  "gpt-5.2-codex": { in: 1.75, cached: 0.175, out: 14 },
  "gpt-5.2": { in: 1.75, cached: 0.175, out: 14 },
  "gpt-5.1-codex": { in: 1.25, cached: 0.125, out: 10 },
  "gpt-5.1": { in: 1.25, cached: 0.125, out: 10 },
  "gpt-5": { in: 1.25, cached: 0.125, out: 10 },
  "gpt-5-mini": { in: 0.25, cached: 0.025, out: 2 },
  "gpt-5-nano": { in: 0.05, cached: 0.005, out: 0.4 },
  "gpt-4.1": { in: 2, cached: 0.5, out: 8 },
  "gpt-4.1-mini": { in: 0.4, cached: 0.1, out: 1.6 },
  "gpt-4.1-nano": { in: 0.1, cached: 0.025, out: 0.4 },
  "gpt-4o": { in: 2.5, cached: 1.25, out: 10 },
  "gpt-4o-mini": { in: 0.15, cached: 0.075, out: 0.6 },
  "gpt-oss-120b": { in: 0.075, cached: 0.075, out: 0.3 },
  "gpt-oss-20b": { in: 0.045, cached: 0.045, out: 0.167 },
  o3: { in: 2, cached: 0.5, out: 8 },
  "o3-mini": { in: 1.1, cached: 0.55, out: 4.4 },
  "o4-mini": { in: 1.1, cached: 0.275, out: 4.4 },
  "claude-opus-5-5": { in: 4, cached: 0.2, out: 20 },
  "claude-opus-5": { in: 5, cached: 0.5, out: 25 },
  "claude-opus-4-8": { in: 5, cached: 0.5, out: 25 },
  "claude-opus-4-7": { in: 5, cached: 0.5, out: 25 },
  "claude-opus-4-6": { in: 5, cached: 0.5, out: 25 },
  "claude-opus-4-5": { in: 5, cached: 0.5, out: 25 },
  "claude-opus-4-1": { in: 15, cached: 1.5, out: 75 },
  "claude-opus-4": { in: 15, cached: 1.5, out: 75 },
  "claude-sonnet-5-5": { in: 2, cached: 0.1, out: 10 },
  "claude-sonnet-5": { in: 2, cached: 0.2, out: 10 },
  "claude-sonnet-4-6": { in: 3, cached: 0.3, out: 15 },
  "claude-sonnet-4-5": { in: 3, cached: 0.3, out: 15 },
  "claude-sonnet-4": { in: 3, cached: 0.3, out: 15 },
  "claude-3-7-sonnet": { in: 3, cached: 0.3, out: 15 },
  "claude-haiku-5-5": { in: 0.1, cached: 0.01, out: 0.5 },
  "claude-haiku-4-5": { in: 1, cached: 0.1, out: 5 },
  "claude-3-5-haiku": { in: 0.8, cached: 0.08, out: 4 },
  "gemini-4-neon": { in: 3, cached: 0.15, out: 15 },
  "gemini-4-carbon": { in: 2, cached: 0.1, out: 10 },
  "gemini-4-argon": { in: 2, cached: 0.1, out: 10 },
  "gemini-4-hydrogen": { in: 1.5, cached: 0.075, out: 7.5 },
  "gemini-3.8-flash": { in: 0.75, cached: 0.075, out: 3.75 },
  "gemini-3.1-pro": { in: 2, cached: 0.2, out: 12 },
  "gemini-3.1-flash-lite": { in: 0.25, cached: 0.025, out: 1.5 },
  "gemini-3-pro": { in: 2, cached: 0.2, out: 12 },
  "gemini-3-flash": { in: 0.5, cached: 0.05, out: 3 },
  "gemini-2.5-pro": { in: 1.25, cached: 0.125, out: 10 },
  "gemini-2.5-flash": { in: 0.3, cached: 0.03, out: 2.5 },
  "gemini-2.5-flash-lite": { in: 0.1, cached: 0.01, out: 0.4 },
  "deepseek-v3.2": { in: 0.29, cached: 0.29, out: 0.43 },
  "deepseek-chat": { in: 0.28, cached: 0.028, out: 0.42 },
  "deepseek-reasoner": { in: 0.55, cached: 0.14, out: 2.19 },
  "deepseek-v3": { in: 0.28, cached: 0.028, out: 0.42 },
  "deepseek-r1": { in: 0.55, cached: 0.14, out: 2.19 },
  "grok-4": { in: 3, cached: 0.75, out: 15 },
  "grok-3": { in: 3, cached: 0.75, out: 15 },
  "qwen3.8-max": { in: 2, cached: 0.25, out: 6 },
  "qwen3-coder-plus": { in: 1, cached: 0.2, out: 5 },
  "qwen3-max": { in: 1.2, cached: 0.24, out: 6 },
  "kimi-k2.5": { in: 0.627, cached: 0.627, out: 3.3 },
  "glm-5": { in: 0.6, cached: 0.6, out: 2.6 },
  "minimax-m2.5": { in: 0.3, cached: 0.3, out: 1.2 },
};

const TRAILING_VARIANT_SUFFIX_RE =
  /-(?:20\d{2}-\d{2}-\d{2}|20\d{6}|exp-\d{4}|preview-\d{2}-\d{2}|latest|xhigh|high|medium|med|low|minimal|max|thinking|reasoning|think|nothinking|nothink)$/i;

function buildLookupCandidates(rawModelId: string): string[] {
  const seen = new Set<string>();
  const primary: string[] = [];
  const pushPrimary = (val: string): void => {
    const cleaned = val.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      primary.push(cleaned);
    }
  };

  pushPrimary(rawModelId);

  const withoutTag = rawModelId.replace(/[:@][^/@:]+$/, "");
  pushPrimary(withoutTag);

  const bareNames: string[] = [];
  for (const seed of [rawModelId, withoutTag]) {
    let cursor = seed.trim();
    bareNames.push(cursor);
    while (cursor.includes("/")) {
      const idx = cursor.indexOf("/");
      cursor = cursor.slice(idx + 1);
      pushPrimary(cursor);
      bareNames.push(cursor);
    }
  }

  const strippedForms: string[] = [];
  for (const base of bareNames) {
    let cur = base.trim();
    for (let pass = 0; pass < 2; pass += 1) {
      const next = cur.replace(TRAILING_VARIANT_SUFFIX_RE, "");
      if (next === cur || !next) break;
      pushPrimary(next);
      strippedForms.push(next);
      cur = next;
    }
  }

  for (const form of [...bareNames, ...strippedForms]) {
    const trimmedLower = form.trim().toLowerCase();
    if (trimmedLower === "gemini-pro-orchestrator") {
      pushPrimary("gemini-4-neon");
      pushPrimary("gemini-3.1-pro");
      pushPrimary("gemini-3-pro");
      continue;
    }
    const orchMatch = /^gemini-pro-orchestrator-([a-z0-9-]+)$/i.exec(trimmedLower);
    if (orchMatch?.[1]) {
      pushPrimary(`gemini-4-${orchMatch[1]}`);
    }
  }

  const candidates = [...primary];
  for (const base of primary) {
    for (const swapped of [
      base.replace(/(\d)\.(\d)/g, "$1-$2"),
      base.replace(/(\d)-(\d)/g, "$1.$2"),
    ]) {
      if (swapped && !seen.has(swapped)) {
        seen.add(swapped);
        candidates.push(swapped);
      }
    }
  }

  return candidates;
}

/**
 * Resolves pricing for `modelId` using:
 * exact match -> strip `provider/` prefix -> strip date/effort suffix -> aliases -> `.` <-> `-` normalization.
 */
export function lookupModelPrice(
  modelId: string,
  catalog: Record<string, ModelPricing>,
): ModelPricing | null {
  if (Object.hasOwn(catalog, modelId)) {
    const direct = catalog[modelId];
    if (direct) return { ...direct };
  }
  const lowerCatalog = new Map<string, ModelPricing>();
  for (const key of Object.keys(catalog)) {
    const lower = key.toLowerCase();
    if (!lowerCatalog.has(lower) && catalog[key]) {
      lowerCatalog.set(lower, catalog[key]!);
    }
  }
  for (const candidate of buildLookupCandidates(modelId)) {
    const matched = Object.hasOwn(catalog, candidate)
      ? catalog[candidate]
      : lowerCatalog.get(candidate);
    if (matched) {
      return { ...matched };
    }
  }
  return null;
}

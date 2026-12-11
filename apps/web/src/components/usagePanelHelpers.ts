import type { BootstrapTask, ProviderRuntimeStatus, UsageBucketSummary } from "../api/types";
export type { UsageBucketSummary };
import { fmtCooldownShort } from "../state/format";

export function summarizeProviderModelBuckets(
  providerId: string,
  byAgentModel: Record<string, Record<string, UsageBucketSummary>> | undefined,
  tasks: readonly BootstrapTask[],
): Array<[string, UsageBucketSummary]> {
  const fromSnap = byAgentModel?.[providerId];
  if (fromSnap && Object.keys(fromSnap).length > 0) {
    return Object.entries(fromSnap).sort((a, b) => b[1].costUsd - a[1].costUsd);
  }
  const derived: Record<string, UsageBucketSummary> = {};
  for (const t of tasks) {
    if (t.agent !== providerId || !t.tokens_by_model) continue;
    for (const [model, bucket] of Object.entries(t.tokens_by_model)) {
      const prev = derived[model] ?? {
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        cacheNetSavedUsd: 0,
      };
      prev.inputTokens += bucket.inputTokens;
      prev.cachedInputTokens += bucket.cachedInputTokens;
      prev.cacheWriteTokens = (prev.cacheWriteTokens ?? 0) + (bucket.cacheWriteTokens ?? 0);
      prev.outputTokens += bucket.outputTokens;
      prev.totalTokens += bucket.totalTokens;
      prev.costUsd += bucket.costUsd;
      prev.cacheNetSavedUsd = (prev.cacheNetSavedUsd ?? 0) + (bucket.cacheNetSavedUsd ?? 0);
      derived[model] = prev;
    }
  }
  return Object.entries(derived).sort((a, b) => b[1].costUsd - a[1].costUsd);
}

export function renderProviderStatusText(runtime: ProviderRuntimeStatus | null): {
  text: string;
  tone: "ok" | "warn" | "bad" | "muted";
} {
  if (!runtime) return { text: "已记录", tone: "muted" };
  if (runtime.status === "cooldown") {
    return { text: fmtCooldownShort(runtime.cooldown_until), tone: "bad" };
  }
  if (runtime.status === "auth_required") {
    return { text: "需认证", tone: "warn" };
  }
  if (runtime.status === "unavailable") {
    return { text: "未就绪", tone: "muted" };
  }
  return { text: "就绪", tone: "ok" };
}

const L2_WIDTH = 368;
const L3_WIDTH = 296;
const VIEWPORT_MARGIN = 12;

export function clampUpwardPopoverCoords(
  panelRect: DOMRect | null,
  l2Rect: DOMRect | null,
): { l2Left: number; l2Bottom: number; l3Left: number; l3Bottom: number } {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  const anchorLeft = panelRect && panelRect.left > 0 ? panelRect.left : 96;
  const anchorTop = panelRect && panelRect.top > 0 ? panelRect.top : vh - 32;

  const l2Left = Math.max(VIEWPORT_MARGIN, Math.min(anchorLeft, vw - L2_WIDTH - VIEWPORT_MARGIN));
  const l2Bottom = Math.max(36, vh - anchorTop + 4);

  const l2RightEdge = l2Rect && l2Rect.width > 0 ? l2Rect.right : l2Left + L2_WIDTH;
  const l3Left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(l2RightEdge + 8, vw - L3_WIDTH - VIEWPORT_MARGIN),
  );
  return { l2Left, l2Bottom, l3Left, l3Bottom: l2Bottom };
}

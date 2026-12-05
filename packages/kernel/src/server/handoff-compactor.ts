export interface FormatDecisionsOptions {
  maxEntries?: number;
  maxChars?: number;
  keepRecent?: number;
  diskPath?: string;
}

const DEFAULT_DECISIONS_MAX_ENTRIES = 6;
const DEFAULT_DECISIONS_MAX_CHARS = 8_000;
const DEFAULT_DECISIONS_KEEP_RECENT = 4;

function stripDecisionFrontmatter(rawDecisions: string): string {
  const trimmed = rawDecisions.trim();
  if (!trimmed) return "";
  const lines = trimmed.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const isStartBoundary = lines[i] === "---" && (i === 0 || lines[i - 1]?.trim() === "");
    if (isStartBoundary) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j] === "---") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        const fmLines = lines.slice(i + 1, closeIdx);
        const hasDecisionMeta = fmLines.some((l) =>
          /^(?:decider|decided_at|schema_version):/.test(l),
        );
        if (hasDecisionMeta) {
          const metaMap: Record<string, string> = {};
          for (const l of fmLines) {
            const m = /^(id|decider|contract_version|action|decided_at):\s*(.+)$/.exec(l);
            if (m) metaMap[m[1]!] = m[2]!.trim();
          }
          const parts = [
            metaMap.id ? `id=${metaMap.id}` : "",
            metaMap.decider ? `decider=${metaMap.decider}` : "",
            metaMap.contract_version ? `v${metaMap.contract_version}` : "",
            metaMap.action ? `action=${metaMap.action}` : "",
            metaMap.decided_at ? `at=${metaMap.decided_at}` : "",
          ].filter(Boolean);
          out.push(parts.length > 0 ? `[裁决记录 · ${parts.join(" | ")}]` : "[裁决记录]");
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out.push(lines[i]!);
    i += 1;
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function summarizeDecisionBlock(block: string): string {
  const lines = block
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const header = lines[0] ?? "[裁决记录]";
  const detailLine = lines.slice(1).find((l) => !l.startsWith("#")) ?? "";
  const preview = detailLine.length > 140 ? `${detailLine.slice(0, 137)}...` : detailLine;
  return preview ? `- ${header} — ${preview}` : `- ${header}`;
}

/**
 * Strips duplicated YAML frontmatter from `decisions.md` and compacts older entries
 * when history exceeds bounded entry/character limits (preserving the most recent decisions intact).
 */
export function formatDecisionsForHandoff(
  rawDecisions: string,
  options?: FormatDecisionsOptions,
): string {
  const normalized = stripDecisionFrontmatter(rawDecisions);
  if (!normalized) return "";

  const maxEntries = options?.maxEntries ?? DEFAULT_DECISIONS_MAX_ENTRIES;
  const maxChars = options?.maxChars ?? DEFAULT_DECISIONS_MAX_CHARS;
  const keepRecent = Math.max(1, options?.keepRecent ?? DEFAULT_DECISIONS_KEEP_RECENT);

  const blocks = normalized
    .split(/(?=^\[裁决记录)/m)
    .map((b) => b.trim())
    .filter(Boolean);

  if (blocks.length <= maxEntries && normalized.length <= maxChars) {
    return normalized;
  }

  const retainCount = Math.min(blocks.length, keepRecent);
  const older = blocks.slice(0, blocks.length - retainCount);
  const recent = blocks.slice(blocks.length - retainCount);

  const summaryLines = older.map(summarizeDecisionBlock);
  const pointerNote = options?.diskPath
    ? `- 完整历史裁决文件按需读取：${options.diskPath}`
    : "- 如需追溯较早裁决完整正文，请读取任务目录下的 decisions.md";

  const compactedOlder =
    older.length > 0
      ? [`[历史裁决摘要 · 已折叠更早 ${older.length} 条]`, ...summaryLines, pointerNote].join("\n")
      : "";

  const recentText = compactHandoffSection(
    recent.join("\n\n"),
    Math.max(1_000, maxChars - compactedOlder.length - 120),
    options?.diskPath,
  );

  return [compactedOlder, recentText].filter(Boolean).join("\n\n").trim();
}

/**
 * Bounds large artifact sections (e.g. BRIEF.md / RESEARCH.md / PLAN.md) injected into HANDOFF.md,
 * preserving head (65%) and tail (25%) with an explicit disk path pointer when truncated.
 */
export function compactHandoffSection(text: string, maxChars: number, diskPath?: string): string {
  if (maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  const headChars = Math.max(200, Math.floor(maxChars * 0.65));
  const tailChars = Math.max(120, Math.floor(maxChars * 0.25));
  if (headChars + tailChars + 120 >= text.length) {
    return text;
  }
  const omittedChars = text.length - headChars - tailChars;
  const notice = diskPath
    ? `\n\n[... 已折叠中间 ${omittedChars} 字符（全文共 ${text.length} 字符），完整原文按需读取：${diskPath} ...]\n\n`
    : `\n\n[... 已折叠中间 ${omittedChars} 字符（全文共 ${text.length} 字符）...]\n\n`;
  return `${text.slice(0, headChars).trimEnd()}${notice}${text.slice(text.length - tailChars).trimStart()}`;
}

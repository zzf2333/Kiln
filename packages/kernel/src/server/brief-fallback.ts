import type { z } from "zod";
import {
  UpsertDraftContractPatchSchema,
  WorkflowPresetSchema,
  type DraftCard,
  type WorkflowPreset,
} from "@kiln/protocol";
import type { AgentDraftPatchInput } from "./draft-upsert.js";

type UpsertDraftContractPatch = z.infer<typeof UpsertDraftContractPatchSchema>;

const INLINE_MANUAL_COPY_HINT_RE =
  /[ \t]*[（(][^）)\n]{0,80}(?:(?:复制|粘贴|手填|手动填|贴入|填入)[^）)\n]{0,80}(?:产品方案|编辑原文|BRIEF\.md|右侧)|(?:产品方案|编辑原文|BRIEF\.md|右侧)[^）)\n]{0,80}(?:复制|粘贴|手填|手动填|贴入|填入))[^）)\n]*[）)]/gi;

function isImperativeHandFillClause(clause: string): boolean {
  const s = clause.trim();
  if (!s) return false;
  if (/(?:剥离|禁止|严禁|不得|避免|修复|拦截|防止|自动提取)/.test(s)) {
    return false;
  }
  const hasCopyVerb = /(?:复制|粘贴|手填|手动填|拷贝|贴入|填入)/.test(s);
  if (!hasCopyVerb) return false;
  const hasTargetPanel =
    /(?:编辑原文|BRIEF\.md|右侧[^\n]{0,32}(?:面板|框|栏|编辑|产品方案)|《产品方案[^》]*》|(?:上方|上面)[^\n]{0,24}(?:代码块|内容|方案))/.test(
      s,
    );
  if (!hasTargetPanel) return false;
  return /(?:请|你可|您可|可将|可把|由于[^\n]*只读|无法直接写|(?:上方|上面)[^\n]{0,24}(?:代码块|内容|方案|《产品方案)|右侧[^\n]{0,24}(?:「?编辑原文」?|面板|框|栏|产品方案))/.test(
    s,
  );
}

/**
 * Removes manual "copy-paste into BRIEF.md / 编辑原文" prompts outside fenced code blocks
 * while preserving legitimate list items or headings inside a product specification.
 */
export function stripManualBriefCopyPastePrompts(rawText: string): string {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let inFence = false;

  for (const line of lines) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const withoutInlineHint = line.replace(INLINE_MANUAL_COPY_HINT_RE, "");
    const isStructuralLine = /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.、)]\s+|>)/.test(
      withoutInlineHint,
    );
    if (isStructuralLine || withoutInlineHint.trim().length === 0) {
      out.push(withoutInlineHint);
      continue;
    }

    const clauses = withoutInlineHint.match(/[^。！？]+(?:[。！？]+|$)/g) ?? [withoutInlineHint];
    const kept = clauses.filter((c) => !isImperativeHandFillClause(c));
    if (kept.length === 0) {
      continue;
    }
    out.push(kept.join("").trimEnd());
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isStructuredBriefCandidate(markdown: string): boolean {
  const trimmed = markdown.trim();
  if (trimmed.length < 80) return false;
  const hasSection1 = /(?:^|\n)\s*#{2,3}\s*1[\s.、:：)）]+\S/.test(trimmed);
  const hasSection2 = /(?:^|\n)\s*#{2,3}\s*2[\s.、:：)）]+\S/.test(trimmed);
  const hasSection3 = /(?:^|\n)\s*#{2,3}\s*3[\s.、:：)）]+\S/.test(trimmed);
  return hasSection1 && hasSection2 && hasSection3;
}

function trimTrailingConversationalSignoff(lines: string[]): string[] {
  const copy = [...lines];
  while (copy.length > 0) {
    while (copy.length > 0 && /^(\s*|\s*---+\s*)$/.test(copy[copy.length - 1]!)) {
      copy.pop();
    }
    if (copy.length === 0) break;

    let paraStart = copy.length - 1;
    while (paraStart > 0 && copy[paraStart - 1]!.trim().length > 0) {
      paraStart -= 1;
    }
    if (paraStart === 0) break;

    const paraLines = copy.slice(paraStart);
    const hasStructuralLine = paraLines.some((l) =>
      /^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.、)]\s+|>\s*|```|~~~)/.test(l),
    );
    if (hasStructuralLine) break;

    const paraText = paraLines.join(" ").trim();
    const isSignoff =
      /^(?:以上(?:方案|内容)?|如无(?:异议|问题)|若无(?:异议|问题)|确认(?:无误|立项|没问题)|请(?:在右侧|核对|确认|点击|把|将)|你可(?:以)?点击|您可(?:以)?点击|点击右侧|有问题随时|填写完成后)/.test(
        paraText,
      ) || isImperativeHandFillClause(paraText);
    if (!isSignoff) break;

    copy.splice(paraStart, copy.length - paraStart);
  }
  return copy;
}

/**
 * Strips manual "copy-paste into BRIEF.md editor" boilerplate and deterministically extracts
 * a complete structured `BRIEF.md` when an intake agent outputs the finalized brief in prose/fences
 * without invoking `wb_plan(upsert_draft)` or `kiln-draft-patch`.
 */
function stripKilnControlFences(text: string): string {
  return text
    .replace(
      /(?:^|\r?\n)[ \t]*```kiln-[a-z0-9_-]*[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/gi,
      "",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractFallbackBriefFromIntakeReply(rawText: string): {
  cleanedReplyText: string;
  briefMarkdown: string | null;
} {
  const cleanedReplyText = stripManualBriefCopyPastePrompts(rawText);
  const textWithoutControlFences = stripKilnControlFences(cleanedReplyText);

  const fencePattern = /```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g;
  const candidates: string[] = [];
  for (const match of textWithoutControlFences.matchAll(fencePattern)) {
    const lang = (match[1] ?? "").trim().toLowerCase();
    if (
      lang.startsWith("kiln-") ||
      lang === "json" ||
      lang === "yaml" ||
      lang === "bash" ||
      lang === "sh"
    ) {
      continue;
    }
    const body = (match[2] ?? "").trim();
    if (isStructuredBriefCandidate(body)) {
      candidates.push(body);
    }
  }
  if (candidates.length > 0) {
    return {
      cleanedReplyText,
      briefMarkdown: candidates[candidates.length - 1]!,
    };
  }

  const hasExplicitBriefHeader = /(?:BRIEF\.md|《产品方案|^\s{0,3}#\s*产品方案)/m.test(rawText);
  const lines = textWithoutControlFences.split("\n");
  const sec1LineIdx = lines.findIndex((l) => /^\s{0,3}#{2,3}\s*1[\s.、:：)）]+\S/.test(l));
  if (sec1LineIdx !== -1) {
    let startLineIdx = sec1LineIdx;
    let cursor = sec1LineIdx - 1;
    while (cursor >= 0 && lines[cursor]!.trim().length === 0) {
      cursor -= 1;
    }
    if (cursor >= 0 && /^\s{0,3}#\s+\S/.test(lines[cursor]!)) {
      startLineIdx = cursor;
    }

    const trimmedLines = trimTrailingConversationalSignoff(lines.slice(startLineIdx));
    const tail = trimmedLines.join("\n").trim();
    const hasSection4 = /(?:^|\n)\s*#{2,3}\s*4[\s.、:：)）]+\S/.test(tail);
    if (isStructuredBriefCandidate(tail) && (hasSection4 || hasExplicitBriefHeader)) {
      return {
        cleanedReplyText,
        briefMarkdown: tail,
      };
    }
  }

  return { cleanedReplyText, briefMarkdown: null };
}

function stripOuterBackticks(val: string): string {
  const trimmed = val.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isSafeDraftScopeEntry(token: string): boolean {
  const s = token.trim();
  if (!s || /\s/.test(s)) return false;
  if (s.includes("..") || /(?:^|[\\/])drafts(?:[\\/]|$)/i.test(s)) return false;
  return true;
}

function isLikelyRepoRelativeScopeToken(token: string): boolean {
  if (!isSafeDraftScopeEntry(token)) return false;
  if (token.startsWith("-") || token.startsWith("/") || token.startsWith("~")) return false;
  if (/^[a-zA-Z]+:\/\//.test(token)) return false;
  return (
    token.includes("/") ||
    token.includes("**") ||
    /\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|md|py|rs|go|css|html|sh|toml)$/i.test(token)
  );
}

function sliceNumberedSection(markdown: string, num: number): string {
  const lines = markdown.split("\n");
  const headingRe = new RegExp(`^\\s{0,3}#{2,3}\\s*${num}[\\s.、:：)）]+\\S`);
  const start = lines.findIndex((l) => headingRe.test(l));
  if (start === -1) return "";
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s{0,3}#{1,3}\s+\S/.test(lines[i]!)) break;
    body.push(lines[i]!);
  }
  return body.join("\n").trim();
}

function stripCodeFences(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "").trim();
}

function readLabeledValue(proseLines: string[], labelRe: RegExp): string | undefined {
  for (let i = 0; i < proseLines.length; i += 1) {
    const m = proseLines[i]!.match(labelRe);
    if (!m) continue;
    const inline = stripOuterBackticks(m[1] ?? "");
    if (inline.length > 0) return inline;
    for (let j = i + 1; j < proseLines.length; j += 1) {
      const next = proseLines[j]!.trim();
      if (!next) continue;
      if (/^\s{0,3}#{1,6}\s+/.test(next)) return undefined;
      return stripOuterBackticks(next.replace(/^[-*+]\s+/, ""));
    }
  }
  return undefined;
}

/**
 * Extracts explicit labeled contract fields from prose (e.g. `交付终点 (end): ...`) and
 * backfills safe missing metadata from a structured `BRIEF.md` when PM skips `wb_plan`.
 */
export function extractFallbackDraftPatchFromProse(params: {
  rawText: string;
  briefMarkdown: string;
  existingDraft: DraftCard;
  defaultAcceptCmd?: string;
}): Partial<AgentDraftPatchInput> {
  const { rawText, briefMarkdown, existingDraft, defaultAcceptCmd } = params;
  if (existingDraft.workspace_mode === "host_scoped") {
    return {};
  }

  const proseOutsideFences = stripCodeFences(rawText);
  const proseLines = proseOutsideFences.split("\n");
  const contractPatch: UpsertDraftContractPatch = {};
  const result: Partial<AgentDraftPatchInput> = {};

  // 1. Explicit labeled contract fields in prose
  const explicitEnd = readLabeledValue(
    proseLines,
    /^\s*(?:[-*+]\s+)?\*{0,2}交付终点\s*(?:[（(]\s*end\s*[)）])?\*{0,2}\s*[:：]\s*(.*)$/i,
  );
  if (explicitEnd) contractPatch.end = explicitEnd;

  const explicitAcceptCmd = readLabeledValue(
    proseLines,
    /^\s*(?:[-*+]\s+)?\*{0,2}验收命令\s*(?:[（(]\s*accept_cmd\s*[)）])?\*{0,2}\s*[:：]\s*(.*)$/i,
  );
  if (explicitAcceptCmd && !/(?:^|[\\/])drafts(?:[\\/]|$)/i.test(explicitAcceptCmd)) {
    contractPatch.accept_cmd = explicitAcceptCmd;
  }

  const explicitScopeRaw = readLabeledValue(
    proseLines,
    /^\s*(?:[-*+]\s+)?\*{0,2}(?:可改范围|修改范围)\s*(?:[（(]\s*scope\s*[)）])?\*{0,2}\s*[:：]\s*(.*)$/i,
  );
  if (explicitScopeRaw) {
    const scopes = explicitScopeRaw
      .split(/[,，、\n]+/)
      .map((s) => stripOuterBackticks(s))
      .filter((s) => isSafeDraftScopeEntry(s) && !s.startsWith("/"));
    if (scopes.length > 0) contractPatch.scope = Array.from(new Set(scopes));
  }

  const nonGoalsIdx = proseLines.findIndex((l) =>
    /^\s*(?:[-*+]\s+)?\*{0,2}明确不做\s*(?:[（(]\s*non_goals\s*[)）])?\*{0,2}\s*[:：]/i.test(l),
  );
  if (nonGoalsIdx !== -1) {
    const inlinePart = proseLines[nonGoalsIdx]!.replace(
      /^\s*(?:[-*+]\s+)?\*{0,2}明确不做\s*(?:[（(]\s*non_goals\s*[)）])?\*{0,2}\s*[:：]\s*/i,
      "",
    ).trim();
    const items: string[] = [];
    if (inlinePart) items.push(stripOuterBackticks(inlinePart));
    for (let j = nonGoalsIdx + 1; j < proseLines.length; j += 1) {
      const line = proseLines[j]!.trim();
      if (!line) {
        if (items.length > 0) break;
        continue;
      }
      if (/^(?:#{1,6}\s+|[一二三四五六七八九十]+[、.．]|\*{0,2}[^*:\n]{2,16}[:：])/.test(line)) {
        break;
      }
      items.push(stripOuterBackticks(line.replace(/^(?:[-*+]|\d+[.、)])\s+/, "")));
    }
    if (items.length > 0) contractPatch.non_goals = items;
  }

  if (!existingDraft.workflow) {
    const presetMatch = proseOutsideFences.match(
      /推荐蓝图[^\n]{0,80}?\b(quick|host_op|standard_dev|full_delivery)\b/i,
    );
    const parsedPreset = presetMatch
      ? WorkflowPresetSchema.safeParse(presetMatch[1]!.toLowerCase())
      : null;
    if (parsedPreset?.success && parsedPreset.data !== "host_op") {
      result.workflow_preset = parsedPreset.data as WorkflowPreset;
    }
  }

  // 2. Backfill remaining missing metadata from structured BRIEF.md sections
  if (!existingDraft.title.trim()) {
    const h1Match = briefMarkdown.match(/^\s{0,3}#\s+(?:产品方案[：:\s—-]*)?(.+)$/m);
    const h1Title = h1Match?.[1]?.trim();
    if (h1Title) result.title = h1Title.slice(0, 120);
  }

  const sec1 = sliceNumberedSection(briefMarkdown, 1);
  if (!existingDraft.contract.goal?.trim() && sec1) {
    const firstLine = sec1
      .split("\n")
      .map((l) => l.replace(/^(?:[-*+]|\d+[.、)])\s+/, "").trim())
      .find((l) => l.length > 0);
    if (firstLine) contractPatch.goal = firstLine.slice(0, 240);
  }

  const sec5 = sliceNumberedSection(briefMarkdown, 5) || sliceNumberedSection(briefMarkdown, 4);
  if (!contractPatch.end && !existingDraft.contract.end?.trim() && sec5) {
    const bullets = sec5
      .split("\n")
      .map((l) =>
        l
          .replace(/^(?:[-*+]|\d+[.、)])\s+/, "")
          .replace(/[；;。.]+$/, "")
          .trim(),
      )
      .filter((l) => l.length > 0)
      .slice(0, 3);
    if (bullets.length > 0) {
      const joined = bullets.join("；").slice(0, 240);
      if (!/(?:^|[\\/])drafts(?:[\\/]|$)/i.test(joined)) {
        contractPatch.end = joined;
      }
    }
  }

  if (!contractPatch.accept_cmd && !existingDraft.contract.accept_cmd?.trim()) {
    const cmdMatch = sec5.match(/(?:执行|运行)\s*`([^`\n]+)`/);
    const candidateCmd = cmdMatch?.[1]?.trim() || defaultAcceptCmd?.trim();
    if (candidateCmd && !/(?:^|[\\/])drafts(?:[\\/]|$)/i.test(candidateCmd)) {
      contractPatch.accept_cmd = candidateCmd;
    }
  }

  const hasExistingScope =
    Array.isArray(existingDraft.contract.scope) && existingDraft.contract.scope.length > 0;
  if (!contractPatch.scope && !hasExistingScope) {
    const sec4 = sliceNumberedSection(briefMarkdown, 4);
    if (sec4) {
      const positiveLines: string[] = [];
      for (const line of sec4.split("\n")) {
        if (/(?:明确不做|不做什么)/.test(line)) break;
        positiveLines.push(line);
      }
      const scopes: string[] = [];
      for (const m of positiveLines.join("\n").matchAll(/`([^`\n]+)`/g)) {
        for (const part of (m[1] ?? "").split(/[,，、]+/)) {
          const cleaned = part.trim();
          if (isLikelyRepoRelativeScopeToken(cleaned)) {
            scopes.push(cleaned);
          }
        }
      }
      if (scopes.length > 0) {
        contractPatch.scope = Array.from(new Set(scopes));
      }
    }
  }

  if (Object.keys(contractPatch).length > 0) {
    result.contract = contractPatch;
  }
  return result;
}

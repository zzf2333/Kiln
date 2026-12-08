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

export interface CompactPlanForActiveSliceOptions {
  /** Tight character budget for the compacted plan (default: 8_000). */
  maxChars?: number;
  /** Active slice label/ID/keyword (e.g. "Slice 2", "slice-2", "Renderer"). */
  activeSlice?: string;
  /** Completed slice labels/IDs to fold aggressively (e.g. ["Slice 1", "Wave 1"]). */
  completedSlices?: readonly string[];
  /** Scope patterns/paths of the active slice used to preserve matching sections. */
  activeScopePaths?: readonly string[];
  /** Optional disk path to full PLAN.md for pointer notices when trimmed. */
  diskPath?: string;
}

export interface CompactReworkHandoffInput {
  planMarkdown?: string;
  decisionsMarkdown?: string;
  latestFailureSummary?: string;
  boardDigest?: string;
  activeSlice?: string;
  completedSlices?: readonly string[];
  activeScopePaths?: readonly string[];
  planDiskPath?: string;
  decisionsDiskPath?: string;
  maxChars?: number;
}

export interface CompactReworkHandoffResult {
  planSection: string;
  decisionsSection: string;
  failureSection: string;
  boardSection: string;
  markdown: string;
  totalChars: number;
}

const DEFAULT_SLICE_PLAN_MAX_CHARS = 8_000;
const DEFAULT_REWORK_MAX_CHARS = 12_000;

const PROTECTED_HEADING_RE =
  /(?:技术取舍|授权裁决|算法|接口约束|接口契约|架构约束|设计约束|核心设计|关键不变量|验收场景|re-plan\s+if|design\s+tradeoff|algorithm|interface\s+con(?:tract|straint)|invariants?|decisions?)/i;

const SLICE_HEADING_RE =
  /(?:^|[\s:：\-—·(（])(?:slice|wave|phase|stage|step|part|切片|阶段|步骤|波次|子卡)\s*[\dA-Za-z一二三四五六七八九十]+/i;

const SLICE_COMPLETED_RE =
  /(?:\[x\]|已完成|已交付|已合并|已通过|\bdone\b|\bcompleted\b|\bmerged\b)/i;
const GENERIC_COMPLETED_RE =
  /(?:\[x\]|\(已完成\)|（已完成）|\[done\]|\(done\)|\bcompleted\s*$|\bdone\s*$)/i;

interface PlanSection {
  index: number;
  heading: string;
  text: string;
}

type PlanTier = 0 | 1 | 2 | 3;

function normToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, " ");
}

function headingHasMarker(heading: string, marker: string): boolean {
  const needle = normToken(marker);
  return needle.length > 0 && normToken(heading).includes(needle);
}

function extractScopeHints(scopePaths?: readonly string[]): string[] {
  if (!scopePaths || scopePaths.length === 0) return [];
  const hints = new Set<string>();
  for (const raw of scopePaths) {
    const clean = raw
      .replace(/\\/g, "/")
      .replace(/\/\*\*$/, "")
      .replace(/\*+/g, "")
      .replace(/^\/+|\/+$/g, "")
      .trim()
      .toLowerCase();
    if (clean.length < 3 || clean === "src" || clean === "packages" || clean === "apps") continue;
    hints.add(clean);
    const leaf = clean.split("/").filter(Boolean).at(-1);
    if (leaf && leaf.length >= 4 && leaf !== "index.ts" && leaf !== "index.tsx") hints.add(leaf);
  }
  return Array.from(hints);
}

function stepFence(line: string, fenceChar: string): { nextFence: string; isFenceLine: boolean } {
  const fm = /^\s*(```+|~~~+)/.exec(line);
  if (!fm) return { nextFence: fenceChar, isFenceLine: false };
  const ch = fm[1]![0]!;
  return { nextFence: fenceChar === ch ? "" : fenceChar || ch, isFenceLine: true };
}

function parsePlanSections(markdown: string): PlanSection[] {
  const lines = markdown.split(/\r?\n/);
  let hasH2 = false;
  let hasH3 = false;
  let fenceChar = "";
  for (const line of lines) {
    const f = stepFence(line, fenceChar);
    fenceChar = f.nextFence;
    if (f.isFenceLine || fenceChar) continue;
    if (/^##[ \t]+/.test(line)) hasH2 = true;
    else if (/^###[ \t]+/.test(line)) hasH3 = true;
  }

  const splitRe = new RegExp(`^#{1,${hasH2 ? 2 : hasH3 ? 3 : 1}}[ \\t]+(.+?)\\s*$`);
  const sections: PlanSection[] = [];
  let buf: string[] = [];
  let heading = "";
  const flush = (): void => {
    const text = buf.join("\n").trim();
    if (text) sections.push({ index: sections.length, heading, text });
  };

  fenceChar = "";
  for (const line of lines) {
    const f = stepFence(line, fenceChar);
    fenceChar = f.nextFence;
    if (f.isFenceLine) {
      buf.push(line);
      continue;
    }
    const hm = !fenceChar ? splitRe.exec(line) : null;
    if (hm) {
      flush();
      heading = hm[1]!.trim();
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  flush();
  return sections;
}

function classifyPlanSection(
  section: PlanSection,
  activeSlice: string | undefined,
  completedSlices: readonly string[],
  scopeHints: readonly string[],
): PlanTier {
  const { heading, text } = section;
  if (!heading) return 2;
  const isProtected = PROTECTED_HEADING_RE.test(heading);
  if (activeSlice && headingHasMarker(heading, activeSlice)) return isProtected ? 0 : 1;
  if (completedSlices.some((m) => headingHasMarker(heading, m))) return 3;
  const isSlice = SLICE_HEADING_RE.test(heading);
  if (isSlice && SLICE_COMPLETED_RE.test(heading)) return 3;
  if (isProtected) return 0;
  if (activeSlice && isSlice) return 3;
  if (GENERIC_COMPLETED_RE.test(heading)) return 3;
  if (scopeHints.length > 0) {
    const lower = text.toLowerCase();
    if (scopeHints.some((h) => lower.includes(h))) return 1;
  }
  return 2;
}

function clampText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

function fitSection(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  if (budget < 360) return clampText(text, budget);
  const out = compactHandoffSection(text, budget);
  return out.length <= budget ? out : clampText(out, budget);
}

/**
 * Compacts `PLAN.md` for an active slice while preserving algorithm, `技术取舍`, `授权裁决`,
 * and active-slice instructions first, folding completed or inactive cross-slice sections.
 */
export function compactPlanForActiveSlice(
  planMarkdown: string,
  options?: CompactPlanForActiveSliceOptions,
): string {
  const trimmed = planMarkdown.trim();
  const maxChars = options?.maxChars ?? DEFAULT_SLICE_PLAN_MAX_CHARS;
  if (!trimmed || maxChars <= 0) return "";

  const activeSlice = options?.activeSlice?.trim() || undefined;
  const completedSlices = options?.completedSlices ?? [];
  const scopeHints = extractScopeHints(options?.activeScopePaths);
  const sections = parsePlanSections(trimmed);

  if (sections.length <= 1) {
    return trimmed.length <= maxChars
      ? trimmed
      : clampText(compactHandoffSection(trimmed, maxChars, options?.diskPath), maxChars);
  }

  const items = sections.map((section) => ({
    section,
    tier: classifyPlanSection(section, activeSlice, completedSlices, scopeHints),
  }));
  const hasTier3 = items.some((i) => i.tier === 3);
  const hasCore = items.some((i) => i.tier === 0 || i.tier === 1);

  if (trimmed.length <= maxChars && !hasTier3) return trimmed;
  if (!hasCore && !hasTier3) {
    return clampText(compactHandoffSection(trimmed, maxChars, options?.diskPath), maxChars);
  }

  const pointer = options?.diskPath
    ? `[... 已按当前切片裁剪非核心章节，完整 PLAN.md 按需读取：${options.diskPath} ...]`
    : "";
  const joinWithPointer = (parts: string[], trimmedAny: boolean): string => {
    const out = parts.filter(Boolean);
    if (trimmedAny && pointer && !out.some((p) => p.includes(options!.diskPath!)))
      out.push(pointer);
    return out.join("\n\n").trim();
  };

  // Pass 1: fold completed / cross-slice (Tier 3) into 1-line stubs.
  const pass1 = joinWithPointer(
    items.map((i) =>
      i.tier === 3 ? `> [已折叠已完成/跨切片章节] ${i.section.heading}` : i.section.text,
    ),
    hasTier3,
  );
  if (pass1.length <= maxChars) return pass1;

  // Pass 2: also fold general background (Tier 2), keeping Tier 0 + Tier 1 verbatim.
  const pass2 = joinWithPointer(
    items.map((i) =>
      i.tier === 3
        ? `> [已折叠已完成/跨切片章节] ${i.section.heading}`
        : i.tier === 2
          ? `> [已折叠背景章节] ${i.section.heading || "前言"}`
          : i.section.text,
    ),
    true,
  );
  if (pass2.length <= maxChars) return pass2;

  // Pass 3: keep only Tier 0 (技术取舍/授权裁决/算法) + Tier 1 (active slice) + single fold note.
  const core = items.filter((i) => i.tier === 0 || i.tier === 1);
  if (core.length === 0) {
    return clampText(compactHandoffSection(trimmed, maxChars, options?.diskPath), maxChars);
  }
  const foldedCount = items.length - core.length;
  const note =
    foldedCount > 0
      ? options?.diskPath
        ? `[... 已折叠 ${foldedCount} 个跨切片/背景章节，完整 PLAN.md 按需读取：${options.diskPath} ...]`
        : `[... 已折叠 ${foldedCount} 个跨切片/背景章节 ...]`
      : pointer;
  const pass3 = [...core.map((i) => i.section.text), note].filter(Boolean).join("\n\n").trim();
  if (pass3.length <= maxChars) return pass3;

  // Pass 4: Tier 0 + Tier 1 alone exceed maxChars; guarantee Tier 0 priority floor (55%).
  const reserveNote = note && note.length + 80 < maxChars ? note : "";
  const avail = Math.max(
    1,
    maxChars - reserveNote.length - (core.length + (reserveNote ? 1 : 0) - 1) * 2,
  );
  const t0 = core.filter((i) => i.tier === 0);
  const t1 = core.filter((i) => i.tier === 1);
  const t0Sum = t0.reduce((s, i) => s + i.section.text.length, 0);
  const t1Sum = t1.reduce((s, i) => s + i.section.text.length, 0);

  let t0Budget = 0;
  let t1Budget = 0;
  if (t1.length === 0) t0Budget = avail;
  else if (t0.length === 0) t1Budget = avail;
  else if (t0Sum <= Math.floor(avail * 0.55)) {
    t0Budget = t0Sum;
    t1Budget = Math.max(0, avail - t0Budget);
  } else if (t1Sum <= Math.floor(avail * 0.45)) {
    t1Budget = t1Sum;
    t0Budget = Math.max(0, avail - t1Budget);
  } else {
    t0Budget = Math.floor(avail * 0.55);
    t1Budget = Math.max(0, avail - t0Budget);
  }

  const alloc = (group: typeof core, budget: number): Map<number, string> => {
    const map = new Map<number, string>();
    if (group.length === 0 || budget <= 0) return map;
    const total = group.reduce((s, i) => s + i.section.text.length, 0);
    if (total <= budget) {
      for (const i of group) map.set(i.section.index, i.section.text);
      return map;
    }
    let remBudget = budget;
    let remTotal = total;
    for (let idx = 0; idx < group.length; idx += 1) {
      const i = group[idx]!;
      const share =
        idx === group.length - 1
          ? remBudget
          : Math.max(1, Math.floor((remBudget * i.section.text.length) / Math.max(1, remTotal)));
      const text = fitSection(i.section.text, share);
      map.set(i.section.index, text);
      remBudget = Math.max(0, remBudget - text.length);
      remTotal = Math.max(0, remTotal - i.section.text.length);
    }
    return map;
  };

  const t0Map = alloc(t0, t0Budget);
  const t1Map = alloc(t1, t1Budget);
  const out = [
    ...core
      .map((i) => t0Map.get(i.section.index) ?? t1Map.get(i.section.index) ?? "")
      .filter(Boolean),
    ...(reserveNote ? [reserveNote] : []),
  ]
    .join("\n\n")
    .trim();
  return clampText(out, maxChars);
}

const EMPTY_REWORK_RESULT: CompactReworkHandoffResult = {
  planSection: "",
  decisionsSection: "",
  failureSection: "",
  boardSection: "",
  markdown: "",
  totalChars: 0,
};

/**
 * Assembles a tightly budgeted rework handoff bundle preserving active-slice algorithm/design hints
 * (`技术取舍` / `授权裁决`), recent decisions, `#seq` board digest, and latest failure context.
 */
export function compactReworkHandoff(input: CompactReworkHandoffInput): CompactReworkHandoffResult {
  const maxChars = input.maxChars ?? DEFAULT_REWORK_MAX_CHARS;
  const rawFailure = input.latestFailureSummary?.trim() ?? "";
  const rawBoard = input.boardDigest?.trim() ?? "";
  const rawPlan = input.planMarkdown?.trim() ?? "";
  const rawDecisions = input.decisionsMarkdown?.trim() ?? "";
  const activeCount = [rawFailure, rawBoard, rawPlan, rawDecisions].filter(Boolean).length;
  if (maxChars <= 0 || activeCount === 0) return { ...EMPTY_REWORK_RESULT };

  const H_PLAN = "## 技术实施方案 (当前切片精简版)";
  const H_DEC = "## 历史裁决 (decisions)";
  const H_BOARD = "## 任务消息板 (#seq)";
  const H_FAIL = "## 本轮返工失败现场";
  const overhead =
    (rawPlan ? H_PLAN.length + 1 : 0) +
    (rawDecisions ? H_DEC.length + 1 : 0) +
    (rawBoard ? H_BOARD.length + 1 : 0) +
    (rawFailure ? H_FAIL.length + 1 : 0) +
    Math.max(0, activeCount - 1) * 2;

  let rem = Math.max(1, maxChars - overhead);

  const failureSection = rawFailure
    ? fitSection(
        rawFailure,
        activeCount > 1 ? Math.min(rem, Math.max(200, Math.floor(rem * 0.35))) : rem,
      )
    : "";
  rem = Math.max(0, rem - failureSection.length);

  const boardSection =
    rawBoard && rem > 0
      ? fitSection(
          rawBoard,
          rawPlan || rawDecisions ? Math.min(rem, Math.max(160, Math.floor(rem * 0.2))) : rem,
        )
      : "";
  rem = Math.max(0, rem - boardSection.length);

  const planOpts = {
    ...(input.activeSlice !== undefined ? { activeSlice: input.activeSlice } : {}),
    ...(input.completedSlices !== undefined ? { completedSlices: input.completedSlices } : {}),
    ...(input.activeScopePaths !== undefined ? { activeScopePaths: input.activeScopePaths } : {}),
    ...(input.planDiskPath !== undefined ? { diskPath: input.planDiskPath } : {}),
  };
  const compactDecisions = (budget: number): string =>
    budget > 0
      ? fitSection(
          formatDecisionsForHandoff(rawDecisions, {
            maxChars: budget,
            ...(input.decisionsDiskPath !== undefined ? { diskPath: input.decisionsDiskPath } : {}),
          }),
          budget,
        )
      : "";

  let planSection = "";
  let decisionsSection = "";
  if (rawPlan && rem > 0) {
    const planBudget = rawDecisions ? Math.max(1, Math.floor(rem * 0.72)) : rem;
    planSection = compactPlanForActiveSlice(rawPlan, { ...planOpts, maxChars: planBudget });
    if (rawDecisions) decisionsSection = compactDecisions(Math.max(0, rem - planSection.length));
  } else if (rawDecisions && rem > 0) {
    decisionsSection = compactDecisions(rem);
  }

  const blocks = [
    planSection ? `${H_PLAN}\n${planSection}` : "",
    decisionsSection ? `${H_DEC}\n${decisionsSection}` : "",
    boardSection ? `${H_BOARD}\n${boardSection}` : "",
    failureSection ? `${H_FAIL}\n${failureSection}` : "",
  ].filter(Boolean);

  const markdown = clampText(blocks.join("\n\n").trim(), maxChars);
  return {
    planSection,
    decisionsSection,
    failureSection,
    boardSection,
    markdown,
    totalChars: markdown.length,
  };
}

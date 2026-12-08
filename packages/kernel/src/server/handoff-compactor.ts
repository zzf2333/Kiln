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
  maxChars?: number;
  activeSlice?: string;
  completedSlices?: readonly string[];
  activeScopePaths?: readonly string[];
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
  /(?:技术取舍|授权裁决|算法|接口约束|接口契约|架构约束|架构设计|设计约束|核心设计|关键不变量|验收场景|re-plan\s+if|design\s+tradeoff|algorithm|interface\s+con(?:tract|straint)|invariants?|decisions?)/i;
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

const normTok = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, " ");
const hasMark = (h: string, m: string): boolean => {
  const n = normTok(m);
  return n.length > 0 && normTok(h).includes(n);
};

function extractScopeHints(scopePaths?: readonly string[]): string[] {
  if (!scopePaths?.length) return [];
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

function stepFence(line: string, fence: string): [string, boolean] {
  const fm = /^\s*(```+|~~~+)/.exec(line);
  if (!fm) return [fence, false];
  const ch = fm[1]![0]!;
  return [fence === ch ? "" : fence || ch, true];
}

const isSliceHeading = (
  h: string,
  active: string | undefined,
  completed: readonly string[],
): boolean =>
  Boolean(h) &&
  ((Boolean(active) && hasMark(h, active!)) ||
    completed.some((m) => hasMark(h, m)) ||
    SLICE_HEADING_RE.test(h));

function splitByHeading(text: string, re: RegExp): Omit<PlanSection, "index">[] {
  const out: Omit<PlanSection, "index">[] = [];
  let buf: string[] = [];
  let heading = "";
  let fence = "";
  const flush = (): void => {
    const joined = buf.join("\n").trim();
    if (joined) out.push({ heading, text: joined });
  };
  for (const line of text.split(/\r?\n/)) {
    const [nextFence, isFence] = stepFence(line, fence);
    fence = nextFence;
    const hm = !isFence && !fence ? re.exec(line) : null;
    if (hm) {
      flush();
      heading = hm[1]!.trim();
      buf = [line];
    } else buf.push(line);
  }
  flush();
  return out;
}

function parsePlanSections(
  markdown: string,
  active: string | undefined,
  completed: readonly string[],
): PlanSection[] {
  let hasH2 = false;
  let hasH3 = false;
  let fence = "";
  for (const line of markdown.split(/\r?\n/)) {
    const [nextFence, isFence] = stepFence(line, fence);
    fence = nextFence;
    if (isFence || fence) continue;
    if (/^##[ \t]+/.test(line)) hasH2 = true;
    else if (/^###[ \t]+/.test(line)) hasH3 = true;
  }

  const top = splitByHeading(
    markdown,
    new RegExp(`^#{1,${hasH2 ? 2 : hasH3 ? 3 : 1}}[ \\t]+(.+?)\\s*$`),
  );
  const raw: Omit<PlanSection, "index">[] = [];
  for (const sec of top) {
    if (!hasH2 || !hasH3 || isSliceHeading(sec.heading, active, completed)) {
      raw.push(sec);
      continue;
    }
    const sub = splitByHeading(sec.text, /^###[ \t]+(.+?)\s*$/);
    const kids = sub.slice(1);
    const topProt = PROTECTED_HEADING_RE.test(sec.heading);
    const expand = kids.some(
      (c) =>
        isSliceHeading(c.heading, active, completed) ||
        GENERIC_COMPLETED_RE.test(c.heading) ||
        (!topProt && PROTECTED_HEADING_RE.test(c.heading)),
    );
    if (!expand) raw.push(sec);
    else {
      if (sub[0]) raw.push({ heading: sec.heading, text: sub[0].text });
      raw.push(...kids);
    }
  }
  return raw.map((sec, index) => ({ ...sec, index }));
}

function classifyPlanSection(
  sec: PlanSection,
  active: string | undefined,
  completed: readonly string[],
  scopeHints: readonly string[],
): PlanTier {
  const { heading, text } = sec;
  if (!heading) return 2;
  const isProt = PROTECTED_HEADING_RE.test(heading);
  if (active && hasMark(heading, active)) return isProt ? 0 : 1;
  if (completed.some((m) => hasMark(heading, m))) return 3;
  const isSlice = SLICE_HEADING_RE.test(heading);
  if (isSlice && SLICE_COMPLETED_RE.test(heading)) return 3;
  if (isProt) return 0;
  if ((active && isSlice) || GENERIC_COMPLETED_RE.test(heading)) return 3;
  if (scopeHints.some((h) => text.toLowerCase().includes(h))) return 1;
  return 2;
}

const clampText = (s: string, max: number): string =>
  max <= 0
    ? ""
    : s.length <= max
      ? s
      : max <= 3
        ? s.slice(0, max)
        : `${s.slice(0, max - 3).trimEnd()}...`;

const fitSec = (s: string, max: number): string =>
  max <= 0
    ? ""
    : s.length <= max
      ? s
      : max < 360
        ? clampText(s, max)
        : clampText(compactHandoffSection(s, max), max);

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

  const active = options?.activeSlice?.trim() || undefined;
  const completed = options?.completedSlices ?? [];
  const diskPath = options?.diskPath;
  const sections = parsePlanSections(trimmed, active, completed);
  if (sections.length <= 1) {
    return trimmed.length <= maxChars
      ? trimmed
      : clampText(compactHandoffSection(trimmed, maxChars, diskPath), maxChars);
  }

  const scopeHints = extractScopeHints(options?.activeScopePaths);
  const items = sections.map((section) => ({
    section,
    tier: classifyPlanSection(section, active, completed, scopeHints),
  }));
  const hasTier3 = items.some((i) => i.tier === 3);
  const hasCore = items.some((i) => i.tier === 0 || i.tier === 1);
  const hasExplicitSlicing = active !== undefined || completed.length > 0;
  if (trimmed.length <= maxChars && (!hasTier3 || !hasExplicitSlicing)) return trimmed;
  if (!hasCore && !hasTier3) {
    return clampText(compactHandoffSection(trimmed, maxChars, diskPath), maxChars);
  }

  const pointer = diskPath
    ? `[... 已按当前切片裁剪非核心章节，完整 PLAN.md 按需读取：${diskPath} ...]`
    : "";
  const assemble = (parts: string[], trimmedAny: boolean): string => {
    const out = parts.filter(Boolean);
    if (trimmedAny && pointer && !out.some((p) => p.includes(diskPath!))) out.push(pointer);
    return out.join("\n\n").trim();
  };

  const pass1 = assemble(
    items.map((i) =>
      i.tier === 3 ? `> [已折叠已完成/跨切片章节] ${i.section.heading}` : i.section.text,
    ),
    hasTier3,
  );
  if (pass1.length <= maxChars) return pass1;

  const pass2 = assemble(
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

  const core = items.filter((i) => i.tier === 0 || i.tier === 1);
  if (core.length === 0)
    return clampText(compactHandoffSection(trimmed, maxChars, diskPath), maxChars);
  const folded = items.length - core.length;
  const note =
    folded > 0
      ? diskPath
        ? `[... 已折叠 ${folded} 个跨切片/背景章节，完整 PLAN.md 按需读取：${diskPath} ...]`
        : `[... 已折叠 ${folded} 个跨切片/背景章节 ...]`
      : pointer;
  const pass3 = [...core.map((i) => i.section.text), note].filter(Boolean).join("\n\n").trim();
  if (pass3.length <= maxChars) return pass3;

  const resNote = note && note.length + 80 < maxChars ? note : "";
  const avail = Math.max(1, maxChars - resNote.length - (core.length + (resNote ? 1 : 0) - 1) * 2);
  const sum = (g: typeof core): number => g.reduce((s, i) => s + i.section.text.length, 0);
  const t0 = core.filter((i) => i.tier === 0);
  const t1 = core.filter((i) => i.tier === 1);
  const t0Sum = sum(t0);
  const t1Sum = sum(t1);
  const t0Budget =
    t1.length === 0
      ? avail
      : t0.length === 0
        ? 0
        : t0Sum <= Math.floor(avail * 0.55)
          ? t0Sum
          : t1Sum <= Math.floor(avail * 0.45)
            ? Math.max(0, avail - t1Sum)
            : Math.floor(avail * 0.55);

  const alloc = (g: typeof core, budget: number): Map<number, string> => {
    const map = new Map<number, string>();
    let remTotal = sum(g);
    if (remTotal === 0 || budget <= 0) return map;
    if (remTotal <= budget) {
      for (const i of g) map.set(i.section.index, i.section.text);
      return map;
    }
    let rem = budget;
    g.forEach((i, idx) => {
      const share =
        idx === g.length - 1
          ? rem
          : Math.max(1, Math.floor((rem * i.section.text.length) / Math.max(1, remTotal)));
      const text = fitSec(i.section.text, share);
      map.set(i.section.index, text);
      rem = Math.max(0, rem - text.length);
      remTotal = Math.max(0, remTotal - i.section.text.length);
    });
    return map;
  };

  const t0Map = alloc(t0, t0Budget);
  const t1Map = alloc(t1, t1.length === 0 ? 0 : Math.max(0, avail - t0Budget));
  const out = [
    ...core.map((i) => t0Map.get(i.section.index) ?? t1Map.get(i.section.index) ?? ""),
    resNote,
  ]
    .filter(Boolean)
    .join("\n\n")
    .trim();
  return clampText(out, maxChars);
}

const EMPTY_REWORK: CompactReworkHandoffResult = {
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
  const rawFail = input.latestFailureSummary?.trim() ?? "";
  const rawBoard = input.boardDigest?.trim() ?? "";
  const rawPlan = input.planMarkdown?.trim() ?? "";
  const rawDec = input.decisionsMarkdown?.trim() ?? "";
  const activeCount = [rawFail, rawBoard, rawPlan, rawDec].filter(Boolean).length;
  if (maxChars <= 0 || activeCount === 0) return { ...EMPTY_REWORK };

  const H = [
    "## 技术实施方案 (当前切片精简版)",
    "## 历史裁决 (decisions)",
    "## 任务消息板 (#seq)",
    "## 本轮返工失败现场",
  ] as const;
  const overhead =
    (rawPlan ? H[0].length + 1 : 0) +
    (rawDec ? H[1].length + 1 : 0) +
    (rawBoard ? H[2].length + 1 : 0) +
    (rawFail ? H[3].length + 1 : 0) +
    Math.max(0, activeCount - 1) * 2;
  let rem = Math.max(1, maxChars - overhead);

  const failureSection = rawFail
    ? fitSec(rawFail, activeCount > 1 ? Math.min(rem, Math.max(200, Math.floor(rem * 0.35))) : rem)
    : "";
  rem = Math.max(0, rem - failureSection.length);

  const boardSection =
    rawBoard && rem > 0
      ? fitSec(
          rawBoard,
          rawPlan || rawDec ? Math.min(rem, Math.max(160, Math.floor(rem * 0.2))) : rem,
        )
      : "";
  rem = Math.max(0, rem - boardSection.length);

  const compactDec = (budget: number): string =>
    budget > 0
      ? fitSec(
          formatDecisionsForHandoff(rawDec, {
            maxChars: budget,
            ...(input.decisionsDiskPath !== undefined ? { diskPath: input.decisionsDiskPath } : {}),
          }),
          budget,
        )
      : "";

  let planSection = "";
  let decisionsSection = "";
  if (rawPlan && rem > 0) {
    planSection = compactPlanForActiveSlice(rawPlan, {
      maxChars: rawDec ? Math.max(1, Math.floor(rem * 0.72)) : rem,
      ...(input.activeSlice !== undefined ? { activeSlice: input.activeSlice } : {}),
      ...(input.completedSlices !== undefined ? { completedSlices: input.completedSlices } : {}),
      ...(input.activeScopePaths !== undefined ? { activeScopePaths: input.activeScopePaths } : {}),
      ...(input.planDiskPath !== undefined ? { diskPath: input.planDiskPath } : {}),
    });
    if (rawDec) decisionsSection = compactDec(Math.max(0, rem - planSection.length));
  } else if (rawDec && rem > 0) {
    decisionsSection = compactDec(rem);
  }

  const markdown = clampText(
    [
      planSection ? `${H[0]}\n${planSection}` : "",
      decisionsSection ? `${H[1]}\n${decisionsSection}` : "",
      boardSection ? `${H[2]}\n${boardSection}` : "",
      failureSection ? `${H[3]}\n${failureSection}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .trim(),
    maxChars,
  );
  return {
    planSection,
    decisionsSection,
    failureSection,
    boardSection,
    markdown,
    totalChars: markdown.length,
  };
}

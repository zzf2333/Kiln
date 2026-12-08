import type {
  AcceptEvidencePolicy,
  AcceptVerificationReport,
  GateProbeResult,
  GateReport,
  NormalizedReviewFinding,
  ReviewFindingItem,
  TaskCard,
} from "@kiln/protocol";
import { sanitizeSchemaErrorLine } from "./convergence-guards.js";
import { WARM_MAX_CONSECUTIVE_REUSES } from "./orchestrator-warm-pool.js";

export const DEFAULT_COLD_RESET_CONTEXT_PERCENT = 75;
export const DEFAULT_COLD_RESET_FALLBACK_ROUND = 8;
export const DEFAULT_WARM_REWORK_DELTA_MAX_BYTES = 7_800;
export const DEFAULT_RECEIPT_REPAIR_MAX_BYTES = 4_000;

export interface ShouldForceColdImplementSessionInput {
  round: number;
  hasConsecutiveGateFailure: boolean;
  consecutiveAcceptFailures: number;
  contextPercent?: number | null;
  coldContextThreshold?: number;
  legacyForceRound?: number;
}

function getColdResetReason(input: ShouldForceColdImplementSessionInput): string | null {
  if (input.hasConsecutiveGateFailure) return "consecutive_gate_failure";
  if (input.consecutiveAcceptFailures >= 2) return "consecutive_accept_failures";
  const hasCtx = typeof input.contextPercent === "number" && Number.isFinite(input.contextPercent);
  const threshold = input.coldContextThreshold ?? DEFAULT_COLD_RESET_CONTEXT_PERCENT;
  if (hasCtx && (input.contextPercent as number) >= threshold) {
    return "context_watermark_exceeded";
  }
  if (input.legacyForceRound !== undefined && input.round >= input.legacyForceRound) {
    return "legacy_round_limit_reached";
  }
  return !hasCtx && input.round >= DEFAULT_COLD_RESET_FALLBACK_ROUND
    ? "fallback_round_limit_reached"
    : null;
}

export function shouldForceColdImplementSession(
  input: ShouldForceColdImplementSessionInput,
): boolean {
  return getColdResetReason(input) !== null;
}

const UI_SCOPE_EXT_RE = /\.(?:tsx|jsx|css|scss|less|sass|vue|svelte|html|svg|glsl|wgsl)(?:$|\*)/i;
const UI_SCOPE_SEG_RE =
  /(?:^|\/)(?:apps\/(?:web|desktop)|web|desktop|frontend|ui|tui|gui|views|components|styles|pages|canvas|render(?:er|ing)?|graphics|visual(?:izer)?|widgets?)(?:\/|$)/i;
const UI_TEXT_EN_RE =
  /\b(?:ui|gui|tui|frontend|front-end|webview|browser|playwright|cypress|storybook|screenshots?|visually?|canvas|webgl|webgpu|svg|css|responsive|dark\s*mode|animation|kitty|iterm2?|sixel|ansi\s+render(?:ing)?|terminal\s+(?:ui|render(?:ing)?|graphics?)|ink\s+ui|viewport|modal|dialog|sidebar|dashboard|(?:interactive|visual|tui|terminal|ui)\s+demo)\b/i;
const UI_TEXT_ZH_RE =
  /界面|前端|页面布局|弹窗|视觉|截图|截帧|画布|终端界面|终端渲染|图形渲染|图表渲染|页面渲染|界面渲染|实时渲染|交互演示|交互界面|可视化|主题切换|像素渲染|视口|(?:K\s*线|图表|终端|画布|画面|动画).{0,8}渲染|渲染.{0,8}(?:错位|重影|闪烁|截帧|截图|输出|demo)/i;
const UI_ACCEPT_CMD_RE = /\b(?:playwright|cypress|puppeteer|storybook)\b/i;

type WorkflowStepLike = {
  kind: string;
  roster_role?: string | undefined;
  steps?: readonly WorkflowStepLike[] | undefined;
};

function usesFrontendRole(steps: readonly WorkflowStepLike[] | undefined): boolean {
  return (
    steps?.some(
      (s) =>
        (s.kind === "agent" && s.roster_role === "frontend_ui") ||
        (s.kind === "loop" && usesFrontendRole(s.steps)),
    ) ?? false
  );
}

export function shouldPreferSequentialAcceptBeforeReview(input: {
  card: TaskCard;
  evidencePolicy?: AcceptEvidencePolicy;
}): boolean {
  const { card, evidencePolicy } = input;
  const policy = evidencePolicy ?? card.contract.evidence_policy;
  if (policy !== undefined && policy.kind !== "none") return true;

  const entry = card.contract.accept_entry;
  if (entry?.kind === "desktop_app") return true;
  if (entry?.kind === "http_server" && entry.required_capability === "browser") return true;
  if (usesFrontendRole(card.workflow?.steps)) return true;

  if (
    card.contract.scope.some((raw) => {
      const norm = raw.replaceAll("\\", "/");
      return UI_SCOPE_EXT_RE.test(norm) || UI_SCOPE_SEG_RE.test(norm);
    })
  ) {
    return true;
  }
  if (UI_ACCEPT_CMD_RE.test(card.contract.accept_cmd)) return true;
  const text = `${card.title}\n${card.contract.goal}\n${card.contract.end}`;
  return UI_TEXT_EN_RE.test(text) || UI_TEXT_ZH_RE.test(text);
}

export function isReceiptSchemaOnlyGateFailure(gate: GateReport): boolean {
  return (
    gate.schema_ok === false &&
    gate.accept_exit_code === -1 &&
    Array.isArray(gate.schema_errors) &&
    gate.schema_errors.some((err) => err.trim().length > 0) &&
    gate.out_of_scope_paths.length === 0 &&
    gate.frozen_files_changed.length === 0
  );
}

export type ImplementSessionDecision =
  | { mode: "warm_receipt_repair"; reason: string; promptDelta: string }
  | { mode: "warm_rework"; reason: string; promptDelta: string }
  | { mode: "cold_fresh"; reason: string };

export interface WarmReworkBoardRef {
  seq: number;
  stage?: string;
  status?: string;
  summary: string;
  refs?: readonly string[];
}

export interface WarmReworkLocationRef {
  path: string;
  line?: number;
  note?: string;
}

export interface HotReworkRunContext {
  taskId?: string;
  runId: string;
  contractVersion: number;
  parentRunId?: string;
  receiptPath?: string;
  mcpEnabled?: boolean;
  boardRefs?: readonly (string | WarmReworkBoardRef)[];
  maxBytes?: number;
}

export interface ReceiptSchemaRepairInput extends HotReworkRunContext {
  round?: number;
  schemaErrors: readonly string[];
}

export interface WarmReworkDeltaInput extends HotReworkRunContext {
  round: number;
  lastGate?: GateReport | null;
  lastAcceptReport?: AcceptVerificationReport | null;
  reviewFindings?: readonly (NormalizedReviewFinding | ReviewFindingItem)[];
  acceptFailureSummary?: string | null;
  reviewSummary?: string | null;
  gateFailureSummary?: string | null;
  locations?: readonly (string | WarmReworkLocationRef)[];
  failedProbes?: readonly GateProbeResult[];
  decisionNotes?: readonly string[];
}

export interface DecideImplementSessionModeInput {
  round: number;
  hasWarmSession: boolean;
  warmSessionSupported?: boolean;
  persistentContinuity?: boolean;
  contextPercent?: number | null;
  coldContextThreshold?: number;
  legacyForceRound?: number;
  reuseCount?: number;
  maxConsecutiveReuses?: number;
  hasConsecutiveGateFailure: boolean;
  consecutiveAcceptFailures: number;
  lastGate?: GateReport | null;
  delta: WarmReworkDeltaInput;
}

const FILE_LINE_RE =
  /(?:^|[\s(`'"[\u4e00-\u9fff])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+:\d+(?::\d+)?)/g;
const utf8Len = (s: string) => Buffer.byteLength(s, "utf8");
const boundBudget = (req: number | undefined, def: number) =>
  Math.max(256, Math.min(req ?? def, DEFAULT_WARM_REWORK_DELTA_MAX_BYTES));

function truncateUtf8Bytes(text: string, maxBytes: number, suffix = ""): string {
  if (maxBytes <= 0) return "";
  if (utf8Len(text) <= maxBytes) return text;
  const target = Math.max(0, maxBytes - utf8Len(suffix));
  if (target === 0) return utf8Len(suffix) <= maxBytes ? suffix : "";
  let used = 0;
  let cut = 0;
  for (const ch of text) {
    const b = utf8Len(ch);
    if (used + b > target) break;
    used += b;
    cut += ch.length;
  }
  return `${text.slice(0, cut).trimEnd()}${suffix}`;
}

const headOf = (raw: string, maxBytes: number) =>
  truncateUtf8Bytes(raw.replace(/\r\n/g, "\n").trim(), maxBytes, "…");

function tailOf(raw: string, maxBytes: number): string {
  const norm = raw.replace(/\r\n/g, "\n").trim();
  if (utf8Len(norm) <= maxBytes) return norm;
  const target = Math.max(0, maxBytes - utf8Len("…"));
  const chars = Array.from(norm);
  let used = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const b = utf8Len(chars[i]!);
    if (used + b > target) break;
    used += b;
    start = i;
  }
  return `…${chars.slice(start).join("").trimStart()}`;
}

function formatBoardRef(entry: string | WarmReworkBoardRef): string | null {
  if (typeof entry === "string") {
    const t = entry.trim();
    return t ? `- ${headOf(t, 240)}` : null;
  }
  const tag = [entry.stage, entry.status].filter(Boolean).join("/");
  const refs = entry.refs?.length ? ` (refs: ${entry.refs.slice(0, 4).join(", ")})` : "";
  return `- #${entry.seq}${tag ? ` [${tag}]` : ""} ${headOf(entry.summary, 200)}${refs}`;
}

function extractFileLineRefs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(FILE_LINE_RE)) {
    const ref = m[1]?.trim();
    if (ref && !ref.startsWith("http://") && !ref.startsWith("https://")) out.push(ref);
  }
  return out;
}

function runHeader(title: string, meta: HotReworkRunContext, directive: string): string {
  return [
    title,
    ...(meta.taskId ? [`- task_id: ${meta.taskId}`] : []),
    `- run_id: ${meta.runId}`,
    `- contract_version: ${meta.contractVersion}`,
    ...(meta.mcpEnabled === false && meta.receiptPath
      ? [`- 回执写入路径: ${meta.receiptPath}`]
      : []),
    directive,
  ].join("\n");
}

function assembleBounded(
  header: string,
  sections: readonly string[],
  budget: number,
  notice: string,
): string {
  let out = truncateUtf8Bytes(header, budget);
  let used = utf8Len(out);
  for (const raw of sections) {
    const sec = raw.trim();
    if (!sec) continue;
    const block = `\n\n${sec}`;
    const bytes = utf8Len(block);
    if (used + bytes <= budget) {
      out += block;
      used += bytes;
      continue;
    }
    const rem = budget - used;
    const nBytes = utf8Len(notice);
    if (rem > nBytes + 80) out += truncateUtf8Bytes(block, rem, notice);
    else if (rem >= nBytes) out += notice;
    break;
  }
  return truncateUtf8Bytes(out, budget);
}

const sectionOf = (heading: string, lines: readonly string[]) =>
  lines.length ? `## ${heading}\n${lines.join("\n")}` : "";

const boardSection = (refs: readonly (string | WarmReworkBoardRef)[] | undefined, cap: number) =>
  sectionOf(
    "关联消息板 (#seq)",
    (refs ?? [])
      .map(formatBoardRef)
      .filter((s): s is string => s !== null)
      .slice(0, cap),
  );

export function buildReceiptSchemaRepairMessage(input: ReceiptSchemaRepairInput): string {
  const tag = `${input.round !== undefined ? ` · round ${input.round}` : ""}${input.parentRunId ? ` · 继承自 ${input.parentRunId}` : ""}`;
  const header = runHeader(
    `# 轻量化回执修复 (warm_receipt_repair${tag})`,
    input,
    `- 仅回执格式未通过，工作区代码已完成：**严禁重新全仓探索或无故重写已完成代码**；请仅按下方报错补齐 frontmatter 或必需 Markdown 章节，设置 \`run_id: ${input.runId}\`、\`contract_version: ${input.contractVersion}\` 后直接重提回执。`,
  );
  const errs = Array.from(
    new Set(
      input.schemaErrors
        .map(sanitizeSchemaErrorLine)
        .filter(Boolean)
        .map((e) => `- ${headOf(e, 300)}`),
    ),
  ).slice(0, 16);
  return assembleBounded(
    header,
    [sectionOf("回执格式报错明细", errs), boardSection(input.boardRefs, 6)],
    boundBudget(input.maxBytes, DEFAULT_RECEIPT_REPAIR_MAX_BYTES),
    "\n[... 其余报错已截断 ...]",
  );
}

function collectLocations(input: WarmReworkDeltaInput): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  const add = (loc: string, note?: string): void => {
    const clean = loc.trim();
    if (!clean || seen.has(clean) || lines.length >= 16) return;
    seen.add(clean);
    lines.push(`- \`${clean}\`${note?.trim() ? ` — ${headOf(note, 120)}` : ""}`);
  };
  for (const item of input.locations ?? []) {
    if (typeof item === "string") add(item);
    else add(item.line !== undefined ? `${item.path}:${item.line}` : item.path, item.note);
  }
  for (const f of input.reviewFindings ?? []) {
    if (f.location) add(f.location, f.title);
    if (f.detail) for (const ref of extractFileLineRefs(f.detail)) add(ref);
  }
  for (const p of input.failedProbes ?? input.lastGate?.probe_results ?? []) {
    if ((p.exit_code !== 0 || p.timed_out) && p.output) {
      for (const ref of extractFileLineRefs(p.output)) add(ref, p.name);
    }
  }
  for (const s of input.lastAcceptReport?.scenarios ?? []) {
    if (s.status === "fail" && s.note)
      for (const ref of extractFileLineRefs(s.note)) add(ref, s.name);
  }
  for (const b of input.boardRefs ?? []) {
    if (typeof b !== "string" && b.refs) for (const ref of b.refs) add(ref, `#${b.seq}`);
  }
  return lines;
}

function gateProbeSection(input: WarmReworkDeltaInput): string {
  const lines: string[] = [];
  const g = input.lastGate;
  if (g?.out_of_scope_paths.length)
    lines.push(`- 越界文件（提交前清理/还原）: ${g.out_of_scope_paths.slice(0, 12).join(", ")}`);
  if (g?.frozen_files_changed.length)
    lines.push(`- 冻结文件变动: ${g.frozen_files_changed.slice(0, 8).join(", ")}`);
  if (g?.invariants_ok === false && g.invariant_failures?.length) {
    for (const inv of g.invariant_failures.slice(0, 6))
      lines.push(`- 不变量违例: ${headOf(inv, 220)}`);
  }
  for (const p of (input.failedProbes ?? g?.probe_results ?? [])
    .filter((x) => x.exit_code !== 0 || x.timed_out)
    .slice(0, 6)) {
    lines.push(
      `- 失败探针 \`${p.name}\` (exit=${p.exit_code}${p.timed_out ? ", timed_out" : ""})${p.output ? `: ${tailOf(p.output, 320)}` : ""}`,
    );
  }
  if (g && g.accept_exit_code !== 0 && g.accept_exit_code !== -1 && g.accept_output) {
    lines.push(
      `- 门禁输出尾段 (exit=${g.accept_exit_code}):\n\`\`\`\n${tailOf(g.accept_output, 600)}\n\`\`\``,
    );
  }
  if (input.gateFailureSummary?.trim()) lines.push(headOf(input.gateFailureSummary, 700));
  return sectionOf("上轮门禁失败摘要（门禁与冻结探针）", lines);
}

function acceptSection(input: WarmReworkDeltaInput): string {
  const lines: string[] = [];
  const r = input.lastAcceptReport;
  if (r && (r.verdict !== "pass" || !r.gate_ok)) {
    if (r.rejection_reasons.length)
      lines.push(`- 拦截/失败原因: ${r.rejection_reasons.join(", ")}`);
    if (r.prepare_error) lines.push(`- 环境准备失败: ${headOf(r.prepare_error, 300)}`);
    if (r.command_error) {
      lines.push(
        `- 命令错误 \`${r.command_error.command}\` (exit=${String(r.command_error.exit_code)}): ${headOf(r.command_error.detail, 260)}`,
      );
    }
    for (const sc of r.scenarios.filter((s) => s.status === "fail").slice(0, 8)) {
      lines.push(`- 失败场景 [${sc.name}]${sc.note ? `: ${headOf(sc.note, 260)}` : ""}`);
    }
    for (const svc of r.services
      .filter((s) => s.status === "crashed" || s.status === "failed")
      .slice(0, 3)) {
      lines.push(
        `- 服务异常 [${svc.name}] (${svc.status}, exit=${String(svc.exit_code)})${svc.tail_log ? ` — ${tailOf(svc.tail_log, 220)}` : ""}`,
      );
    }
    if (r.traffic.error_responses.length) {
      lines.push(
        `- 异常 HTTP: ${r.traffic.error_responses
          .slice(0, 6)
          .map((e) => `${e.service} ${e.method} ${e.path}->${e.status}`)
          .join("; ")}`,
      );
    }
  }
  if (input.acceptFailureSummary?.trim()) lines.push(headOf(input.acceptFailureSummary, 900));
  return sectionOf("真实验收失败项", lines);
}

function reviewSection(input: WarmReworkDeltaInput): string {
  const rank = (s?: string) => (s === "P0" ? 0 : s === "P1" ? 1 : 2);
  const lines = [...(input.reviewFindings ?? [])]
    .sort((a, b) => rank(a.severity) - rank(b.severity))
    .slice(0, 10)
    .map(
      (f) =>
        `- [${f.severity ?? "P1"}] ${headOf(f.title, 180)}${f.location ? ` (\`${f.location}\`)` : ""}${f.detail ? ` — ${headOf(f.detail, 200)}` : ""}`,
    );
  if (input.reviewSummary?.trim()) lines.push(headOf(input.reviewSummary, 900));
  return sectionOf("审查退回缺陷", lines);
}

export function buildWarmReworkDeltaMessage(input: WarmReworkDeltaInput): string {
  const header = runHeader(
    `# 热返工定向缺陷增量 (热会话续跑${input.parentRunId ? ` · 继承自 ${input.parentRunId}` : ""} · warm_rework · round ${input.round})`,
    input,
    `- 处于热会话中，已保留工作区上下文；严禁重复全仓扫描，请仅针对下方失败项定点修复并重提 \`worker\` 回执（\`run_id: ${input.runId}\`）。`,
  );
  const notes = (input.decisionNotes ?? [])
    .map((n) => n.trim())
    .filter(Boolean)
    .slice(0, 6)
    .map((n) => `- ${headOf(n, 500)}`);
  return assembleBounded(
    header,
    [
      boardSection(input.boardRefs, 8),
      sectionOf("定点修改位置", collectLocations(input)),
      gateProbeSection(input),
      acceptSection(input),
      reviewSection(input),
      sectionOf("裁决与纠偏约束", notes),
    ],
    boundBudget(input.maxBytes, DEFAULT_WARM_REWORK_DELTA_MAX_BYTES),
    "\n[... 已按热返工 8KB 预算截断，其余细节查看消息板 #seq 或对应 run 产物 ...]",
  );
}

function resolveWarmReason(input: DecideImplementSessionModeInput): string {
  const d = input.delta;
  const hasAccept =
    Boolean(d.acceptFailureSummary?.trim()) ||
    Boolean(
      d.lastAcceptReport && (d.lastAcceptReport.verdict !== "pass" || !d.lastAcceptReport.gate_ok),
    );
  const hasReview = Boolean(d.reviewSummary?.trim()) || Boolean(d.reviewFindings?.length);
  if (hasAccept && hasReview) return "warm_accept_and_review_rework";
  if (hasAccept) return "warm_accept_rework";
  if (hasReview) return "warm_review_rework";
  return input.lastGate || d.lastGate || d.gateFailureSummary?.trim()
    ? "warm_gate_rework"
    : "warm_session_eligible";
}

export function decideImplementSessionMode(
  input: DecideImplementSessionModeInput,
): ImplementSessionDecision {
  if (input.persistentContinuity === false)
    return { mode: "cold_fresh", reason: "session_continuity_cold" };
  if (input.warmSessionSupported === false)
    return { mode: "cold_fresh", reason: "warm_session_unsupported" };
  if (!input.hasWarmSession) return { mode: "cold_fresh", reason: "no_warm_session_available" };
  if (
    input.reuseCount !== undefined &&
    input.reuseCount >= (input.maxConsecutiveReuses ?? WARM_MAX_CONSECUTIVE_REUSES)
  ) {
    return { mode: "cold_fresh", reason: "warm_reuse_limit_reached" };
  }
  const coldReason = getColdResetReason(input);
  if (coldReason !== null) return { mode: "cold_fresh", reason: coldReason };

  const d = input.delta;
  const gate = input.lastGate ?? d.lastGate ?? null;
  if (gate && isReceiptSchemaOnlyGateFailure(gate)) {
    const repairInput: ReceiptSchemaRepairInput = {
      runId: d.runId,
      contractVersion: d.contractVersion,
      round: input.round,
      schemaErrors: gate.schema_errors ?? [],
    };
    if (d.taskId !== undefined) repairInput.taskId = d.taskId;
    if (d.parentRunId !== undefined) repairInput.parentRunId = d.parentRunId;
    if (d.receiptPath !== undefined) repairInput.receiptPath = d.receiptPath;
    if (d.mcpEnabled !== undefined) repairInput.mcpEnabled = d.mcpEnabled;
    if (d.boardRefs !== undefined) repairInput.boardRefs = d.boardRefs;
    if (d.maxBytes !== undefined) repairInput.maxBytes = d.maxBytes;
    return {
      mode: "warm_receipt_repair",
      reason: "receipt_schema_only_gate_failure",
      promptDelta: buildReceiptSchemaRepairMessage(repairInput),
    };
  }

  const deltaInput: WarmReworkDeltaInput =
    input.lastGate && d.lastGate === undefined ? { ...d, lastGate: input.lastGate } : d;
  return {
    mode: "warm_rework",
    reason: resolveWarmReason(input),
    promptDelta: buildWarmReworkDeltaMessage(deltaInput),
  };
}

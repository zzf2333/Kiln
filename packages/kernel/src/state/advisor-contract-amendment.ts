import type { AdvisorReceiptFrontmatter, AutonomyMode, WorkspaceMode } from "@kiln/protocol";
import { scopeMayTouchHighRiskReviewPaths, touchesHighRiskReviewPaths } from "./high-risk-paths.js";

export type AdvisorAuthorityBlockReason =
  | "advisor_workspace_mutation"
  | "advisor_requires_contract_change"
  | "advisor_requires_scope_expansion"
  | "advisor_requires_human_approval"
  | "advisor_invalid_contract_amendment";

export type AdvisorAuthorityGuardResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: AdvisorAuthorityBlockReason;
      detail: string;
    };

export interface EvaluateAdvisorContractAmendmentGuardInput {
  frontmatter: Pick<AdvisorReceiptFrontmatter, "requires_human_approval" | "contract_amendment">;
  workspaceMode: WorkspaceMode;
  autonomy: AutonomyMode;
  workspaceMutated?: boolean;
  priorAdvisorAutoAmendments: number;
  frozenBaselinePaths?: readonly string[];
  matchesFreezePattern?: (normalizedPath: string) => boolean;
  touchesHighRiskPath?: (normalizedPath: string) => boolean;
}

export type AdvisorContractAmendmentGuardResult =
  | {
      allowed: true;
      normalizedAddScopePaths: string[];
    }
  | {
      allowed: false;
      reason: "advisor_invalid_contract_amendment";
      detail: string;
    };

const ADVISOR_AMENDMENT_MAX_SCOPE_PATHS = 5;
const ADVISOR_AMENDMENT_MAX_LIFETIME_COUNT = 1;

const ADVISOR_AMENDMENT_TEST_PATH_PATTERNS: readonly RegExp[] = [
  /^(?:tests?|evals)\//,
  /(?:^|\/)__(?:tests|snapshots)__\//,
  /\.(?:test|spec)\.[^/]+$/,
  /\.snap$/,
];

const FORBIDDEN_CLARIFICATION_NOTE_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /\b(?:test|it|describe)\s*\.\s*skip\b/gi, label: "test/it/describe.skip" },
  { pattern: /\b(?:xit|xtest|xdescribe)\s*\(/gi, label: "xit/xtest/xdescribe" },
  {
    pattern: /\bskip(?:ping)?\s+(?:the\s+|all\s+|failing\s+|legacy\s+|unit\s+)?tests?\b/gi,
    label: "skip tests",
  },
  {
    pattern:
      /\bdisabl(?:e|ing)\s+(?:the\s+)?(?:lint|linter|eslint|tests?|checks?|gates?|typecheck)\b/gi,
    label: "disable lint/tests/gate",
  },
  {
    pattern: /\bbypass(?:ing)?\s+(?:the\s+)?(?:gate|gates|lint|checks?|scope|tests?)\b/gi,
    label: "bypass gate",
  },
  {
    pattern:
      /\b(?:weaken|relax|loosen|soften)(?:ing)?\s+(?:the\s+)?(?:assertions?|tests?|checks?)\b/gi,
    label: "weaken assertions/tests",
  },
  {
    pattern:
      /\b(?:delet(?:e|ing)|remov(?:e|ing)|drop(?:ping)?)\s+(?:the\s+|all\s+|failing\s+|legacy\s+)?(?:tests?|assertions?)\b/gi,
    label: "delete/remove tests or assertions",
  },
  {
    pattern: /\b(?:eslint-disable|@ts-ignore|@ts-nocheck)\b/gi,
    label: "lint/typecheck suppression",
  },
  {
    pattern: /(?:跳过|忽略|关闭|禁用)(?:该|这些|原有|失败)?(?:测试|单测|断言|门禁|检查|\s*lint)/gi,
    label: "跳过/禁用测试或门禁",
  },
  { pattern: /(?:绕过|跳过)(?:范围|验收|安全)?门禁/gi, label: "绕过门禁" },
  { pattern: /(?:削弱|放宽|降低|删除)(?:原有|失败|测试)?断言/gi, label: "削弱/删除断言" },
];

const EN_DIRECT_NEGATION_RE =
  /(?:^|[\s,;:([{"'—–-])(?:do\s+not|don't|does\s+not|doesn't|must\s+not|mustn't|shall\s+not|should\s+not|shouldn't|can\s*not|can't|will\s+not|won't|never|not(?:\s+to)?|without|avoid|forbid(?:ding)?|prohibit(?:ing)?|disallow(?:ing)?)\s+(?:(?:[a-z]{2,14},\s*){0,2}[a-z]{2,14},?\s+(?:or|and|nor|\/)\s+)?(?:(?:use|using|add|adding|call|calling|try|trying|attempt(?:\s+to)?|ever|simply|merely)\s+)?$/i;

const ZH_DIRECT_NEGATION_RE =
  /(?:严禁|禁止|不得|不要|不可|不可以|不能|绝不|切勿|勿|不允许)(?!不)(?:使用|采用|通过|直接|擅自|任何)?(?:[\u4e00-\u9fff]{1,4}(?:[、/]|或|及|与|和)){0,2}\s*$/;

const EN_COORD_GAP_RE =
  /^\s*(?:,\s*)?(?:or|and|nor|\/)\s*(?:(?:use|using|add|adding|call|calling|ever)\s+)?$/i;

const ZH_COORD_GAP_RE =
  /^\s*(?:[、，,]?\s*(?:或|或者|及|以及|与|和|\/)|、)\s*(?:使用|采用|通过)?\s*$/;

/**
 * Returns the first un-negated forbidden directive label found in `note`, or `null` when clean.
 * Prohibitions like "do not weaken assertions or skip tests" / "严禁跳过测试或削弱原有断言"
 * are recognized within the same clause while clause boundaries (`;`, `.`, `\n`, `,` without
 * coordination) never propagate negation.
 */
function findForbiddenClarificationDirective(note: string): string | null {
  const matches: Array<{ start: number; end: number; label: string }> = [];
  for (const rule of FORBIDDEN_CLARIFICATION_NOTE_PATTERNS) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    for (const m of note.matchAll(re)) {
      if (m.index !== undefined) {
        matches.push({ start: m.index, end: m.index + m[0].length, label: rule.label });
      }
    }
  }
  matches.sort((a, b) => a.start - b.start || b.end - a.end);

  const clearedSpans: Array<{ start: number; end: number }> = [];
  for (const match of matches) {
    if (clearedSpans.some((s) => match.start >= s.start && match.end <= s.end)) {
      continue;
    }
    const prefix = note.slice(0, match.start);
    const directlyNegated =
      EN_DIRECT_NEGATION_RE.test(prefix) || ZH_DIRECT_NEGATION_RE.test(prefix);
    const coordinatedWithNegated =
      !directlyNegated &&
      clearedSpans.some((prev) => {
        if (prev.end > match.start) return false;
        const gap = note.slice(prev.end, match.start);
        return EN_COORD_GAP_RE.test(gap) || ZH_COORD_GAP_RE.test(gap);
      });
    if (directlyNegated || coordinatedWithNegated) {
      clearedSpans.push({ start: match.start, end: match.end });
      continue;
    }
    return match.label;
  }
  return null;
}

function isAllowedTestOrSnapshotPath(normalizedPath: string): boolean {
  return ADVISOR_AMENDMENT_TEST_PATH_PATTERNS.some((re) => re.test(normalizedPath));
}

function normalizeAndValidateScopePath(
  rawPath: string,
): { ok: true; normalized: string } | { ok: false; detail: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, detail: "add_scope_paths 包含非字符串路径" };
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { ok: false, detail: `add_scope_paths 包含非法控制字符: "${rawPath}"` };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, detail: "add_scope_paths 包含空路径" };
  }
  if (trimmed.includes("\\")) {
    return {
      ok: false,
      detail: `add_scope_paths 禁止使用反斜杠或路径穿越: "${rawPath}"`,
    };
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    return {
      ok: false,
      detail: `add_scope_paths 必须为相对 POSIX 路径，禁止绝对路径: "${rawPath}"`,
    };
  }
  if (trimmed.endsWith("/") || trimmed.endsWith(".")) {
    return {
      ok: false,
      detail: `add_scope_paths 必须为具体文件路径，禁止目录或以点号结尾: "${rawPath}"`,
    };
  }
  if (/[*?[\]{}]/.test(trimmed)) {
    return {
      ok: false,
      detail: `add_scope_paths 禁止使用通配符元字符 (* ? [ ] { }): "${rawPath}"`,
    };
  }
  const stripped = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  if (!stripped) {
    return { ok: false, detail: `add_scope_paths 路径无效: "${rawPath}"` };
  }
  const segments = stripped.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return {
        ok: false,
        detail: `add_scope_paths 禁止空段、"." 或 ".." 路径穿越: "${rawPath}"`,
      };
    }
  }
  return { ok: true, normalized: segments.join("/") };
}

function normalizeFrozenPathKey(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/**
 * Pure, deterministic, fail-closed guardrail for bounded mid-flight advisor contract / test-scope
 * amendments (`contract_amendment`).
 */
export function evaluateAdvisorContractAmendmentGuard(
  input: EvaluateAdvisorContractAmendmentGuardInput,
): AdvisorContractAmendmentGuardResult {
  const reject = (detail: string): AdvisorContractAmendmentGuardResult => ({
    allowed: false,
    reason: "advisor_invalid_contract_amendment",
    detail,
  });

  const amendment = input.frontmatter.contract_amendment;
  if (!amendment) {
    return reject("缺少有效的 contract_amendment 载荷");
  }
  if (input.workspaceMutated) {
    return reject("顾问在只读阶段修改了任务工作区文件，禁止自动应用契约修订");
  }
  if (input.frontmatter.requires_human_approval) {
    return reject("顾问显式标注 requires_human_approval=true，必须交由人类审批");
  }
  if (input.workspaceMode !== "git_worktree") {
    return reject(
      `仅 git_worktree 工作区允许顾问有界自动契约修订，当前 workspace_mode="${input.workspaceMode}" 必须由人类审批`,
    );
  }
  if (input.autonomy !== "cruise" && input.autonomy !== "overnight") {
    return reject(
      `仅 cruise / overnight 自主模式允许顾问有界自动契约修订，当前 autonomy="${input.autonomy}" 必须由人类审批`,
    );
  }
  if (
    !Number.isInteger(input.priorAdvisorAutoAmendments) ||
    input.priorAdvisorAutoAmendments < 0 ||
    input.priorAdvisorAutoAmendments >= ADVISOR_AMENDMENT_MAX_LIFETIME_COUNT
  ) {
    return reject(
      `单个任务生命周期最多允许 ${ADVISOR_AMENDMENT_MAX_LIFETIME_COUNT} 次顾问自动契约修订（当前已有 ${input.priorAdvisorAutoAmendments} 次），需人类审批`,
    );
  }

  const rationale = typeof amendment.rationale === "string" ? amendment.rationale.trim() : "";
  if (rationale.length < 10 || rationale.length > 1200) {
    return reject("contract_amendment.rationale 必须提供 10–1200 字符的具体冲突证据");
  }

  const rawPaths = Array.isArray(amendment.add_scope_paths) ? amendment.add_scope_paths : [];
  if (rawPaths.length > ADVISOR_AMENDMENT_MAX_SCOPE_PATHS) {
    return reject(
      `contract_amendment.add_scope_paths 最多允许 ${ADVISOR_AMENDMENT_MAX_SCOPE_PATHS} 个具体测试/快照文件`,
    );
  }

  const clarificationNote =
    amendment.clarification_note !== undefined ? amendment.clarification_note.trim() : undefined;
  if (rawPaths.length === 0 && (!clarificationNote || clarificationNote.length === 0)) {
    return reject("contract_amendment 至少需提供 add_scope_paths 或 clarification_note 之一");
  }
  if (clarificationNote !== undefined && clarificationNote.length > 1200) {
    return reject("contract_amendment.clarification_note 长度超过 1200 字符上限");
  }

  const frozenExact = new Set<string>();
  const frozenLower = new Set<string>();
  for (const rawFrozen of input.frozenBaselinePaths ?? []) {
    const key = normalizeFrozenPathKey(rawFrozen);
    if (key) {
      frozenExact.add(key);
      frozenLower.add(key.toLowerCase());
    }
  }

  const checkHighRisk =
    input.touchesHighRiskPath ??
    ((normalizedPath: string): boolean =>
      touchesHighRiskReviewPaths([normalizedPath, normalizedPath.toLowerCase()]) ||
      scopeMayTouchHighRiskReviewPaths([normalizedPath, normalizedPath.toLowerCase()]));

  const normalizedAddScopePaths: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of rawPaths) {
    const validated = normalizeAndValidateScopePath(rawPath);
    if (!validated.ok) {
      return reject(validated.detail);
    }
    const normalized = validated.normalized;
    if (checkHighRisk(normalized)) {
      return reject(`add_scope_paths 触及 REVIEW.md 高风险路径 "${normalized}"，禁止顾问自动修订`);
    }
    if (
      frozenExact.has(normalized) ||
      frozenLower.has(normalized.toLowerCase()) ||
      input.matchesFreezePattern?.(normalized) === true
    ) {
      return reject(
        `add_scope_paths 触及冻结基线文件 "${normalized}"（E1 test_first_lock / freeze_patterns 不可变），禁止顾问自动修订`,
      );
    }
    if (!isAllowedTestOrSnapshotPath(normalized)) {
      return reject(`add_scope_paths 仅允许测试或快照文件，禁止业务源码或配置路径 "${normalized}"`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      normalizedAddScopePaths.push(normalized);
    }
  }

  if (clarificationNote !== undefined) {
    const forbiddenLabel = findForbiddenClarificationDirective(clarificationNote);
    if (forbiddenLabel !== null) {
      return reject(
        `contract_amendment.clarification_note 含禁止的跳过/禁用/削弱测试指令 (${forbiddenLabel})`,
      );
    }
  }

  return {
    allowed: true,
    normalizedAddScopePaths,
  };
}

/**
 * Deterministic kernel guardrail blocking advisor resolutions that mutate workspaces,
 * require contract/goal changes, expand `scope`, or require human boundary approval.
 * When `opts.contractAmendmentAllowed` is explicitly true for a validated `contract_amendment`,
 * `requires_contract_change` / `requires_scope_expansion` are permitted while workspace mutation
 * and `requires_human_approval` remain strictly blocked.
 */
export function evaluateAdvisorAuthorityGuard(
  frontmatter: Pick<
    AdvisorReceiptFrontmatter,
    "requires_contract_change" | "requires_scope_expansion" | "requires_human_approval"
  > &
    Partial<Pick<AdvisorReceiptFrontmatter, "contract_amendment">>,
  opts?: { workspaceMutated?: boolean; contractAmendmentAllowed?: boolean },
): AdvisorAuthorityGuardResult {
  if (opts?.workspaceMutated) {
    return {
      allowed: false,
      reason: "advisor_workspace_mutation",
      detail: "顾问仅限只读分析与方案裁决，禁止直接修改任务工作区文件",
    };
  }
  const hasAmendment = frontmatter.contract_amendment !== undefined;
  const amendmentApproved = hasAmendment && opts?.contractAmendmentAllowed === true;
  if (hasAmendment && !amendmentApproved) {
    return {
      allowed: false,
      reason: "advisor_invalid_contract_amendment",
      detail: "当前阶段或上下文未授权自动应用顾问契约修订，必须由本人批准",
    };
  }
  if (frontmatter.requires_contract_change && !amendmentApproved) {
    return {
      allowed: false,
      reason: "advisor_requires_contract_change",
      detail: "顾问判定该决策需修改产品目标、验收标准或交付契约，必须由本人批准",
    };
  }
  if (frontmatter.requires_scope_expansion && !amendmentApproved) {
    return {
      allowed: false,
      reason: "advisor_requires_scope_expansion",
      detail: "顾问判定该决策需扩大 contract.scope 范围，必须由本人批准",
    };
  }
  if (frontmatter.requires_human_approval) {
    return {
      allowed: false,
      reason: "advisor_requires_human_approval",
      detail: "顾问显式标注触及人类审批红线（外部副作用/发布/删除等），必须由本人批准",
    };
  }
  return { allowed: true };
}

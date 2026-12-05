import {
  getWorkflowLoopPolicy,
  type AdvisorReceiptFrontmatter,
  type CardLimits,
  type GateReport,
  type ReceiptValidationResult,
  type ReviewerReceiptFrontmatter,
  type RoleId,
  type StageId,
  type TaskCard,
  type Track,
  type VerifierReceiptFrontmatter,
  type WorkerReceiptFrontmatter,
} from "@kiln/protocol";
import { getTaskPipelineStages, nextTaskStageAfter } from "./transitions.js";

export type AdvisorAuthorityBlockReason =
  | "advisor_workspace_mutation"
  | "advisor_requires_contract_change"
  | "advisor_requires_scope_expansion"
  | "advisor_requires_human_approval";

export type AdvisorAuthorityGuardResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: AdvisorAuthorityBlockReason;
      detail: string;
    };

/**
 * Deterministic kernel guardrail blocking advisor resolutions that mutate workspaces,
 * require contract/goal changes, expand `scope`, or require human boundary approval.
 */
export function evaluateAdvisorAuthorityGuard(
  frontmatter: Pick<
    AdvisorReceiptFrontmatter,
    "requires_contract_change" | "requires_scope_expansion" | "requires_human_approval"
  >,
  opts?: { workspaceMutated?: boolean },
): AdvisorAuthorityGuardResult {
  if (opts?.workspaceMutated) {
    return {
      allowed: false,
      reason: "advisor_workspace_mutation",
      detail: "顾问仅限只读分析与方案裁决，禁止直接修改任务工作区文件",
    };
  }
  if (frontmatter.requires_contract_change) {
    return {
      allowed: false,
      reason: "advisor_requires_contract_change",
      detail: "顾问判定该决策需修改产品目标、验收标准或交付契约，必须由本人批准",
    };
  }
  if (frontmatter.requires_scope_expansion) {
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

/**
 * Computes a deterministic failure fingerprint from `GATE.yaml` to detect stuck rework loops.
 * Returns `null` when all gate checks passed.
 */
export function computeGateFailureFingerprint(report: GateReport): string | null {
  const artifactsOk = report.artifacts_ok !== false;
  if (report.schema_ok && report.scope_ok && artifactsOk && report.accept_exit_code === 0) {
    return null;
  }

  const parts: string[] = [];
  if (!report.schema_ok) {
    parts.push("gate:schema");
  }
  if (!report.scope_ok) {
    parts.push(`gate:scope:${[...report.out_of_scope_paths].sort().join(",")}`);
  }
  if (!artifactsOk) {
    parts.push("gate:artifacts");
  }
  if (report.accept_exit_code !== 0) {
    parts.push(`gate:accept:exit=${report.accept_exit_code}`);
  }
  return parts.join("|");
}

function extractDefectListBody(markdownBody: string): string {
  const headingMatch = /^#{1,3}[ \t]+缺陷清单(?:[ \t:(（][^\r\n]*)?(?=\r?\n|$)/m.exec(markdownBody);
  if (!headingMatch) {
    return "";
  }
  const after = markdownBody.slice(headingMatch.index + headingMatch[0].length);
  const nextHeading = /^#{1,3}[ \t]+/m.exec(after);
  return (nextHeading ? after.slice(0, nextHeading.index) : after).trim();
}

/**
 * Computes a deterministic failure fingerprint from a reviewer receipt's blocking P0/P1 findings.
 * Returns `null` when review passed with zero P0/P1 findings.
 */
export function computeReviewerFailureFingerprint(
  frontmatter: ReviewerReceiptFrontmatter,
  body?: string,
): string | null {
  const hasBlocking = frontmatter.p0 > 0 || frontmatter.p1 > 0;
  if (frontmatter.verdict === "pass" && !hasBlocking) {
    return null;
  }

  const signatures: string[] = [];
  if (Array.isArray(frontmatter.findings)) {
    for (const f of frontmatter.findings) {
      if (f.severity !== "P0" && f.severity !== "P1") continue;
      const token = (f.location?.trim() || f.title.trim()).toLowerCase().slice(0, 64);
      if (token.length > 0) {
        signatures.push(`${f.severity}:${token}`);
      }
    }
  }

  if (signatures.length === 0 && body) {
    const defectSection = extractDefectListBody(body);
    const findingLineRe =
      /^(?:(?:[-*•]|\d+[.)、])\s*)?(?:\*\*)?(?:\[(P[01])\]|(P[01])(?:\*\*)?\s*[—–\-·:：])\s*(.+)$/i;
    for (const rawLine of defectSection.split(/\r?\n/)) {
      const line = rawLine.trim();
      const levelMatch = findingLineRe.exec(line);
      if (!levelMatch) {
        continue;
      }
      const level = (levelMatch[1] ?? levelMatch[2] ?? "").toUpperCase();
      const rest = levelMatch[3]!.trim();
      const backtickMatch = /`([^`]+)`/.exec(rest);
      const clause = (backtickMatch?.[1] ?? rest.split(/\s*[—–\-·。:：]\s*/)[0] ?? rest)
        .replace(/^\*\*|\*\*$/g, "")
        .trim()
        .toLowerCase()
        .slice(0, 64);
      if (level && clause.length > 0) {
        signatures.push(`${level}:${clause}`);
      }
    }
  }

  const uniqueSorted = Array.from(new Set(signatures)).sort().slice(0, 5);
  if (uniqueSorted.length > 0) {
    return `review:${uniqueSorted.join("|")}`;
  }

  return `review:p0=${frontmatter.p0}:p1=${frontmatter.p1}`;
}

export interface StageCounters {
  stageRetries: number;
  reviewRounds: number;
  acceptRounds?: number;
  advisorCalls: number;
  totalTokens: number;
  totalCostUsd?: number;
}

export type CircuitBreakerReason =
  | "retries_per_stage_exceeded"
  | "review_rounds_exceeded"
  | "advisor_calls_exceeded"
  | "max_tokens_exceeded"
  | "max_cost_usd_exceeded";

export interface CircuitBreakerResult {
  tripped: boolean;
  reasons: CircuitBreakerReason[];
  details: string[];
}

/**
 * Raised when a role other than `"kernel"` or `"triage"` attempts to invoke `advisor`.
 */
export class UnauthorizedAdvisorCallError extends Error {
  readonly caller: RoleId | "kernel";

  constructor(caller: RoleId | "kernel") {
    super(
      `Role "${caller}" is forbidden from invoking advisor; only "kernel" or "triage" may invoke advisor`,
    );
    this.name = "UnauthorizedAdvisorCallError";
    this.caller = caller;
  }
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number, got: ${value}`);
  }
}

/**
 * Evaluates all four card circuit-breaker thresholds (`retries_per_stage`,
 * `review_rounds`, `advisor_calls`, `max_tokens`). Reaching or exceeding any limit
 * trips the breaker and enumerates every triggered reason.
 */
export function checkCircuitBreaker(
  counters: StageCounters,
  limits: CardLimits,
): CircuitBreakerResult {
  assertNonNegativeFinite(counters.stageRetries, "counters.stageRetries");
  assertNonNegativeFinite(counters.reviewRounds, "counters.reviewRounds");
  if (counters.acceptRounds !== undefined) {
    assertNonNegativeFinite(counters.acceptRounds, "counters.acceptRounds");
  }
  assertNonNegativeFinite(counters.advisorCalls, "counters.advisorCalls");
  assertNonNegativeFinite(counters.totalTokens, "counters.totalTokens");
  if (counters.totalCostUsd !== undefined) {
    assertNonNegativeFinite(counters.totalCostUsd, "counters.totalCostUsd");
  }

  const reasons: CircuitBreakerReason[] = [];
  const details: string[] = [];

  if (counters.stageRetries >= limits.retries_per_stage) {
    reasons.push("retries_per_stage_exceeded");
    details.push(
      `stageRetries (${counters.stageRetries}) >= retries_per_stage (${limits.retries_per_stage})`,
    );
  }
  if (counters.reviewRounds >= limits.review_rounds) {
    reasons.push("review_rounds_exceeded");
    details.push(
      `reviewRounds (${counters.reviewRounds}) >= review_rounds (${limits.review_rounds})`,
    );
  }
  if (counters.advisorCalls >= limits.advisor_calls) {
    reasons.push("advisor_calls_exceeded");
    details.push(
      `advisorCalls (${counters.advisorCalls}) >= advisor_calls (${limits.advisor_calls})`,
    );
  }
  if (counters.totalTokens >= limits.max_tokens) {
    reasons.push("max_tokens_exceeded");
    details.push(`totalTokens (${counters.totalTokens}) >= max_tokens (${limits.max_tokens})`);
  }
  if (
    limits.max_cost_usd !== undefined &&
    counters.totalCostUsd !== undefined &&
    counters.totalCostUsd >= limits.max_cost_usd
  ) {
    reasons.push("max_cost_usd_exceeded");
    details.push(
      `totalCostUsd ($${counters.totalCostUsd.toFixed(4)}) >= max_cost_usd ($${limits.max_cost_usd.toFixed(4)})`,
    );
  }

  return {
    tripped: reasons.length > 0,
    reasons,
    details,
  };
}

/**
 * Enforces `docs/workflow-and-protocol.md §5.2`: only `"kernel"` or `"triage"` may wake `advisor`.
 */
export function assertCanInvokeAdvisor(caller: RoleId | "kernel"): void {
  if (caller !== "kernel" && caller !== "triage") {
    throw new UnauthorizedAdvisorCallError(caller);
  }
}

export type ExecutionFailureReason =
  | { kind: "rate_limited"; retryAfterMs: number; message?: string }
  | { kind: "timeout"; message?: string }
  | { kind: "schema_invalid"; errors: readonly string[]; message?: string }
  | { kind: "runtime_error"; message: string };

export interface HandleExecutionFailureInput {
  stage: StageId;
  failure: ExecutionFailureReason;
  counters: StageCounters;
  limits: CardLimits;
  triageAttempted?: boolean;
}

export type ExecutionFailureDecision =
  | {
      action: "cooldown_requeue";
      level: "none";
      retryAfterMs: number;
      countAsFailure: false;
      incrementRetry: false;
      reason: string;
    }
  | {
      action: "retry_stage";
      level: "L0";
      stage: StageId;
      countAsFailure: true;
      incrementRetry: true;
      nextRetryCount: number;
      reason: string;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      countAsFailure: true;
      incrementRetry: false;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      countAsFailure: true;
      incrementRetry: false;
      reason: string;
      breaker: CircuitBreakerResult;
    };

function formatFailureMessage(
  failure: Exclude<ExecutionFailureReason, { kind: "rate_limited" }>,
): string {
  switch (failure.kind) {
    case "timeout":
      return failure.message ?? "stage_timeout";
    case "schema_invalid":
      return failure.message ?? (failure.errors.join("; ") || "receipt_schema_invalid");
    case "runtime_error":
      return failure.message;
  }
}

/**
 * Routes execution failures through the 3-level escalation chain:
 * - Rate limits always queue for cooldown without counting as failures, retries, or trips (`REVIEW.md §3.1 #6`).
 * - Other failures follow L0 self-heal retry -> L2 `triage` -> L3 human `waiting`.
 */
export function handleExecutionFailure(
  input: HandleExecutionFailureInput,
): ExecutionFailureDecision {
  if (input.failure.kind === "rate_limited") {
    assertNonNegativeFinite(input.failure.retryAfterMs, "failure.retryAfterMs");
    return {
      action: "cooldown_requeue",
      level: "none",
      retryAfterMs: input.failure.retryAfterMs,
      countAsFailure: false,
      incrementRetry: false,
      reason: input.failure.message ?? "rate_limited",
    };
  }

  const breaker = checkCircuitBreaker(input.counters, input.limits);
  const failureMessage = formatFailureMessage(input.failure);

  if (input.counters.totalTokens >= input.limits.max_tokens) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: "max_tokens_exceeded",
      breaker,
    };
  }

  if (input.counters.stageRetries < input.limits.retries_per_stage) {
    return {
      action: "retry_stage",
      level: "L0",
      stage: input.stage,
      countAsFailure: true,
      incrementRetry: true,
      nextRetryCount: input.counters.stageRetries + 1,
      reason: failureMessage,
    };
  }

  if (!input.triageAttempted) {
    return {
      action: "invoke_triage",
      level: "L2",
      countAsFailure: true,
      incrementRetry: false,
      reason: failureMessage,
      breaker,
    };
  }

  return {
    action: "wait_human",
    level: "L3",
    countAsFailure: true,
    incrementRetry: false,
    reason: failureMessage,
    breaker,
  };
}

export type WorkerReceiptInput =
  | ReceiptValidationResult<WorkerReceiptFrontmatter>
  | WorkerReceiptFrontmatter;

export type ReviewerReceiptInput =
  | ReceiptValidationResult<ReviewerReceiptFrontmatter>
  | ReviewerReceiptFrontmatter;

function isValidationResult<T>(
  input: ReceiptValidationResult<T> | T,
): input is ReceiptValidationResult<T> {
  return typeof input === "object" && input !== null && "ok" in input;
}

export type WorkerStageEscalateReason = "frozen_files_changed" | "complexity_escalate";

export type WorkerStageDecision =
  | {
      action: "advance_stage";
      level: "none";
      gatePassed: true;
      ignoredSelfReportedPass: false;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      nextStage: StageId | null;
    }
  | {
      action: "retry_stage";
      level: "L0";
      stage: StageId;
      nextRetryCount: number;
      countAsFailure: true;
      incrementRetry: true;
      gatePassed: false;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      gatePassed: boolean;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "invoke_advisor";
      level: "L2";
      gatePassed: boolean;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      gatePassed: boolean;
      ignoredSelfReportedPass: boolean;
      escalateToL2: boolean;
      escalateReason?: WorkerStageEscalateReason;
      effectiveTrack: Track;
      reason: string;
      breaker: CircuitBreakerResult;
    };

export interface EvaluateWorkerStageOptions {
  currentStage?: StageId;
  triageAttempted?: boolean;
  consecutiveSameFailureCount?: number;
  advisorAvailable?: boolean;
}

function mapFailureToWorkerDecision(
  failureDecision: Exclude<ExecutionFailureDecision, { action: "cooldown_requeue" }>,
  meta: {
    gatePassed: boolean;
    ignoredSelfReportedPass: boolean;
    escalateToL2: boolean;
    escalateReason?: WorkerStageEscalateReason;
    effectiveTrack: Track;
  },
): WorkerStageDecision {
  const escalateMeta =
    meta.escalateReason !== undefined ? { escalateReason: meta.escalateReason } : {};
  switch (failureDecision.action) {
    case "retry_stage":
      return {
        action: "retry_stage",
        level: "L0",
        stage: failureDecision.stage,
        nextRetryCount: failureDecision.nextRetryCount,
        countAsFailure: true,
        incrementRetry: true,
        gatePassed: false,
        ignoredSelfReportedPass: meta.ignoredSelfReportedPass,
        escalateToL2: meta.escalateToL2,
        ...escalateMeta,
        effectiveTrack: meta.effectiveTrack,
        reason: failureDecision.reason,
      };
    case "invoke_triage":
      return {
        action: "invoke_triage",
        level: "L2",
        gatePassed: meta.gatePassed,
        ignoredSelfReportedPass: meta.ignoredSelfReportedPass,
        escalateToL2: meta.escalateToL2,
        ...escalateMeta,
        effectiveTrack: meta.effectiveTrack,
        reason: failureDecision.reason,
        breaker: failureDecision.breaker,
      };
    case "wait_human":
      return {
        action: "wait_human",
        level: "L3",
        gatePassed: meta.gatePassed,
        ignoredSelfReportedPass: meta.ignoredSelfReportedPass,
        escalateToL2: meta.escalateToL2,
        ...escalateMeta,
        effectiveTrack: meta.effectiveTrack,
        reason: failureDecision.reason,
        breaker: failureDecision.breaker,
      };
  }
}

/**
 * Evaluates a `worker` stage outcome strictly against kernel `gateReport` facts.
 * Never trusts self-reported `accept_result: "pass"` and escalates `L1 -> L2` when
 * frozen test files changed or the worker signals `complexity_escalate`.
 */
export function evaluateWorkerStageOutcome(
  card: TaskCard,
  receiptResult: WorkerReceiptInput,
  gateReport: GateReport,
  counters: StageCounters,
  options?: EvaluateWorkerStageOptions,
): WorkerStageDecision {
  // Reject L3 Post-MVP track upfront and validate blueprint pipeline.
  getTaskPipelineStages(card, card.track);

  const currentStage = options?.currentStage ?? "implement";
  const frozenChanged = gateReport.frozen_files_changed.length > 0;
  const breaker = checkCircuitBreaker(counters, card.limits);

  if (isValidationResult(receiptResult) && !receiptResult.ok) {
    const escalateToL2 = card.track === "L1" && frozenChanged;
    const escalateReason: WorkerStageEscalateReason | undefined = escalateToL2
      ? "frozen_files_changed"
      : undefined;
    const effectiveTrack: Track = escalateToL2 ? "L2" : card.track;

    const failureDecision = handleExecutionFailure({
      stage: currentStage,
      failure: { kind: "schema_invalid", errors: receiptResult.errors },
      counters,
      limits: card.limits,
      triageAttempted: options?.triageAttempted,
    });
    if (failureDecision.action === "cooldown_requeue") {
      throw new Error("Unexpected cooldown_requeue for schema_invalid receipt");
    }
    return mapFailureToWorkerDecision(failureDecision, {
      gatePassed: false,
      ignoredSelfReportedPass: false,
      escalateToL2,
      escalateReason,
      effectiveTrack,
    });
  }

  const receipt = isValidationResult(receiptResult) ? receiptResult.frontmatter : receiptResult;

  const escalateToL2 = card.track === "L1" && (frozenChanged || receipt.complexity_escalate);
  const escalateReason: WorkerStageEscalateReason | undefined =
    card.track === "L1"
      ? frozenChanged
        ? "frozen_files_changed"
        : receipt.complexity_escalate
          ? "complexity_escalate"
          : undefined
      : undefined;
  const effectiveTrack: Track = escalateToL2 ? "L2" : card.track;

  const artifactsOk = gateReport.artifacts_ok !== false;
  const gatePassed =
    gateReport.schema_ok && gateReport.scope_ok && artifactsOk && gateReport.accept_exit_code === 0;

  if (receipt.outcome === "need_decision") {
    const escalateMeta = escalateReason !== undefined ? { escalateReason } : {};
    if (counters.totalTokens >= card.limits.max_tokens || options?.triageAttempted) {
      return {
        action: "wait_human",
        level: "L3",
        gatePassed,
        ignoredSelfReportedPass: false,
        escalateToL2,
        ...escalateMeta,
        effectiveTrack,
        reason: "worker_need_decision",
        breaker,
      };
    }
    return {
      action: "invoke_triage",
      level: "L2",
      gatePassed,
      ignoredSelfReportedPass: false,
      escalateToL2,
      ...escalateMeta,
      effectiveTrack,
      reason: "worker_need_decision",
      breaker,
    };
  }

  if (!gatePassed) {
    const ignoredSelfReportedPass = receipt.accept_result === "pass";
    const gateFailureReason = !gateReport.schema_ok
      ? "gate_schema_failed"
      : !gateReport.scope_ok
        ? `gate_scope_violation: ${gateReport.out_of_scope_paths.join(", ") || "out of scope"}`
        : !artifactsOk
          ? "gate_artifacts_failed"
          : `gate_accept_cmd_failed (exit=${gateReport.accept_exit_code})`;

    const loopPolicy = getWorkflowLoopPolicy(card);
    if (
      loopPolicy !== null &&
      (options?.consecutiveSameFailureCount ?? 0) >= loopPolicy.stuckThreshold &&
      counters.totalTokens < card.limits.max_tokens
    ) {
      const escalateMeta = escalateReason !== undefined ? { escalateReason } : {};
      const stuckReason = `stuck_same_failure (${gateFailureReason})`;
      const baseStuck = {
        gatePassed: false,
        ignoredSelfReportedPass,
        escalateToL2,
        ...escalateMeta,
        effectiveTrack,
        reason: stuckReason,
        breaker,
      } as const;
      if (options?.advisorAvailable && counters.advisorCalls < card.limits.advisor_calls) {
        return { action: "invoke_advisor", level: "L2", ...baseStuck };
      }
      if (!options?.triageAttempted) {
        return { action: "invoke_triage", level: "L2", ...baseStuck };
      }
      return { action: "wait_human", level: "L3", ...baseStuck };
    }

    const failureDecision = handleExecutionFailure({
      stage: currentStage,
      failure: { kind: "runtime_error", message: gateFailureReason },
      counters,
      limits: card.limits,
      triageAttempted: options?.triageAttempted,
    });
    if (failureDecision.action === "cooldown_requeue")
      throw new Error("Unexpected cooldown_requeue for gate failure");
    const mapped = mapFailureToWorkerDecision(failureDecision, {
      gatePassed: false,
      ignoredSelfReportedPass,
      escalateToL2,
      escalateReason,
      effectiveTrack,
    });
    return mapped.action === "wait_human" && mapped.reason === "max_tokens_exceeded"
      ? { ...mapped, reason: gateFailureReason }
      : mapped;
  }

  if (counters.totalTokens >= card.limits.max_tokens) {
    return {
      action: "wait_human",
      level: "L3",
      gatePassed: true,
      ignoredSelfReportedPass: false,
      escalateToL2,
      ...(escalateReason !== undefined ? { escalateReason } : {}),
      effectiveTrack,
      reason: "max_tokens_exceeded",
      breaker,
    };
  }

  const nextStage = nextTaskStageAfter(card, currentStage, effectiveTrack);

  return {
    action: "advance_stage",
    level: "none",
    gatePassed: true,
    ignoredSelfReportedPass: false,
    escalateToL2,
    ...(escalateReason !== undefined ? { escalateReason } : {}),
    effectiveTrack,
    nextStage,
  };
}

export type ReviewerStageDecision =
  | {
      action: "advance_stage";
      level: "none";
      passed: true;
      forgedPassIgnored: false;
      nextStage: StageId | null;
    }
  | {
      action: "rework_implement";
      level: "L1";
      passed: false;
      forgedPassIgnored: boolean;
      targetStage: "implement";
      nextReviewRound: number;
      reason: string;
    }
  | {
      action: "retry_stage";
      level: "L0";
      stage: "review";
      passed: false;
      forgedPassIgnored: false;
      nextRetryCount: number;
      reason: string;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      passed: boolean;
      forgedPassIgnored: boolean;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "invoke_advisor";
      level: "L2";
      passed: boolean;
      forgedPassIgnored: boolean;
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      passed: boolean;
      forgedPassIgnored: boolean;
      reason: string;
      breaker: CircuitBreakerResult;
    };

export interface EvaluateReviewerStageOptions {
  triageAttempted?: boolean;
  consecutiveSameFailureCount?: number;
  advisorAvailable?: boolean;
}

/**
 * Evaluates a `reviewer` stage outcome.
 * Hard invariant: even if `verdict === "pass"`, any `p0 > 0 || p1 > 0` blocks advancement
 * (`REVIEW.md §4`) and routes through L1 rework -> L2 `triage` -> L3 `waiting`.
 */
export function evaluateReviewerStageOutcome(
  card: TaskCard,
  receiptResult: ReviewerReceiptInput,
  counters: StageCounters,
  options?: EvaluateReviewerStageOptions,
): ReviewerStageDecision {
  const pipeline = getTaskPipelineStages(card, card.track);
  const reviewTrack: Track =
    card.track === "L1" && !pipeline.includes("review") ? "L2" : card.track;
  const breaker = checkCircuitBreaker(counters, card.limits);

  if (isValidationResult(receiptResult) && !receiptResult.ok) {
    const failureDecision = handleExecutionFailure({
      stage: "review",
      failure: { kind: "schema_invalid", errors: receiptResult.errors },
      counters,
      limits: card.limits,
      triageAttempted: options?.triageAttempted,
    });
    switch (failureDecision.action) {
      case "retry_stage":
        return {
          action: "retry_stage",
          level: "L0",
          stage: "review",
          passed: false,
          forgedPassIgnored: false,
          nextRetryCount: failureDecision.nextRetryCount,
          reason: failureDecision.reason,
        };
      case "invoke_triage":
        return {
          action: "invoke_triage",
          level: "L2",
          passed: false,
          forgedPassIgnored: false,
          reason: failureDecision.reason,
          breaker: failureDecision.breaker,
        };
      case "wait_human":
        return {
          action: "wait_human",
          level: "L3",
          passed: false,
          forgedPassIgnored: false,
          reason: failureDecision.reason,
          breaker: failureDecision.breaker,
        };
      case "cooldown_requeue":
        throw new Error("Unexpected cooldown_requeue for schema_invalid receipt");
    }
  }

  const receipt = isValidationResult(receiptResult) ? receiptResult.frontmatter : receiptResult;

  const hasBlockingIssues = receipt.p0 > 0 || receipt.p1 > 0;
  const forgedPassIgnored = receipt.verdict === "pass" && hasBlockingIssues;
  const effectivePassed = receipt.verdict === "pass" && !hasBlockingIssues;

  if (effectivePassed) {
    return {
      action: "advance_stage",
      level: "none",
      passed: true,
      forgedPassIgnored: false,
      nextStage: nextTaskStageAfter(card, "review", reviewTrack),
    };
  }

  if (counters.totalTokens >= card.limits.max_tokens) {
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: "max_tokens_exceeded",
      breaker,
    };
  }

  const reworkReason = forgedPassIgnored
    ? `reviewer_pass_rejected_due_to_blocking_issues (p0=${receipt.p0}, p1=${receipt.p1})`
    : "reviewer_changes_requested";

  const loopPolicy = getWorkflowLoopPolicy(card);
  if (
    loopPolicy !== null &&
    (options?.consecutiveSameFailureCount ?? 0) >= loopPolicy.stuckThreshold
  ) {
    const stuckReason = `stuck_same_review_feedback (${reworkReason})`;
    if (options?.advisorAvailable && counters.advisorCalls < card.limits.advisor_calls) {
      return {
        action: "invoke_advisor",
        level: "L2",
        passed: false,
        forgedPassIgnored,
        reason: stuckReason,
        breaker,
      };
    }
    if (!options?.triageAttempted) {
      return {
        action: "invoke_triage",
        level: "L2",
        passed: false,
        forgedPassIgnored,
        reason: stuckReason,
        breaker,
      };
    }
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: stuckReason,
      breaker,
    };
  }

  const maxReworkRounds = loopPolicy
    ? Math.max(0, loopPolicy.maxRounds - 1)
    : card.limits.review_rounds;

  if (counters.reviewRounds < maxReworkRounds) {
    return {
      action: "rework_implement",
      level: "L1",
      passed: false,
      forgedPassIgnored,
      targetStage: "implement",
      nextReviewRound: counters.reviewRounds + 1,
      reason: reworkReason,
    };
  }

  if (options?.advisorAvailable && counters.advisorCalls < card.limits.advisor_calls) {
    return {
      action: "invoke_advisor",
      level: "L2",
      passed: false,
      forgedPassIgnored,
      reason: "review_rounds_exceeded",
      breaker,
    };
  }

  if (!options?.triageAttempted) {
    return {
      action: "invoke_triage",
      level: "L2",
      passed: false,
      forgedPassIgnored,
      reason: "review_rounds_exceeded",
      breaker,
    };
  }

  return {
    action: "wait_human",
    level: "L3",
    passed: false,
    forgedPassIgnored,
    reason: "review_rounds_exceeded",
    breaker,
  };
}

/**
 * Computes a deterministic failure fingerprint from a verifier receipt's failed scenarios
 * or summary body to detect stuck accept rework loops. Returns `null` when passed.
 */
export function computeVerifierFailureFingerprint(
  frontmatter: VerifierReceiptFrontmatter,
  body?: string,
): string | null {
  if (frontmatter.verdict === "pass" && frontmatter.failed_scenarios === 0) {
    return null;
  }

  const signatures: string[] = [];
  if (Array.isArray(frontmatter.scenarios)) {
    for (const s of frontmatter.scenarios) {
      if (s.status !== "fail") continue;
      const token = s.name.trim().toLowerCase().slice(0, 64);
      if (token.length > 0) {
        signatures.push(token);
      }
    }
  }

  const uniqueSorted = Array.from(new Set(signatures)).sort().slice(0, 5);
  if (uniqueSorted.length > 0) {
    return `accept:${uniqueSorted.join("|")}`;
  }

  if (body) {
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) {
        continue;
      }
      const normalized = line
        .replace(/^[-*•]\s*/, "")
        .toLowerCase()
        .slice(0, 64);
      if (normalized.length > 0) {
        return `accept:body:${normalized}`;
      }
    }
  }

  return `accept:failed=${frontmatter.failed_scenarios}:console=${frontmatter.console_errors_count ?? 0}`;
}

export type VerifierFailureDecision =
  | {
      action: "rework_implement";
      level: "L1";
      targetStage: "implement";
      nextAcceptRound: number;
      reason: string;
    }
  | {
      action: "invoke_advisor";
      level: "L2";
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "invoke_triage";
      level: "L2";
      reason: string;
      breaker: CircuitBreakerResult;
    }
  | {
      action: "wait_human";
      level: "L3";
      reason: string;
      breaker: CircuitBreakerResult;
    };

function escalateVerifierThreshold(
  reason: string,
  counters: StageCounters,
  card: TaskCard,
  breaker: CircuitBreakerResult,
  options?: EvaluateReviewerStageOptions,
): VerifierFailureDecision {
  if (options?.advisorAvailable && counters.advisorCalls < card.limits.advisor_calls) {
    return { action: "invoke_advisor", level: "L2", reason, breaker };
  }
  if (!options?.triageAttempted) {
    return { action: "invoke_triage", level: "L2", reason, breaker };
  }
  return { action: "wait_human", level: "L3", reason, breaker };
}

/**
 * Evaluates a failed `accept` (`verifier`) stage outcome, enforcing independent
 * `loop.max_rounds` rework bounds and `stuck_threshold` escalation.
 */
export function evaluateVerifierFailureOutcome(
  card: TaskCard,
  _receipt: VerifierReceiptFrontmatter,
  counters: StageCounters,
  options?: EvaluateReviewerStageOptions,
): VerifierFailureDecision {
  const breaker = checkCircuitBreaker(counters, card.limits);

  if (counters.totalTokens >= card.limits.max_tokens) {
    return { action: "wait_human", level: "L3", reason: "max_tokens_exceeded", breaker };
  }
  if (
    card.limits.max_cost_usd !== undefined &&
    counters.totalCostUsd !== undefined &&
    counters.totalCostUsd >= card.limits.max_cost_usd
  ) {
    return { action: "wait_human", level: "L3", reason: "max_cost_usd_exceeded", breaker };
  }

  const loopPolicy = getWorkflowLoopPolicy(card);
  const stuckThreshold = loopPolicy?.stuckThreshold ?? 2;
  if ((options?.consecutiveSameFailureCount ?? 0) >= stuckThreshold) {
    return escalateVerifierThreshold(
      "stuck_same_accept_feedback",
      counters,
      card,
      breaker,
      options,
    );
  }

  const acceptRounds = counters.acceptRounds ?? 0;
  const maxAcceptReworkRounds = loopPolicy
    ? Math.max(0, loopPolicy.maxRounds - 1)
    : card.limits.review_rounds;

  if (acceptRounds < maxAcceptReworkRounds) {
    return {
      action: "rework_implement",
      level: "L1",
      targetStage: "implement",
      nextAcceptRound: acceptRounds + 1,
      reason: "verifier_accept_failed",
    };
  }

  return escalateVerifierThreshold("accept_rounds_exceeded", counters, card, breaker, options);
}

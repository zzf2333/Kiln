import {
  getWorkflowLoopPolicy,
  isGateReportPassed,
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
import {
  assertNonNegativeFinite,
  checkCircuitBreaker,
  detectStreamingBreakerFailureReason,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  resolveEffectiveMaxRawTokens,
  resolveEffectiveMaxTotalImplementRounds,
  type CircuitBreakerReason,
  type CircuitBreakerResult,
  type StageCounters,
} from "./circuit-breaker.js";
import { getTaskPipelineStages, nextTaskStageAfter } from "./transitions.js";
export {
  checkCircuitBreaker,
  detectStreamingBreakerFailureReason,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  resolveEffectiveMaxRawTokens,
  resolveEffectiveMaxTotalImplementRounds,
  type CircuitBreakerReason,
  type CircuitBreakerResult,
  type StageCounters,
};
export {
  computeGateFailureFingerprint,
  computeReviewerFailureFingerprint,
  computeVerifierFailureFingerprint,
} from "./failure-fingerprints.js";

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

/** Routes failures through L0 retry -> L2 triage -> L3 human waiting (`rate_limited` cools down uncounted). */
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
  const streamBreaker =
    input.failure.kind === "runtime_error"
      ? detectStreamingBreakerFailureReason(input.failure.message)
      : null;
  if (streamBreaker !== null) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: streamBreaker,
      breaker,
    };
  }
  if (isRawTokenLimitExceeded(input.counters, input.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: "max_raw_tokens_exceeded",
      breaker,
    };
  }
  if (
    input.stage === "implement" &&
    isLifetimeImplementLimitExceeded(input.counters, input.limits)
  ) {
    return {
      action: "wait_human",
      level: "L3",
      countAsFailure: true,
      incrementRetry: false,
      reason: "max_total_implement_rounds_exceeded",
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

function canInvokeStuckAdvisor(
  card: TaskCard,
  counters: StageCounters,
  loopPolicy: { maxRounds: number; stuckThreshold: number } | null,
  options?: {
    consecutiveSameFailureCount?: number;
    advisorAvailable?: boolean;
    completedRounds?: number;
  },
): boolean {
  if (!options?.advisorAvailable || counters.advisorCalls >= card.limits.advisor_calls) {
    return false;
  }
  if (loopPolicy === null || counters.advisorCalls === 0) {
    return true;
  }
  if (
    (options.consecutiveSameFailureCount ?? 0) >=
    Math.max(loopPolicy.maxRounds, loopPolicy.stuckThreshold + 1)
  ) {
    return false;
  }
  return (options.completedRounds ?? 0) < loopPolicy.maxRounds;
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
  const base = {
    gatePassed: meta.gatePassed,
    ignoredSelfReportedPass: meta.ignoredSelfReportedPass,
    escalateToL2: meta.escalateToL2,
    ...(meta.escalateReason !== undefined ? { escalateReason: meta.escalateReason } : {}),
    effectiveTrack: meta.effectiveTrack,
    reason: failureDecision.reason,
  };
  if (failureDecision.action === "retry_stage") {
    return {
      ...base,
      action: "retry_stage",
      level: "L0",
      stage: failureDecision.stage,
      nextRetryCount: failureDecision.nextRetryCount,
      countAsFailure: true,
      incrementRetry: true,
      gatePassed: false,
    };
  }
  return failureDecision.action === "wait_human"
    ? { ...base, action: "wait_human", level: "L3", breaker: failureDecision.breaker }
    : { ...base, action: "invoke_triage", level: "L2", breaker: failureDecision.breaker };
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
  const probesOk = gateReport.probes_ok !== false;
  const invariantsOk = gateReport.invariants_ok !== false;
  const gatePassed = isGateReportPassed(gateReport);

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
          : !invariantsOk
            ? `gate_invariants_failed (${(gateReport.invariant_failures ?? []).slice(0, 2).join("; ") || "failed"})`
            : !probesOk
              ? `gate_frozen_probes_failed (${
                  (gateReport.probe_results ?? [])
                    .filter((p) => p.exit_code !== 0 || p.timed_out)
                    .map((p) => `${p.name}:exit=${p.exit_code}`)
                    .join(", ") || "probe_failed"
                })`
              : `gate_accept_cmd_failed (exit=${gateReport.accept_exit_code})`;

    if (isRawTokenLimitExceeded(counters, card.limits)) {
      return {
        action: "wait_human",
        level: "L3",
        gatePassed: false,
        ignoredSelfReportedPass,
        escalateToL2,
        ...(escalateReason !== undefined ? { escalateReason } : {}),
        effectiveTrack,
        reason: "max_raw_tokens_exceeded",
        breaker,
      };
    }
    if (currentStage === "implement" && isLifetimeImplementLimitExceeded(counters, card.limits)) {
      return {
        action: "wait_human",
        level: "L3",
        gatePassed: false,
        ignoredSelfReportedPass,
        escalateToL2,
        ...(escalateReason !== undefined ? { escalateReason } : {}),
        effectiveTrack,
        reason: "max_total_implement_rounds_exceeded",
        breaker,
      };
    }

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
      if (canInvokeStuckAdvisor(card, counters, loopPolicy, options)) {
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
  if (isRawTokenLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      gatePassed: true,
      ignoredSelfReportedPass: false,
      escalateToL2,
      ...(escalateReason !== undefined ? { escalateReason } : {}),
      effectiveTrack,
      reason: "max_raw_tokens_exceeded",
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

function escalateReviewerThreshold(
  reason: string,
  forgedPassIgnored: boolean,
  loopPolicy: { maxRounds: number; stuckThreshold: number } | null,
  counters: StageCounters,
  card: TaskCard,
  breaker: CircuitBreakerResult,
  options?: EvaluateReviewerStageOptions,
): ReviewerStageDecision {
  if (
    canInvokeStuckAdvisor(card, counters, loopPolicy, {
      ...options,
      completedRounds: counters.reviewRounds + 1,
    })
  ) {
    return {
      action: "invoke_advisor",
      level: "L2",
      passed: false,
      forgedPassIgnored,
      reason,
      breaker,
    };
  }
  return options?.triageAttempted
    ? { action: "wait_human", level: "L3", passed: false, forgedPassIgnored, reason, breaker }
    : { action: "invoke_triage", level: "L2", passed: false, forgedPassIgnored, reason, breaker };
}

/** Evaluates `reviewer` outcome; any `p0 > 0 || p1 > 0` blocks advancement (`REVIEW.md §4`). */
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
    if (failureDecision.action === "cooldown_requeue") {
      throw new Error("Unexpected cooldown_requeue for schema_invalid receipt");
    }
    if (failureDecision.action === "retry_stage") {
      return {
        action: "retry_stage",
        level: "L0",
        stage: "review",
        passed: false,
        forgedPassIgnored: false,
        nextRetryCount: failureDecision.nextRetryCount,
        reason: failureDecision.reason,
      };
    }
    return failureDecision.action === "wait_human"
      ? {
          action: "wait_human",
          level: "L3",
          passed: false,
          forgedPassIgnored: false,
          reason: failureDecision.reason,
          breaker: failureDecision.breaker,
        }
      : {
          action: "invoke_triage",
          level: "L2",
          passed: false,
          forgedPassIgnored: false,
          reason: failureDecision.reason,
          breaker: failureDecision.breaker,
        };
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
  if (isRawTokenLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: "max_raw_tokens_exceeded",
      breaker,
    };
  }
  if (isLifetimeImplementLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      passed: false,
      forgedPassIgnored,
      reason: "max_total_implement_rounds_exceeded",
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
    return escalateReviewerThreshold(
      `stuck_same_review_feedback (${reworkReason})`,
      forgedPassIgnored,
      loopPolicy,
      counters,
      card,
      breaker,
      options,
    );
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

  return escalateReviewerThreshold(
    "review_rounds_exceeded",
    forgedPassIgnored,
    loopPolicy,
    counters,
    card,
    breaker,
    options,
  );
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
  loopPolicy: { maxRounds: number; stuckThreshold: number } | null,
  counters: StageCounters,
  card: TaskCard,
  breaker: CircuitBreakerResult,
  options?: EvaluateReviewerStageOptions,
): VerifierFailureDecision {
  if (
    canInvokeStuckAdvisor(card, counters, loopPolicy, {
      ...options,
      completedRounds: (counters.acceptRounds ?? 0) + 1,
    })
  ) {
    return { action: "invoke_advisor", level: "L2", reason, breaker };
  }
  return options?.triageAttempted
    ? { action: "wait_human", level: "L3", reason, breaker }
    : { action: "invoke_triage", level: "L2", reason, breaker };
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
  if (isRawTokenLimitExceeded(counters, card.limits)) {
    return { action: "wait_human", level: "L3", reason: "max_raw_tokens_exceeded", breaker };
  }
  if (isLifetimeImplementLimitExceeded(counters, card.limits)) {
    return {
      action: "wait_human",
      level: "L3",
      reason: "max_total_implement_rounds_exceeded",
      breaker,
    };
  }

  const loopPolicy = getWorkflowLoopPolicy(card);
  const stuckThreshold = loopPolicy?.stuckThreshold ?? 2;
  if ((options?.consecutiveSameFailureCount ?? 0) >= stuckThreshold) {
    return escalateVerifierThreshold(
      "stuck_same_accept_feedback",
      loopPolicy,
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

  return escalateVerifierThreshold(
    "accept_rounds_exceeded",
    loopPolicy,
    counters,
    card,
    breaker,
    options,
  );
}

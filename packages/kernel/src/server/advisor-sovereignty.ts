import {
  classifyDecisionSovereignty,
  findLoopRestartStepIndex,
  getWorkflowLoopPolicy,
  resolveWorkflowStepAt,
  type AdvisorRequest,
  type RoleId,
  type StageId,
  type TaskCard,
  type Track,
} from "@kiln/protocol";
export * from "./advisor-sovereignty-decisions.js";

const ADVISOR_CALLABLE_ROLES: ReadonlySet<RoleId> = new Set(["worker", "reviewer", "verifier"]);
const ADVISOR_ELIGIBLE_FAILURE_STAGES: ReadonlySet<StageId> = new Set([
  "implement",
  "verify",
  "accept",
  "review",
]);

/**
 * Returns true when an agent question (`wb_ask_decision` or non-MCP `need_decision`) belongs to
 * `advisor` rather than interrupting the user under the 5 Human-Only Redlines.
 */
export function canRouteAgentQuestionToAdvisor(
  role: RoleId,
  category?: string | null,
  reason?: string | null,
): boolean {
  if (!ADVISOR_CALLABLE_ROLES.has(role)) {
    return false;
  }
  return classifyDecisionSovereignty({ category, reason }).owner === "advisor";
}

/**
 * Returns true when a stage retry exhaustion is a technical/evidence failure solvable by `advisor`
 * rather than a model-config, budget, or missing-receipt infrastructure block.
 */
export function isStageFailureAdvisorEligible(params: {
  stage: StageId;
  reason: string;
  receiptBlocked: boolean;
  hasMissingEvidence: boolean;
}): boolean {
  if (!ADVISOR_ELIGIBLE_FAILURE_STAGES.has(params.stage)) {
    return false;
  }
  if (params.receiptBlocked && !params.hasMissingEvidence) {
    return false;
  }
  if (
    /切换模型底座|write_tool_spin|max_tokens_exceeded|max_raw_tokens_exceeded|run_turns_exceeded|max_total_implement_rounds_exceeded|max_cost_usd_exceeded/i.test(
      params.reason,
    )
  ) {
    return false;
  }
  return classifyDecisionSovereignty({ reason: params.reason }).owner === "advisor";
}

/**
 * Ad-hoc verifier command errors route to `advisor` first, whereas failing `card.contract.accept_cmd`
 * stays human-owned (`contract_or_scope_change`) so users can fix their contract test command.
 */
export function isAdHocVerifierCommandErrorAdvisorEligible(
  cmdErrCommand: string,
  contractAcceptCmd: string,
): boolean {
  return cmdErrCommand.trim() !== contractAcceptCmd.trim();
}

const POST_IMPL_BOUNDARY_STAGES: ReadonlySet<StageId> = new Set([
  "accept",
  "review",
  "plan",
  "research",
  "intake",
]);

/**
 * Returns true if an `advise` run already fired immediately after a failed `implement`/`verify`
 * gate within the current rework cycle, preventing runaway 3-cycle invalid-receipt loops.
 */
export function hasPriorWorkerFailureAdviseInCycle(params: {
  segmentRuns: ReadonlyArray<{ meta: { run_id: string; stage: StageId } }>;
  currentRunId: string;
  hasFailedGateReport: (runId: string) => boolean;
}): boolean {
  const { segmentRuns, currentRunId, hasFailedGateReport } = params;
  const currentIdx = segmentRuns.findIndex((r) => r.meta.run_id === currentRunId);
  const startIdx = (currentIdx >= 0 ? currentIdx : segmentRuns.length) - 1;
  for (let i = startIdx; i >= 0; i--) {
    const stage = segmentRuns[i]!.meta.stage;
    if (POST_IMPL_BOUNDARY_STAGES.has(stage)) return false;
    if (stage !== "advise") continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = segmentRuns[j]!.meta;
      if (POST_IMPL_BOUNDARY_STAGES.has(prev.stage)) break;
      if (prev.stage === "implement" || prev.stage === "verify") {
        if (hasFailedGateReport(prev.run_id)) return true;
        break;
      }
    }
  }
  return false;
}

/**
 * Returns true if an `advise` run already fired for `review` since the last `implement`/`verify`.
 */
export function hasPriorReviewerAdviseInCycle(params: {
  segmentRuns: ReadonlyArray<{ meta: { run_id: string; stage: StageId } }>;
  currentRunId: string;
}): boolean {
  const { segmentRuns, currentRunId } = params;
  const currentIdx = segmentRuns.findIndex((r) => r.meta.run_id === currentRunId);
  const startIdx = (currentIdx >= 0 ? currentIdx : segmentRuns.length) - 1;
  for (let i = startIdx; i >= 0; i--) {
    const stage = segmentRuns[i]!.meta.stage;
    if (stage === "implement" || stage === "verify") return false;
    if (stage === "advise") return true;
  }
  return false;
}

/**
 * Returns true when at least one `accept` run in the current post-implement cycle passed its gate.
 */
export function hasCurrentCycleAcceptPassed(params: {
  segmentRuns: ReadonlyArray<{ dirName: string; meta: { stage: StageId } }>;
  isAcceptDirPassed: (dirName: string) => boolean;
}): boolean {
  for (let i = params.segmentRuns.length - 1; i >= 0; i--) {
    const item = params.segmentRuns[i]!;
    if (item.meta.stage === "implement" || item.meta.stage === "verify") return false;
    if (item.meta.stage === "accept" && params.isAcceptDirPassed(item.dirName)) return true;
  }
  return false;
}

export function resolveAdvisorDefaultTargetStage(
  sourceStage: StageId | undefined,
  reason: string | undefined,
  pipelineStages: readonly StageId[],
  currentCycleAcceptPassed = true,
  trigger?: string,
): "implement" | "review" | "accept" {
  if (sourceStage === "review" && pipelineStages.includes("review")) {
    const acceptIdx = pipelineStages.indexOf("accept");
    const reviewIdx = pipelineStages.indexOf("review");
    if (acceptIdx !== -1 && acceptIdx < reviewIdx && !currentCycleAcceptPassed) {
      return trigger === "technical_ambiguity" && pipelineStages.includes("accept")
        ? "accept"
        : "implement";
    }
    return "review";
  }
  if (
    sourceStage === "accept" &&
    pipelineStages.includes("accept") &&
    (reason === "accept_command_execution_error" || /missing_.*evidence/i.test(reason ?? ""))
  ) {
    return "accept";
  }
  return "implement";
}

export function resolveAdvisorTargetStepIndex(params: {
  card: TaskCard;
  targetStage: "implement" | "review" | "accept";
  track: Track;
  sourceStage?: StageId;
  sourceStepIndex?: number;
}): number | null {
  if (params.targetStage === "implement") {
    return findLoopRestartStepIndex(params.card, "implement", params.track, null);
  }
  if (params.targetStage === params.sourceStage && params.sourceStepIndex !== undefined) {
    return params.sourceStepIndex;
  }
  return (
    resolveWorkflowStepAt(params.card, null, params.targetStage, params.track)?.stepIndex ?? null
  );
}

export function buildStageFailureAdvisorRequest(params: {
  card: TaskCard;
  stage: StageId;
  runId: string;
  role: RoleId;
  reason: string;
  question: string;
}): AdvisorRequest {
  return {
    schema_version: 1,
    contract_version: params.card.contract_version,
    trigger: "stuck_same_failure",
    source_stage: params.stage,
    source_run_id: params.runId,
    source_role: params.role,
    category: "stuck_loop",
    reason: params.reason,
    question: params.question,
    options: [],
    created_at: new Date().toISOString(),
  };
}

export function buildAcceptCmdAdvisorRequest(params: {
  card: TaskCard;
  runId: string;
  command: string;
  exitCode: number | null;
  detail: string;
}): AdvisorRequest {
  return {
    schema_version: 1,
    contract_version: params.card.contract_version,
    trigger: "technical_ambiguity",
    source_stage: "accept",
    source_run_id: params.runId,
    source_role: "verifier",
    category: "technical_blocker",
    reason: "accept_command_execution_error",
    question: `真实验收辅助命令执行报错（\`${params.command}\`, exit=${String(params.exitCode ?? "unknown")}）：${params.detail}。请给出验收侧修正或重跑方案。`,
    options: [],
    created_at: new Date().toISOString(),
  };
}

/**
 * Ignores interleaved sibling runs from the same `parallel_verify` dispatch pair when counting
 * contiguous same-stage retries (`NNN-accept` followed immediately by `(NNN+1)-review` sharing `started_at`).
 */
export function isParallelSiblingInSlice(
  slice: ReadonlyArray<{ meta: { stage: StageId; started_at: string } }>,
  idx: number,
  currentStage: StageId,
): boolean {
  const item = slice[idx]?.meta;
  if (!item) return false;
  if (currentStage === "accept" && item.stage === "review") {
    const prev = idx > 0 ? slice[idx - 1]?.meta : undefined;
    return Boolean(prev && prev.stage === "accept" && prev.started_at === item.started_at);
  }
  if (currentStage === "review" && item.stage === "accept") {
    const next = idx + 1 < slice.length ? slice[idx + 1]?.meta : undefined;
    return Boolean(next && next.stage === "review" && next.started_at === item.started_at);
  }
  return false;
}

export function isAdvisorTargetStageAllowed(params: {
  requestedTargetStage?: "implement" | "review" | "accept";
  sourceStage?: StageId;
  pipelineStages: readonly StageId[];
  currentCycleAcceptPassed?: boolean;
}): { ok: true } | { ok: false; detail: string } {
  const { requestedTargetStage, sourceStage, pipelineStages, currentCycleAcceptPassed } = params;
  if (requestedTargetStage === undefined) return { ok: true };
  if (!pipelineStages.includes(requestedTargetStage)) {
    return { ok: false, detail: `当前任务流程蓝图仅包含 [${pipelineStages.join(" -> ")}]` };
  }
  if (requestedTargetStage === "implement") return { ok: true };
  if (requestedTargetStage === "accept") {
    if (sourceStage === "accept") return { ok: true };
    return {
      ok: false,
      detail: `来源阶段为 "${sourceStage ?? "unknown"}" 时禁止直接跳转至 "accept" 绕过前置门禁或审查`,
    };
  }
  if (sourceStage !== "review") {
    return {
      ok: false,
      detail: `来源阶段为 "${sourceStage ?? "unknown"}" 时禁止直接跳转至 "review" 绕过前置门禁或真实验收`,
    };
  }
  const acceptIdx = pipelineStages.indexOf("accept");
  const reviewIdx = pipelineStages.indexOf("review");
  if (acceptIdx !== -1 && acceptIdx < reviewIdx && currentCycleAcceptPassed === false) {
    return {
      ok: false,
      detail: `当前轮次真实验收尚未通过，禁止单独跳转至 "review" 绕过 "accept"`,
    };
  }
  return { ok: true };
}

export function buildAcceptEnvStartupAdvisorRequest(
  card: TaskCard,
  runId: string,
  failCount: number,
  detail: string,
): AdvisorRequest {
  return buildStageFailureAdvisorRequest({
    card,
    stage: "accept",
    runId,
    role: "verifier",
    reason: "accept_env_startup_failed",
    question: `被测环境连续 ${failCount} 次拉起失败（${detail}），请诊断启动失败根因并裁决退回 implement 修复或调整验收方式。`,
  });
}

export function buildExhaustedWorkerOrReviewerAdvisorRequest(params: {
  card: TaskCard;
  stage: StageId;
  runId: string;
  role: "worker" | "reviewer";
  reason: string;
}): AdvisorRequest {
  const receiptBlocked = /Missing .*RECEIPT\.md/i.test(params.reason);
  const roleLabel = params.role === "worker" ? "实施门禁或回执校验" : "独立审查回执校验";
  return buildStageFailureAdvisorRequest({
    card: params.card,
    stage: params.stage,
    runId: params.runId,
    role: params.role,
    reason: params.reason,
    question: `任务 "${params.card.title}" ${roleLabel}连续重试未果 (${receiptBlocked ? "缺少合规回执" : params.reason})，请在不更改核心产品目标前提下诊断根因并给出修复方案（若实证确认范围外既有测试/快照与交付需求直接矛盾，可在允许护栏内使用 contract_amendment）。`,
  });
}

export function tryBuildExhaustedWorkerAdvisorRequest(params: {
  card: TaskCard;
  stage: StageId;
  runId: string;
  reason: string;
  escalateToL2: boolean;
  gatePassed: boolean;
  consecutiveSameFailureCount: number;
  receiptInvalid?: boolean;
  alreadyAdvisedOnFailureStreak?: boolean;
}): AdvisorRequest | null {
  const loopPolicy = getWorkflowLoopPolicy(params.card);
  const blockedByStuckCount = params.receiptInvalid
    ? Boolean(params.alreadyAdvisedOnFailureStreak)
    : loopPolicy !== null && params.consecutiveSameFailureCount >= loopPolicy.stuckThreshold;
  if (
    params.escalateToL2 ||
    (params.gatePassed && params.reason === "max_tokens_exceeded") ||
    blockedByStuckCount ||
    !isStageFailureAdvisorEligible({
      stage: params.stage,
      reason: params.reason,
      receiptBlocked: /Missing .*RECEIPT\.md/i.test(params.reason),
      hasMissingEvidence: false,
    })
  ) {
    return null;
  }
  return buildExhaustedWorkerOrReviewerAdvisorRequest({
    card: params.card,
    stage: params.stage,
    runId: params.runId,
    role: "worker",
    reason: params.reason,
  });
}

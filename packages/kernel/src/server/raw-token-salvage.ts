import fs from "node:fs";
import {
  DEFAULT_MAX_RAW_TOKENS,
  nextWorkflowStepAfter,
  type DecisionOption,
  type PendingDecision,
  type RunEvent,
  type RunMeta,
  type StageId,
  type TaskCard,
  type Track,
} from "@kiln/protocol";
import { detectStreamingBreakerFailureReason, nextTaskStageAfter } from "../state/index.js";
import type { KilnStore } from "../store/index.js";
import {
  MAX_AUTO_BUMPED_RAW_TOKENS,
  buildConvergenceLimitPendingDecision,
  computeRawTokenBump,
  resolveLastRunRawTokens,
  type ConvergenceLimitReason,
} from "./convergence-guards.js";
import { resolveWorkerDropboxReceiptPath } from "./receipt-dropbox.js";

const SALVAGEABLE_RAW_TOKEN_STAGES: ReadonlySet<StageId> = new Set([
  "accept",
  "review",
  "implement",
  "verify",
]);

export function isRawTokenBreakerExit(
  exitEvent: Extract<RunEvent, { kind: "exit" }> | null,
): boolean {
  return (
    exitEvent?.reason === "failed" &&
    detectStreamingBreakerFailureReason(exitEvent.detail ?? "") === "max_raw_tokens_exceeded"
  );
}

/**
 * Allows `max_raw_tokens_exceeded` exits emitted after a stage already persisted a receipt on disk
 * to complete normal verification and atomic lease commit instead of discarding finished work.
 */
export function canSalvageRawTokenBreakerRun(params: {
  store: KilnStore;
  taskId: string;
  runDirName: string;
  runMeta: RunMeta;
  exitEvent: Extract<RunEvent, { kind: "exit" }> | null;
}): boolean {
  if (!isRawTokenBreakerExit(params.exitEvent)) return false;
  if (!SALVAGEABLE_RAW_TOKEN_STAGES.has(params.runMeta.stage)) return false;
  const receiptPath = params.store.paths.receiptMd(params.taskId, params.runDirName);
  if (fs.existsSync(receiptPath)) return true;
  if (params.runMeta.role === "worker") {
    return fs.existsSync(resolveWorkerDropboxReceiptPath(params.store, params.runMeta.run_id));
  }
  return false;
}

export function resolveGatePassedProceedStage(params: {
  card: TaskCard;
  stepIndex: number | null;
  effectiveStage: "implement" | "verify";
  effectiveTrack: Track;
  hasReviewInPipeline: boolean;
}): StageId {
  const afterCurrentStep = nextWorkflowStepAfter(
    params.card,
    params.stepIndex,
    params.effectiveStage,
    params.effectiveTrack,
  );
  const afterVerifyStep =
    afterCurrentStep?.stage === "verify"
      ? nextWorkflowStepAfter(
          params.card,
          afterCurrentStep.stepIndex,
          "verify",
          params.effectiveTrack,
        )
      : afterCurrentStep;
  const fallbackTargetStage =
    afterVerifyStep?.stage ?? nextTaskStageAfter(params.card, "verify", params.effectiveTrack);
  return fallbackTargetStage &&
    fallbackTargetStage !== "implement" &&
    fallbackTargetStage !== "verify"
    ? fallbackTargetStage
    : params.hasReviewInPipeline
      ? "review"
      : "deliver";
}

export function buildGatePassedTokenCapOptions(params: {
  proceedTargetStage: StageId;
  reason: string;
  card: TaskCard;
  totalRawTokens?: number;
  lastRunRawTokens?: number;
}): DecisionOption[] {
  const { proceedTargetStage, reason, card } = params;
  const cancelOpt: DecisionOption = {
    id: "opt-cancel",
    label: "取消任务",
    action: "cancel",
    recommended: false,
  };

  if (reason !== "max_raw_tokens_exceeded") {
    return [
      proceedTargetStage === "review"
        ? {
            id: "opt-send-review",
            label: "转入独立审查",
            action: "resume",
            target_stage: "review",
            recommended: true,
          }
        : {
            id: "opt-proceed-next",
            label: proceedTargetStage === "accept" ? "进入真实验收" : "进入交付",
            action: "resume",
            target_stage: proceedTargetStage,
            recommended: true,
          },
      {
        id: "opt-retry-implement",
        label: "退回实施阶段修复",
        action: "resume",
        target_stage: "implement",
        recommended: false,
      },
      cancelOpt,
    ];
  }

  const limit = card.limits.max_raw_tokens ?? DEFAULT_MAX_RAW_TOKENS;
  const currentFloor = Math.max(limit, params.totalRawTokens ?? 0);
  const bump = computeRawTokenBump({
    currentLimit: limit,
    ...(params.lastRunRawTokens !== undefined ? { lastRunRawTokens: params.lastRunRawTokens } : {}),
  });
  const nextRawCap = Math.min(Math.max(limit, MAX_AUTO_BUMPED_RAW_TOKENS), currentFloor + bump);
  const delta = Math.max(0, nextRawCap - currentFloor);
  const canRaise = delta > 0;
  const suffix = canRaise ? `（并追加原始 Token 上限 +${delta.toLocaleString()}）` : "";

  const options: DecisionOption[] = [];
  if (proceedTargetStage === "deliver") {
    options.push({
      id: "opt-proceed-next",
      label: canRaise ? `进入交付${suffix}` : "进入交付（0-Token 合并）",
      action: "resume",
      target_stage: "deliver",
      recommended: true,
    });
  } else if (canRaise) {
    options.push(
      proceedTargetStage === "review"
        ? {
            id: "opt-send-review",
            label: `转入独立审查${suffix}`,
            action: "resume",
            target_stage: "review",
            recommended: true,
          }
        : {
            id: "opt-proceed-next",
            label: `进入真实验收${suffix}`,
            action: "resume",
            target_stage: proceedTargetStage,
            recommended: true,
          },
    );
  }
  if (canRaise) {
    options.push({
      id: "opt-retry-implement",
      label: `退回实施阶段修复${suffix}`,
      action: "resume",
      target_stage: "implement",
      recommended: false,
    });
  }
  options.push(cancelOpt);
  return options;
}

export function buildStageConvergenceLimitDecision(params: {
  store: KilnStore;
  taskId: string;
  card: TaskCard;
  stage: StageId;
  reason: ConvergenceLimitReason;
  runId: string;
  totalRawTokens?: number;
  lifetimeImplementRounds?: number;
}): PendingDecision {
  return buildConvergenceLimitPendingDecision({
    taskId: params.taskId,
    card: params.card,
    stage: params.stage,
    reason: params.reason,
    runId: params.runId,
    ...(params.totalRawTokens !== undefined ? { totalRawTokens: params.totalRawTokens } : {}),
    lastRunRawTokens: resolveLastRunRawTokens(params.store, params.taskId, params.runId),
    ...(params.lifetimeImplementRounds !== undefined
      ? { lifetimeImplementRounds: params.lifetimeImplementRounds }
      : {}),
  });
}

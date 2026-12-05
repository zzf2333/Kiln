import type { StageId, Track } from "./constants.js";
import {
  ensureWorkflowIncludesReview,
  findLoopRestartStepIndex,
  flattenWorkflowSteps,
  nextWorkflowStepAfter,
  resolveTaskWorkflow,
  type WorkflowAgentNode,
  type WorkflowAtomicNode,
  type WorkflowBlueprint,
  type WorkflowCardLike,
  type WorkflowSessionContinuity,
} from "./workflow-core.js";

export type AdvisorTriggerKind =
  | "technical_ambiguity"
  | "stuck_same_failure"
  | "review_deadlock"
  | "triage_escalation"
  | "run_stalled"
  | "overnight_timeout";

/**
 * Resolves static/structural session continuity for a dispatched stage node:
 * - `accept` / `research` / `triage` / `deliver` / `intake` / `test_first_lock` / model escalations -> `"cold"`
 * - `advise` -> `"persistent"` only for `technical_ambiguity` (sharing slot with `plan`), `"cold"` on deadlock/stall/overnight_timeout triggers
 * - `implement` / `verify` / `plan` / `review` -> `"persistent"` unless node explicitly opts into `"cold"` (or `fresh_context=true` on worker stages)
 */
export function resolveStageSessionContinuity(input: {
  stage: StageId;
  node?: WorkflowAtomicNode | null;
  escalatedFrom?: string;
  advisorTrigger?: AdvisorTriggerKind;
}): WorkflowSessionContinuity {
  const { stage, node, escalatedFrom, advisorTrigger } = input;
  const agentNode = node?.kind === "agent" ? node : null;

  switch (stage) {
    case "accept":
    case "research":
    case "triage":
    case "deliver":
    case "intake":
      return "cold";
    case "implement":
      if (
        escalatedFrom !== undefined ||
        agentNode?.mode === "test_first_lock" ||
        agentNode?.fresh_context === true ||
        agentNode?.session_continuity === "cold"
      ) {
        return "cold";
      }
      return "persistent";
    case "verify":
      if (agentNode?.session_continuity === "cold" || agentNode?.fresh_context === true) {
        return "cold";
      }
      return "persistent";
    case "plan":
      return agentNode?.session_continuity === "cold" ? "cold" : "persistent";
    case "advise":
      if (advisorTrigger !== undefined && advisorTrigger !== "technical_ambiguity") {
        return "cold";
      }
      return "persistent";
    case "review":
      return agentNode?.session_continuity === "cold" ? "cold" : "persistent";
  }
}

export type TaskAcceptanceMode = "none" | "human_approval" | "agent_verifier";

export function describeTaskAcceptanceMode(input: {
  track?: Track;
  human_accept?: boolean;
  workflow?: WorkflowBlueprint;
}): TaskAcceptanceMode {
  if (input.workflow !== undefined) {
    const flat = flattenWorkflowSteps(input.workflow);
    if (flat.some((s) => s.kind === "agent" && s.stage === "accept")) return "agent_verifier";
    if (flat.some((s) => s.kind === "approval" && s.stage === "accept")) return "human_approval";
    return "none";
  }
  return input.human_accept ? "human_approval" : "none";
}

export interface ParallelVerifyPair {
  acceptNode: WorkflowAgentNode;
  acceptStepIndex: number;
  reviewNode: WorkflowAgentNode;
  reviewStepIndex: number;
  afterReviewStep: { stepIndex: number; stage: StageId; node: WorkflowAtomicNode } | null;
  restartImplementStepIndex: number | null;
}

export function resolveParallelVerifyPair(
  card: WorkflowCardLike,
  stepIndex: number | null,
  effectiveTrack?: Track,
): ParallelVerifyPair | null {
  if (stepIndex === null || stepIndex < 0) return null;
  let resolved = resolveTaskWorkflow(card);
  if (card.track === "L1" && (effectiveTrack ?? card.track) === "L2") {
    resolved = ensureWorkflowIncludesReview(resolved);
  }
  let offset = 0;
  for (const step of resolved.steps) {
    if (step.kind === "loop") {
      if (step.parallel_verify && stepIndex >= offset && stepIndex < offset + step.steps.length) {
        const localIdx = stepIndex - offset;
        const acc = step.steps[localIdx];
        const rev = step.steps[localIdx + 1];
        if (
          acc?.kind === "agent" &&
          acc.stage === "accept" &&
          acc.role === "verifier" &&
          rev?.kind === "agent" &&
          rev.stage === "review" &&
          rev.role === "reviewer"
        ) {
          return {
            acceptNode: acc,
            acceptStepIndex: stepIndex,
            reviewNode: rev,
            reviewStepIndex: stepIndex + 1,
            afterReviewStep: nextWorkflowStepAfter(card, stepIndex + 1, "review", effectiveTrack),
            restartImplementStepIndex: findLoopRestartStepIndex(
              card,
              "implement",
              effectiveTrack,
              stepIndex,
            ),
          };
        }
      }
      offset += step.steps.length;
    } else {
      offset += 1;
    }
  }
  return null;
}

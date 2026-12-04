import type { StageId } from "./constants.js";
import type { WorkflowAtomicNode, WorkflowSessionContinuity } from "./workflow-core.js";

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

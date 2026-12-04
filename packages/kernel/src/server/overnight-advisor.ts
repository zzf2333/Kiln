import type { AdvisorRequest, PendingDecision, StageId, TaskCard } from "@kiln/protocol";
import { assertCanInvokeAdvisor, type TaskStateMachine } from "../state/index.js";
import { deriveTaskStatus, type DerivedTaskState, type KilnStore } from "../store/index.js";

/**
 * Routes an expired `overnight` allowlisted waiting decision (except `plan_need_decision`, which
 * already originated from `plan`/`advisor`) to a cold read-only `advisor` pass when configured and
 * within budget. Returns `null` when unavailable so `sweepOvernightWaitingDecisions` can fall back
 * to conservative auto-adoption.
 */
export function routeOvernightWaitingToColdAdvisor(params: {
  store: KilnStore;
  stateMachine: TaskStateMachine;
  card: TaskCard;
  decision: PendingDecision;
  decisionWithoutLedger: PendingDecision;
  optionId: string;
  reason: string;
  nowIso: string;
  canInvokeAdvisorForTask: (
    taskId: string,
    card: TaskCard,
    currentStage: StageId,
    currentRunId: string,
  ) => boolean;
  writeAdvisorRequest: (taskId: string, request: AdvisorRequest) => void;
}): { state: DerivedTaskState } | null {
  const { card, decision, decisionWithoutLedger, optionId, reason, nowIso } = params;
  if (decision.reason === "plan_need_decision") {
    return null;
  }

  const events = params.store.readStateEvents(card.id);
  const derived = deriveTaskStatus(card, events);
  const selectedOpt = decisionWithoutLedger.options.find((opt) => opt.id === optionId);
  const sourceStage: StageId = derived.stage ?? selectedOpt?.target_stage ?? "implement";
  const sourceRunId = decision.run_id ?? derived.activeRunId ?? `overnight-timeout-${decision.id}`;

  if (!params.canInvokeAdvisorForTask(card.id, card, sourceStage, sourceRunId)) {
    return null;
  }

  assertCanInvokeAdvisor("kernel");
  params.writeAdvisorRequest(card.id, {
    schema_version: 1,
    contract_version: card.contract_version,
    trigger: "overnight_timeout",
    source_stage: sourceStage,
    source_run_id: sourceRunId,
    category: decision.category ?? decision.reason,
    reason: decision.reason,
    question: decision.question,
    options: decisionWithoutLedger.options,
    created_at: nowIso,
  });

  const redirectedDecision: PendingDecision = {
    ...decisionWithoutLedger,
    options: decisionWithoutLedger.options.map((opt) =>
      opt.id === optionId
        ? {
            ...opt,
            action: "resume",
            target_stage: "advise",
          }
        : opt,
    ),
  };

  const applied = params.stateMachine.applyDecision({
    taskId: card.id,
    decision: redirectedDecision,
    optionId,
    decider: "kernel",
    rationale: `[overnight_auto_adopted][overnight_timeout_advisor] ${reason}`,
    now: nowIso,
  });
  return { state: applied.state };
}

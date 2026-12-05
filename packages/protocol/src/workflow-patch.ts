import type { StageId, WorkspaceMode } from "./constants.js";
import {
  ensureWorkflowAcceptStep,
  extractWorkflowToggles,
  flattenWorkflowSteps,
  hasCompleteHostTwoPhaseWorkflow,
  normalizeWorkflowBlueprintSafety,
  resolveWorkflowStepAt,
  validateBlueprintAgainstRoster,
  validateWorkflowBlueprint,
  type RosterPermissionLike,
  type WorkflowAtomicNode,
  type WorkflowBlueprint,
  type WorkflowStep,
} from "./workflow-core.js";

function cloneNode<T extends WorkflowStep>(step: T): T {
  if (step.kind === "loop") {
    return {
      ...step,
      steps: step.steps.map((inner) => cloneNode(inner)),
    };
  }
  if (step.kind === "approval") {
    return {
      ...step,
      show: [...step.show],
    };
  }
  if (step.kind === "agent" && step.binding) {
    return {
      ...step,
      binding: { ...step.binding },
    };
  }
  return { ...step };
}

export interface ApplyAdvisorWorkflowPatchInput {
  currentBlueprint: WorkflowBlueprint;
  sourceStepIndex: number | null;
  sourceStage: StageId;
  replaceRemainingSteps: readonly WorkflowStep[];
  rationale: string;
  roster?: Readonly<Record<string, RosterPermissionLike>>;
  workspaceMode?: WorkspaceMode;
}

export type ApplyAdvisorWorkflowPatchResult =
  | {
      ok: true;
      blueprint: WorkflowBlueprint;
      preservedPrefixSteps: number;
      resumeStepIndex: number;
      resumeStage: StageId;
    }
  | {
      ok: false;
      errors: string[];
    };

/**
 * Splices an advisor-proposed `replaceRemainingSteps` tail after completed prefix steps,
 * preserving terminal `accept`/`deliver` safety nodes and validating against roster rules.
 */
export function applyAdvisorWorkflowPatch(
  input: ApplyAdvisorWorkflowPatchInput,
): ApplyAdvisorWorkflowPatchResult {
  for (let i = 0; i < input.replaceRemainingSteps.length; i++) {
    const step = input.replaceRemainingSteps[i]!;
    if (step.kind === "loop" && step.steps.some((inner) => inner.stage === "deliver")) {
      return {
        ok: false,
        errors: [`Loop at replace_remaining_steps[${i}] cannot contain deliver stage`],
      };
    }
  }

  const origFlat = flattenWorkflowSteps(input.currentBlueprint);
  const resolved = resolveWorkflowStepAt(
    {
      track: "L2",
      workspace_mode: input.workspaceMode ?? "git_worktree",
      contract: {},
      workflow: input.currentBlueprint,
    },
    input.sourceStepIndex,
    input.sourceStage,
  );
  let prefixEnd = resolved ? resolved.stepIndex : 0;
  if (input.sourceStage === "verify") {
    while (
      prefixEnd > 0 &&
      origFlat[prefixEnd - 1]?.kind === "agent" &&
      origFlat[prefixEnd - 1]?.stage === "implement"
    ) {
      prefixEnd -= 1;
    }
  }

  const preservedPrefix = origFlat.slice(0, prefixEnd).map((n) => cloneNode(n));
  const origDeliverNodes = origFlat.filter((n) => n.stage === "deliver").map((n) => cloneNode(n));
  const origAcceptNodes: WorkflowAtomicNode[] = [];
  const seenAcceptKinds = new Set<WorkflowAtomicNode["kind"]>();
  for (let i = origFlat.length - 1; i >= 0; i--) {
    const node = origFlat[i]!;
    if (node.stage === "accept" && !seenAcceptKinds.has(node.kind)) {
      seenAcceptKinds.add(node.kind);
      origAcceptNodes.unshift(cloneNode(node));
    }
  }

  const filteredReplacement =
    origDeliverNodes.length > 0
      ? input.replaceRemainingSteps.filter((s) => s.kind === "loop" || s.stage !== "deliver")
      : input.replaceRemainingSteps;

  const isHostTwoPhase =
    input.workspaceMode === "host_scoped" ||
    input.currentBlueprint.preset === "host_op" ||
    extractWorkflowToggles(input.currentBlueprint).hostTwoPhase;

  const coerceHostTwoPhaseStep = (step: WorkflowStep): WorkflowStep => {
    const cloned = cloneNode(step);
    if (!isHostTwoPhase) {
      return cloned;
    }
    if (cloned.kind === "loop") {
      return {
        ...cloned,
        steps: cloned.steps.map((inner) => coerceHostTwoPhaseStep(inner) as WorkflowAtomicNode),
      };
    }
    if (cloned.kind === "agent" && cloned.stage === "implement") {
      return { ...cloned, mode: "dry_run_only" };
    }
    if (cloned.kind === "gate" && cloned.stage === "verify") {
      return { ...cloned, check: "staged_only" };
    }
    return cloned;
  };

  const coercedReplacement = filteredReplacement.map((s) => coerceHostTwoPhaseStep(s));
  const hasAcceptInReplacement = flattenWorkflowSteps({
    schema_version: 1,
    preset: "custom",
    steps: coercedReplacement,
  }).some((n) => n.stage === "accept");

  if (origAcceptNodes.length > 0 && !hasAcceptInReplacement) {
    const verifierAccepts = origAcceptNodes.filter((n) => n.kind === "agent");
    const otherAccepts = origAcceptNodes.filter((n) => n.kind !== "agent");
    let injectedVerifierInLoop = false;
    if (verifierAccepts.length > 0) {
      for (let i = coercedReplacement.length - 1; i >= 0; i--) {
        const step = coercedReplacement[i]!;
        if (step.kind === "loop") {
          const revIdx = step.steps.findIndex((n) => n.kind === "agent" && n.stage === "review");
          if (revIdx >= 0) {
            step.steps.splice(revIdx, 0, ...verifierAccepts);
            injectedVerifierInLoop = true;
            break;
          }
        }
      }
    }
    const trailingAccepts = injectedVerifierInLoop ? otherAccepts : origAcceptNodes;
    if (trailingAccepts.length > 0) {
      coercedReplacement.push(...trailingAccepts);
    }
  }

  const rawSteps: WorkflowStep[] = [...preservedPrefix, ...coercedReplacement, ...origDeliverNodes];

  const trimmedRationale = input.rationale.trim();
  const basePatched: WorkflowBlueprint = {
    schema_version: 1,
    preset: isHostTwoPhase ? "host_op" : "custom",
    steps: rawSteps,
    ...(trimmedRationale.length > 0 ? { pm_rationale: trimmedRationale } : {}),
  };

  let normalized = normalizeWorkflowBlueprintSafety(basePatched);
  if (isHostTwoPhase) {
    normalized = {
      ...normalized,
      steps: normalized.steps.map((s) => coerceHostTwoPhaseStep(s)),
    };
  }
  if (normalized.preset !== "host_op" && origAcceptNodes.length > 0) {
    normalized = ensureWorkflowAcceptStep(normalized);
  }

  const valid = input.roster
    ? validateBlueprintAgainstRoster(normalized, input.roster, {
        workspaceMode: input.workspaceMode,
      })
    : validateWorkflowBlueprint(normalized);
  if (!valid.ok) {
    return { ok: false, errors: valid.errors };
  }

  const flatPatched = flattenWorkflowSteps(normalized);
  if (isHostTwoPhase) {
    if (!hasCompleteHostTwoPhaseWorkflow(normalized)) {
      return {
        ok: false,
        errors: [
          "host_op workflow_patch must preserve dry_run_only, staged_only, deliver approval, apply_staged, and final_accept_gate",
        ],
      };
    }
  } else if (input.workspaceMode !== undefined && input.workspaceMode !== "host_scoped") {
    const hasHostTwoPhaseMarker = flatPatched.some(
      (n) =>
        (n.kind === "agent" && n.mode === "dry_run_only") ||
        (n.kind === "gate" && n.check === "staged_only") ||
        (n.kind === "command" && (n.apply_staged || n.final_accept_gate)),
    );
    if (hasHostTwoPhaseMarker) {
      return {
        ok: false,
        errors: ["Non-host_scoped workflow cannot enable host_op two-phase staging modes"],
      };
    }
  }

  const k = preservedPrefix.length;
  if (k >= flatPatched.length || flatPatched[k]!.stage === "deliver") {
    return {
      ok: false,
      errors: ["Advisor workflow_patch must include at least one non-deliver execution step"],
    };
  }

  return {
    ok: true,
    blueprint: normalized,
    preservedPrefixSteps: k,
    resumeStepIndex: k,
    resumeStage: flatPatched[k]!.stage,
  };
}

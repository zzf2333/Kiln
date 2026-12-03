import {
  extractWorkflowToggles,
  hasCompleteHostTwoPhaseWorkflow,
  type DraftCard,
  type SseEvent,
  type WorkflowAgentNode,
  type WorkflowBlueprint,
  type WorkflowStep,
  type WorkspaceMode,
} from "@kiln/protocol/web";
import type { IntakeFormState, IntakeMode, IntakeProgressItem } from "./store";

export function appendProgressLog(
  prevLogs: readonly IntakeProgressItem[],
  item: IntakeProgressItem,
): IntakeProgressItem[] {
  return [...prevLogs, item].slice(-8);
}

export function computeIntakeProgressPatch(params: {
  event: Extract<SseEvent, { type: "intake.progress" }>;
  intakeBusy: boolean;
  intakeDraftId: string | null;
  intakeProgressLogs: readonly IntakeProgressItem[];
  intakeForm: IntakeFormState;
  stripHostWorkflow: (workflow: WorkflowBlueprint, hasDeliverCmd: boolean) => WorkflowBlueprint;
}): { nextLogs?: IntakeProgressItem[]; nextForm?: IntakeFormState } | null {
  const { event, intakeBusy, intakeDraftId, intakeProgressLogs, intakeForm, stripHostWorkflow } =
    params;
  if (!intakeDraftId || intakeDraftId !== event.draftId) {
    return null;
  }
  const out: { nextLogs?: IntakeProgressItem[]; nextForm?: IntakeFormState } = {};
  if (intakeBusy) {
    out.nextLogs = appendProgressLog(intakeProgressLogs, {
      kind: event.kind,
      text: event.text,
      ...(event.toolName ? { toolName: event.toolName } : {}),
      at: event.at,
    });
  }
  if (
    event.kind === "draft_updated" &&
    (event.draft !== undefined || typeof event.brief_markdown === "string")
  ) {
    out.nextForm = applyServerDraftToIntakeForm({
      prevForm: intakeForm,
      draft: event.draft,
      briefMarkdown: event.brief_markdown,
      stripHostWorkflow,
    });
  }
  return out.nextLogs || out.nextForm ? out : null;
}

function collectAgentAssignmentsByStage(
  workflow: WorkflowBlueprint | undefined,
): Map<string, WorkflowAgentNode> {
  const map = new Map<string, WorkflowAgentNode>();
  if (!workflow) return map;
  const keyFor = (step: WorkflowAgentNode) =>
    `${step.stage}:${step.mode === "test_first_lock" ? "test_first_lock" : "normal"}`;
  for (const step of workflow.steps) {
    if (step.kind === "agent") {
      map.set(keyFor(step), step);
    } else if (step.kind === "loop") {
      for (const inner of step.steps) {
        if (inner.kind === "agent") {
          map.set(keyFor(inner), inner);
        }
      }
    }
  }
  return map;
}

function hasResearchStep(workflow: WorkflowBlueprint): boolean {
  return workflow.steps.some(
    (s) =>
      (s.kind === "agent" && s.stage === "research") ||
      (s.kind === "loop" &&
        s.steps.some((inner) => inner.kind === "agent" && inner.stage === "research")),
  );
}

export function preserveWorkflowAssignments(
  prev: WorkflowBlueprint | undefined,
  next: WorkflowBlueprint,
  options?: {
    preserveResearch?: boolean;
    dropRosterRoles?: ReadonlySet<string>;
  },
): WorkflowBlueprint {
  if (!prev) return next;
  const prevByStage = collectAgentAssignmentsByStage(prev);
  const dropSet = options?.dropRosterRoles;
  const mapAgentNode = (node: WorkflowAgentNode): WorkflowAgentNode => {
    const key = `${node.stage}:${node.mode === "test_first_lock" ? "test_first_lock" : "normal"}`;
    const old = prevByStage.get(key) ?? prevByStage.get(`${node.stage}:normal`);
    const mergedRole = node.roster_role ?? old?.roster_role;
    const effectiveRole = mergedRole && dropSet?.has(mergedRole) ? undefined : mergedRole;
    const effectiveRationale = node.rationale ?? old?.rationale;
    const effectivePlanMode =
      node.stage === "plan" ? (node.plan_mode ?? old?.plan_mode) : undefined;
    return {
      ...node,
      ...(effectiveRole !== undefined ? { roster_role: effectiveRole } : {}),
      ...(effectiveRationale !== undefined ? { rationale: effectiveRationale } : {}),
      ...(effectivePlanMode !== undefined ? { plan_mode: effectivePlanMode } : {}),
    };
  };

  let steps: WorkflowStep[] = next.steps.map((step) => {
    if (step.kind === "agent") {
      return mapAgentNode(step);
    }
    if (step.kind === "loop") {
      return {
        ...step,
        steps: step.steps.map((inner) => (inner.kind === "agent" ? mapAgentNode(inner) : inner)),
      };
    }
    return step;
  });

  if (options?.preserveResearch && !hasResearchStep(next)) {
    const prevResearch = prevByStage.get("research") ?? prevByStage.get("research:normal");
    if (prevResearch) {
      const researchNode = mapAgentNode(prevResearch);
      const implIdx = steps.findIndex(
        (s) => (s.kind === "agent" && s.stage === "implement") || s.kind === "loop",
      );
      const insertAt = implIdx >= 0 ? implIdx : steps.length;
      steps = [...steps.slice(0, insertAt), researchNode, ...steps.slice(insertAt)];
    }
  }

  const pmRationale = next.pm_rationale ?? prev.pm_rationale;
  return {
    ...next,
    steps,
    ...(pmRationale !== undefined ? { pm_rationale: pmRationale } : {}),
  };
}

export type ServerDraftPayload = DraftCard & {
  brief_markdown?: string;
  research_markdown?: string;
};

export function resolveIntakeDraftTarget(
  space: string,
  workspaceMode: WorkspaceMode | "" | undefined,
  workflow: WorkflowBlueprint | undefined,
): {
  mode: IntakeMode;
  space: string;
  workspace_mode: Exclude<WorkspaceMode, "external_only">;
} {
  const hasHostWorkflow = workflow
    ? workflow.preset === "host_op" || hasCompleteHostTwoPhaseWorkflow(workflow)
    : false;
  const isHostScoped = workspaceMode === "host_scoped" || hasHostWorkflow;
  const isLocal = space === "local" || isHostScoped || workspaceMode === "scratch_dir";
  return {
    mode: isLocal ? "local" : "project",
    space: isLocal ? "local" : space,
    workspace_mode: isHostScoped ? "host_scoped" : isLocal ? "scratch_dir" : "git_worktree",
  };
}

export function applyServerDraftToIntakeForm(params: {
  prevForm: IntakeFormState;
  draft?: ServerDraftPayload;
  briefMarkdown?: string;
  researchMarkdown?: string;
  stripHostWorkflow: (workflow: WorkflowBlueprint, hasDeliverCmd: boolean) => WorkflowBlueprint;
}): IntakeFormState {
  const { prevForm, draft, briefMarkdown, researchMarkdown, stripHostWorkflow } = params;
  const nextForm: IntakeFormState = { ...prevForm };

  if (draft) {
    const prevIsProject =
      nextForm.mode === "project" && Boolean(nextForm.space) && nextForm.space !== "local";
    if (prevIsProject) {
      nextForm.mode = "project";
      nextForm.space = draft.space && draft.space !== "local" ? draft.space : nextForm.space;
      nextForm.workspace_mode = "git_worktree";
    } else {
      const target = resolveIntakeDraftTarget(
        draft.space || nextForm.space,
        draft.workspace_mode ?? nextForm.workspace_mode,
        draft.workflow ?? nextForm.workflow,
      );
      nextForm.mode = target.mode;
      nextForm.space = target.space;
      nextForm.workspace_mode = target.workspace_mode;
    }
    if (draft.title) nextForm.title = draft.title;
    if (draft.priority) nextForm.priority = draft.priority;
    if (draft.track && draft.track !== "L3") nextForm.track = draft.track;
    if (draft.autonomy) nextForm.autonomy = draft.autonomy;
    if (draft.workflow) {
      const wfToggles = extractWorkflowToggles(draft.workflow);
      const hasDeliverCmd =
        (draft.contract.deliver?.mode === "run_cmd"
          ? draft.contract.deliver.cmd
          : nextForm.deliver_cmd
        ).trim().length > 0;
      nextForm.workflow =
        prevIsProject && (draft.workflow.preset === "host_op" || wfToggles.hostTwoPhase)
          ? stripHostWorkflow(draft.workflow, hasDeliverCmd)
          : draft.workflow;
    }
    if (draft.contract.goal) nextForm.goal = draft.contract.goal;
    if (draft.contract.end) nextForm.end = draft.contract.end;
    if (draft.contract.accept_cmd) {
      nextForm.accept_cmd = draft.contract.accept_cmd;
    }
    if (draft.contract.deliver?.mode === "run_cmd") {
      nextForm.deliver_cmd = draft.contract.deliver.cmd;
    }
    if (draft.contract.scope?.length) {
      nextForm.scope = draft.contract.scope.join("\n");
    }
    if (draft.contract.non_goals !== undefined) {
      nextForm.non_goals = draft.contract.non_goals;
    }
    if (draft.attachments !== undefined) {
      nextForm.attachments = draft.attachments;
    }
    if (draft.depends_on.length) {
      nextForm.depends_on = draft.depends_on.join(", ");
    }
    if (draft.open_questions !== undefined) {
      nextForm.open_questions = draft.open_questions;
    }
  }

  const nextBrief = briefMarkdown ?? draft?.brief_markdown;
  if (typeof nextBrief === "string") {
    nextForm.brief_markdown = nextBrief;
  }
  const nextResearch = researchMarkdown ?? draft?.research_markdown;
  if (typeof nextResearch === "string") {
    nextForm.research_markdown = nextResearch;
  }

  return nextForm;
}

export function generateNextTaskId(tasks: ReadonlyArray<{ id: string }>): string {
  let maxNum = 100;
  for (const t of tasks) {
    const m = t.id.match(/^t-(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  let candidate = `t-${maxNum + 1}`;
  const existing = new Set(tasks.map((t) => t.id));
  while (existing.has(candidate)) {
    maxNum += 1;
    candidate = `t-${maxNum}`;
  }
  return candidate;
}

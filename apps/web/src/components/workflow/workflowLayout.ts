import {
  ensureWorkflowAcceptStep,
  flattenWorkflowSteps,
  validateWorkflowBlueprint,
  type WorkflowAgentNode,
  type WorkflowAtomicNode,
  type WorkflowBlueprint,
  type WorkflowLoopNode,
  type WorkflowNodeBinding,
  type WorkflowTemplate,
  type WorkflowsConfig,
} from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../../api/types";
import {
  cloneBlueprint,
  defaultRoleForStage,
  normalizeBlueprintSafetyOnly,
  sanitizeBlueprintForSave,
  type SelectedTarget,
  type SlotSpec,
} from "../workflowMeta";

export interface ReviewCollisionInfo {
  effective: WorkflowNodeBinding | null;
  isFallback: boolean;
  fallbackIdx: number;
  clash: boolean;
  warning?: string;
}

export type CustomNodeLocation =
  | { scope: "top"; index: number }
  | { scope: "loop"; loopIndex: number; innerIndex: number };

export function findCustomNodeById(
  bp: WorkflowBlueprint,
  nodeId: string,
): { node: WorkflowAgentNode; loc: CustomNodeLocation } | null {
  for (let i = 0; i < bp.steps.length; i++) {
    const s = bp.steps[i]!;
    if (s.kind === "agent" && s.id && s.id === nodeId) {
      return { node: s, loc: { scope: "top", index: i } };
    }
    if (s.kind === "loop") {
      for (let j = 0; j < s.steps.length; j++) {
        const inner = s.steps[j]!;
        if (inner.kind === "agent" && inner.id && inner.id === nodeId) {
          return { node: inner, loc: { scope: "loop", loopIndex: i, innerIndex: j } };
        }
      }
    }
  }
  return null;
}

function countGateSteps(bp: WorkflowBlueprint): number {
  return flattenWorkflowSteps(bp).filter((s) => s.kind === "gate").length;
}

export function moveCustomNodeInBlueprint(
  bp: WorkflowBlueprint,
  loc: CustomNodeLocation,
  delta: -1 | 1,
): WorkflowBlueprint | null {
  const prevGateCount = countGateSteps(bp);
  if (loc.scope === "top") {
    const targetIdx = loc.index + delta;
    if (targetIdx < 0 || targetIdx >= bp.steps.length) return null;
    const moving = bp.steps[loc.index];
    const target = bp.steps[targetIdx];
    if (!moving || moving.kind !== "agent" || !moving.id) return null;
    if (
      !target ||
      target.kind === "loop" ||
      target.kind === "gate" ||
      target.stage === "deliver" ||
      target.stage === "accept" ||
      (target.kind === "agent" && target.mode === "test_first_lock")
    ) {
      return null;
    }
    const nextSteps = [...bp.steps];
    const [removed] = nextSteps.splice(loc.index, 1);
    nextSteps.splice(targetIdx, 0, removed!);
    const candidate = normalizeBlueprintSafetyOnly({ ...bp, steps: nextSteps });
    if (!validateWorkflowBlueprint(candidate).ok) return null;
    if (countGateSteps(candidate) !== prevGateCount) return null;
    const movedLoc = findCustomNodeById(candidate, moving.id)?.loc;
    if (!movedLoc || movedLoc.scope !== "top" || movedLoc.index === loc.index) return null;
    return candidate;
  }

  const loop = bp.steps[loc.loopIndex];
  if (!loop || loop.kind !== "loop") return null;
  const targetInnerIdx = loc.innerIndex + delta;
  if (targetInnerIdx < 0 || targetInnerIdx >= loop.steps.length) return null;
  const moving = loop.steps[loc.innerIndex];
  const target = loop.steps[targetInnerIdx];
  if (!moving || moving.kind !== "agent" || !moving.id) return null;
  if (
    !target ||
    target.kind === "gate" ||
    target.stage === "accept" ||
    (target.kind === "agent" && !target.id && target.stage === "implement")
  ) {
    return null;
  }
  const nextInner = [...loop.steps];
  const [removed] = nextInner.splice(loc.innerIndex, 1);
  nextInner.splice(targetInnerIdx, 0, removed!);
  const nextSteps = bp.steps.map((s, idx) =>
    idx === loc.loopIndex && s.kind === "loop" ? { ...s, steps: nextInner } : s,
  );
  const candidate = normalizeBlueprintSafetyOnly({ ...bp, steps: nextSteps });
  if (!validateWorkflowBlueprint(candidate).ok) return null;
  if (countGateSteps(candidate) !== prevGateCount) return null;
  const movedLoc = findCustomNodeById(candidate, moving.id)?.loc;
  if (
    !movedLoc ||
    movedLoc.scope !== "loop" ||
    movedLoc.loopIndex !== loc.loopIndex ||
    movedLoc.innerIndex === loc.innerIndex
  ) {
    return null;
  }
  return candidate;
}

export function canMoveCustomNode(
  bp: WorkflowBlueprint,
  loc: CustomNodeLocation,
  delta: -1 | 1,
): boolean {
  return moveCustomNodeInBlueprint(bp, loc, delta) !== null;
}

export function resolveReviewCollisionInfo(params: {
  draft: WorkflowsConfig;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  planBinding: WorkflowNodeBinding | undefined;
}): ReviewCollisionInfo {
  const { draft, statusByProvider, planBinding } = params;
  const impl = draft.stage_bindings.implement;
  const rev = draft.stage_bindings.review;
  if (!rev) return { effective: null, isFallback: false, fallbackIdx: -1, clash: false };

  const statusBlocked = (b: WorkflowNodeBinding): boolean => {
    const st = statusByProvider.get(b.provider)?.status;
    return st === "cooldown" || st === "unavailable" || st === "auth_required";
  };
  const sameImpl = (b: WorkflowNodeBinding): boolean =>
    Boolean(
      draft.heterogeneous_review && impl && b.provider === impl.provider && b.model === impl.model,
    );
  const samePlan = (b: WorkflowNodeBinding): boolean =>
    Boolean(
      draft.heterogeneous_review &&
      planBinding &&
      b.provider === planBinding.provider &&
      b.model === planBinding.model,
    );

  if (!statusBlocked(rev) && !sameImpl(rev) && !samePlan(rev)) {
    return { effective: rev, isFallback: false, fallbackIdx: -1, clash: false };
  }
  const fallbacks = draft.stage_fallbacks.review ?? [];
  for (let i = 0; i < fallbacks.length; i++) {
    const fb = fallbacks[i]!;
    if (!statusBlocked(fb) && !sameImpl(fb) && !samePlan(fb)) {
      return {
        effective: fb,
        isFallback: true,
        fallbackIdx: i,
        clash: false,
        warning:
          sameImpl(rev) || samePlan(rev)
            ? `主模型与上游撞车，派发时自动切到异构备选 #${i + 1} (${fb.provider} / ${fb.model})`
            : `主订阅不可用，自动切到备选 #${i + 1}`,
      };
    }
  }
  if (sameImpl(rev)) {
    for (let i = 0; i < fallbacks.length; i++) {
      const fb = fallbacks[i]!;
      if (!statusBlocked(fb) && !sameImpl(fb)) {
        return {
          effective: fb,
          isFallback: true,
          fallbackIdx: i,
          clash: false,
          warning: `仅单重异构：备选 #${i + 1} 已避开实施模型，但仍与方案模型相同`,
        };
      }
    }
    return {
      effective: rev,
      isFallback: false,
      fallbackIdx: -1,
      clash: true,
      warning: `独立审查与实施同模型 (${rev.provider} / ${rev.model})，请更换模型或添加不同家族备选`,
    };
  }
  return { effective: rev, isFallback: false, fallbackIdx: -1, clash: false };
}

export function preservedPresetForTemplate(tpl: WorkflowTemplate): WorkflowBlueprint["preset"] {
  return tpl.builtin && (tpl.id === "standard_dev" || tpl.id === "quick") ? tpl.id : "custom";
}

export function insertCustomNodeWithLocation(
  bp: WorkflowBlueprint,
  slot: SlotSpec,
  node: WorkflowAgentNode,
  preservedPreset: WorkflowBlueprint["preset"],
): { blueprint: WorkflowBlueprint; located: SelectedTarget | null } {
  const cloned = cloneBlueprint(bp);
  let rawBp: WorkflowBlueprint;
  if (slot.insertTarget.scope === "top") {
    const steps = [...cloned.steps];
    steps.splice(slot.insertTarget.index, 0, node);
    rawBp = { ...cloned, steps };
  } else {
    const { loopIndex: li, innerIndex: ii } = slot.insertTarget;
    rawBp = {
      ...cloned,
      steps: cloned.steps.map((s, idx) => {
        if (idx !== li || s.kind !== "loop") return s;
        const inner = [...s.steps];
        inner.splice(ii, 0, node);
        return { ...s, steps: inner };
      }),
    };
  }

  const sanitized = normalizeBlueprintSafetyOnly(rawBp);
  const finalBp =
    sanitized.preset === preservedPreset ? sanitized : { ...sanitized, preset: preservedPreset };
  const found = node.id ? findCustomNodeById(finalBp, node.id) : null;
  return {
    blueprint: finalBp,
    located: found ? { kind: "blueprint_node", nodeId: node.id! } : null,
  };
}

export function toggleOptionalStageInConfig(params: {
  prev: WorkflowsConfig;
  activeTemplateId: string;
  stage: "research" | "plan";
  fallbackDefaultBinding: WorkflowNodeBinding;
}): WorkflowsConfig {
  const { prev, activeTemplateId, stage, fallbackDefaultBinding } = params;
  let hasResearchAfter = false;
  const nextTemplates = prev.templates.map((tpl) => {
    if (tpl.id !== activeTemplateId) {
      if (
        flattenWorkflowSteps(tpl.blueprint).some(
          (n) => n.kind === "agent" && n.stage === "research",
        )
      ) {
        hasResearchAfter = true;
      }
      return tpl;
    }
    const steps = [...tpl.blueprint.steps];
    const existingIdx = steps.findIndex((s) => s.kind === "agent" && !s.id && s.stage === stage);
    if (existingIdx >= 0) {
      steps.splice(existingIdx, 1);
    } else {
      const newNode: WorkflowAgentNode = {
        kind: "agent",
        stage,
        role: defaultRoleForStage(stage),
        fresh_context: true,
      };
      if (stage === "research") steps.unshift(newNode);
      else {
        let lastResIdx = -1;
        for (let i = 0; i < steps.length; i++) {
          const st = steps[i]!;
          if (st.kind === "agent" && st.stage === "research") lastResIdx = i;
        }
        steps.splice(lastResIdx >= 0 ? lastResIdx + 1 : 0, 0, newNode);
      }
    }
    const preserved = preservedPresetForTemplate(tpl);
    const cleaned = normalizeBlueprintSafetyOnly({
      ...tpl.blueprint,
      preset: preserved,
      steps,
    });
    const finalBp = cleaned.preset === preserved ? cleaned : { ...cleaned, preset: preserved };
    if (flattenWorkflowSteps(finalBp).some((n) => n.kind === "agent" && n.stage === "research")) {
      hasResearchAfter = true;
    }
    return { ...tpl, blueprint: finalBp };
  });

  if (stage !== "research") return { ...prev, templates: nextTemplates };
  const nextStageBindings = { ...prev.stage_bindings };
  if (hasResearchAfter) {
    if (!nextStageBindings.research) {
      const fallback =
        prev.stage_bindings.advisor ??
        prev.stage_bindings.intake ??
        prev.stage_bindings.review ??
        prev.stage_bindings.implement ??
        fallbackDefaultBinding;
      nextStageBindings.research = { ...fallback };
    }
  } else {
    delete nextStageBindings.research;
  }
  return { ...prev, templates: nextTemplates, stage_bindings: nextStageBindings };
}

export function toggleReviewLoopInBlueprint(
  bp: WorkflowBlueprint,
  preservedPreset: WorkflowBlueprint["preset"],
): WorkflowBlueprint {
  const curLoopIdx = bp.steps.findIndex((s) => s.kind === "loop");
  if (curLoopIdx >= 0) {
    const loop = bp.steps[curLoopIdx] as WorkflowLoopNode;
    const kept = loop.steps.filter(
      (s) => s.kind !== "agent" || Boolean(s.id) || s.stage !== "review",
    );
    const nextSteps = [...bp.steps];
    nextSteps.splice(curLoopIdx, 1, ...kept);
    return { ...bp, preset: preservedPreset, steps: nextSteps };
  }
  const firstCoreIdx = bp.steps.findIndex(
    (s) =>
      s.kind === "gate" ||
      (s.kind === "agent" && s.stage === "implement" && s.mode !== "test_first_lock"),
  );
  let lastCoreIdx = firstCoreIdx;
  for (let i = Math.max(0, firstCoreIdx); i < bp.steps.length; i++) {
    const s = bp.steps[i]!;
    if (
      s.kind === "gate" ||
      (s.kind === "agent" &&
        (s.stage === "implement" || s.stage === "accept" || s.stage === "review"))
    ) {
      lastCoreIdx = i;
    } else break;
  }
  const innerCore: WorkflowAtomicNode[] =
    firstCoreIdx >= 0
      ? (bp.steps.slice(firstCoreIdx, lastCoreIdx + 1) as WorkflowAtomicNode[])
      : [
          { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
          { kind: "gate", stage: "verify", check: "full" },
        ];
  if (!innerCore.some((n) => n.kind === "agent" && !n.id && n.stage === "review")) {
    innerCore.push({ kind: "agent", stage: "review", role: "reviewer", fresh_context: true });
  }
  const newLoop: WorkflowLoopNode = {
    kind: "loop",
    max_rounds: 3,
    stuck_threshold: 2,
    steps: innerCore,
  };
  const nextSteps = [...bp.steps];
  if (firstCoreIdx >= 0) nextSteps.splice(firstCoreIdx, lastCoreIdx - firstCoreIdx + 1, newLoop);
  else {
    const acceptIdx = nextSteps.findIndex((s) => s.kind === "agent" && s.stage === "accept");
    nextSteps.splice(acceptIdx >= 0 ? acceptIdx : nextSteps.length, 0, newLoop);
  }
  return { ...bp, preset: preservedPreset, steps: nextSteps };
}

export function deriveWorkflowCanvasLayout(blueprint: WorkflowBlueprint) {
  const displayBlueprint = ensureWorkflowAcceptStep(blueprint);
  const bpSteps = displayBlueprint.steps;
  const loopIndex = bpSteps.findIndex((s) => s.kind === "loop");
  const loopNode: WorkflowLoopNode | null =
    loopIndex >= 0 && bpSteps[loopIndex]?.kind === "loop"
      ? (bpSteps[loopIndex] as WorkflowLoopNode)
      : null;
  const loopHasAccept = loopNode ? loopNode.steps.some((s) => s.stage === "accept") : false;

  const topPreItems: Array<{ step: WorkflowAtomicNode; index: number }> = [];
  const topCoreItems: Array<{ step: WorkflowAtomicNode; index: number }> = [];
  const topPostItems: Array<{ step: WorkflowAtomicNode; index: number }> = [];

  if (loopIndex >= 0) {
    for (let i = 0; i < bpSteps.length; i++) {
      const s = bpSteps[i]!;
      if (s.kind === "loop") continue;
      if (i < loopIndex) topPreItems.push({ step: s, index: i });
      else if (!((s.kind === "command" || s.kind === "approval") && s.stage === "deliver")) {
        topPostItems.push({ step: s, index: i });
      }
    }
  } else {
    let seenCore = false;
    let seenPost = false;
    for (let i = 0; i < bpSteps.length; i++) {
      const s = bpSteps[i]!;
      if (s.kind === "loop") continue;
      if ((s.kind === "command" || s.kind === "approval") && s.stage === "deliver") continue;
      const isTestFirst =
        s.kind === "agent" && s.stage === "implement" && s.mode === "test_first_lock";
      if (!isTestFirst && (s.stage === "accept" || seenPost)) {
        seenPost = true;
        topPostItems.push({ step: s, index: i });
      } else if (!isTestFirst && (s.kind === "gate" || s.stage === "implement" || seenCore)) {
        seenCore = true;
        topCoreItems.push({ step: s, index: i });
      } else {
        topPreItems.push({ step: s, index: i });
      }
    }
  }

  let seqCounter = 1;
  const intakeNum = seqCounter++;
  const preStepNums = topPreItems.map((item) => (item.step.kind === "agent" ? seqCounter++ : null));
  const loopStepNums = loopNode
    ? loopNode.steps.map((inner) => (inner.kind === "agent" ? seqCounter++ : null))
    : [];
  const coreStepNums = topCoreItems.map((item) =>
    item.step.kind === "agent" ? seqCounter++ : null,
  );
  const postStepNums = topPostItems.map((item) =>
    item.step.kind === "agent" ? seqCounter++ : null,
  );
  const deliverNum = seqCounter++;

  const deliverIdx = bpSteps.findIndex(
    (s) => (s.kind === "approval" || s.kind === "command") && s.stage === "deliver",
  );
  const deliverInsertIdx = deliverIdx >= 0 ? deliverIdx : bpSteps.length;

  return {
    displayBlueprint,
    bpSteps,
    loopIndex,
    loopNode,
    loopHasAccept,
    topPreItems,
    topCoreItems,
    topPostItems,
    intakeNum,
    preStepNums,
    loopStepNums,
    coreStepNums,
    postStepNums,
    deliverNum,
    deliverInsertIdx,
    hasResearch: topPreItems.some(
      (x) => x.step.kind === "agent" && !x.step.id && x.step.stage === "research",
    ),
    hasPlan: topPreItems.some(
      (x) => x.step.kind === "agent" && !x.step.id && x.step.stage === "plan",
    ),
    hasReviewLoop: Boolean(loopNode),
  };
}

export function normalizeWorkflowsForSave(cfg: WorkflowsConfig): WorkflowsConfig {
  return {
    ...cfg,
    templates: cfg.templates.map((tpl) => {
      const cleaned = sanitizeBlueprintForSave(tpl.blueprint);
      const preservedPreset = preservedPresetForTemplate(tpl);
      return {
        ...tpl,
        blueprint:
          cleaned.preset === preservedPreset ? cleaned : { ...cleaned, preset: preservedPreset },
      };
    }),
  };
}

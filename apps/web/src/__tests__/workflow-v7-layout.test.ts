import { describe, expect, it } from "vitest";
import { createDefaultWorkflowTemplates, validateWorkflowBlueprint } from "@kiln/protocol/web";
import type { WorkflowsConfig } from "../api/types";
import { applyQuickTierLineup } from "../components/WorkflowQuickTierBar";
import {
  canMoveCustomNode,
  deriveWorkflowCanvasLayout,
  findCustomNodeById,
  insertCustomNodeWithLocation,
  moveCustomNodeInBlueprint,
  toggleOptionalStageInConfig,
  toggleReviewLoopInBlueprint,
} from "../components/workflow/workflowLayout";
import { planSingleProviderWorkflowInit } from "../state/readiness";

function makeBaseWorkflows(): WorkflowsConfig {
  return {
    schema_version: 1,
    default_template_id: "standard_dev",
    heterogeneous_review: false,
    default_autonomy: "cruise",
    stage_bindings: {
      intake: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      implement: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      review: { provider: "claude", model: "claude-opus-4-6", effort: "high" },
      accept: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      advisor: { provider: "claude", model: "claude-opus-4-6", effort: "high" },
    },
    stage_fallbacks: {},
    allow_full_access_fallback: {},
    verifier_capabilities: ["cli"],
    deliver_mode: "kernel",
    templates: createDefaultWorkflowTemplates(),
  };
}

describe("Workflow V7 pure layout, move guards, quick tier & single-provider readiness", () => {
  it("enforces move boundaries, non-loop test_first_lock placement, single-provider advisor guard, and custom binding preservation", () => {
    const baseWf = makeBaseWorkflows();
    const stdTpl = baseWf.templates.find((t) => t.id === "standard_dev")!;
    const lockBp = {
      ...stdTpl.blueprint,
      steps: [
        {
          kind: "agent" as const,
          id: "custom_res",
          label: "侦察",
          stage: "research" as const,
          role: "advisor" as const,
          fresh_context: true,
        },
        {
          kind: "agent" as const,
          stage: "plan" as const,
          role: "advisor" as const,
          fresh_context: true,
        },
        {
          kind: "agent" as const,
          stage: "implement" as const,
          role: "worker" as const,
          fresh_context: true,
          mode: "test_first_lock" as const,
        },
        ...stdTpl.blueprint.steps.slice(0, -1),
        {
          kind: "agent" as const,
          id: "custom_post",
          label: "发布前检",
          stage: "review" as const,
          role: "reviewer" as const,
          fresh_context: true,
          on_fail: "continue" as const,
        },
        stdTpl.blueprint.steps[stdTpl.blueprint.steps.length - 1]!,
      ],
    };

    // Custom research cannot move past plan; custom post cannot cross loop or deliver
    expect(canMoveCustomNode(lockBp, { scope: "top", index: 0 }, 1)).toBe(false);
    expect(canMoveCustomNode(lockBp, { scope: "top", index: 4 }, -1)).toBe(false);
    expect(canMoveCustomNode(lockBp, { scope: "top", index: 4 }, 1)).toBe(false);
    expect(moveCustomNodeInBlueprint(lockBp, { scope: "top", index: 4 }, 1)).toBeNull();

    // Toggling review loop keeps custom review node & places test_first_lock in topPreItems
    const noLoopBp = toggleReviewLoopInBlueprint(lockBp, "standard_dev");
    const flatCustom = findCustomNodeById(noLoopBp, "custom_post");
    expect(flatCustom?.node.id).toBe("custom_post");
    const nonLoopLayout = deriveWorkflowCanvasLayout(noLoopBp);
    expect(
      nonLoopLayout.topPreItems.some(
        (x) => x.step.kind === "agent" && x.step.mode === "test_first_lock",
      ),
    ).toBe(true);
    expect(
      nonLoopLayout.topCoreItems.some(
        (x) => x.step.kind === "agent" && x.step.mode === "test_first_lock",
      ),
    ).toBe(false);

    // Quick-tier lineup clears builtin step bindings but keeps custom node bindings on builtin templates
    const withCustomBinding: WorkflowsConfig = {
      ...baseWf,
      templates: baseWf.templates.map((t) =>
        t.id === "standard_dev"
          ? {
              ...t,
              blueprint: {
                ...t.blueprint,
                steps: [
                  {
                    kind: "agent" as const,
                    id: "custom_kept",
                    label: "定向侦察",
                    stage: "research" as const,
                    role: "advisor" as const,
                    fresh_context: true,
                    binding: {
                      provider: "claude",
                      model: "claude-opus-4-6",
                      effort: "high" as const,
                    },
                  },
                  ...t.blueprint.steps,
                ],
              },
            }
          : t,
      ),
    };
    const quick = applyQuickTierLineup(withCustomBinding, {
      flagship: { provider: "codex", model: "gpt-5.4" },
      primary: { provider: "codex", model: "gpt-5.4" },
      fast: { provider: "codex", model: "gpt-5.4" },
    });
    const customAfterQuick = quick.templates
      .find((t) => t.id === "standard_dev")!
      .blueprint.steps.find((s) => s.kind === "agent" && s.id === "custom_kept");
    expect(
      customAfterQuick && customAfterQuick.kind === "agent" ? customAfterQuick.binding : null,
    ).toEqual({
      provider: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    });

    // Single-provider init respects disabled_stages.advisor & strips ineligible parallel_verify (when accept sits outside loop)
    const disabledAdv: WorkflowsConfig = {
      ...baseWf,
      disabled_stages: { advisor: true as const },
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4", effort: "medium" as const },
      },
      templates: baseWf.templates.map((t) =>
        t.id === "quick"
          ? {
              ...t,
              blueprint: {
                ...t.blueprint,
                steps: [
                  {
                    kind: "loop" as const,
                    max_rounds: 2,
                    stuck_threshold: 2,
                    parallel_verify: true,
                    steps: [
                      {
                        kind: "agent" as const,
                        stage: "implement" as const,
                        role: "worker" as const,
                        fresh_context: false,
                      },
                      { kind: "gate" as const, stage: "verify" as const, check: "full" as const },
                      {
                        kind: "agent" as const,
                        stage: "review" as const,
                        role: "reviewer" as const,
                        fresh_context: true,
                      },
                    ],
                  },
                  {
                    kind: "agent" as const,
                    stage: "accept" as const,
                    role: "verifier" as const,
                    fresh_context: true,
                  },
                ],
              },
            }
          : t,
      ),
    };
    const singlePlan = planSingleProviderWorkflowInit({
      providerId: "codex",
      workflows: disabledAdv,
      agents: [
        {
          id: "codex",
          label: "Codex CLI",
          capabilities: {
            interactiveChat: true,
            approvals: true,
            mcpInjection: true,
            usageCacheBreakdown: true,
            interrupt: true,
          },
          modes: [],
          models: [{ id: "gpt-5.4", thinkingOptions: ["low", "medium", "high"] }],
        },
      ],
    });
    expect(singlePlan.nextWorkflows.stage_bindings.advisor).toBeUndefined();
    const quickLoop = singlePlan.nextWorkflows.templates
      .find((t) => t.id === "quick")!
      .blueprint.steps.find((s) => s.kind === "loop");
    expect(
      quickLoop && quickLoop.kind === "loop" ? quickLoop.parallel_verify : undefined,
    ).toBeUndefined();
  });

  it("blocks custom moves across verify/accept inside loops, inserts plan after last research, and returns null for stale loop slots", () => {
    const baseWf = makeBaseWorkflows();
    const stdTpl = baseWf.templates.find((t) => t.id === "standard_dev")!;

    // 1. Custom review ("实现后自查") inside loop cannot cross verify (-1) or accept (+1),
    // while two adjacent custom review steps in the review zone can swap cleanly without duplicating verify gates
    const loopBp = {
      ...stdTpl.blueprint,
      steps: stdTpl.blueprint.steps.map((s) =>
        s.kind === "loop"
          ? {
              ...s,
              steps: [
                s.steps[0]!, // implement
                s.steps[1]!, // verify gate
                {
                  kind: "agent" as const,
                  id: "self_chk",
                  label: "实现后自查",
                  stage: "review" as const,
                  role: "reviewer" as const,
                  fresh_context: true,
                  on_fail: "continue" as const,
                },
                s.steps[2]!, // accept
                {
                  kind: "agent" as const,
                  id: "sec_rev_a",
                  label: "安全复核A",
                  stage: "review" as const,
                  role: "reviewer" as const,
                  fresh_context: true,
                  on_fail: "loop_back" as const,
                },
                {
                  kind: "agent" as const,
                  id: "sec_rev_b",
                  label: "规范复核B",
                  stage: "review" as const,
                  role: "reviewer" as const,
                  fresh_context: true,
                  on_fail: "continue" as const,
                },
                s.steps[3]!, // builtin review
              ],
            }
          : s,
      ),
    };
    const selfChk = findCustomNodeById(loopBp, "self_chk")!;
    expect(canMoveCustomNode(loopBp, selfChk.loc, -1)).toBe(false);
    expect(canMoveCustomNode(loopBp, selfChk.loc, 1)).toBe(false);
    expect(moveCustomNodeInBlueprint(loopBp, selfChk.loc, -1)).toBeNull();

    const secA = findCustomNodeById(loopBp, "sec_rev_a")!;
    expect(canMoveCustomNode(loopBp, secA.loc, -1)).toBe(false);
    expect(canMoveCustomNode(loopBp, secA.loc, 1)).toBe(true);
    const swappedBp = moveCustomNodeInBlueprint(loopBp, secA.loc, 1)!;
    const gateCountBefore = (
      loopBp.steps[0] as Extract<(typeof loopBp.steps)[number], { kind: "loop" }>
    ).steps.filter((n) => n.kind === "gate").length;
    const gateCountAfter = (
      swappedBp.steps[0] as Extract<(typeof swappedBp.steps)[number], { kind: "loop" }>
    ).steps.filter((n) => n.kind === "gate").length;
    expect(gateCountAfter).toBe(gateCountBefore);
    expect(findCustomNodeById(swappedBp, "sec_rev_a")?.loc).toEqual({
      scope: "loop",
      loopIndex: 0,
      innerIndex: 5,
    });

    // 2. Inserting plan when 2 research nodes exist puts plan AFTER the LAST research node
    const twoResConfig: WorkflowsConfig = {
      ...baseWf,
      templates: baseWf.templates.map((t) =>
        t.id === "standard_dev"
          ? {
              ...t,
              blueprint: {
                ...t.blueprint,
                steps: [
                  {
                    kind: "agent" as const,
                    stage: "research" as const,
                    role: "advisor" as const,
                    fresh_context: true,
                  },
                  {
                    kind: "agent" as const,
                    id: "extra_res",
                    label: "二次侦察",
                    stage: "research" as const,
                    role: "advisor" as const,
                    fresh_context: true,
                  },
                  ...t.blueprint.steps,
                ],
              },
            }
          : t,
      ),
    };
    const withPlan = toggleOptionalStageInConfig({
      prev: twoResConfig,
      activeTemplateId: "standard_dev",
      stage: "plan",
      fallbackDefaultBinding: { provider: "codex", model: "gpt-5.4", effort: "medium" },
    });
    const planBp = withPlan.templates.find((t) => t.id === "standard_dev")!.blueprint;
    expect(validateWorkflowBlueprint(planBp)).toEqual({ ok: true });
    expect(planBp.steps[2]?.kind === "agent" ? planBp.steps[2].stage : null).toBe("plan");

    // 3. Stale loop slot insertion returns located: null when loopIndex no longer points to a loop
    const flatBp = toggleReviewLoopInBlueprint(stdTpl.blueprint, "standard_dev");
    const staleResult = insertCustomNodeWithLocation(
      flatBp,
      {
        id: "stale_slot",
        title: "stale",
        zone: "in_review",
        insertTarget: { scope: "loop", loopIndex: 99, innerIndex: 1 },
      },
      {
        kind: "agent",
        id: "orphan_node",
        label: "孤立步骤",
        stage: "review",
        role: "reviewer",
        fresh_context: true,
      },
      "standard_dev",
    );
    expect(staleResult.located).toBeNull();
  });
});

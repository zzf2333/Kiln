import { describe, expect, it } from "vitest";
import {
  WorkflowBlueprintSchema,
  applyAdvisorWorkflowPatch,
  buildCustomWorkflow,
  buildWorkflowPreset,
  createDefaultWorkflowTemplates,
  ensureWorkflowAcceptStep,
  ensureWorkflowIncludesReview,
  findLoopRestartStepIndex,
  flattenWorkflowSteps,
  getWorkflowStages,
  nextWorkflowStepAfter,
  validateWorkflowBlueprint,
} from "../index.js";

describe("Track 4: automated accept(verifier) runs before review inside loop", () => {
  it("places accept(verifier) before review inside loop for full_delivery and default standard_dev template", () => {
    const full = WorkflowBlueprintSchema.parse(buildWorkflowPreset("full_delivery"));
    const loopNode = full.steps.find((s) => s.kind === "loop");
    expect(loopNode?.kind).toBe("loop");
    if (loopNode?.kind === "loop") {
      expect(loopNode.steps.map((s) => s.stage)).toEqual([
        "implement",
        "verify",
        "accept",
        "review",
      ]);
    }
    expect(
      getWorkflowStages({
        track: "L2",
        workspace_mode: "git_worktree",
        contract: {},
        workflow: full,
      }),
    ).toEqual(["plan", "implement", "verify", "accept", "review", "deliver"]);

    const templates = createDefaultWorkflowTemplates();
    const stdTpl = templates.find((t) => t.id === "standard_dev")!;
    const stdLoop = stdTpl.blueprint.steps.find((s) => s.kind === "loop");
    expect(stdLoop?.kind).toBe("loop");
    if (stdLoop?.kind === "loop") {
      expect(stdLoop.steps.map((s) => s.stage)).toEqual([
        "implement",
        "verify",
        "accept",
        "review",
      ]);
    }
  });

  it("keeps human approval accept outside the automated review loop", () => {
    const bp = WorkflowBlueprintSchema.parse(
      buildCustomWorkflow({
        preset: "custom",
        includePlan: false,
        includeReview: true,
        includeAccept: true,
        acceptMode: "approval",
        deliverApproval: false,
        hostTwoPhase: false,
        hasDeliverCmd: false,
      }),
    );
    const loopNode = bp.steps.find((s) => s.kind === "loop");
    expect(loopNode?.kind).toBe("loop");
    if (loopNode?.kind === "loop") {
      expect(loopNode.steps.map((s) => s.stage)).toEqual(["implement", "verify", "review"]);
    }
    expect(flattenWorkflowSteps(bp).map((n) => `${n.stage}:${n.kind}`)).toEqual([
      "implement:agent",
      "verify:gate",
      "review:agent",
      "accept:approval",
      "deliver:command",
    ]);
  });

  it("ensureWorkflowAcceptStep injects accept(verifier) before review inside loop", () => {
    const stdNoAccept = buildWorkflowPreset("standard_dev");
    const ensured = ensureWorkflowAcceptStep(stdNoAccept);
    expect(flattenWorkflowSteps(ensured).map((n) => n.stage)).toEqual([
      "implement",
      "verify",
      "accept",
      "review",
      "deliver",
    ]);
    const loopNode = ensured.steps.find((s) => s.kind === "loop");
    expect(loopNode?.kind).toBe("loop");
    if (loopNode?.kind === "loop") {
      expect(loopNode.steps.map((n) => n.stage)).toEqual([
        "implement",
        "verify",
        "accept",
        "review",
      ]);
    }
  });

  it("ensureWorkflowIncludesReview appends review after verifier accept on L1 -> L2 escalation", () => {
    const l1WithAccept = buildWorkflowPreset("quick", { humanAccept: true });
    // legacy resolveTaskWorkflow uses acceptMode: "verifier" when humanAccept is true
    const quickVerifier = buildCustomWorkflow({
      preset: "quick",
      includePlan: false,
      includeReview: false,
      includeAccept: true,
      acceptMode: "verifier",
      deliverApproval: false,
      hostTwoPhase: false,
      hasDeliverCmd: false,
    });
    expect(flattenWorkflowSteps(l1WithAccept).some((n) => n.stage === "accept")).toBe(true);
    const escalated = ensureWorkflowIncludesReview(quickVerifier);
    expect(flattenWorkflowSteps(escalated).map((n) => n.stage)).toEqual([
      "implement",
      "verify",
      "accept",
      "review",
      "deliver",
    ]);
  });

  it("advances accept -> review -> deliver and loops both accept/review failures back to implement", () => {
    const card = {
      track: "L2" as const,
      workspace_mode: "git_worktree" as const,
      contract: {},
      workflow: buildWorkflowPreset("full_delivery"),
    };
    expect(nextWorkflowStepAfter(card, 2, "verify")?.stage).toBe("accept");
    expect(nextWorkflowStepAfter(card, 3, "accept")?.stage).toBe("review");
    expect(nextWorkflowStepAfter(card, 4, "review")?.stage).toBe("deliver");
    expect(findLoopRestartStepIndex(card, "implement", "L2", 3)).toBe(1);
    expect(findLoopRestartStepIndex(card, "implement", "L2", 4)).toBe(1);
  });

  it("remains backward-compatible with legacy review -> accept blueprints in validation", () => {
    const legacy = validateWorkflowBlueprint({
      schema_version: 1,
      preset: "full_delivery",
      steps: [
        {
          kind: "loop",
          max_rounds: 3,
          stuck_threshold: 2,
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
          ],
        },
        { kind: "agent", stage: "accept", role: "verifier", fresh_context: true },
        {
          kind: "command",
          stage: "deliver",
          apply_staged: false,
          run_deliver_cmd: false,
          verify_sha256: false,
          final_accept_gate: false,
        },
      ],
    });
    expect(legacy.ok).toBe(true);
  });

  it("applyAdvisorWorkflowPatch from review preserves accept in spliced tail without duplicating on re-patch", () => {
    const full = buildWorkflowPreset("full_delivery");
    const first = applyAdvisorWorkflowPatch({
      currentBlueprint: full,
      sourceStepIndex: 4,
      sourceStage: "review",
      rationale: "Re-plan after review",
      replaceRemainingSteps: [
        { kind: "agent", stage: "plan", role: "advisor", fresh_context: true },
        { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
        { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
      ],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.errors.join("; "));
    const firstFlat = flattenWorkflowSteps(first.blueprint);
    const firstTail = firstFlat.slice(first.resumeStepIndex).map((n) => n.stage);
    expect(firstTail).toEqual([
      "plan",
      "implement",
      "verify",
      "review",
      "accept",
      "deliver",
      "deliver",
    ]);

    // Second patch from the spliced tail's review must keep exactly 1 accept in the new tail
    const secondReviewIdx = firstFlat.map((n) => n.stage).lastIndexOf("review");
    const second = applyAdvisorWorkflowPatch({
      currentBlueprint: first.blueprint,
      sourceStepIndex: secondReviewIdx,
      sourceStage: "review",
      rationale: "Re-plan a second time",
      replaceRemainingSteps: [
        { kind: "agent", stage: "plan", role: "advisor", fresh_context: true },
        { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
        { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
      ],
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.errors.join("; "));
    const secondTail = flattenWorkflowSteps(second.blueprint)
      .slice(second.resumeStepIndex)
      .map((n) => n.stage);
    expect(secondTail.filter((s) => s === "accept")).toHaveLength(1);
    expect(secondTail).toEqual([
      "plan",
      "implement",
      "verify",
      "review",
      "accept",
      "deliver",
      "deliver",
    ]);
  });

  it("applyAdvisorWorkflowPatch from review injects verifier accept before review inside replacement loop", () => {
    const full = buildWorkflowPreset("full_delivery");
    const res = applyAdvisorWorkflowPatch({
      currentBlueprint: full,
      sourceStepIndex: 4,
      sourceStage: "review",
      rationale: "Replace tail with fresh review loop",
      replaceRemainingSteps: [
        {
          kind: "loop",
          max_rounds: 2,
          stuck_threshold: 2,
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
          ],
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.errors.join("; "));
    const tailLoop = res.blueprint.steps.find((s, i) => i >= 4 && s.kind === "loop");
    expect(tailLoop?.kind).toBe("loop");
    if (tailLoop?.kind === "loop") {
      expect(tailLoop.steps.map((n) => n.stage)).toEqual([
        "implement",
        "verify",
        "accept",
        "review",
      ]);
    }
    const flatTail = flattenWorkflowSteps(res.blueprint)
      .slice(res.resumeStepIndex)
      .map((n) => n.stage);
    expect(flatTail).toEqual(["implement", "verify", "accept", "review", "deliver", "deliver"]);
  });
});

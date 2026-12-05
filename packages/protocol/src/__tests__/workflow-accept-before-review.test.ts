import { describe, expect, it } from "vitest";
import {
  WorkflowBlueprintSchema,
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
});

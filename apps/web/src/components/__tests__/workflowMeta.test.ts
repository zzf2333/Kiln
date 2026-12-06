import { describe, expect, it } from "vitest";
import { createDefaultWorkflowTemplates, type WorkflowsConfig } from "@kiln/protocol/web";
import { cloneWorkflowsConfig, withStageBindingUpdated } from "../workflowMeta";

describe("workflowMeta disabled_stages persistence (P2 #3)", () => {
  it("preserves disabled_stages.advisor across cloneWorkflowsConfig and unrelated updates", () => {
    const base: WorkflowsConfig = {
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: true,
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      },
      disabled_stages: { advisor: true },
      stage_fallbacks: {},
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli"],
      deliver_mode: "kernel",
      templates: createDefaultWorkflowTemplates(),
    };

    const cloned = cloneWorkflowsConfig(base);
    expect(cloned.disabled_stages).toEqual({ advisor: true });

    const afterImplEdit = withStageBindingUpdated(cloned, "implement", {
      provider: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
    });
    expect(afterImplEdit.disabled_stages).toEqual({ advisor: true });

    const afterAdvisorSet = withStageBindingUpdated(afterImplEdit, "advisor", {
      provider: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    });
    expect(afterAdvisorSet.disabled_stages).toBeUndefined();
    expect(afterAdvisorSet.stage_bindings.advisor?.model).toBe("claude-opus-4-6");
    expect(cloneWorkflowsConfig(afterAdvisorSet).disabled_stages).toBeUndefined();
  });
});

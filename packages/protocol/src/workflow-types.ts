import type { AutonomyMode, SliceReviewPolicy, VerifierCapability } from "./constants.js";
import type { WorkflowBlueprint, WorkflowNodeBinding } from "./workflow-core.js";

export const WORKFLOW_BINDING_KEYS = [
  "intake",
  "research",
  "plan",
  "implement",
  "review",
  "accept",
  "advisor",
  "resolver",
  "triage",
  "retro",
] as const;
export type WorkflowBindingKey = (typeof WORKFLOW_BINDING_KEYS)[number];

export interface WorkflowTemplate {
  id: string;
  name: string;
  description?: string;
  builtin?: boolean;
  blueprint: WorkflowBlueprint;
}

type WorkflowStageMap<T> = Partial<Record<WorkflowBindingKey, T>>;

export interface WorkflowsConfig {
  schema_version: 1;
  default_template_id: string;
  heterogeneous_review: boolean;
  stage_bindings: WorkflowStageMap<WorkflowNodeBinding>;
  stage_fallbacks: WorkflowStageMap<WorkflowNodeBinding[]>;
  allow_full_access_fallback: WorkflowStageMap<boolean>;
  disabled_stages?: WorkflowStageMap<boolean>;
  verifier_capabilities: VerifierCapability[];
  deliver_mode: "kernel" | "on_conflict" | "agent";
  deliver_binding?: WorkflowNodeBinding;
  default_autonomy?: AutonomyMode;
  slice_review_policy?: SliceReviewPolicy;
  templates: WorkflowTemplate[];
}

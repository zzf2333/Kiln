import { buildCustomWorkflow, type WorkflowTemplate } from "./workflow-core.js";

export function createDefaultWorkflowTemplates(): WorkflowTemplate[] {
  return [
    {
      id: "standard_dev",
      name: "标准开发（含 3↔4 循环与真实验收）",
      description: "调研/方案（可选）→ [实施 ↔ 门禁 ↔ 独立审查] → 真实验收（必选）→ 合并交付",
      builtin: true,
      blueprint: buildCustomWorkflow({
        preset: "standard_dev",
        includeResearch: false,
        includePlan: false,
        includeReview: true,
        includeAccept: true,
        acceptMode: "verifier",
        deliverApproval: false,
        hostTwoPhase: false,
        hasDeliverCmd: false,
        maxRounds: 3,
        stuckThreshold: 2,
      }),
    },
    {
      id: "quick",
      name: "极速修复（含真实验收）",
      description: "实施写码 → 确定性门禁 → 真实验收（必选）→ 合并交付",
      builtin: true,
      blueprint: buildCustomWorkflow({
        preset: "quick",
        includeResearch: false,
        includePlan: false,
        includeReview: false,
        includeAccept: true,
        acceptMode: "verifier",
        deliverApproval: false,
        hostTwoPhase: false,
        hasDeliverCmd: false,
      }),
    },
  ];
}

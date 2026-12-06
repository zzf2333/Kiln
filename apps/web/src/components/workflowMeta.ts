import {
  createDefaultWorkflowTemplates,
  ensureWorkflowAcceptStep,
  normalizeWorkflowBlueprintSafety,
  type StageId,
  type VerifierCapability,
  type WorkflowAgentRole,
  type WorkflowAgentStage,
  type WorkflowAtomicNode,
  type WorkflowBindingKey,
  type WorkflowBlueprint,
  type WorkflowNodeBinding,
  type WorkflowNodeOnFail,
  type WorkflowStep,
  type WorkflowsConfig,
} from "@kiln/protocol/web";
import type { AgentDescriptorInfo, AgentModeInfo } from "../api/types";

export type SlotZone = "pre_implement" | "in_implement" | "in_review" | "post_loop";

export type InsertTarget =
  | { scope: "top"; index: number }
  | { scope: "loop"; loopIndex: number; innerIndex: number };

export interface SlotSpec {
  id: string;
  title: string;
  zone: SlotZone;
  insertTarget: InsertTarget;
}

export type SelectedTarget =
  | { kind: "stage"; key: WorkflowBindingKey }
  | { kind: "blueprint_node"; scope: "top"; index: number }
  | { kind: "blueprint_node"; scope: "loop"; loopIndex: number; innerIndex: number }
  | { kind: "deliver" }
  | { kind: "slot"; slot: SlotSpec };

export interface StageUiMeta {
  title: string;
  subtitle: string;
  permLabel: string;
  permTone: "ro" | "rw" | "accept" | "kernel";
  interactive?: boolean;
  badge?: string;
}

export const STAGE_META: Record<WorkflowBindingKey, StageUiMeta> = {
  intake: {
    title: "立项与讨论",
    subtitle: "对齐目标、验收命令与范围契约",
    permLabel: "只读·草稿",
    permTone: "ro",
    interactive: true,
    badge: "起点",
  },
  research: {
    title: "前置调研",
    subtitle: "只读摸底代码与约束，产出侦察结论",
    permLabel: "只读",
    permTone: "ro",
    badge: "可选",
  },
  plan: {
    title: "方案设计",
    subtitle: "形成技术方案与验证计划",
    permLabel: "只读",
    permTone: "ro",
    badge: "可选",
  },
  implement: {
    title: "实施写码",
    subtitle: "在隔离工作树修改代码并提交构建检查",
    permLabel: "工作区可写",
    permTone: "rw",
    badge: "核心",
  },
  review: {
    title: "独立审查",
    subtitle: "新上下文只读审查，不通过则退回实施",
    permLabel: "只读",
    permTone: "ro",
    badge: "审查",
  },
  accept: {
    title: "真实验收",
    subtitle: "从真实入口与产物端到端验证目标，失败自动回炉实施",
    permLabel: "只读+验收入口",
    permTone: "accept",
    badge: "必选验收",
  },
  advisor: {
    title: "技术顾问",
    subtitle: "遇到技术分歧或环路阻塞时只读裁决",
    permLabel: "只读·顾问",
    permTone: "ro",
    badge: "独立接入",
  },
  triage: {
    title: "异常研判",
    subtitle: "分析门禁失败或限流后的恢复路径",
    permLabel: "只读",
    permTone: "ro",
  },
  resolver: {
    title: "讨论对话",
    subtitle: "载入整卡上下文协助用户敲定待决问题",
    permLabel: "只读",
    permTone: "ro",
    interactive: true,
  },
  retro: {
    title: "任务复盘",
    subtitle: "提炼可复用经验并建议工作流调优",
    permLabel: "只读",
    permTone: "ro",
  },
};

export const INHERITED_KEYS = new Set<WorkflowBindingKey>([
  "research",
  "plan",
  "triage",
  "resolver",
  "retro",
]);

export const VERIFIER_CAPABILITY_LABELS: Record<VerifierCapability, string> = {
  cli: "CLI / 产物检查",
  browser: "真实浏览器操作",
  desktop_gui: "桌面 GUI 操控",
};

export const LOOP_ROUNDS_OPTIONS = [1, 2, 3, 5] as const;

export interface SlotPresetOption {
  label: string;
  stage: "research" | "plan" | "implement" | "review";
  perm: "read_only" | "workspace_write";
  onFail?: WorkflowNodeOnFail;
  instructions: string;
}

export function getSlotPresets(zone: SlotZone): SlotPresetOption[] {
  if (zone === "pre_implement") {
    return [
      {
        label: "架构与影响面侦察",
        stage: "research",
        perm: "read_only",
        instructions: "只读梳理受影响模块、调用链与潜在风险边界，不改代码。",
      },
      {
        label: "接口/数据方案梳理",
        stage: "plan",
        perm: "read_only",
        instructions: "输出简洁可执行的技术方案、边界清单与验证点。",
      },
    ];
  }
  if (zone === "in_implement") {
    return [
      {
        label: "前端/样式精修",
        stage: "implement",
        perm: "workspace_write",
        instructions: "在同工作树内补充交互细节、双主题兼容与响应式检查。",
      },
      {
        label: "实现后自查",
        stage: "research",
        perm: "read_only",
        instructions: "只读核对改动与契约一致性，补充运行自检清单。",
      },
    ];
  }
  if (zone === "in_review") {
    return [
      {
        label: "安全与红线审计",
        stage: "review",
        perm: "read_only",
        onFail: "loop_back",
        instructions: "只读检查权限边界、路径校验与高风险回归项；不通过则退回实施修复。",
      },
      {
        label: "专项复核（仅提醒）",
        stage: "review",
        perm: "read_only",
        onFail: "continue",
        instructions: "记录性能、可读性或文档建议，不阻断后续推进。",
      },
    ];
  }
  return [
    {
      label: "文档与说明同步",
      stage: "implement",
      perm: "workspace_write",
      instructions: "同步更新相关文档与使用说明，完成后自动经过确定性 verify 门禁。",
    },
    {
      label: "发布前只读终检",
      stage: "review",
      perm: "read_only",
      onFail: "continue",
      instructions: "只读检查交付物清单、版本号卫生与变更摘要。",
    },
  ];
}

export function cloneAtomicNode(node: WorkflowAtomicNode): WorkflowAtomicNode {
  if (node.kind === "agent" && node.binding) {
    return { ...node, binding: { ...node.binding } };
  }
  if (node.kind === "approval") {
    return { ...node, show: [...node.show] };
  }
  return { ...node };
}

export function cloneBlueprint(bp: WorkflowBlueprint): WorkflowBlueprint {
  return {
    schema_version: 1,
    preset: bp.preset,
    steps: bp.steps.map((step): WorkflowStep => {
      if (step.kind === "loop") {
        return {
          ...step,
          steps: step.steps.map(cloneAtomicNode),
        };
      }
      return cloneAtomicNode(step);
    }),
    ...(bp.pm_rationale !== undefined ? { pm_rationale: bp.pm_rationale } : {}),
  };
}

export function withStageBindingUpdated(
  prev: WorkflowsConfig,
  key: WorkflowBindingKey,
  nextBinding: WorkflowNodeBinding,
): WorkflowsConfig {
  const { disabled_stages: prevDisabled, ...rest } = prev;
  const nextDisabled = { ...(prevDisabled ?? {}) };
  if (key === "advisor") {
    delete nextDisabled.advisor;
  }
  return {
    ...rest,
    stage_bindings: {
      ...prev.stage_bindings,
      [key]: nextBinding,
    },
    ...(Object.keys(nextDisabled).length > 0 ? { disabled_stages: nextDisabled } : {}),
  };
}

export function cloneWorkflowsConfig(src: WorkflowsConfig): WorkflowsConfig {
  const stage_bindings: WorkflowsConfig["stage_bindings"] = {};
  for (const [k, v] of Object.entries(src.stage_bindings ?? {})) {
    if (v) stage_bindings[k as WorkflowBindingKey] = { ...v };
  }
  const stage_fallbacks: WorkflowsConfig["stage_fallbacks"] = {};
  for (const [k, list] of Object.entries(src.stage_fallbacks ?? {})) {
    if (list) stage_fallbacks[k as WorkflowBindingKey] = list.map((fb) => ({ ...fb }));
  }
  const nextDisabled = { ...(src.disabled_stages ?? {}) };
  if (stage_bindings.advisor) {
    delete nextDisabled.advisor;
  }
  const templates =
    src.templates && src.templates.length > 0
      ? src.templates.map((t) => ({
          ...t,
          blueprint: normalizeWorkflowBlueprintSafety(
            ensureWorkflowAcceptStep(cloneBlueprint(t.blueprint)),
          ),
        }))
      : createDefaultWorkflowTemplates();
  return {
    schema_version: 1,
    default_template_id: src.default_template_id || templates[0]!.id,
    heterogeneous_review: Boolean(src.heterogeneous_review),
    ...(src.default_autonomy ? { default_autonomy: src.default_autonomy } : {}),
    stage_bindings,
    ...(Object.keys(nextDisabled).length > 0 ? { disabled_stages: nextDisabled } : {}),
    stage_fallbacks,
    allow_full_access_fallback: { ...(src.allow_full_access_fallback ?? {}) },
    verifier_capabilities:
      src.verifier_capabilities && src.verifier_capabilities.length > 0
        ? [...src.verifier_capabilities]
        : ["cli"],
    deliver_mode: src.deliver_mode ?? "kernel",
    ...(src.deliver_binding ? { deliver_binding: { ...src.deliver_binding } } : {}),
    templates,
  };
}

export function isFullAccessOnlyAgent(agent: AgentDescriptorInfo | undefined): boolean {
  if (!agent?.modes || agent.modes.length === 0) return false;
  return agent.modes.every(
    (m: AgentModeInfo) => m.isFullAccess === true || /full[-_\s]?access|bypass/i.test(m.id),
  );
}

export function defaultRoleForStage(stage: WorkflowAgentStage): WorkflowAgentRole {
  if (stage === "implement") return "worker";
  if (stage === "review") return "reviewer";
  if (stage === "accept") return "verifier";
  return "advisor";
}

export function mapStageToBindingKey(stage: StageId): WorkflowBindingKey {
  if (stage === "advise") return "advisor";
  if (
    stage === "intake" ||
    stage === "research" ||
    stage === "plan" ||
    stage === "implement" ||
    stage === "review" ||
    stage === "accept" ||
    stage === "triage"
  ) {
    return stage;
  }
  return "implement";
}

export function modelsForProvider(
  providerId: string,
  agents: readonly AgentDescriptorInfo[],
  customModelsByProvider: Map<string, string[]>,
  extraModels: readonly string[] = [],
): string[] {
  const set = new Set<string>();
  const agent = agents.find((a) => a.id === providerId || a.backendId === providerId);
  if (agent?.models) {
    for (const m of agent.models) {
      const id = typeof m === "string" ? m : m.id;
      if (id.trim()) set.add(id.trim());
    }
  }
  for (const m of customModelsByProvider.get(providerId) ?? []) {
    if (m.trim()) set.add(m.trim());
  }
  for (const m of extraModels) {
    if (m.trim()) set.add(m.trim());
  }
  return Array.from(set);
}

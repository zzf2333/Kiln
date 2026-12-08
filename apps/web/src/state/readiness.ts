import {
  ensureWorkflowAcceptStep,
  flattenWorkflowSteps,
  normalizeWorkflowBlueprintSafety,
  type PendingDecision,
  type ProviderRuntimeStatus,
  type ProvidersConfig,
  type RosterConfig,
  type StageId,
  type WorkflowAgentNode,
  type WorkflowBindingKey,
  type WorkflowBlueprint,
  type WorkflowNodeBinding,
  type WorkflowsConfig,
} from "@kiln/protocol/web";
import type { AgentDescriptorInfo, BootstrapTask } from "../api/types";

export interface ProviderReadinessSummary {
  hasTelemetry: boolean;
  totalCount: number;
  readyCount: number;
  cooldownCount: number;
  authRequiredProviders: ProviderRuntimeStatus[];
  readyProviders: ProviderRuntimeStatus[];
}

export interface ReadinessActionTarget {
  view: "settings_providers" | "lineup";
  label: string;
  providerId?: string;
}

export type IntakeReadinessDiagnosis =
  | { status: "loading" }
  | { status: "ready" }
  | {
      status: "blocked";
      reason: "no_cli" | "auth_required" | "provider_unavailable" | "role_unconfigured";
      title: string;
      description: string;
      primaryAction: ReadinessActionTarget;
      secondaryAction?: ReadinessActionTarget;
    };

export type WorkflowExecutionReadinessDiagnosis =
  | { status: "loading" }
  | { status: "ready" }
  | {
      status: "blocked";
      reason:
        | "no_cli"
        | "auth_required"
        | "provider_unavailable"
        | "role_unconfigured"
        | "heterogeneous_conflict";
      stage: StageId;
      stageLabel: string;
      message: string;
      primaryAction: ReadinessActionTarget;
      secondaryAction?: ReadinessActionTarget;
    };

export type DispatchErrorCardDiagnosis =
  | { kind: "normal" }
  | {
      kind: "needs_config";
      badgeLabel: string;
      headline: string;
      nextStepHint: string;
      primaryAction: ReadinessActionTarget;
      secondaryAction?: ReadinessActionTarget;
    }
  | {
      kind: "ready_to_resume";
      badgeLabel: string;
      nextStepHint: string;
      resumeOptionId: string;
    };

export interface ReadinessStateSlice {
  bootstrapLoaded: boolean;
  authMode: "local" | "remote";
  providerStatuses: readonly ProviderRuntimeStatus[];
  providersConfig?: ProvidersConfig | null;
  agents: readonly AgentDescriptorInfo[];
  roster: RosterConfig;
  workflows: WorkflowsConfig;
}

const DEFAULT_ROSTER_KEY_BY_STAGE: Readonly<Record<StageId, string>> = {
  intake: "pm",
  research: "researcher",
  plan: "architect",
  advise: "advisor",
  implement: "main_dev",
  verify: "tester",
  review: "reviewer",
  accept: "verifier",
  triage: "triage",
  deliver: "deliverer",
};

const WORKFLOW_BINDING_KEY_BY_STAGE: Partial<Record<StageId, WorkflowBindingKey>> = {
  intake: "intake",
  research: "research",
  plan: "plan",
  implement: "implement",
  review: "review",
  accept: "accept",
  advise: "advisor",
  triage: "triage",
};

const STAGE_LABEL_MAP: Readonly<Record<StageId, string>> = {
  intake: "立项",
  research: "调研",
  plan: "方案",
  implement: "实施",
  verify: "验真",
  review: "审查",
  accept: "验收",
  triage: "分诊",
  advise: "顾问",
  deliver: "交付",
};

export function summarizeProviderReadiness(
  providerStatuses: readonly ProviderRuntimeStatus[],
): ProviderReadinessSummary {
  const readyProviders = providerStatuses.filter((p) => p.status === "ready");
  const authRequiredProviders = providerStatuses.filter((p) => p.status === "auth_required");
  const cooldownCount = providerStatuses.filter((p) => p.status === "cooldown").length;
  return {
    hasTelemetry: providerStatuses.length > 0,
    totalCount: providerStatuses.length,
    readyCount: readyProviders.length,
    cooldownCount,
    authRequiredProviders,
    readyProviders,
  };
}

function collectKnownModelsForProvider(
  providerId: string,
  agents: readonly AgentDescriptorInfo[],
  customModels: readonly string[] = [],
): string[] {
  const agent = agents.find((a) => a.id === providerId || a.backendId === providerId);
  const discovered = (agent?.models ?? [])
    .map((m) => (typeof m === "string" ? m.trim() : m.id.trim()))
    .filter(Boolean);
  const custom = customModels.map((m) => m.trim()).filter(Boolean);
  return Array.from(new Set([...discovered, ...custom]));
}

function resolveProviderAdapter(
  providerId: string,
  providerStatuses?: readonly ProviderRuntimeStatus[],
  providersConfig?: ProvidersConfig | null,
): string | undefined {
  return (
    providerStatuses?.find((p) => p.provider_id === providerId)?.adapter ??
    providersConfig?.providers.find((p) => p.id === providerId)?.adapter
  );
}

function allowsImplicitDefaultModel(providerId: string, adapter?: string): boolean {
  if (adapter) {
    return adapter === "acp" || adapter === "claude_direct";
  }
  return providerId !== "pi" && providerId !== "codex";
}

function isInvalidStageModelBinding(
  binding: { provider: string; model: string },
  state: ReadinessStateSlice,
): boolean {
  const custom =
    state.providersConfig?.providers.find((p) => p.id === binding.provider)?.custom_models ?? [];
  const known = collectKnownModelsForProvider(binding.provider, state.agents, custom);
  const adapter = resolveProviderAdapter(
    binding.provider,
    state.providerStatuses,
    state.providersConfig,
  );
  const agent = state.agents.find(
    (a) => a.id === binding.provider || a.backendId === binding.provider,
  );

  if (adapter === "pi_rpc" && agent?.models !== undefined && known.length === 0) {
    return true;
  }
  if (known.length > 0 && !known.includes(binding.model)) {
    return !(binding.model === "default" && allowsImplicitDefaultModel(binding.provider, adapter));
  }
  if (binding.model === "default" && !allowsImplicitDefaultModel(binding.provider, adapter)) {
    return !known.includes("default");
  }
  return false;
}

function isProviderSelectable(
  providerId: string,
  state: ReadinessStateSlice,
): { ok: true } | { ok: false; status: "auth_required" | "unavailable"; label: string } {
  if (state.providerStatuses.length === 0) {
    if (state.agents.length === 0 || state.agents.some((a) => a.id === providerId)) {
      return { ok: true };
    }
    return { ok: false, status: "unavailable", label: providerId };
  }

  const st = state.providerStatuses.find((p) => p.provider_id === providerId);
  if (!st) {
    return state.agents.some((a) => a.id === providerId)
      ? { ok: true }
      : { ok: false, status: "unavailable", label: providerId };
  }
  if (st.status === "ready" || st.status === "cooldown") {
    return { ok: true };
  }
  return {
    ok: false,
    status: st.status === "auth_required" ? "auth_required" : "unavailable",
    label: st.label || providerId,
  };
}

function getExplicitBindingForStage(
  state: ReadinessStateSlice,
  stage: StageId,
  explicitRosterRoleId?: string,
): { provider: string; model: string } | null {
  if (explicitRosterRoleId) {
    const entry = state.roster.roster[explicitRosterRoleId];
    if (entry?.enabled && entry.mode === "agent" && entry.primary) {
      return { provider: entry.primary.provider, model: entry.primary.model };
    }
  }

  const wfKey = WORKFLOW_BINDING_KEY_BY_STAGE[stage];
  if (wfKey) {
    const wfBinding = state.workflows.stage_bindings[wfKey];
    if (wfBinding) {
      return { provider: wfBinding.provider, model: wfBinding.model };
    }
  }

  const defaultRosterKey = DEFAULT_ROSTER_KEY_BY_STAGE[stage];
  const rosterEntry = state.roster.roster[defaultRosterKey];
  if (rosterEntry?.enabled && rosterEntry.mode === "agent" && rosterEntry.primary) {
    return { provider: rosterEntry.primary.provider, model: rosterEntry.primary.model };
  }

  return null;
}

function hasAnyInteractiveAgent(state: ReadinessStateSlice): boolean {
  if (state.agents.length > 0) {
    return state.agents.some((a) => a.capabilities?.interactiveChat !== false);
  }
  const summary = summarizeProviderReadiness(state.providerStatuses);
  return summary.readyCount > 0;
}

function providerSettingsAction(
  state: ReadinessStateSlice,
  label: string,
  providerId?: string,
): ReadinessActionTarget {
  return state.authMode === "local"
    ? {
        view: "settings_providers",
        label,
        ...(providerId ? { providerId } : {}),
      }
    : {
        view: "lineup",
        label: "查看工作流配置",
      };
}

/**
 * Evaluates whether the intake chat assistant can currently run on this host, distinguishing
 * missing CLI, pending CLI login, unavailable bound provider, and missing interactive agent.
 */
export function diagnoseIntakeReadiness(state: ReadinessStateSlice): IntakeReadinessDiagnosis {
  if (!state.bootstrapLoaded) {
    return { status: "loading" };
  }

  const summary = summarizeProviderReadiness(state.providerStatuses);
  const explicitIntake = getExplicitBindingForStage(state, "intake");

  if (!summary.hasTelemetry) {
    if (state.agents.length > 0 || explicitIntake !== null) {
      return { status: "ready" };
    }
    return {
      status: "blocked",
      reason: "no_cli",
      title: "还没有可用的立项 Agent",
      description:
        "当前未检测到已就绪的 Agent CLI。可以先在右侧手动填写 8/8 立项字段创建任务，或前往设置接入 CLI。",
      primaryAction: providerSettingsAction(state, "前往接入 Agent CLI"),
    };
  }

  if (explicitIntake) {
    const check = isProviderSelectable(explicitIntake.provider, state);
    if (check.ok && isInvalidStageModelBinding(explicitIntake, state)) {
      return {
        status: "blocked",
        reason: "role_unconfigured",
        title: `立项阶段绑定的模型 "${explicitIntake.provider} / ${explicitIntake.model}" 不可用`,
        description: `已接入底座但当前绑定的模型「${explicitIntake.model}」不存在或未配齐可用模型。请前往「工作流」切换为可用模型，或在设置确认模型列表后再发送。`,
        primaryAction: { view: "lineup", label: "前往工作流选择可用模型" },
        secondaryAction: providerSettingsAction(
          state,
          "查看 Providers 底座",
          explicitIntake.provider,
        ),
      };
    }
    if (check.ok) {
      return { status: "ready" };
    }
    if (check.status === "auth_required") {
      return {
        status: "blocked",
        reason: "auth_required",
        title: `立项助手绑定的 ${check.label} 需要先登录`,
        description: `已检测到 ${check.label} CLI，但当前未完成登录认证。请先在终端完成登录，再到「设置 → Providers 订阅底座」点击「测试连通」；也可在下方先输入需求文字或手填右侧字段。`,
        primaryAction: providerSettingsAction(
          state,
          `检查 ${check.label} 登录与连通`,
          explicitIntake.provider,
        ),
        secondaryAction: { view: "lineup", label: "在工作流切换模型" },
      };
    }
    if (summary.readyCount > 0) {
      return {
        status: "blocked",
        reason: "provider_unavailable",
        title: `立项助手绑定的 ${check.label} 当前未就绪`,
        description: `当前已有其他可用底座（${summary.readyProviders.map((p) => p.label).join("、")}），你可以前往「工作流」切换立项阶段模型，或到设置检查 ${check.label}。`,
        primaryAction: { view: "lineup", label: "前往工作流切换模型" },
        secondaryAction: providerSettingsAction(
          state,
          "检查 Providers 底座",
          explicitIntake.provider,
        ),
      };
    }
  } else if (hasAnyInteractiveAgent(state)) {
    return { status: "ready" };
  }

  if (summary.authRequiredProviders.length > 0) {
    const firstAuth = summary.authRequiredProviders[0]!;
    return {
      status: "blocked",
      reason: "auth_required",
      title: `检测到 ${firstAuth.label} 待登录认证`,
      description: `本机已安装 ${firstAuth.label} CLI，请先在终端完成登录后前往「设置 → Providers 订阅底座」点击「测试连通」。输入中的需求文字会自动保留。`,
      primaryAction: providerSettingsAction(
        state,
        `前往配置 ${firstAuth.label}`,
        firstAuth.provider_id,
      ),
    };
  }

  if (summary.readyCount > 0) {
    return {
      status: "blocked",
      reason: "role_unconfigured",
      title: "立项助手尚未绑定可用对话底座",
      description: "已有可用底座就绪，请前往「工作流」为立项阶段绑定一个支持对话的底座模型。",
      primaryAction: { view: "lineup", label: "前往工作流绑定模型" },
      secondaryAction: providerSettingsAction(state, "查看 Providers 底座"),
    };
  }

  return {
    status: "blocked",
    reason: "no_cli",
    title: "还没有接入可用的 Agent CLI",
    description:
      "当前没有就绪的本机订阅底座（0 个可用），直接发送需求会失败。请先安装并登录受支持的 Agent CLI 后点「重新探测」，也可先在右侧手填立项字段保存草稿。",
    primaryAction: providerSettingsAction(state, "前往接入 Agent 底座"),
  };
}

function checkStageReadiness(
  state: ReadinessStateSlice,
  node: WorkflowAgentNode | null,
  stage: StageId,
  required: boolean,
): Extract<WorkflowExecutionReadinessDiagnosis, { status: "blocked" }> | null {
  const summary = summarizeProviderReadiness(state.providerStatuses);
  const explicitBinding = node?.binding
    ? { provider: node.binding.provider, model: node.binding.model }
    : getExplicitBindingForStage(state, stage, node?.roster_role);
  const stageLabel = STAGE_LABEL_MAP[stage];

  if (!explicitBinding) {
    if (!required) {
      return null;
    }
    if (summary.hasTelemetry && summary.readyCount === 0) {
      if (summary.authRequiredProviders.length > 0) {
        const authProv = summary.authRequiredProviders[0]!;
        return {
          status: "blocked",
          reason: "auth_required",
          stage,
          stageLabel,
          message: `检测到 ${authProv.label} 已安装但尚未登录，${stageLabel}阶段还不能自动执行。`,
          primaryAction: providerSettingsAction(
            state,
            `前往配置 ${authProv.label}`,
            authProv.provider_id,
          ),
          secondaryAction: { view: "lineup", label: "查看工作流" },
        };
      }
      return {
        status: "blocked",
        reason: "no_cli",
        stage,
        stageLabel,
        message: `当前可用 Agent 为 0 个，${stageLabel}阶段尚未配置执行底座；创建后任务会停在「等你决定」等待配置就绪。`,
        primaryAction: providerSettingsAction(state, "前往接入 Agent 底座"),
        secondaryAction: { view: "lineup", label: "查看工作流" },
      };
    }

    return {
      status: "blocked",
      reason: "role_unconfigured",
      stage,
      stageLabel,
      message: `「${stageLabel}」阶段尚未绑定执行模型，创建后将先暂停等待配置；可先在「工作流」分配模型。`,
      primaryAction: { view: "lineup", label: "前往工作流绑定模型" },
      secondaryAction: providerSettingsAction(state, "查看 Providers 底座"),
    };
  }

  if (summary.hasTelemetry) {
    const check = isProviderSelectable(explicitBinding.provider, state);
    if (!check.ok) {
      if (check.status === "auth_required") {
        return {
          status: "blocked",
          reason: "auth_required",
          stage,
          stageLabel,
          message: `「${stageLabel}」阶段绑定的 ${check.label} 尚未完成登录，请先终端登录并测试连通。`,
          primaryAction: providerSettingsAction(
            state,
            `检查 ${check.label} 连通`,
            explicitBinding.provider,
          ),
          secondaryAction: { view: "lineup", label: "切换模型" },
        };
      }
      return {
        status: "blocked",
        reason: "provider_unavailable",
        stage,
        stageLabel,
        message: `「${stageLabel}」阶段绑定的 ${check.label} 当前未就绪，请检查 CLI 安装与开关或切换可用模型。`,
        primaryAction:
          summary.readyCount > 0
            ? { view: "lineup", label: "前往工作流切换模型" }
            : providerSettingsAction(state, "前往接入 Agent 底座", explicitBinding.provider),
        secondaryAction:
          summary.readyCount > 0
            ? providerSettingsAction(state, "检查 Providers 底座", explicitBinding.provider)
            : { view: "lineup", label: "查看工作流" },
      };
    }

    if (isInvalidStageModelBinding(explicitBinding, state)) {
      return {
        status: "blocked",
        reason: "role_unconfigured",
        stage,
        stageLabel,
        message: `「${stageLabel}」阶段绑定的模型 "${explicitBinding.provider} / ${explicitBinding.model}" 不存在或未就绪，请前往「工作流」选择可用模型。`,
        primaryAction: { view: "lineup", label: "前往工作流选择可用模型" },
        secondaryAction: providerSettingsAction(
          state,
          "查看 Providers 底座",
          explicitBinding.provider,
        ),
      };
    }
  }

  return null;
}

function checkReviewHeterogeneousConflict(
  state: ReadinessStateSlice,
  implementNode: WorkflowAgentNode | null,
  reviewNode: WorkflowAgentNode | null,
  planNode: WorkflowAgentNode | null,
  includeDefaultImplementWhenNoNode: boolean,
): Extract<WorkflowExecutionReadinessDiagnosis, { status: "blocked" }> | null {
  const heterogeneousEnabled =
    state.workflows.heterogeneous_review || state.roster.heterogeneous_review;
  if (!heterogeneousEnabled || reviewNode?.binding) {
    return null;
  }

  const peers: Array<{ provider: string; model: string }> = [];
  const implBinding = implementNode?.binding
    ? { provider: implementNode.binding.provider, model: implementNode.binding.model }
    : implementNode || includeDefaultImplementWhenNoNode
      ? getExplicitBindingForStage(state, "implement", implementNode?.roster_role)
      : null;
  if (implBinding) {
    peers.push(implBinding);
  }
  const planBinding = planNode?.binding
    ? { provider: planNode.binding.provider, model: planNode.binding.model }
    : planNode
      ? getExplicitBindingForStage(state, "plan", planNode.roster_role)
      : null;
  if (planBinding) {
    peers.push(planBinding);
  }

  const revBinding = getExplicitBindingForStage(state, "review", reviewNode?.roster_role);
  if (!revBinding || peers.length === 0) {
    return null;
  }

  const reviewerFallbacks =
    state.workflows.stage_fallbacks.review ??
    state.roster.roster[reviewNode?.roster_role ?? "reviewer"]?.fallbacks ??
    [];
  const candidates = [revBinding, ...reviewerFallbacks];
  const hasDistinctCandidate = candidates.some(
    (cand) => !peers.some((peer) => peer.provider === cand.provider && peer.model === cand.model),
  );
  if (hasDistinctCandidate) {
    return null;
  }

  return {
    status: "blocked",
    reason: "heterogeneous_conflict",
    stage: "review",
    stageLabel: "审查",
    message: `已开启异构审查，但审查模型与实施/规划模型相同（${revBinding.provider} / ${revBinding.model}）。请为审查更换模型或关闭异构审查。`,
    primaryAction: { view: "lineup", label: "前往工作流调整审查" },
  };
}

/**
 * Checks whether an intake task workflow (`implement` and optional `review` / `accept`)
 * has executable role bindings and ready underlying providers before/during dispatch.
 */
export function diagnoseWorkflowExecutionReadiness(
  state: ReadinessStateSlice,
  blueprint: WorkflowBlueprint,
): WorkflowExecutionReadinessDiagnosis {
  if (!state.bootstrapLoaded) {
    return { status: "loading" };
  }

  const agentNodes = flattenWorkflowSteps(blueprint).filter(
    (node): node is WorkflowAgentNode => node.kind === "agent",
  );
  const implementNode = agentNodes.find((n) => n.stage === "implement") ?? null;
  const planNode = agentNodes.find((n) => n.stage === "plan") ?? null;
  const reviewNode = agentNodes.find((n) => n.stage === "review") ?? null;

  const implErr = checkStageReadiness(state, implementNode, "implement", true);
  if (implErr) return implErr;

  if (reviewNode) {
    const revErr = checkStageReadiness(state, reviewNode, "review", true);
    if (revErr) return revErr;

    const conflictErr = checkReviewHeterogeneousConflict(
      state,
      implementNode,
      reviewNode,
      planNode,
      false,
    );
    if (conflictErr) return conflictErr;
  }

  return { status: "ready" };
}

const MODEL_OR_AUTH_FAILURE_RE =
  /Model\s+["']?[^"'\r\n]+["']?\s+(?:not found|does not exist|is not available|is invalid)|model_not_found|Use --list-models to see available models|\brequiresOpenaiAuth\b|authentication required|not logged in/i;

function isConfigMissingDecision(decision: PendingDecision): boolean {
  if (decision.category === "stage_failure_escalation") {
    return MODEL_OR_AUTH_FAILURE_RE.test(`${decision.question} ${decision.reason}`);
  }
  if (decision.reason !== "dispatch_error" && decision.category !== "dispatch_error") {
    return false;
  }
  const hasExplicitRec = decision.options.some((o) => o.recommended);
  if (!hasExplicitRec) {
    return true;
  }
  return (
    /not configured in (?:roles|roster)\.yaml|No registered ExecutionBackend|No enabled provider adapter|Heterogeneous review conflict|缺少可用执行角色|尚未绑定执行角色模型|异构审查模型冲突|配置未就绪|不存在或底座尚未配置可用模型/i.test(
      decision.question,
    ) || MODEL_OR_AUTH_FAILURE_RE.test(`${decision.question} ${decision.reason}`)
  );
}

/**
 * Classifies a `dispatch_error` (or legacy model/auth escalation) pending decision card into:
 * - `needs_config`: still missing CLI / login / model / stage binding -> steer user to settings instead of retry loop
 * - `ready_to_resume`: previously blocked on missing config, now ready -> offer one-click resume
 * - `normal`: transient runtime dispatch error (keep standard decision actions)
 */
export function diagnoseDispatchErrorCard(
  state: ReadinessStateSlice,
  task: Pick<BootstrapTask, "stage" | "track" | "workflow">,
  decision: PendingDecision | undefined,
): DispatchErrorCardDiagnosis {
  if (!decision || !isConfigMissingDecision(decision)) {
    return { kind: "normal" };
  }

  const resumeOpt = decision.options.find((o) => o.action === "resume");
  if (!resumeOpt) {
    return { kind: "normal" };
  }

  const targetStage: StageId = resumeOpt.target_stage ?? task.stage ?? "implement";
  const agentNodes = task.workflow
    ? flattenWorkflowSteps(task.workflow).filter(
        (node): node is WorkflowAgentNode => node.kind === "agent",
      )
    : [];
  const targetNode = [...agentNodes].reverse().find((n) => n.stage === targetStage) ?? null;
  const implementNode = [...agentNodes].reverse().find((n) => n.stage === "implement") ?? null;
  const planNode = [...agentNodes].reverse().find((n) => n.stage === "plan") ?? null;

  const stageCheck =
    checkStageReadiness(state, targetNode, targetStage, true) ??
    (targetStage === "review"
      ? checkReviewHeterogeneousConflict(state, implementNode, targetNode, planNode, !task.workflow)
      : null);

  if (stageCheck?.status === "blocked") {
    return {
      kind: "needs_config",
      badgeLabel: "待配执行环境",
      headline: `「${stageCheck.stageLabel}」阶段暂无法派发`,
      nextStepHint: stageCheck.message,
      primaryAction: stageCheck.primaryAction,
      ...(stageCheck.secondaryAction ? { secondaryAction: stageCheck.secondaryAction } : {}),
    };
  }

  return {
    kind: "ready_to_resume",
    badgeLabel: "配置已就绪",
    nextStepHint: "执行配置已就绪，点击「恢复原卡」即可继续推进任务。",
    resumeOptionId: resumeOpt.id,
  };
}

export interface SingleProviderWorkflowInitPlan {
  providerId: string;
  model: string;
  binding: WorkflowNodeBinding;
  bindableKeys: WorkflowBindingKey[];
  repairedKeys: WorkflowBindingKey[];
  preservedKeys: WorkflowBindingKey[];
  skippedStages: Array<{ key: WorkflowBindingKey; reason: string }>;
  willDisableHeteroReview: boolean;
  hasSingleProviderCollision: boolean;
  nextWorkflows: WorkflowsConfig;
}

const SINGLE_PROVIDER_CORE_STAGE_KEYS: readonly WorkflowBindingKey[] = [
  "intake",
  "research",
  "plan",
  "implement",
  "review",
  "accept",
  "advisor",
];

const SINGLE_PROVIDER_READONLY_KEYS = new Set<WorkflowBindingKey>([
  "intake",
  "research",
  "plan",
  "review",
  "accept",
  "advisor",
]);

function shouldRepairExistingBinding(params: {
  existing: WorkflowNodeBinding;
  targetProviderId: string;
  targetKnownModels: readonly string[];
  agents: readonly AgentDescriptorInfo[];
  providersConfig?: ProvidersConfig | null;
  providerStatuses?: readonly ProviderRuntimeStatus[];
}): boolean {
  const {
    existing,
    targetProviderId,
    targetKnownModels,
    agents,
    providersConfig,
    providerStatuses,
  } = params;
  const existingCustom =
    providersConfig?.providers.find((p) => p.id === existing.provider)?.custom_models ?? [];
  const existingKnown =
    existing.provider === targetProviderId
      ? targetKnownModels
      : collectKnownModelsForProvider(existing.provider, agents, existingCustom);
  const existingAdapter = resolveProviderAdapter(
    existing.provider,
    providerStatuses,
    providersConfig,
  );
  if (
    existing.model === "default" &&
    !existingKnown.includes("default") &&
    !allowsImplicitDefaultModel(existing.provider, existingAdapter)
  ) {
    return true;
  }
  if (
    existing.provider === targetProviderId &&
    targetKnownModels.length > 0 &&
    !targetKnownModels.includes(existing.model)
  ) {
    return true;
  }
  const existingEntry = providersConfig?.providers.find((p) => p.id === existing.provider);
  const existingStatus = providerStatuses?.find((p) => p.provider_id === existing.provider)?.status;
  if (
    existing.provider !== targetProviderId &&
    (existingEntry?.enabled === false || existingStatus === "unavailable") &&
    existing.model === "default"
  ) {
    return true;
  }
  return false;
}

/**
 * Plans safe single-provider workflow initialization:
 * fills unbound core stages AND repairs invalid cold-start/placeholder bindings (such as `pi/default`),
 * while preserving valid user-customized bindings, filtering incompatible stages, and disabling
 * `heterogeneous_review` so single-provider `implement` + `review` never clash.
 */
export function planSingleProviderWorkflowInit(params: {
  providerId: string;
  workflows: WorkflowsConfig;
  agents: readonly AgentDescriptorInfo[];
  customModels?: readonly string[];
  providersConfig?: ProvidersConfig | null;
  providerStatuses?: readonly ProviderRuntimeStatus[];
}): SingleProviderWorkflowInitPlan {
  const {
    providerId,
    workflows,
    agents,
    customModels = [],
    providersConfig,
    providerStatuses,
  } = params;
  const agent = agents.find((a) => a.id === providerId || a.backendId === providerId);
  const targetKnownModels = collectKnownModelsForProvider(providerId, agents, customModels);
  const model = targetKnownModels[0] ?? "default";
  const binding: WorkflowNodeBinding = {
    provider: providerId,
    model,
    effort: "medium",
  };

  const isFullAccessOnly = Boolean(
    agent?.modes &&
    agent.modes.length > 0 &&
    agent.modes.every((m) => m.isFullAccess === true || /full[-_\s]?access|bypass/i.test(m.id)),
  );
  const noInteractiveChat = agent?.capabilities?.interactiveChat === false;

  const bindableKeys: WorkflowBindingKey[] = [];
  const repairedKeys: WorkflowBindingKey[] = [];
  const preservedKeys: WorkflowBindingKey[] = [];
  const skippedStages: Array<{ key: WorkflowBindingKey; reason: string }> = [];
  const nextBindings: WorkflowsConfig["stage_bindings"] = {
    ...workflows.stage_bindings,
  };

  for (const key of SINGLE_PROVIDER_CORE_STAGE_KEYS) {
    if (workflows.disabled_stages?.[key] === true) {
      continue;
    }
    const existing = workflows.stage_bindings[key];
    const incompatibleReason =
      key === "intake" && noInteractiveChat
        ? "不支持交互式立项对话"
        : SINGLE_PROVIDER_READONLY_KEYS.has(key) && isFullAccessOnly
          ? "仅支持全权限模式，不可绑定只读阶段"
          : null;

    if (existing) {
      const needsRepair = shouldRepairExistingBinding({
        existing,
        targetProviderId: providerId,
        targetKnownModels,
        agents,
        ...(providersConfig !== undefined ? { providersConfig } : {}),
        ...(providerStatuses !== undefined ? { providerStatuses } : {}),
      });
      if (!needsRepair) {
        preservedKeys.push(key);
        continue;
      }
      if (incompatibleReason) {
        skippedStages.push({ key, reason: incompatibleReason });
        continue;
      }
      repairedKeys.push(key);
      nextBindings[key] = { ...binding };
      continue;
    }

    if (incompatibleReason) {
      skippedStages.push({ key, reason: incompatibleReason });
      continue;
    }
    bindableKeys.push(key);
    nextBindings[key] = { ...binding };
  }

  const implAfter = nextBindings.implement;
  const revAfter = nextBindings.review;
  const hasSingleProviderCollision = Boolean(
    workflows.heterogeneous_review &&
    implAfter &&
    revAfter &&
    implAfter.provider === revAfter.provider,
  );
  const willDisableHeteroReview =
    Boolean(workflows.heterogeneous_review) &&
    (bindableKeys.length > 0 || repairedKeys.length > 0 || hasSingleProviderCollision);

  const nextWorkflows: WorkflowsConfig = {
    ...workflows,
    ...(willDisableHeteroReview ? { heterogeneous_review: false } : {}),
    stage_bindings: nextBindings,
    templates: workflows.templates.map((tpl) => {
      const normalized = normalizeWorkflowBlueprintSafety(ensureWorkflowAcceptStep(tpl.blueprint));
      return {
        ...tpl,
        blueprint: {
          ...normalized,
          steps: normalized.steps.map((step) => {
            if (step.kind !== "loop" || !step.parallel_verify) return step;
            const eligible = step.steps.some((n, k) => {
              const b = step.steps[k + 1];
              return (
                n.kind === "agent" &&
                n.stage === "accept" &&
                n.role === "verifier" &&
                b?.kind === "agent" &&
                b.stage === "review" &&
                b.role === "reviewer"
              );
            });
            if (eligible) return step;
            const { parallel_verify: _omit, ...rest } = step;
            return rest;
          }),
        },
      };
    }),
  };

  return {
    providerId,
    model,
    binding,
    bindableKeys,
    repairedKeys,
    preservedKeys,
    skippedStages,
    willDisableHeteroReview,
    hasSingleProviderCollision,
    nextWorkflows,
  };
}

export interface DualSynthesisFallbackReadiness {
  ready: boolean;
  canAutoPair: boolean;
  suggestedPeer: { provider: string; model: string; label: string } | null;
}

/**
 * Checks whether dual-brain synthesis (`plan` / `advise`) has at least one healthy
 * distinct fallback peer (`Brain B`), and proposes a ready heterogeneous peer when missing.
 */
export function diagnoseDualSynthesisFallbackReadiness(
  state: ReadinessStateSlice,
  blueprint: WorkflowBlueprint,
): DualSynthesisFallbackReadiness {
  const planNode = flattenWorkflowSteps(blueprint).find(
    (node): node is WorkflowAgentNode => node.kind === "agent" && node.stage === "plan",
  );
  const archEntry = state.roster.roster.architect;
  const advisorEntry = state.roster.roster.advisor;
  const primary =
    planNode?.binding ??
    (archEntry?.enabled && archEntry.mode === "agent" ? archEntry.primary : undefined) ??
    (advisorEntry?.enabled && advisorEntry.mode === "agent" ? advisorEntry.primary : undefined) ??
    state.workflows.stage_bindings.plan ??
    state.workflows.stage_bindings.advisor ??
    null;

  if (!primary) {
    return { ready: false, canAutoPair: false, suggestedPeer: null };
  }

  const isHealthyProvider = (providerId: string): boolean => {
    const st = state.providerStatuses.find((p) => p.provider_id === providerId);
    if (!st) {
      return state.providerStatuses.length === 0 || state.agents.some((a) => a.id === providerId);
    }
    return st.status === "ready";
  };

  const candidates: Array<{ provider: string; model: string }> = [];
  for (const key of ["architect", "advisor"] as const) {
    const entry = state.roster.roster[key];
    if (!entry || !entry.enabled || entry.mode !== "agent") continue;
    if (entry.primary) candidates.push(entry.primary);
    for (const fb of entry.fallbacks ?? []) candidates.push(fb);
  }
  if (state.workflows.stage_bindings.advisor) {
    candidates.push(state.workflows.stage_bindings.advisor);
  }
  if (state.workflows.stage_bindings.advisor || advisorEntry?.enabled) {
    for (const fb of state.workflows.stage_fallbacks.advisor ?? []) {
      candidates.push(fb);
    }
  }

  const seen = new Set<string>();
  const healthyPeers = candidates.filter((cand) => {
    const sig = `${cand.provider}:${cand.model}`;
    if (seen.has(sig)) return false;
    seen.add(sig);
    if (cand.provider === primary.provider && cand.model === primary.model) return false;
    if (!isHealthyProvider(cand.provider)) return false;
    return !isInvalidStageModelBinding(cand, state);
  });

  if (healthyPeers.length > 0) {
    return { ready: true, canAutoPair: false, suggestedPeer: null };
  }

  const fullAccessPattern = /full.?access|bypass|danger|auto.?edit/i;
  const readyProviderIds =
    state.providerStatuses.length > 0
      ? state.providerStatuses.filter((p) => p.status === "ready").map((p) => p.provider_id)
      : state.agents.map((a) => a.id);

  for (const providerId of readyProviderIds) {
    if (providerId === primary.provider) continue;
    const agent = state.agents.find((a) => a.id === providerId || a.backendId === providerId);
    if (
      agent?.modes &&
      agent.modes.length > 0 &&
      agent.modes.every((m) => m.isFullAccess || fullAccessPattern.test(m.id))
    ) {
      continue;
    }
    const custom =
      state.providersConfig?.providers.find((p) => p.id === providerId)?.custom_models ?? [];
    const known = collectKnownModelsForProvider(providerId, state.agents, custom);
    const adapter = resolveProviderAdapter(
      providerId,
      state.providerStatuses,
      state.providersConfig,
    );
    const model =
      known[0] ?? (allowsImplicitDefaultModel(providerId, adapter) ? "default" : undefined);
    if (!model) continue;

    const statusEntry = state.providerStatuses.find((p) => p.provider_id === providerId);
    const label = statusEntry?.label || agent?.label || providerId;
    return {
      ready: false,
      canAutoPair: true,
      suggestedPeer: { provider: providerId, model, label },
    };
  }

  return { ready: false, canAutoPair: false, suggestedPeer: null };
}

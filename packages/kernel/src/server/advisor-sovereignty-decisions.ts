import { randomUUID } from "node:crypto";
import { PendingDecisionSchema, type PendingDecision, type StageId } from "@kiln/protocol";

export function buildReviewerWorkspaceMutationDecision(
  taskId: string,
  runId: string,
  contractVersion: number,
): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: taskId,
    run_id: runId,
    contract_version: contractVersion,
    reason: "read_only_workspace_mutation",
    category: "read_only_guardrail_escalation",
    question: `独立审查在只读阶段修改了任务工作区文件（已拦截 read_only_workspace_mutation），请核查工作区改动后决定退回实施或取消任务。`,
    options: [
      {
        id: "opt-retry-impl",
        label: "退回实施阶段核查并重跑验证",
        action: "resume",
        target_stage: "implement",
        recommended: true,
      },
      {
        id: "opt-retry-review",
        label: "已核查工作区，直接冷启重跑审查",
        action: "resume",
        target_stage: "review",
        recommended: false,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildAdvisorInvalidTargetStageDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  requestedTargetStage: string;
  chosenApproach: string;
  detail: string;
  resumeTargetStage: "implement" | "review" | "accept";
}): PendingDecision {
  const { resumeTargetStage } = params;
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: "advisor_invalid_target_stage",
    category: "advisor_guardrail_escalation",
    question: `技术顾问建议跳转至阶段 "${params.requestedTargetStage}"，但触发防跳步护栏：${params.detail}。请选择后续推进方式：\n- 顾问建议: ${params.chosenApproach}`,
    options: [
      {
        id: "opt-resume-safe-stage",
        label:
          resumeTargetStage === "review"
            ? "留在流程内，继续审查"
            : resumeTargetStage === "accept"
              ? "留在流程内，重跑真实验收"
              : "留在流程内，按建议继续实施",
        action: "resume",
        target_stage: resumeTargetStage,
        recommended: true,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildAcceptEnvStartupFailedDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  startupFailCount: number;
  detail: string;
}): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: "accept_env_startup_failed",
    category: "accept_env_startup_failed",
    question: `被测环境连续 ${params.startupFailCount} 次拉起失败（${params.detail}），请选择退回实施修复或调整空间配置后重试：`,
    options: [
      {
        id: "opt-back-implement",
        label: "退回实施根据启动日志修复",
        action: "resume",
        target_stage: "implement",
        recommended: true,
      },
      {
        id: "opt-retry-accept",
        label: "已调整配置，重新拉起验收",
        action: "resume",
        target_stage: "accept",
        recommended: false,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildAdvisorGuardrailDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  reason: string;
  question: string;
  optId: string;
  labels: { review: string; accept: string; implement: string };
  resumeTargetStage: "implement" | "review" | "accept";
}): PendingDecision {
  const { resumeTargetStage, labels } = params;
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: params.reason,
    category: "advisor_guardrail_escalation",
    question: params.question,
    options: [
      {
        id: params.optId,
        label: labels[resumeTargetStage],
        action: "resume",
        target_stage: resumeTargetStage,
        recommended: true,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildRedTestLockFailedDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  reason: string;
  escalateToL2: boolean;
  detailNote: string;
  stepIndex: number;
}): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: params.reason,
    category: params.escalateToL2 ? "frozen_test_escalation" : "gate_failure_escalation",
    question: `红绿建测出卷节点未通过 0-Token 安检：${params.detailNote}`,
    options: [
      {
        id: "opt-retry-implement",
        label: "重新生成失败测试 (test_first_lock)",
        action: "resume",
        target_stage: "implement",
        step_index: params.stepIndex,
        recommended: true,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildAdvisorNeedDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  question: string;
  resumeTargetStage: "implement" | "review" | "accept";
}): PendingDecision {
  const { resumeTargetStage } = params;
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: "advisor_need_decision",
    category: "advisor_escalation",
    question: params.question,
    options: [
      {
        id: "opt-resume-impl",
        label:
          resumeTargetStage === "review"
            ? "按讨论方向继续审查"
            : resumeTargetStage === "accept"
              ? "按讨论方向重跑真实验收"
              : "按讨论方向继续实施",
        action: "resume",
        target_stage: resumeTargetStage,
        recommended: true,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildParallelStageEscalationDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  reason: string;
  stage: "accept" | "review";
  title: string;
  totalTokens?: number;
  maxTokens?: number;
}): PendingDecision {
  const isAccept = params.stage === "accept";
  const isTokenCap = params.reason === "max_tokens_exceeded";
  const usageNote =
    isTokenCap && params.totalTokens !== undefined && params.maxTokens !== undefined
      ? `（当前累计有效 Token ${params.totalTokens.toLocaleString()} ≥ 上限 ${params.maxTokens.toLocaleString()}）`
      : "";
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: params.reason,
    category: isAccept ? "accept_escalation" : "review_escalation",
    question: isTokenCap
      ? [
          `任务 "${params.title}" ${isAccept ? "真实验收未通过" : "独立审查未通过"}，且已触及自定义单卡 Token 软上限${usageNote}，系统暂停并请你确认是否继续。`,
          ``,
          `- **发生了什么**：当前卡启用了「单卡 Token 软上限」限制；为避免继续自动返工或调用技术顾问超出你设定的预算，系统先暂停征求确认。`,
          `- **继续后会怎样**：点选继续后系统会自动为你补充足够的本卡 Token 额度并恢复流转；如需长期不卡预算，可在「工作流」顶部关闭单卡 Token 软上限开关。`,
        ].join("\n")
      : `任务 "${params.title}" ${isAccept ? "真实验收未通过" : "独立审查未通过"}且达到升级条件 (${params.reason})，请拍板决定。`,
    options: [
      {
        id: "opt-rework",
        label: "退回实施继续修复",
        action: "resume",
        target_stage: "implement",
        recommended: true,
      },
      ...(isAccept
        ? [
            {
              id: "opt-retry-accept",
              label: "重跑真实验收",
              action: "resume" as const,
              target_stage: "accept" as const,
              recommended: false,
            },
          ]
        : []),
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildAcceptCmdErrorDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  command: string;
  exitCode: number | null;
  detail: string;
}): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: "accept_command_execution_error",
    category: "accept_command_error",
    question: `真实验收阶段命令执行报错（未判定为业务产物失败），任务已停留在「真实验收」等待处理：\n- 命令：\`${params.command}\`\n- 退出码：${String(params.exitCode ?? "unknown")}\n- 输出：${params.detail}\n\n请确认是否直接在下方修正验收命令后重跑「真实验收」，或确认为代码问题再退回实施。`,
    options: [
      {
        id: "opt-retry-accept",
        label: "留在「真实验收」重跑（可同步修正验收命令）",
        action: "resume",
        target_stage: "accept",
        recommended: true,
      },
      {
        id: "opt-rework-impl",
        label: "退回实施阶段修改代码",
        action: "resume",
        target_stage: "implement",
        recommended: false,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

export function buildStandaloneReviewEscalationDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  title: string;
  workspaceMode: string;
  reason: string;
  proceedStage: StageId | null;
  totalTokens?: number;
  maxTokens?: number;
}): PendingDecision {
  const { proceedStage } = params;
  const isTokenCap = params.reason === "max_tokens_exceeded";
  const usageNote =
    isTokenCap && params.totalTokens !== undefined && params.maxTokens !== undefined
      ? `（当前累计有效 Token ${params.totalTokens.toLocaleString()} ≥ 上限 ${params.maxTokens.toLocaleString()}）`
      : "";
  const proceedLabel =
    proceedStage === "deliver"
      ? params.workspaceMode === "host_scoped"
        ? "忽略剩余审查意见，直接进入交付审批"
        : "忽略剩余审查意见，直接进入交付"
      : proceedStage === "accept"
        ? "忽略剩余审查意见，直接进入真实验收"
        : "忽略剩余审查意见，直接推进下一阶段";
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: params.reason,
    category: "review_escalation",
    question: isTokenCap
      ? [
          `任务 "${params.title}" 本轮独立审查未通过，且已触及自定义单卡 Token 软上限${usageNote}，系统暂停并请你确认是否继续。`,
          ``,
          `- **发生了什么**：这不是审查轮次耗尽，而是当前卡启用了「单卡 Token 软上限」限制；触达上限后系统暂停了自动退回实施与技术顾问调用，交由你确认是否放宽额度。`,
          `- **继续后会怎样**：点选「退回实施继续修复」后系统会自动补充足够额度并恢复流转；如需默认不限，可在「工作流」顶部关闭单卡 Token 软上限开关。`,
        ].join("\n")
      : `任务 "${params.title}" 独立审查未通过且达到升级条件 (${params.reason})，请拍板决定。`,
    options: [
      {
        id: "opt-rework",
        label: "退回实施继续修复",
        action: "resume",
        target_stage: "implement",
        recommended: true,
      },
      ...(proceedStage && proceedStage !== "implement" && proceedStage !== "review"
        ? [
            {
              id: "opt-accept-and-proceed",
              label: proceedLabel,
              action: "resume" as const,
              target_stage: proceedStage,
              cost_note: "由人类接管拍板，跳过剩余非致命审查意见并进入下一阶段",
              recommended: false,
            },
          ]
        : []),
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: new Date().toISOString(),
  });
}

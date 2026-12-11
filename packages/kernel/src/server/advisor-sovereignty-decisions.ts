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
    question: [
      `代码审查阶段按规定只能「只读查看代码、不改文件」，但本轮审查却意外修改了任务工作区里的文件，系统已触发防篡改保护（\`read_only_workspace_mutation\`）并暂停任务。`,
      ``,
      `- **为什么停下来**：审查期间私自改过的代码没有经过编译和测试验证，直接往下走可能会把未测改动带进最终交付。`,
      `- **建议怎么选**：先检查工作区变动，如果确认要保留或调整代码，退回「实施」阶段重新跑通验证最稳妥。`,
    ].join("\n"),
    options: [
      {
        id: "opt-retry-impl",
        label: "退回实施阶段核查并重跑验证",
        action: "resume",
        target_stage: "implement",
        cost_note:
          "把任务退回「实施」阶段，重新整理改动并跑一遍测试和检查，确保代码可信后再重新送审。",
        recommended: true,
      },
      {
        id: "opt-retry-review",
        label: "已核查工作区，直接冷启重跑审查",
        action: "resume",
        target_stage: "review",
        cost_note: "你已确认当前工作区没有问题，跳过实施直接重启一次全新的代码审查。",
        recommended: false,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，不会把这次工作区里的改动合入主分支。",
        recommended: false,
      },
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
    question: [
      `技术顾问建议把任务直接跳到「${params.requestedTargetStage}」阶段，但系统检查发现这会绕过必须的核验步骤（${params.detail}），因此拦截并请你确认。`,
      ``,
      `- **顾问给的方案**：${params.chosenApproach}`,
      `- **为什么拦截**：跳过必需的审查或真实验收环节，可能会导致未经检验的改动直接流向交付。`,
    ].join("\n"),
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
        cost_note: "采纳顾问的技术方案，但仍按正常流程依次经过验证与审查，不跳过任何质量关口。",
        recommended: true,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，不会改动主分支代码。",
        recommended: false,
      },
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
    question: [
      `任务已经做完代码改动，但在「真实验收」准备启动被测服务/应用时连续失败了 ${params.startupFailCount} 次，程序没能成功跑起来（${params.detail}）。`,
      ``,
      `- **为什么暂停**：连验收环境都启动不了，Agent 无法做端到端实际测试，继续重试只会白耗 Token。`,
      `- **怎么处理**：如果是代码本身报错导致启动失败，选第一项让开发回去修；如果你改好了空间启动配置，选第二项重新启动验收。`,
    ].join("\n"),
    options: [
      {
        id: "opt-back-implement",
        label: "退回实施根据启动日志修复",
        action: "resume",
        target_stage: "implement",
        cost_note: "把失败的启动日志带回「实施」阶段，让开发定位代码或依赖问题并修复后再来验收。",
        recommended: true,
      },
      {
        id: "opt-retry-accept",
        label: "已调整配置，重新拉起验收",
        action: "resume",
        target_stage: "accept",
        cost_note: "不改代码，立即用当前空间配置重新尝试启动被测环境并继续验收。",
        recommended: false,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "放弃本次任务，不会将当前工作区改动合入主分支。",
        recommended: false,
      },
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
        cost_note: "按系统护栏确认的安全边界继续执行对应阶段。",
        recommended: true,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "立即终止任务，不合入任何改动。",
        recommended: false,
      },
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
    question: [
      `红绿建测出卷节点未通过 0-Token 安检：${params.detailNote}`,
      ``,
      `- **用大白话来说**：系统要求先写出「专门用来验证需求的失败测试（考卷）」，此时还不能改动业务代码或动已锁定的旧测试；但刚才这一步违反了这条隔离规则，所以被门禁拦下了。`,
    ].join("\n"),
    options: [
      {
        id: "opt-retry-implement",
        label: "重新生成失败测试 (test_first_lock)",
        action: "resume",
        target_stage: "implement",
        step_index: params.stepIndex,
        cost_note: "让 Agent 仅在允许的测试范围内重新编写失败测试，不动业务源码与锁定测试。",
        recommended: true,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，丢弃未合入的工作区改动。",
        recommended: false,
      },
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
        cost_note:
          resumeTargetStage === "review"
            ? "带着你的补充指示唤醒任务，重新进入「审查」阶段。"
            : resumeTargetStage === "accept"
              ? "带着你的补充指示唤醒任务，重新进入「真实验收」阶段。"
              : "带着你的补充指示唤醒任务，退回「实施」阶段按确认方向修改并重新验证。",
        recommended: true,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，不会将当前工作区改动合入主分支。",
        recommended: false,
      },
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
      : [
          `任务 "${params.title}" ${isAccept ? "真实验收未通过" : "独立审查未通过"}且达到升级条件 (${params.reason})，请拍板决定。`,
          ``,
          `- **发生了什么**：${isAccept ? "多轮真实验收仍未通过全部检查" : "独立审查发现了必须处理的问题且已达到重试上限"}，系统主动暂停，避免继续循环消耗 Token。`,
          `- **建议处理**：可以在下方输入框补充说明（或点击「开对话讨论」定位根因），再退回实施修复。`,
        ].join("\n"),
    options: [
      {
        id: "opt-rework",
        label: "退回实施继续修复",
        action: "resume",
        target_stage: "implement",
        cost_note: "把本轮发现的问题清单带回「实施」阶段，修复后再重新走审查与验收。",
        recommended: true,
      },
      ...(isAccept
        ? [
            {
              id: "opt-retry-accept",
              label: "重跑真实验收",
              action: "resume" as const,
              target_stage: "accept" as const,
              cost_note: "不改代码，仅重新执行一遍真实验收（适合外部环境抖动导致的偶发失败）。",
              recommended: false,
            },
          ]
        : []),
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，不会合入尚未通过的改动。",
        recommended: false,
      },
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
    question: [
      `真实验收阶段命令执行报错（未判定为业务产物失败），任务已停留在「真实验收」等待处理：`,
      `- **命令**：\`${params.command}\``,
      `- **退出码**：${String(params.exitCode ?? "unknown")}`,
      `- **输出**：${params.detail}`,
      ``,
      `- **用大白话来说**：这更像是测试命令本身写错了、缺参数或环境没准备好，而不是业务功能写坏了。你可以直接在下方修改验收命令后重跑；如果确认是代码问题，再退回实施修复。`,
    ].join("\n"),
    options: [
      {
        id: "opt-retry-accept",
        label: "留在「真实验收」重跑（可同步修正验收命令）",
        action: "resume",
        target_stage: "accept",
        cost_note: "不改业务代码，用修正后的（或原）验收命令直接重跑真实验收。",
        recommended: true,
      },
      {
        id: "opt-rework-impl",
        label: "退回实施阶段修改代码",
        action: "resume",
        target_stage: "implement",
        cost_note: "把报错输出带回「实施」阶段，让开发修正代码或脚本后再重新验证。",
        recommended: false,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，不合入当前改动。",
        recommended: false,
      },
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
      : [
          `任务 "${params.title}" 独立审查未通过且达到升级条件 (${params.reason})，请拍板决定。`,
          ``,
          `- **发生了什么**：代码审查达到最大轮次上限后仍有未关闭的意见，系统暂停流转交由你决定是回去继续改，还是由你接管跳过剩余意见往下走。`,
        ].join("\n"),
    options: [
      {
        id: "opt-rework",
        label: "退回实施继续修复",
        action: "resume",
        target_stage: "implement",
        cost_note: "把本轮审查意见带回「实施」阶段继续修改，改好后再重新审查（推荐稳妥路径）。",
        recommended: true,
      },
      ...(proceedStage && proceedStage !== "implement" && proceedStage !== "review"
        ? [
            {
              id: "opt-accept-and-proceed",
              label: proceedLabel,
              action: "resume" as const,
              target_stage: proceedStage,
              cost_note:
                "由人类接管拍板，跳过剩余非致命审查意见并进入下一阶段（请确认你已看过并接受风险）。",
              recommended: false,
            },
          ]
        : []),
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "终止当前任务，不会合入当前未通过审查的改动。",
        recommended: false,
      },
    ],
    created_at: new Date().toISOString(),
  });
}

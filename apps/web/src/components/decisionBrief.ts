import type { PendingDecision } from "@kiln/protocol/web";

const CATEGORY_LABEL: Record<string, string> = {
  dispatch_error: "派发配置拦截",
  stage_failure_escalation: "阶段异常升级",
  gate_failure_escalation: "门禁拦截待决",
  frozen_test_escalation: "冻结测试变更待决",
  need_decision: "需要人工拍板",
  plan_decision: "方案待决",
  research_decision: "调研待决",
  upstream_cancelled: "前置任务已取消",
  budget_exceeded: "预算超限拦截",
  advisor_guardrail_escalation: "顾问护栏升级",
  read_only_guardrail_escalation: "只读护栏拦截",
  accept_command_error: "验收命令异常",
  accept_env_startup_failed: "验收环境启动失败",
  workspace_baseline_mismatch: "工作区代码版本落后",
  scope_clarification: "改动范围待确认",
  external_action: "外部操作待批准",
  host_scoped_approval: "本机文件写入审批",
  host_scoped_apply: "本机文件写入审批",
  deliver_approval: "最终交付审批",
  advisor_escalation: "技术方案待拍板",
  review_escalation: "代码审查未通过",
  accept_escalation: "真实验收未通过",
  worker_decision: "执行遇阻待确认",
  verifier_capability_missing: "验收环境能力缺失",
  technical_ambiguity: "实现细节待确认",
  workflow_replan: "流程调整待确认",
  subtask_split: "任务拆分待确认",
  subtask_split_approval: "任务拆分待确认",
  merge_conflict: "代码合并冲突",
  high_risk_path: "高风险改动审批",
};

const SNAKE_OR_CODE_RE = /^[a-z0-9_.-]+$/i;

function translateReasonSummary(reason: string): string {
  const trimmed = reason.trim();
  if (/Missing reviewer RECEIPT\.md/i.test(trimmed)) return "独立审查阶段未产出合规回执";
  if (/Missing verifier RECEIPT\.md/i.test(trimmed)) return "真实验收阶段未产出合规回执";
  if (/Missing advisor PLAN RECEIPT\.md/i.test(trimmed)) return "方案阶段未产出合规回执";
  if (/Missing researcher RECEIPT\.md/i.test(trimmed)) return "调研阶段未产出合规回执";
  if (/Missing .*RECEIPT\.md/i.test(trimmed)) return "当前阶段未产出合规回执";
  if (/gate_scope_violation/i.test(trimmed)) return "工作区存在越界文件改动";
  if (/gate_accept_cmd_failed/i.test(trimmed)) return "确定性验收命令未通过";
  if (/gate_schema_failed/i.test(trimmed)) return "阶段回执格式校验未通过";
  if (/gate_artifacts_failed/i.test(trimmed)) return "预期交付产物缺失或为空";
  if (/stuck_same_failure/i.test(trimmed)) return "连续多轮命中同一门禁阻塞";
  if (/read_only_workspace_mutation|verifier_workspace_mutation/i.test(trimmed)) {
    return "只读阶段检测到工作区文件改动";
  }
  if (/accept_command_execution_error/i.test(trimmed)) return "真实验收命令无法启动或语法异常";
  if (/accept_env_startup_failed/i.test(trimmed)) return "真实验收环境启动失败";
  if (
    /Model\s+["']?[^"'\r\n]+["']?\s+(?:not found|does not exist|is not available|is invalid)|model_not_found|Use --list-models/i.test(
      trimmed,
    )
  ) {
    return "所绑定的模型不存在或不可用";
  }
  if (/authentication required|not logged in|\brequiresOpenaiAuth\b|API key/i.test(trimmed)) {
    return "订阅底座尚未完成登录认证";
  }
  if (/StdioRpcProcess exited|exited unexpectedly|exited before emitting result/i.test(trimmed)) {
    return "底层进程启动或执行异常";
  }
  if (trimmed === "dispatch_error") return "执行配置尚未就绪";
  if (/^workspace_baseline_mismatch$/i.test(trimmed)) return "工作区起点落后于主分支";
  if (/^plan_need_decision$/i.test(trimmed)) return "方案阶段需要拍板";
  if (/^research_need_decision$/i.test(trimmed)) return "调研阶段需要拍板";
  if (/^advisor_need_decision$/i.test(trimmed)) return "技术方案需要你确认";
  if (/^worker_need_decision$/i.test(trimmed)) return "执行中遇到问题需确认";
  if (/^dual_synthesis_need_decision$/i.test(trimmed)) return "双方案存在分歧待拍板";
  if (/^(?:host_scoped_approval|host_scoped_apply)$/i.test(trimmed)) return "本机文件改动待审批";
  if (/^deliver_approval$/i.test(trimmed)) return "待你确认最终交付";
  if (/^verifier_capability_missing$/i.test(trimmed)) return "验收角色缺少所需能力";
  if (/^stuck_same_accept_feedback$/i.test(trimmed)) return "连续多轮真实验收同一问题未过";
  if (/^(?:max_tokens_exceeded|max_raw_tokens_exceeded)$/i.test(trimmed)) {
    return "已达单卡 Token 上限";
  }
  if (/^budget_exceeded$/i.test(trimmed)) return "已达费用预算上限";
  if (/^upstream_cancelled$/i.test(trimmed)) return "前置依赖任务已被取消";
  if (/^advisor_invalid_target_stage$/i.test(trimmed)) return "建议跳转阶段被流程护栏拦截";
  return reason;
}

function formatDecisionQuestionForDisplay(decision: PendingDecision): string {
  const modelMatch =
    /Model\s+["']?([^"'\r\n]+)["']?\s+(?:not found|does not exist|is not available|is invalid)/i.exec(
      `${decision.question}\n${decision.reason}`,
    );
  if (
    modelMatch ||
    /StdioRpcProcess exited[^\r\n]*Model\s+["']?[^"'\r\n]+["']?/i.test(decision.question)
  ) {
    if (
      !/无法启动：当前绑定的模型|请前往「工作流」切换为已就绪的真实模型/.test(decision.question)
    ) {
      const badModel = modelMatch?.[1] ?? "default";
      return `当前阶段绑定的模型 \`${badModel}\` 不存在或底座尚未配置可用模型，导致任务无法启动。请前往「工作流」切换为已就绪的真实模型（或在「设置 → Providers 订阅底座」接入模型后一键初始化），然后再恢复原卡。`;
    }
  }
  if (/read_only_workspace_mutation|verifier_workspace_mutation/i.test(decision.question)) {
    const detailMatch = /[：:]\s*([^）\r\n]+)[）]/.exec(decision.question);
    const affectedFiles = detailMatch?.[1]?.trim();
    return affectedFiles
      ? `真实验收在只读检查期间改写了已审查的工作区文件（${affectedFiles}），系统已自动备份留证并暂停流转。建议先恢复已审查工作区后再重新验收，或保留改动退回实施修改。`
      : "真实验收在只读检查期间改写了已审查的工作区文件，系统已自动备份留证并暂停流转。建议先恢复已审查工作区后再重新验收，或保留改动退回实施修改。";
  }
  return decision.question;
}

function buildPlainLanguageSummary(
  rawCategory: string,
  rawReason: string,
  displayQuestion: string,
  backgroundDetail: string | null,
): string | null {
  const combined = `${rawReason}\n${displayQuestion}\n${backgroundDetail ?? ""}`;
  if (/用大白话来说|发生了什么|为什么停下来|为什么暂停/.test(combined)) {
    return null;
  }

  if (
    rawCategory === "workspace_baseline_mismatch" ||
    /workspace_baseline_mismatch/i.test(rawReason) ||
    /落后\s*main|旧分支|工作树.*落后|merge --ff-only/i.test(combined)
  ) {
    return [
      "这个任务是在**旧版本代码**上创建出来的，工作区里缺少主分支后来新增的文件，所以方案阶段不敢直接拆卡或往下改，已先暂停。",
      "如果不先同步到最新代码就继续做，后续修改和合并都会撞车报错；按下面提示把工作区更新到最新主分支后，再点确认继续即可。",
    ].join("\n\n");
  }

  if (/gate_scope_violation/i.test(combined)) {
    return [
      "任务在工作区里改动了「允许修改范围」之外的文件，被安全门禁自动拦下。",
      "为了防止误改无关代码，系统暂停等待你确认：是清理掉越界改动后继续，还是调整范围后再继续做。",
    ].join("\n\n");
  }

  if (rawCategory === "advisor_guardrail_escalation") {
    return [
      "系统顾问给出的推进建议触碰了流程安全护栏（例如试图跳过必需的审查/验收步骤，或在只读阶段改写文件），因此被系统拦下。",
      "为了避免未经核验的改动直接进入交付，需要你拍板决定是留在安全流程内继续，还是放弃该任务。",
    ].join("\n\n");
  }

  if (/stuck_same_failure|stuck_same_accept_feedback/i.test(combined)) {
    return [
      "任务连续多轮都卡在同一个报错上没有推进，系统主动刹车暂停，避免继续循环消耗费用。",
      "建议先看清下方失败原因（或点「开对话讨论」一起排查根因），再决定退回修改还是调整验收条件。",
    ].join("\n\n");
  }

  if (rawCategory === "review_escalation") {
    return [
      "代码审查达到最大轮次上限后仍有未解决的问题，系统暂停流转交由你拍板。",
      "你可以选择退回开发继续修改，或者在确认风险可控后由你接管跳过剩余意见往下走。",
    ].join("\n\n");
  }

  if (rawCategory === "accept_escalation") {
    return [
      "真实验收连续多轮未能全部通过，系统已暂停等待你决定下一步怎么处理。",
      "如果是功能本身有问题建议退回实施修复；若确认是外部环境或偶发因素，可直接重跑验收。",
    ].join("\n\n");
  }

  return null;
}

export interface DecisionBrief {
  categoryLabel: string;
  headerReasonTag: string | null;
  plainSummary: string | null;
  backgroundDetail: string | null;
  displayQuestion: string;
  hasRawTechTokens: boolean;
  rawCategory: string;
  rawReason: string;
}

export function buildDecisionBrief(decision: PendingDecision): DecisionBrief {
  const rawCategory = decision.category.trim();
  const rawReason = decision.reason.trim();
  const isUnknownCodeCategory =
    !(rawCategory in CATEGORY_LABEL) && SNAKE_OR_CODE_RE.test(rawCategory);
  const categoryLabel =
    CATEGORY_LABEL[rawCategory] ?? (isUnknownCodeCategory ? "需要人工拍板" : rawCategory);

  const translatedReason = translateReasonSummary(rawReason).trim();
  const isBareReasonCode = SNAKE_OR_CODE_RE.test(translatedReason);
  const isShortHeaderReason =
    translatedReason.length > 0 &&
    translatedReason.length <= 36 &&
    !/[\r\n]/.test(translatedReason) &&
    !isBareReasonCode;

  const headerReasonTag = isShortHeaderReason ? translatedReason : null;
  const displayQuestion = formatDecisionQuestionForDisplay(decision);

  const backgroundDetail =
    !isShortHeaderReason &&
    !isBareReasonCode &&
    translatedReason.length > 0 &&
    !displayQuestion.includes(translatedReason)
      ? translatedReason
      : null;

  const plainSummary = buildPlainLanguageSummary(
    rawCategory,
    rawReason,
    displayQuestion,
    backgroundDetail,
  );

  const isDispatchError = rawCategory === "dispatch_error";
  const hasRawTechTokens =
    isDispatchError ||
    isUnknownCodeCategory ||
    displayQuestion !== decision.question ||
    /roles\.yaml|dispatch_error|stage_failure_escalation|gate_failure_escalation|frozen_test_escalation|gate_scope_violation|stuck_same_failure|stuck_same_accept_feedback|read_only_guardrail_escalation|read_only_workspace_mutation|verifier_workspace_mutation|accept_command_execution_error|accept_env_startup_failed|advisor_guardrail_escalation|workspace_baseline_mismatch|refs\/heads\/|contract\.scope|Fast-forward|--ff-only|git\s+-C\b|Missing .*RECEIPT\.md|StdioRpcProcess exited|Model\s+["']?[^"'\r\n]+["']?\s+not found|Use --list-models/i.test(
      `${rawCategory}\n${rawReason}\n${decision.question}`,
    );

  return {
    categoryLabel,
    headerReasonTag,
    plainSummary,
    backgroundDetail,
    displayQuestion,
    hasRawTechTokens,
    rawCategory,
    rawReason,
  };
}

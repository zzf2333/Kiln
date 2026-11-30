import { useState } from "react";
import type { DecisionAction, PendingDecision } from "@kiln/protocol/web";
import type { BootstrapTask, SubmitDecisionPayload } from "../api/types";
import { fmtTime, stageMeta } from "../state/format";
import { diagnoseDispatchErrorCard } from "../state/readiness";
import { useKilnStore } from "../state/store";
import { WarnCircleIcon } from "./Icons";
import { MarkdownContent } from "./MarkdownContent";

const ACTION_LABEL: Record<DecisionAction, string> = {
  resume: "继续推进",
  return_external: "转交外部",
  finish: "直接完成",
  cancel: "取消",
};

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
};

function translateReasonSummary(reason: string): string {
  if (/Missing reviewer RECEIPT\.md/i.test(reason)) return "独立审查阶段未产出合规回执";
  if (/Missing verifier RECEIPT\.md/i.test(reason)) return "真实验收阶段未产出合规回执";
  if (/Missing advisor PLAN RECEIPT\.md/i.test(reason)) return "方案阶段未产出合规回执";
  if (/Missing researcher RECEIPT\.md/i.test(reason)) return "调研阶段未产出合规回执";
  if (/Missing .*RECEIPT\.md/i.test(reason)) return "当前阶段未产出合规回执";
  if (/gate_scope_violation/i.test(reason)) return "工作区存在越界文件改动";
  if (/gate_accept_cmd_failed/i.test(reason)) return "确定性验收命令未通过";
  if (/gate_schema_failed/i.test(reason)) return "阶段回执格式校验未通过";
  if (/gate_artifacts_failed/i.test(reason)) return "预期交付产物缺失或为空";
  if (/stuck_same_failure/i.test(reason)) return "连续多轮命中同一门禁阻塞";
  if (/read_only_workspace_mutation|verifier_workspace_mutation/i.test(reason)) {
    return "只读阶段检测到工作区文件改动";
  }
  if (/accept_command_execution_error/i.test(reason)) return "真实验收命令无法启动或语法异常";
  if (/accept_env_startup_failed/i.test(reason)) return "真实验收环境启动失败";
  if (
    /Model\s+["']?[^"'\r\n]+["']?\s+(?:not found|does not exist|is not available|is invalid)|model_not_found|Use --list-models/i.test(
      reason,
    )
  ) {
    return "所绑定的模型不存在或不可用";
  }
  if (/authentication required|not logged in|\brequiresOpenaiAuth\b|API key/i.test(reason)) {
    return "订阅底座尚未完成登录认证";
  }
  if (/StdioRpcProcess exited|exited unexpectedly|exited before emitting result/i.test(reason)) {
    return "底层进程启动或执行异常";
  }
  if (reason === "dispatch_error") return "执行配置尚未就绪";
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

const ACTION_DESC: Record<DecisionAction, string> = {
  resume: "确认后继续推进",
  return_external: "挂起等待外部（不会自动执行）",
  finish: "直接标记完成",
  cancel: "取消任务",
};

export interface DecisionBoxProps {
  decision: PendingDecision;
  task?: Pick<BootstrapTask, "id" | "stage" | "track" | "workflow">;
  currentAcceptCmd?: string;
  onSubmit: (payload: SubmitDecisionPayload) => Promise<boolean>;
  onOpenResolve?: () => void;
}

export function DecisionBox({
  decision,
  task,
  currentAcceptCmd,
  onSubmit,
  onOpenResolve,
}: DecisionBoxProps) {
  const { store, state } = useKilnStore();
  const defaultOptId =
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "";
  const optionsSig = decision.options
    .map((o) => `${o.id}:${o.action}:${o.target_stage ?? ""}:${o.recommended ? 1 : 0}`)
    .join("|");

  const [selectedOptionId, setSelectedOptionId] = useState<string>(defaultOptId);
  const [applyLedgerRule, setApplyLedgerRule] = useState<boolean>(false);
  const [rationale, setRationale] = useState<string>(decision.resolution_summary ?? "");
  const [acceptCmdDraft, setAcceptCmdDraft] = useState<string>(currentAcceptCmd ?? "");
  const [submitting, setSubmitting] = useState<boolean>(false);

  const syncKey = `${decision.id}|${decision.updated_at ?? ""}|${decision.resolution_summary ?? ""}|${currentAcceptCmd ?? ""}|${optionsSig}`;
  const [lastSyncKey, setLastSyncKey] = useState<string>(syncKey);
  if (syncKey !== lastSyncKey) {
    setLastSyncKey(syncKey);
    setSelectedOptionId(defaultOptId);
    setApplyLedgerRule(false);
    setRationale(decision.resolution_summary ?? "");
    setAcceptCmdDraft(currentAcceptCmd ?? "");
  }

  const selectedOption =
    decision.options.find((o) => o.id === selectedOptionId) ?? decision.options[0];
  const ledgerRuleText = selectedOption?.ledger_rule?.trim() ?? "";
  const hasLedgerRule = ledgerRuleText.length > 0;
  const targetStageLabel = selectedOption?.target_stage
    ? stageMeta(selectedOption.target_stage).label
    : null;
  const matchedTask = task ??
    state.tasks.find((item) => item.id === decision.task_id) ?? {
      stage: null,
      track: "L2" as const,
    };
  const dispatchDiag = diagnoseDispatchErrorCard(state, matchedTask, decision);
  const resumeBlockedByConfig =
    dispatchDiag.kind === "needs_config" && selectedOption?.action === "resume";
  const receiptFailureEscalation =
    decision.category === "stage_failure_escalation" &&
    (/RECEIPT|receipt/i.test(decision.reason) ||
      /连续失败|中止空转|切换模型底座/.test(`${decision.question} ${decision.reason}`));
  const isAcceptCommandError = decision.reason === "accept_command_execution_error";
  const showAcceptCmdEditor =
    isAcceptCommandError &&
    selectedOption?.action === "resume" &&
    selectedOption?.target_stage === "accept";
  const isDispatchError = decision.category === "dispatch_error";
  const displayQuestion = formatDecisionQuestionForDisplay(decision);
  const hasRawTechTokens =
    isDispatchError ||
    displayQuestion !== decision.question ||
    /roles\.yaml|dispatch_error|stage_failure_escalation|gate_failure_escalation|frozen_test_escalation|gate_scope_violation|stuck_same_failure|read_only_guardrail_escalation|read_only_workspace_mutation|verifier_workspace_mutation|accept_command_execution_error|accept_env_startup_failed|Missing .*RECEIPT\.md|StdioRpcProcess exited|Model\s+["']?[^"'\r\n]+["']?\s+not found|Use --list-models/i.test(
      `${decision.question} ${decision.reason} ${decision.category}`,
    );

  const handleSelectOption = (optionId: string): void => {
    setSelectedOptionId(optionId);
    setApplyLedgerRule(false);
  };

  const handleConfirm = async (): Promise<void> => {
    if (!selectedOption || submitting) return;
    setSubmitting(true);
    const trimmedAcceptCmd = acceptCmdDraft.trim();
    const shouldPatchAcceptCmd =
      showAcceptCmdEditor &&
      trimmedAcceptCmd.length > 0 &&
      trimmedAcceptCmd !== (currentAcceptCmd ?? "").trim();
    try {
      await onSubmit({
        decision_id: decision.id,
        option_id: selectedOption.id,
        action: selectedOption.action,
        ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
        apply_ledger_rule: hasLedgerRule ? applyLedgerRule : false,
        ...(shouldPatchAcceptCmd
          ? {
              contract_update: {
                contract_patch: { accept_cmd: trimmedAcceptCmd },
                affected_stages: ["accept"],
                accept_files_hash: "auto",
              },
            }
          : {}),
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="decision">
      <div className="decision-head">
        <span className="ico-chip ask">
          <WarnCircleIcon />
        </span>
        <div className="decision-head-t">
          <div className="decision-title-row">
            <b>需要你决定</b>
            {decision.updated_at ? <span className="decision-sync-tag">已按讨论同步</span> : null}
          </div>
          <span className="muted">
            {CATEGORY_LABEL[decision.category] ?? decision.category} ·{" "}
            {fmtTime(decision.updated_at ?? decision.created_at)} ·{" "}
            {translateReasonSummary(decision.reason)}
          </span>
        </div>
      </div>
      <div className="decision-q">
        <MarkdownContent text={displayQuestion} />
        {hasRawTechTokens ? (
          <details style={{ marginTop: "6px", fontSize: "12px" }} className="muted">
            <summary style={{ cursor: "pointer" }}>展开技术详情</summary>
            <div className="mono" style={{ marginTop: "4px", whiteSpace: "pre-wrap" }}>
              {`category=${decision.category} | reason=${decision.reason}${
                isDispatchError ? "\n相关配置：workflows.yaml / roster.yaml / roles.yaml" : ""
              }\n${decision.question}`}
            </div>
          </details>
        ) : null}
      </div>
      {dispatchDiag.kind === "needs_config" ? (
        <div className="decision-config-guide" data-decision-config-guide="needs_config">
          <div>
            <b>{dispatchDiag.headline}</b>
            <p>{dispatchDiag.nextStepHint}</p>
          </div>
          <div className="decision-config-actions">
            <button
              type="button"
              className="btn btn-sm btn-light"
              onClick={() =>
                store.openConfigForBlockedTask(decision.task_id, dispatchDiag.primaryAction)
              }
            >
              {dispatchDiag.primaryAction.label}
            </button>
            {dispatchDiag.secondaryAction ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  store.openConfigForBlockedTask(decision.task_id, dispatchDiag.secondaryAction!)
                }
              >
                {dispatchDiag.secondaryAction.label}
              </button>
            ) : null}
          </div>
        </div>
      ) : dispatchDiag.kind === "ready_to_resume" ? (
        <div className="decision-config-guide is-ready" data-decision-config-guide="ready">
          <div>
            <b>{dispatchDiag.badgeLabel}</b>
            <p>{dispatchDiag.nextStepHint}</p>
          </div>
        </div>
      ) : null}
      <div className="options">
        {decision.options.map((opt) => {
          const checked = opt.id === selectedOption?.id;
          return (
            <label key={opt.id} className="option">
              <input
                type="radio"
                name={`opt-${decision.id}`}
                value={opt.id}
                checked={checked}
                onChange={() => handleSelectOption(opt.id)}
              />
              <div>
                <div className="opt-label">
                  {opt.recommended ? <span className="rec">推荐</span> : null}
                  <span>{opt.label}</span>
                  <span
                    className={opt.action === "return_external" ? "opt-act is-warn" : "opt-act"}
                    data-action={opt.action}
                    title={ACTION_DESC[opt.action]}
                  >
                    {ACTION_LABEL[opt.action]}
                  </span>
                  <span className="mono muted" style={{ fontSize: "11px" }}>
                    {opt.action}
                  </span>
                  <span
                    className={
                      opt.action === "return_external" ? "opt-act-desc is-warn" : "opt-act-desc"
                    }
                  >
                    {opt.target_stage
                      ? `进入${stageMeta(opt.target_stage).label}`
                      : ACTION_DESC[opt.action]}
                  </span>
                </div>
                {opt.cost_note ? <div className="opt-effect">{opt.cost_note}</div> : null}
                {opt.ledger_rule ? (
                  <div className="opt-effect muted">可选账本规则：{opt.ledger_rule}</div>
                ) : null}
              </div>
            </label>
          );
        })}
      </div>

      {hasLedgerRule ? (
        <label className="ledger-check">
          <input
            type="checkbox"
            checked={applyLedgerRule}
            onChange={(e) => setApplyLedgerRule((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>同时将长期规则「{ledgerRuleText}」写入决策账本（ledger）</span>
        </label>
      ) : null}

      {showAcceptCmdEditor ? (
        <div style={{ marginTop: "10px" }}>
          <label
            htmlFor="decision-accept-cmd"
            className="muted"
            style={{ display: "block", fontSize: "12px", marginBottom: "4px" }}
          >
            修正验收命令（可选）
          </label>
          <input
            id="decision-accept-cmd"
            type="text"
            className="input mono"
            data-decision-accept-cmd="true"
            placeholder={'例如：node -e "console.log(1)"'}
            value={acceptCmdDraft}
            onChange={(e) => setAcceptCmdDraft((e.currentTarget as HTMLInputElement).value)}
          />
          <p className="muted" style={{ fontSize: "11.5px", margin: "4px 0 0" }}>
            若原 `accept_cmd` 存在语法或启动错误，可直接在此修正；提交时将自动更新契约并刷新
            accept_files_hash 后从 accept 阶段继续。
          </p>
        </div>
      ) : null}

      <div style={{ marginTop: "10px" }}>
        <textarea
          rows={2}
          className="input decision-note-in"
          aria-label="补充说明（可选）"
          placeholder="补充拍板理由或下轮执行指令（选填，确认后写入 decisions.md）"
          value={rationale}
          onChange={(e) => setRationale((e.currentTarget as HTMLTextAreaElement).value)}
        />
      </div>

      {selectedOption ? (
        <div className="decision-exec-hint">
          {resumeBlockedByConfig
            ? "当前阶段执行配置尚未补齐，请先点击上方按钮前往设置或工作流配置就绪后再恢复任务（也可选择取消任务）。"
            : selectedOption.action === "resume"
              ? `点击下方按钮将写入 decisions.md，并立即唤醒任务${
                  targetStageLabel ? `进入「${targetStageLabel}」` : "继续执行"
                }。`
              : `${ACTION_DESC[selectedOption.action]}（将写入 decisions.md）。`}
        </div>
      ) : null}

      <div className="decision-actions">
        <button
          type="button"
          className="btn btn-light"
          disabled={!selectedOption || submitting || resumeBlockedByConfig}
          onClick={() => void handleConfirm()}
        >
          {submitting
            ? "提交中..."
            : dispatchDiag.kind === "ready_to_resume" && selectedOption?.action === "resume"
              ? "恢复原卡"
              : "确认执行"}
        </button>
        {onOpenResolve ? (
          <button type="button" className="btn" onClick={onOpenResolve}>
            开对话讨论
          </button>
        ) : null}
        {receiptFailureEscalation ? (
          <button
            type="button"
            className="btn"
            onClick={() =>
              store.openConfigForBlockedTask(decision.task_id, {
                view: "lineup",
                label: "前往工作流切换底座",
              })
            }
          >
            前往工作流切换底座
          </button>
        ) : null}
      </div>
    </section>
  );
}

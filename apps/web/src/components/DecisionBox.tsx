import { useState } from "react";
import type { DecisionAction, PendingDecision } from "@kiln/protocol/web";
import type { BootstrapTask, SubmitDecisionPayload } from "../api/types";
import { fmtTime, stageMeta } from "../state/format";
import { diagnoseDispatchErrorCard } from "../state/readiness";
import { useKilnStore } from "../state/store";
import { buildDecisionBrief } from "./decisionBrief";
import { WarnCircleIcon } from "./Icons";
import { MarkdownContent } from "./MarkdownContent";

const ACTION_LABEL: Record<DecisionAction, string> = {
  resume: "继续推进",
  return_external: "转交外部",
  finish: "直接完成",
  cancel: "取消",
};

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

  const brief = buildDecisionBrief(decision);
  const isDispatchError = brief.rawCategory === "dispatch_error";
  const hasStructuredLead = Boolean(brief.plainSummary || brief.backgroundDetail);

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
            {brief.categoryLabel} · {fmtTime(decision.updated_at ?? decision.created_at)}
            {brief.headerReasonTag ? ` · ${brief.headerReasonTag}` : ""}
          </span>
        </div>
      </div>

      <div className="decision-q">
        {brief.plainSummary ? (
          <div className="decision-plain-callout" role="note">
            <div className="decision-section-label is-plain">用大白话来说</div>
            <MarkdownContent text={brief.plainSummary} />
          </div>
        ) : null}

        {brief.backgroundDetail ? (
          <div className="decision-context-block">
            <div className="decision-section-label">前因与详细说明</div>
            <MarkdownContent text={brief.backgroundDetail} />
          </div>
        ) : null}

        <div className="decision-question-block">
          {hasStructuredLead ? (
            <div className="decision-section-label">现在需要你确认 / 操作</div>
          ) : null}
          <MarkdownContent text={brief.displayQuestion} />
        </div>

        {brief.hasRawTechTokens ? (
          <details className="decision-tech-fold muted">
            <summary>展开技术详情</summary>
            <div className="mono decision-tech-raw">
              {`category=${decision.category} | reason=${decision.reason}${
                isDispatchError ? "\n相关配置：workflows.yaml / roster.yaml" : ""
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
                </div>
                <div className="opt-consequence-row">
                  <span
                    className={opt.action === "return_external" ? "opt-act is-warn" : "opt-act"}
                    data-action={opt.action}
                    title={ACTION_DESC[opt.action]}
                  >
                    {ACTION_LABEL[opt.action]}
                  </span>
                  <span
                    className={
                      opt.action === "return_external" ? "opt-act-desc is-warn" : "opt-act-desc"
                    }
                  >
                    {opt.target_stage
                      ? `确认后进入「${stageMeta(opt.target_stage).label}」阶段`
                      : ACTION_DESC[opt.action]}
                  </span>
                  <span className="opt-act-code mono">{opt.action}</span>
                </div>
                {opt.cost_note ? (
                  <div className="opt-effect">
                    <MarkdownContent text={opt.cost_note} />
                  </div>
                ) : null}
                {opt.ledger_rule ? (
                  <div className="opt-effect muted">可选长期规则：{opt.ledger_rule}</div>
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
        <div className="decision-accept-cmd-wrap">
          <label htmlFor="decision-accept-cmd" className="decision-accept-cmd-label muted">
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
          <p className="decision-accept-cmd-hint muted">
            若原验收命令存在语法或启动错误，可直接在此修正；提交时会自动更新契约并重跑「真实验收」。
          </p>
        </div>
      ) : null}

      <div className="decision-note-wrap">
        <textarea
          rows={2}
          className="input decision-note-in"
          aria-label="补充说明（可选）"
          placeholder="补充你的决定理由或给下一轮的具体要求（选填，确认后会一并记录）"
          value={rationale}
          onChange={(e) => setRationale((e.currentTarget as HTMLTextAreaElement).value)}
        />
      </div>

      {selectedOption ? (
        <div className="decision-exec-hint">
          {resumeBlockedByConfig
            ? "当前阶段执行配置尚未补齐，请先点击上方按钮前往设置或工作流配置就绪后再恢复任务（也可选择取消任务）。"
            : selectedOption.action === "resume"
              ? `点击「确认执行」后，系统会记录你的选择并立即恢复任务${
                  targetStageLabel ? `，进入「${targetStageLabel}」阶段` : "继续执行"
                }。`
              : `${ACTION_DESC[selectedOption.action]}（确认后会记录本次决定）。`}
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

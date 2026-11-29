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
  need_decision: "需要人工拍板",
  plan_decision: "方案待决",
  research_decision: "调研待决",
  upstream_cancelled: "前置任务已取消",
  budget_exceeded: "预算超限拦截",
  advisor_guardrail_escalation: "顾问护栏升级",
};

function translateReasonSummary(reason: string): string {
  if (/Missing reviewer RECEIPT\.md/i.test(reason)) return "独立审查阶段未产出合规回执";
  if (/Missing verifier RECEIPT\.md/i.test(reason)) return "真实验收阶段未产出合规回执";
  if (/Missing advisor PLAN RECEIPT\.md/i.test(reason)) return "方案阶段未产出合规回执";
  if (/Missing researcher RECEIPT\.md/i.test(reason)) return "调研阶段未产出合规回执";
  if (/Missing .*RECEIPT\.md/i.test(reason)) return "当前阶段未产出合规回执";
  if (reason === "dispatch_error") return "执行配置尚未就绪";
  return reason;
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
  onSubmit: (payload: SubmitDecisionPayload) => Promise<boolean>;
  onOpenResolve?: () => void;
}

export function DecisionBox({ decision, task, onSubmit, onOpenResolve }: DecisionBoxProps) {
  const { store, state } = useKilnStore();
  const defaultOptId =
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "";
  const optionsSig = decision.options
    .map((o) => `${o.id}:${o.action}:${o.target_stage ?? ""}:${o.recommended ? 1 : 0}`)
    .join("|");

  const [selectedOptionId, setSelectedOptionId] = useState<string>(defaultOptId);
  const [applyLedgerRule, setApplyLedgerRule] = useState<boolean>(false);
  const [rationale, setRationale] = useState<string>(decision.resolution_summary ?? "");
  const [submitting, setSubmitting] = useState<boolean>(false);

  const syncKey = `${decision.id}|${decision.updated_at ?? ""}|${decision.resolution_summary ?? ""}|${optionsSig}`;
  const [lastSyncKey, setLastSyncKey] = useState<string>(syncKey);
  if (syncKey !== lastSyncKey) {
    setLastSyncKey(syncKey);
    setSelectedOptionId(defaultOptId);
    setApplyLedgerRule(false);
    setRationale(decision.resolution_summary ?? "");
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
    decision.category === "stage_failure_escalation" && /RECEIPT|receipt/i.test(decision.reason);
  const hasRawTechTokens =
    /roles\.yaml|dispatch_error|stage_failure_escalation|Missing .*RECEIPT\.md/i.test(
      `${decision.question} ${decision.reason} ${decision.category}`,
    );

  const handleSelectOption = (optionId: string): void => {
    setSelectedOptionId(optionId);
    setApplyLedgerRule(false);
  };

  const handleConfirm = async (): Promise<void> => {
    if (!selectedOption || submitting) return;
    setSubmitting(true);
    try {
      await onSubmit({
        decision_id: decision.id,
        option_id: selectedOption.id,
        action: selectedOption.action,
        ...(rationale.trim() ? { rationale: rationale.trim() } : {}),
        apply_ledger_rule: hasLedgerRule ? applyLedgerRule : false,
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
        <MarkdownContent text={decision.question} />
        {hasRawTechTokens ? (
          <details style={{ marginTop: "6px", fontSize: "12px" }} className="muted">
            <summary style={{ cursor: "pointer" }}>展开底层技术详情</summary>
            <div className="mono" style={{ marginTop: "4px", whiteSpace: "pre-wrap" }}>
              {`category=${decision.category} | reason=${decision.reason}\n${decision.question}`}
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

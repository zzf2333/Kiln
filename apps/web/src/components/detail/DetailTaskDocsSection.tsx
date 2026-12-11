import type { ReactNode } from "react";
import type { TaskAttachment, TaskDetailResponse } from "../../api/types";
import { MarkdownContent } from "../MarkdownContent";
import { fmtTime, isSafeHttpUrl, stageMeta } from "../../state/format";
import { formatFastForwardReasonLabel } from "./detailGovernanceHelpers";
import { LedgerFold } from "./LedgerFold";

export interface DetailTaskDocsSectionProps {
  detail: TaskDetailResponse;
  hasAnyRuns: boolean;
  leadingFold?: ReactNode;
  onOpenAttachment: (att: TaskAttachment) => void;
}

export function DetailTaskDocsSection({
  detail,
  hasAnyRuns,
  leadingFold,
  onOpenAttachment,
}: DetailTaskDocsSectionProps) {
  const { card, state: taskState, brief, decisions, ledgerProposals, dualSynthesis } = detail;
  const hasResearch = Boolean(detail.research && detail.research.trim().length > 0);
  const hasPlan = Boolean(detail.plan && detail.plan.trim().length > 0);
  const taskAttachmentUrl = (att: TaskAttachment): string =>
    `/api/tasks/${encodeURIComponent(card.id)}/attachments/${encodeURIComponent(att.id)}`;

  return (
    <section className="ledger-section v7-archive-section" aria-label="产出与方案文档">
      <div className="v7-sec-bar">
        <span className="v7-sec-title">工程文档、会话总览与流转归档</span>
        <span className="v7-sec-sub">长文档与全轮次会话默认收起，点击即在当前台账内展开</span>
      </div>

      <div className="v7-archive-frame">
        {leadingFold}

        {/* 立项说明 BRIEF.md（尚未派发任何轮次时默认展开方便阅读，已有执行轮次时默认收起） */}
        <LedgerFold foldId="brief" title="立项说明（BRIEF.md）" defaultOpen={!hasAnyRuns}>
          <div className="ledger-doc-sheet">
            <MarkdownContent text={brief || card.contract.goal} />
          </div>
        </LedgerFold>

        {hasResearch ? (
          <LedgerFold foldId="research" title="技术调研报告（RESEARCH.md）">
            <div className="ledger-doc-sheet">
              <MarkdownContent text={detail.research!} />
            </div>
          </LedgerFold>
        ) : null}

        {hasPlan ? (
          <LedgerFold foldId="plan" title="技术实施方案（PLAN.md）">
            <div className="ledger-doc-sheet">
              <MarkdownContent text={detail.plan!} />
            </div>
          </LedgerFold>
        ) : null}

        {dualSynthesis || detail.planCandidateA || detail.planCandidateB ? (
          <section aria-label="双脑候选方案对照">
            <LedgerFold
              foldId="dual-candidates"
              defaultOpen={dualSynthesis?.status === "awaiting_decision"}
              forceOpen={dualSynthesis?.status === "awaiting_decision"}
              title={`查看双脑候选方案对照（PLAN_CANDIDATE_A vs B${
                dualSynthesis?.candidates.length
                  ? ` · ${dualSynthesis.candidates.map((c) => `${c.brain}:${c.model ?? c.agent}`).join(" / ")}`
                  : ""
              }）`}
            >
              <div className="ledger-doc-sheet ledger-candidates-grid">
                {detail.planCandidateA ? (
                  <div className="ledger-candidate-col">
                    <div className="mono muted v7-cand-cap">Brain A (PLAN_CANDIDATE_A.md)</div>
                    <MarkdownContent text={detail.planCandidateA} />
                  </div>
                ) : null}
                {detail.planCandidateB ? (
                  <div className="ledger-candidate-col">
                    <div className="mono muted v7-cand-cap">Brain B (PLAN_CANDIDATE_B.md)</div>
                    <MarkdownContent text={detail.planCandidateB} />
                  </div>
                ) : null}
              </div>
            </LedgerFold>
          </section>
        ) : null}

        {detail.attachments && detail.attachments.length > 0 ? (
          <section className="ledger-subsection" aria-label="任务附件截图">
            <div className="ledger-doc-title v7-att-head">
              附件截图（{detail.attachments.length}）
            </div>
            <div className="att-grid">
              {detail.attachments.map((att) => (
                <button
                  key={att.id}
                  type="button"
                  className="att-thumb"
                  title={`点击预览 ${att.filename}`}
                  onClick={() => onOpenAttachment(att)}
                >
                  <img src={taskAttachmentUrl(att)} alt={att.filename} />
                  <span>{att.filename}</span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <LedgerFold
          foldId="contract"
          title={`交付契约 · v${taskState.contractVersion}`}
          rightMeta={`${card.workspace_mode === "host_scoped" ? "本机白名单" : "可改范围"} · ${card.contract.scope.length} 项`}
        >
          <div className="ledger-doc-sheet">
            <dl className="ledger-kv-dl">
              <div>
                <dt>目标</dt>
                <dd>{card.contract.goal}</dd>
              </div>
              <div>
                <dt>交付终点与动作</dt>
                <dd>
                  {card.contract.end}（{card.contract.deliver.mode}
                  {card.contract.deliver.cmd ? `: ${card.contract.deliver.cmd}` : ""}）
                </dd>
              </div>
              <div>
                <dt>验收命令</dt>
                <dd className="mono">{card.contract.accept_cmd}</dd>
              </div>
              <div>
                <dt>{card.workspace_mode === "host_scoped" ? "本机白名单路径" : "可改范围"}</dt>
                <dd className="mono v7-scope-dd">{card.contract.scope.join("\n")}</dd>
              </div>
              {card.contract.non_goals && card.contract.non_goals.length > 0 ? (
                <div>
                  <dt>明确不做</dt>
                  <dd>{card.contract.non_goals.join("；")}</dd>
                </div>
              ) : null}
              {card.workflow?.pm_rationale ? (
                <div>
                  <dt>PM 排兵理由</dt>
                  <dd>{card.workflow.pm_rationale}</dd>
                </div>
              ) : null}
              {card.external_ref ? (
                <div>
                  <dt>GitHub 关联</dt>
                  <dd className="row v7-ext-links">
                    {card.external_ref.issue_number ? (
                      card.external_ref.issue_url && isSafeHttpUrl(card.external_ref.issue_url) ? (
                        <a
                          href={card.external_ref.issue_url}
                          target="_blank"
                          rel="noreferrer"
                          className="mono"
                        >
                          Issue #{card.external_ref.issue_number}
                        </a>
                      ) : (
                        <span className="mono">Issue #{card.external_ref.issue_number}</span>
                      )
                    ) : null}
                    {card.external_ref.pr_number ? (
                      card.external_ref.pr_url && isSafeHttpUrl(card.external_ref.pr_url) ? (
                        <a
                          href={card.external_ref.pr_url}
                          target="_blank"
                          rel="noreferrer"
                          className="mono"
                        >
                          PR #{card.external_ref.pr_number}
                        </a>
                      ) : (
                        <span className="mono">PR #{card.external_ref.pr_number}</span>
                      )
                    ) : null}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>
        </LedgerFold>

        {decisions || (detail.stateEvents && detail.stateEvents.length > 0) ? (
          <LedgerFold
            foldId="events-log"
            title="决定与流转记录"
            rightMeta={`${detail.stateEvents?.length ?? 0} 条状态事件`}
          >
            <div className="ledger-doc-sheet">
              {detail.stateEvents && detail.stateEvents.length > 0 ? (
                <div className={`log${decisions ? " v7-log-spaced" : ""}`}>
                  {detail.stateEvents
                    .slice()
                    .reverse()
                    .slice(0, 12)
                    .map((ev, idx) => (
                      <div key={idx} className="log-item">
                        <span className="mono">{fmtTime(ev.at)}</span>
                        <span>
                          <b>{ev.type}</b>
                          {ev.type === "workflow_patched"
                            ? ` · 保留前缀 ${ev.preserved_prefix_steps} 步 → ${stageMeta(ev.resume_stage).label}（${ev.rationale}）`
                            : ev.type === "subtasks_spawned"
                              ? ` · 裂变 ${ev.child_task_ids.length} 张子卡 (${ev.child_task_ids.join(", ")}) → 集成屏障 ${stageMeta(ev.resume_stage).label}`
                              : ev.type === "stage_fast_forwarded"
                                ? ` · 跳过 ${stageMeta(ev.skipped_stage).label} → ${stageMeta(ev.to_stage).label} (${formatFastForwardReasonLabel(ev.reason)})`
                                : ev.type === "contract_tests_locked"
                                  ? ` · 锁定 ${ev.test_files.length} 个红灯考卷测试 (${ev.test_files.join(", ")})`
                                  : `${"reason" in ev && ev.reason ? ` · ${ev.reason}` : ""}${"stage" in ev && ev.stage ? ` · ${stageMeta(ev.stage).label}` : ""}`}
                        </span>
                      </div>
                    ))}
                </div>
              ) : null}
              {decisions ? <div className="code">{decisions}</div> : null}
            </div>
          </LedgerFold>
        ) : null}

        {ledgerProposals.length > 0 ? (
          <LedgerFold
            foldId="ledger-proposals"
            title="待确认账本提议（未入账）"
            rightMeta={`${ledgerProposals.length} 条`}
          >
            <div className="ledger-doc-sheet">
              <div className="log">
                {ledgerProposals.map((p) => (
                  <div key={p.id} className="log-item">
                    <span className="mono">{p.role}</span>
                    <span>{p.rule}</span>
                  </div>
                ))}
              </div>
            </div>
          </LedgerFold>
        ) : null}
      </div>
    </section>
  );
}

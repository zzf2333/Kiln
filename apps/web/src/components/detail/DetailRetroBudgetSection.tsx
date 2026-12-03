import { useEffect, useRef, useState } from "react";
import { triggerTaskRetro, updateTaskLimits } from "../../api/client";
import type { TaskDetailResponse } from "../../api/types";
import { MarkdownContent } from "../MarkdownContent";
import { fmtTokens, fmtUsd, stageMeta } from "../../state/format";
import type { KilnWebStore } from "../../state/store";
import { DetailPrFeedbackSection } from "./DetailPrFeedbackSection";

export interface ContextWindowSnapshot {
  usedTokens: number;
  contextWindowTokens: number;
  percent: number;
  at: string;
}

export interface DetailRetroBudgetSectionProps {
  detail: TaskDetailResponse;
  store: KilnWebStore;
  runsCount: number;
  returnedCount: number;
  taskCostUsd: number;
  taskSavedUsd: number;
  contextWindowInfo: ContextWindowSnapshot | null;
}

export function DetailRetroBudgetSection({
  detail,
  store,
  runsCount,
  returnedCount,
  taskCostUsd,
  taskSavedUsd,
  contextWindowInfo,
}: DetailRetroBudgetSectionProps) {
  const { card, state: taskState } = detail;
  const [retroLoading, setRetroLoading] = useState<null | "deterministic" | "ai">(null);
  const [retroError, setRetroError] = useState<string | null>(null);
  const [showRetroMd, setShowRetroMd] = useState(false);

  const [budgetInput, setBudgetInput] = useState("");
  const [budgetSaving, setBudgetSaving] = useState(false);

  const mountedRef = useRef(true);
  const activeCardIdRef = useRef(card.id);
  const retroReqSeqRef = useRef(0);
  const budgetReqSeqRef = useRef(0);
  activeCardIdRef.current = card.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setBudgetInput(card.limits.max_cost_usd !== undefined ? String(card.limits.max_cost_usd) : "");
  }, [card.id, card.limits.max_cost_usd]);

  useEffect(() => {
    retroReqSeqRef.current += 1;
    budgetReqSeqRef.current += 1;
    setRetroLoading(null);
    setRetroError(null);
    setShowRetroMd(false);
    setBudgetSaving(false);
  }, [card.id]);

  return (
    <section className="ledger-section ledger-governance-tail">
      <div className="ledger-budget-strip">
        <div className="ledger-sec-bar">
          <span className="ledger-sec-title">资源水位与预算治理</span>
          <span className="mono muted">
            执行 {runsCount} 次 · 返工 {returnedCount} / {card.limits.review_rounds} · 累计{" "}
            {fmtTokens(detail.usage.totalTokens)} tok ({fmtUsd(taskCostUsd)})
          </span>
        </div>

        <div className="ledger-meters-grid">
          <div className="ctx-meter" aria-label="上下文窗口水位">
            {contextWindowInfo ? (
              <>
                <div className="ctx-row">
                  <span>上下文水位</span>
                  <span className="mono">
                    {fmtTokens(contextWindowInfo.usedTokens)} /{" "}
                    {fmtTokens(contextWindowInfo.contextWindowTokens)}（{contextWindowInfo.percent}
                    %）
                  </span>
                </div>
                <div className="meter">
                  <i
                    className={
                      contextWindowInfo.percent >= 85
                        ? "bad"
                        : contextWindowInfo.percent >= 70
                          ? "warn"
                          : "ok"
                    }
                    style={{ width: `${contextWindowInfo.percent}%` }}
                  />
                </div>
              </>
            ) : (
              <div className="ctx-row">
                <span>上下文水位</span>
                <span className="muted">等待执行器上报上下文水位</span>
              </div>
            )}
            <div className="ctx-row">
              <span className="muted">
                缓存读 {fmtTokens(detail.usage.cachedInputTokens)} · 写{" "}
                {fmtTokens(detail.usage.cacheWriteTokens ?? 0)}
              </span>
              <span className="mono ctx-ok-val">净省 {fmtUsd(taskSavedUsd)}</span>
            </div>
          </div>

          <div className="ctx-meter" aria-label="单卡 USD 预算">
            <div className="ctx-row">
              <span>单卡 USD 预算</span>
              <span className="mono">
                {fmtUsd(detail.budget?.spent_usd ?? taskCostUsd)} /{" "}
                {detail.budget?.limit_usd != null
                  ? fmtUsd(detail.budget.limit_usd)
                  : card.limits.max_cost_usd !== undefined
                    ? fmtUsd(card.limits.max_cost_usd)
                    : "不限"}
              </span>
            </div>
            {detail.budget?.limit_usd != null || card.limits.max_cost_usd !== undefined ? (
              <div className="meter">
                <i
                  className={
                    detail.budget?.level === "exceeded"
                      ? "bad"
                      : detail.budget?.level === "warning"
                        ? "warn"
                        : "ok"
                  }
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (detail.budget?.ratio ?? taskCostUsd / (card.limits.max_cost_usd || 1)) *
                          100,
                      ),
                    )}%`,
                  }}
                />
              </div>
            ) : null}
            <div style={{ display: "flex", gap: "6px", marginTop: "6px", alignItems: "center" }}>
              <input
                type="number"
                step="0.01"
                min={0.01}
                placeholder="不限 (USD)"
                aria-label="单卡 USD 预算上限"
                className="input mono input-sm"
                style={{ width: "120px" }}
                value={budgetInput}
                onChange={(e) => setBudgetInput((e.currentTarget as HTMLInputElement).value)}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={budgetSaving}
                onClick={async () => {
                  const trimmed = budgetInput.trim();
                  const val = trimmed ? Number(trimmed) : null;
                  if (val !== null && (!Number.isFinite(val) || val <= 0)) {
                    store.showToast("请输入大于 0 的 USD 金额或留空不限");
                    return;
                  }
                  const reqCardId = card.id;
                  const seq = ++budgetReqSeqRef.current;
                  const isCurrent = () =>
                    mountedRef.current &&
                    activeCardIdRef.current === reqCardId &&
                    budgetReqSeqRef.current === seq;
                  setBudgetSaving(true);
                  try {
                    await updateTaskLimits(reqCardId, { max_cost_usd: val });
                    if (!isCurrent()) return;
                    await store.loadTaskDetail(reqCardId);
                    if (!isCurrent()) return;
                    store.showToast(
                      val === null ? "已清除单卡 USD 上限" : `已更新单卡上限为 $${val.toFixed(2)}`,
                    );
                  } catch (err) {
                    if (!isCurrent()) return;
                    store.showToast(err instanceof Error ? err.message : String(err));
                  } finally {
                    if (isCurrent()) setBudgetSaving(false);
                  }
                }}
              >
                {budgetSaving ? "保存中…" : "更新上限"}
              </button>
            </div>
          </div>
        </div>
      </div>

      {detail.retro ||
      taskState.status === "done" ||
      taskState.status === "cancelled" ||
      taskState.status === "external" ? (
        <section className="retro-card" aria-label="任务复盘（RETRO）">
          <div className="retro-card-head">
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h4>任务复盘（RETRO）</h4>
              {detail.retro?.report.high_signal ? (
                <span className="chip chip-warn">高信号任务</span>
              ) : detail.retro ? (
                <span className="chip">常规归档</span>
              ) : null}
              {detail.retro ? (
                <span className="chip">
                  {detail.retro.report.mode === "ai_enriched" ? "AI 深度归因" : "0-Token 确定性"}
                </span>
              ) : null}
            </div>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={retroLoading !== null}
                onClick={async () => {
                  const reqCardId = card.id;
                  const seq = ++retroReqSeqRef.current;
                  const isCurrent = () =>
                    mountedRef.current &&
                    activeCardIdRef.current === reqCardId &&
                    retroReqSeqRef.current === seq;
                  setRetroLoading("deterministic");
                  setRetroError(null);
                  try {
                    await triggerTaskRetro(reqCardId, false);
                    if (!isCurrent()) return;
                    await store.loadTaskDetail(reqCardId);
                  } catch (err) {
                    if (!isCurrent()) return;
                    setRetroError(err instanceof Error ? err.message : String(err));
                  } finally {
                    if (isCurrent()) setRetroLoading(null);
                  }
                }}
              >
                {retroLoading === "deterministic" ? "分析中…" : "刷新确定性复盘（0 Token）"}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-light"
                disabled={retroLoading !== null}
                onClick={async () => {
                  const reqCardId = card.id;
                  const seq = ++retroReqSeqRef.current;
                  const isCurrent = () =>
                    mountedRef.current &&
                    activeCardIdRef.current === reqCardId &&
                    retroReqSeqRef.current === seq;
                  setRetroLoading("ai");
                  setRetroError(null);
                  try {
                    await triggerTaskRetro(reqCardId, true);
                    if (!isCurrent()) return;
                    await store.loadTaskDetail(reqCardId);
                  } catch (err) {
                    if (!isCurrent()) return;
                    setRetroError(err instanceof Error ? err.message : String(err));
                  } finally {
                    if (isCurrent()) setRetroLoading(null);
                  }
                }}
              >
                {retroLoading === "ai" ? "AI 归因中…" : "运行 AI 深度归因"}
              </button>
            </div>
          </div>

          {retroError ? <p className="retro-err">{retroError}</p> : null}

          {detail.retro ? (
            <>
              <p className="retro-summary">{detail.retro.report.summary}</p>
              {detail.retro.report.signals.length > 0 ? (
                <div className="retro-signals">
                  {detail.retro.report.signals.map((sig) => (
                    <span key={sig} className="chip">
                      {sig}
                    </span>
                  ))}
                </div>
              ) : null}

              <div className="retro-metrics">
                <span>
                  执行轮次 <b className="mono">{detail.retro.report.metrics.total_runs}</b>
                </span>
                <span>
                  返工 <b className="mono">{detail.retro.report.metrics.rework_rounds}</b>
                </span>
                <span>
                  升级 <b className="mono">{detail.retro.report.metrics.escalations_count}</b>
                </span>
                <span>
                  验收打回 <b className="mono">{detail.retro.report.metrics.accept_failures}</b>
                </span>
                {(detail.retro.report.metrics.dispatch_failures ?? 0) > 0 ? (
                  <>
                    <span>
                      启动前派发阻断{" "}
                      <b className="mono">{detail.retro.report.metrics.dispatch_failures}</b>
                    </span>
                    <span>
                      人工恢复{" "}
                      <b className="mono">{detail.retro.report.metrics.human_decisions ?? 0}</b>
                    </span>
                  </>
                ) : null}
                <span>
                  花费 <b className="mono">{fmtUsd(detail.retro.report.metrics.total_cost_usd)}</b>
                </span>
              </div>

              {detail.retro.report.attributions.length > 0 ? (
                <ul className="retro-attr-list">
                  {detail.retro.report.attributions.map((attr, idx) => {
                    const catLabel =
                      attr.category === "intake_contract"
                        ? "立项契约"
                        : attr.category === "recon_plan"
                          ? "调研方案"
                          : attr.category === "model_fit"
                            ? "模型匹配"
                            : attr.category === "context_cache"
                              ? "缓存上下文"
                              : "空间工程规范";
                    return (
                      <li key={`${attr.category}-${idx}`} className="retro-attr-item">
                        <span className="chip">{catLabel}</span>
                        <span className="retro-attr-stage muted">
                          最早可防：{stageMeta(attr.earliest_preventable_stage).label}
                        </span>
                        <span className="retro-attr-text">{attr.summary}</span>
                        <span className="mono muted retro-attr-ev" title={attr.evidence}>
                          {attr.evidence}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {detail.retro.markdown ? (
                <div className="retro-md-wrap">
                  <button
                    type="button"
                    className="btn-link"
                    onClick={() => setShowRetroMd((v) => !v)}
                  >
                    {showRetroMd ? "收起 RETRO.md 全文" : "展开 RETRO.md 全文"}
                  </button>
                  {showRetroMd ? (
                    <div className="ledger-doc-sheet" style={{ marginTop: "8px" }}>
                      <MarkdownContent text={detail.retro.markdown} />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : (
            <p className="muted" style={{ fontSize: "12.5px" }}>
              尚未生成复盘报告，点击上方按钮可立即生成 0-Token 确定性归因或冷只读 AI 深度分析。
            </p>
          )}
        </section>
      ) : null}

      <DetailPrFeedbackSection detail={detail} store={store} />
    </section>
  );
}

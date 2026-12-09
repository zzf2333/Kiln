import { useState } from "react";
import { RefreshIcon } from "../components/Icons";
import { ViewFrame } from "../components/ViewFrame";
import { UsageAgentModelTable } from "../components/usage/UsageAgentModelTable";
import { UsageStageEfficiencySection } from "../components/usage/UsageStageEfficiencySection";
import { UsageTaskRankingSection } from "../components/usage/UsageTaskRankingSection";
import { fmtTokens, fmtUsd } from "../state/format";
import {
  computeGrandSavedUsd,
  computeGrandTotalCostUsd,
  extractEffectiveQuotas,
} from "../state/pricing";
import { useKilnStore } from "../state/store";
import { rollupTopLevelTasks } from "../state/task-rollup";

type UsagePeriod = "day" | "week" | "month" | "all";

const USAGE_PERIODS: ReadonlyArray<[UsagePeriod, string]> = [
  ["day", "今日"],
  ["week", "本周"],
  ["month", "本月"],
  ["all", "全部"],
];

function matchUsagePeriod(iso: string, period: UsagePeriod): boolean {
  if (period === "all") return true;
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return true;
  const diffDays = (Date.now() - ts) / 86_400_000;
  if (period === "day") return diffDays <= 1;
  if (period === "week") return diffDays <= 7;
  return diffDays <= 31;
}

export function UsageView() {
  const { store, state } = useKilnStore();
  const [usagePeriod, setUsagePeriod] = useState<UsagePeriod>("all");

  const {
    usage,
    budget,
    pricing,
    pricingSyncBusy,
    providerUsage,
    providerStatuses,
    ratesByTask,
    liveTotals,
    tasks,
    pendingDecisions,
  } = state;

  const parentIds = new Set<string>();
  for (const t of tasks) {
    if (t.parent_id) parentIds.add(t.parent_id);
  }
  const rolledUp = rollupTopLevelTasks(tasks, pendingDecisions, ratesByTask, pricing);

  const totalCostUsd =
    Object.keys(usage.byModel).length > 0
      ? computeGrandTotalCostUsd(usage, pricing)
      : (liveTotals?.costUsd ?? usage.costUsd);
  const savedUsd = computeGrandSavedUsd(usage, pricing);
  const totalCacheWrite = usage.cacheWriteTokens ?? 0;
  const totalUncachedIn = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const cacheHitRate =
    usage.inputTokens > 0 ? Math.round((usage.cachedInputTokens / usage.inputTokens) * 100) : 0;

  const totalTokensSafe = Math.max(
    1,
    totalUncachedIn + usage.cachedInputTokens + totalCacheWrite + usage.outputTokens,
  );
  const pctIn = (totalUncachedIn / totalTokensSafe) * 100;
  const pctRead = (usage.cachedInputTokens / totalTokensSafe) * 100;
  const pctWrite = (totalCacheWrite / totalTokensSafe) * 100;
  const pctOut = (usage.outputTokens / totalTokensSafe) * 100;

  const runningLeaves = tasks.filter(
    (t) => t.status === "running" && !parentIds.has(t.id) && t.kind !== "epic",
  );
  const runningReqCount = rolledUp.filter(
    (r) => r.effectiveStatus !== "cancelled" && r.hasLiveWork,
  ).length;
  const ratesSum = Object.values(ratesByTask).reduce(
    (sum, r) => sum + (Number.isFinite(r) ? r : 0),
    0,
  );
  const totalRate = Math.round(
    Object.keys(ratesByTask).length > 0 ? ratesSum : (liveTotals?.tokPerSec ?? 0),
  );

  const liveRateByAgent: Record<string, number> = {};
  for (const t of runningLeaves) {
    const r = ratesByTask[t.id] ?? 0;
    if (r > 0 && t.agent) {
      liveRateByAgent[t.agent] = (liveRateByAgent[t.agent] ?? 0) + r;
    }
  }

  const statusByProvider = new Map(providerStatuses.map((p) => [p.provider_id, p]));
  const quotas = extractEffectiveQuotas(providerStatuses, providerUsage);
  const agentNames = Array.from(new Set([...Object.keys(usage.byAgent), ...Object.keys(quotas)]));

  const rankedTasks = rolledUp
    .filter(
      (r) =>
        r.effectiveStatus !== "cancelled" &&
        r.rolledUpTokens.total_tokens > 0 &&
        matchUsagePeriod(r.effectiveUpdatedAt, usagePeriod),
    )
    .map((r) => ({
      task: r.task,
      effectiveStatus: r.effectiveStatus,
      totalTokens: r.rolledUpTokens.total_tokens,
      cost: r.rolledUpCostUsd,
      sliceCount: r.children.length,
    }))
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 10);

  const maxRankedCost = rankedTasks.length ? Math.max(rankedTasks[0]!.cost, 0.01) : 1;
  const periodLabel = USAGE_PERIODS.find(([k]) => k === usagePeriod)?.[1] ?? "全部";
  const softWarnPct = Math.round((budget?.soft_warning_ratio ?? 0.8) * 100);
  const hasGlobalBudget = Boolean(
    budget && (budget.daily.limit_usd !== null || budget.monthly.limit_usd !== null),
  );

  return (
    <ViewFrame
      left={
        <>
          <h1 className="tb-title">用量与费用</h1>
          <span className="tb-sub">按 API 标价折算（入·读·写·出）· 不伪造官方余额</span>
        </>
      }
      right={
        <>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={pricingSyncBusy}
            onClick={() => void store.syncPricing({ force: true })}
          >
            <RefreshIcon />
            <span>{pricingSyncBusy ? "同步中…" : "同步单价"}</span>
          </button>
          <div className="seg" role="group" aria-label="统计区间">
            {USAGE_PERIODS.map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={usagePeriod === k ? "on" : ""}
                onClick={() => setUsagePeriod(k)}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      }
    >
      <div className="page usage-v7-page">
        <div className="usage-v7-shell">
          <div className="v7-u-frame">
            <dl className="stats v7-u-kpi-strip">
              <div className="stat">
                <dt>折算总费用</dt>
                <dd>{fmtUsd(totalCostUsd)}</dd>
                <p>按 API 标价折算（含缓存写溢价）</p>
              </div>
              <div className="stat">
                <dt>Token 合计</dt>
                <dd>{fmtTokens(usage.totalTokens)}</dd>
                {usage.totalTokens > 0 ? (
                  <div className="v7-tok-bar" aria-hidden="true">
                    {pctIn > 0 ? <i className="seg-in" style={{ width: `${pctIn}%` }} /> : null}
                    {pctRead > 0 ? (
                      <i className="seg-read" style={{ width: `${pctRead}%` }} />
                    ) : null}
                    {pctWrite > 0 ? (
                      <i className="seg-write" style={{ width: `${pctWrite}%` }} />
                    ) : null}
                    {pctOut > 0 ? <i className="seg-out" style={{ width: `${pctOut}%` }} /> : null}
                  </div>
                ) : null}
                <p>
                  新 {fmtTokens(totalUncachedIn)} · 读 {fmtTokens(usage.cachedInputTokens)} · 写{" "}
                  {fmtTokens(totalCacheWrite)} · 出 {fmtTokens(usage.outputTokens)}
                </p>
              </div>
              <div className="stat">
                <dt>缓存命中率</dt>
                <dd>{cacheHitRate}%</dd>
                <div className="v7-hit-bar" aria-hidden="true">
                  <i style={{ width: `${Math.min(100, cacheHitRate)}%` }} />
                </div>
                <p className="v7-u-kpi-saved">缓存省下约 {fmtUsd(savedUsd)}（已扣写溢价）</p>
              </div>
              <div className="stat">
                <dt>当前输出</dt>
                <dd className={totalRate > 0 ? "v7-u-live-val" : ""}>
                  {totalRate} <span className="v7-u-kpi-unit">tok/s</span>
                </dd>
                <p>{runningReqCount} 个任务在跑</p>
              </div>
            </dl>

            <section className="budget-card v7-u-budget-band" aria-label="USD 预算水位">
              <div className="v7-u-budget-head">
                <div className="v7-u-budget-copy">
                  <h3>USD 预算水位与熔断</h3>
                  <p className="v7-u-budget-sub">
                    基于已落盘 usage_turns 账本折算（软预警 {softWarnPct}%，
                    {budget?.exclude_subscription_providers
                      ? "已排除包月订阅 Provider"
                      : "含全部已计价 Provider"}
                    ）
                  </p>
                </div>
                <button
                  type="button"
                  className="v7-u-ghost-btn"
                  onClick={() => store.go("settings", { settingsTab: "limits" })}
                >
                  {hasGlobalBudget ? "调整限额" : "前往配置限额与熔断"}
                </button>
              </div>

              {hasGlobalBudget && budget ? (
                <div className="budget-grid">
                  {[
                    { key: "daily", label: "当日预算", item: budget.daily },
                    { key: "monthly", label: "当月预算", item: budget.monthly },
                  ].map(({ key, label, item }) => {
                    const pct =
                      item.ratio !== null ? Math.min(100, Math.round(item.ratio * 100)) : 0;
                    const badgeText =
                      item.level === "exceeded"
                        ? "已熔断"
                        : item.level === "warning"
                          ? "预警"
                          : "正常";
                    const meterClass =
                      item.level === "exceeded" ? "bad" : item.level === "warning" ? "warn" : "ok";
                    return (
                      <div key={key} className="budget-item">
                        <div className="budget-item-row">
                          <strong>{label}</strong>
                          <span className={`chip budget-badge budget-${item.level}`}>
                            {item.limit_usd !== null ? badgeText : "未设上限"}
                          </span>
                        </div>
                        <div className="budget-item-row mono v7-u-budget-vals">
                          <span>{fmtUsd(item.spent_usd)}</span>
                          <span className="v7-u-budget-limit">
                            {item.limit_usd !== null
                              ? `/ ${fmtUsd(item.limit_usd)} (${pct}%)`
                              : "/ 不限制"}
                          </span>
                        </div>
                        {item.limit_usd !== null ? (
                          <div className="meter">
                            <i className={meterClass} style={{ width: `${pct}%` }} />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="v7-u-budget-empty">
                  <span>
                    尚未配置全局每日或每月 USD 上限；开启后可在达到 {softWarnPct}% 软预警或 100%
                    时自动熔断。
                  </span>
                </div>
              )}
            </section>
          </div>

          <UsageAgentModelTable
            usage={usage}
            pricing={pricing}
            agentNames={agentNames}
            totalCostUsd={totalCostUsd}
            liveRateByAgent={liveRateByAgent}
            quotas={quotas}
            statusByProvider={statusByProvider}
            onOpenPricingSettings={() => store.go("settings", { settingsTab: "pricing" })}
          />

          <UsageStageEfficiencySection
            byStage={usage.byStage}
            warmSessionStats={usage.warmSessionStats}
          />

          <UsageTaskRankingSection
            rankedTasks={rankedTasks}
            maxRankedCost={maxRankedCost}
            totalCostUsd={totalCostUsd}
            periodLabel={periodLabel}
            onOpenTask={(id) => store.openTask(id)}
            onOpenPricingSettings={() => store.go("settings", { settingsTab: "pricing" })}
          />

          <p className="footnote">
            所有费用一律按 API 标价折算：新输入 × 输入单价 + 缓存读 × 缓存单价 + 缓存写 ×
            写缓存单价（Claude 默认 1.25×） + 输出 × 输出单价。若后端未提供订阅额度窗口数据，仅显示
            API 折算费用。
          </p>
        </div>
      </div>
    </ViewFrame>
  );
}

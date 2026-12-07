import { Fragment } from "react";
import type { PricingConfig } from "@kiln/protocol/web";
import type { ProviderQuotaWindow, ProviderRuntimeStatus, UsageSnapshot } from "../../api/types";
import { fmtResetLocalExact, fmtTokens, fmtUsd } from "../../state/format";
import {
  computeAgentCostUsd,
  computeBucketCostUsd,
  computeBucketSavedUsd,
  formatModelPricingSummary,
  quotaClassName,
} from "../../state/pricing";
import { ProviderAvatar } from "../ProviderAvatar";

export interface UsageAgentModelTableProps {
  usage: UsageSnapshot;
  pricing: PricingConfig | null;
  agentNames: string[];
  totalCostUsd: number;
  liveRateByAgent: Record<string, number>;
  quotas: Record<string, ProviderQuotaWindow>;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  onOpenPricingSettings: () => void;
}

function resolveAgentTone(agent: string): "pi" | "agy" | "codex" | "claude" {
  const lower = agent.toLowerCase();
  if (/\bpi\b/.test(lower) || lower.startsWith("pi-") || lower.startsWith("pi_")) return "pi";
  if (lower.includes("agy") || lower.includes("antigravity") || lower.includes("gemini")) {
    return "agy";
  }
  if (lower.includes("codex") || lower === "cx") return "codex";
  return "claude";
}

function hitBarToneClass(hitPctNum: number | null): string {
  if (hitPctNum === null) return "";
  if (hitPctNum < 40) return "is-bad";
  if (hitPctNum < 70) return "is-warn";
  return "";
}

export function UsageAgentModelTable({
  usage,
  pricing,
  agentNames,
  totalCostUsd,
  liveRateByAgent,
  quotas,
  statusByProvider,
  onOpenPricingSettings,
}: UsageAgentModelTableProps) {
  const hasAnyData = agentNames.length > 0 || Object.keys(usage.byModel).length > 0;
  const agentShareRows =
    totalCostUsd > 0
      ? agentNames
          .map((agent) => {
            const cost = computeAgentCostUsd(agent, usage, pricing);
            return {
              agent,
              cost,
              pct: Math.max(0, Math.round((cost / totalCostUsd) * 100)),
            };
          })
          .filter((item) => item.cost > 0)
      : [];

  const renderHitMetric = (inputTokens: number, cachedTokens: number, savedUsd: number | null) => {
    const hitNum = inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 100) : null;
    return (
      <span className="v7-u-hit-cell">
        {hitNum !== null ? (
          <span className="v7-u-mini-bar" aria-hidden="true">
            <i className={hitBarToneClass(hitNum)} style={{ width: `${Math.min(100, hitNum)}%` }} />
          </span>
        ) : null}
        <span>{hitNum !== null ? `${hitNum}%` : "—"}</span>
        {savedUsd !== null && savedUsd > 0 ? (
          <span className="v7-u-saved-val">· {fmtUsd(savedUsd)}</span>
        ) : null}
      </span>
    );
  };

  return (
    <section className="v7-u-section" aria-label="按 Agent 与模型明细">
      <div className="v7-u-bar">
        <div className="v7-u-bar-left">
          <h3>按 Agent 与模型</h3>
          <span className="v7-u-bar-sub">含缓存命中率、净省费用与实时配额/单价对照</span>
        </div>
        <div className="v7-u-bar-right">
          <button type="button" className="v7-u-ghost-btn" onClick={onOpenPricingSettings}>
            管理模型单价
          </button>
        </div>
      </div>

      <div className="v7-u-frame">
        {agentShareRows.length > 0 ? (
          <div className="v7-u-share-strip" aria-label="Agent 费用占比">
            <div className="v7-u-share-bar">
              {agentShareRows.map((item) => (
                <span
                  key={`share-bar-${item.agent}`}
                  className="v7-u-share-seg"
                  data-agent-tone={resolveAgentTone(item.agent)}
                  style={{ width: `${Math.max(2, (item.cost / totalCostUsd) * 100)}%` }}
                  title={`${item.agent}: ${fmtUsd(item.cost)} (${item.pct}%)`}
                />
              ))}
            </div>
            <div className="v7-u-share-legend">
              {agentShareRows.map((item) => (
                <span key={`share-leg-${item.agent}`} className="v7-u-share-item">
                  <i
                    className="v7-u-share-dot"
                    data-agent-tone={resolveAgentTone(item.agent)}
                    aria-hidden="true"
                  />
                  <span className="v7-u-share-name">{item.agent}</span>
                  <span className="mono">
                    {fmtUsd(item.cost)} ({item.pct}%)
                  </span>
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {!hasAnyData ? (
          <p className="v7-u-empty-cell">暂无已记录的回合用量</p>
        ) : (
          <div className="v7-table-scroll">
            <table className="ut v7-ut">
              <thead>
                <tr>
                  <th>Agent / 模型</th>
                  <th>实时</th>
                  <th>新输入</th>
                  <th>缓存读</th>
                  <th>缓存写</th>
                  <th>输出</th>
                  <th>命中 · 净省</th>
                  <th>费用</th>
                  <th>额度 / 单价（入·读·写·出）</th>
                </tr>
              </thead>
              <tbody>
                {agentNames.map((agent) => {
                  const bucket = usage.byAgent[agent] ?? {
                    inputTokens: 0,
                    cachedInputTokens: 0,
                    cacheWriteTokens: 0,
                    outputTokens: 0,
                    totalTokens: 0,
                    costUsd: 0,
                  };
                  const uncached = Math.max(0, bucket.inputTokens - bucket.cachedInputTokens);
                  const cacheWrite = bucket.cacheWriteTokens ?? 0;
                  const agentCost = computeAgentCostUsd(agent, usage, pricing);
                  const agentCostPct =
                    totalCostUsd > 0 && agentCost > 0
                      ? Math.round((agentCost / totalCostUsd) * 100)
                      : null;
                  const liveRate = Math.round(liveRateByAgent[agent] ?? 0);
                  const quota = quotas[agent];
                  const provStatus = statusByProvider.get(agent);
                  const isCooldown = provStatus?.status === "cooldown";
                  const modelMap = usage.byAgentModel?.[agent] ?? {};
                  const modelEntries = Object.entries(modelMap);
                  const agentSaved = modelEntries.reduce(
                    (sum, [mName, mBucket]) =>
                      sum +
                      (pricing?.models[mName] ? computeBucketSavedUsd(mName, mBucket, pricing) : 0),
                    0,
                  );

                  return (
                    <Fragment key={`agent-group-${agent}`}>
                      <tr key={`agent-${agent}`} className="agent">
                        <td>
                          <span className="v7-u-agent-cell">
                            <ProviderAvatar providerId={agent} />
                            <span>{agent}</span>
                            {agentCostPct !== null ? (
                              <span className="v7-u-share-pill">{agentCostPct}%</span>
                            ) : null}
                            {quota?.note ? (
                              <span className="v7-u-agent-note">{quota.note}</span>
                            ) : null}
                          </span>
                        </td>
                        <td className={liveRate > 0 ? "live" : ""}>
                          {liveRate > 0 ? `${liveRate} tok/s` : "—"}
                        </td>
                        <td>{fmtTokens(uncached)}</td>
                        <td>{fmtTokens(bucket.cachedInputTokens)}</td>
                        <td>{fmtTokens(cacheWrite)}</td>
                        <td>{fmtTokens(bucket.outputTokens)}</td>
                        <td>
                          {renderHitMetric(
                            bucket.inputTokens,
                            bucket.cachedInputTokens,
                            modelEntries.length > 0 ? agentSaved : null,
                          )}
                        </td>
                        <td className="v7-u-cost-strong">{fmtUsd(agentCost)}</td>
                        <td>
                          {isCooldown ? (
                            <span className="chip chip-ask">
                              429 冷却中
                              {provStatus?.cooldown_until
                                ? ` · ${fmtResetLocalExact(provStatus.cooldown_until)}`
                                : ""}
                            </span>
                          ) : quota ? (
                            <div className="quota-cell">
                              <span className="v7-u-quota-label">
                                {quota.label}
                                {quota.resetAt
                                  ? ` · ${fmtResetLocalExact(quota.resetAt)} 重置`
                                  : ""}
                              </span>
                              <div className="quota">
                                <i
                                  className={quotaClassName(quota.usedRatio)}
                                  style={{ width: `${Math.round(quota.usedRatio * 100)}%` }}
                                />
                              </div>
                              <span className="v7-u-quota-pct">
                                {Math.round(quota.usedRatio * 100)}%
                              </span>
                            </div>
                          ) : (
                            <span className="muted v7-u-pricing-cell">无订阅窗口数据</span>
                          )}
                        </td>
                      </tr>
                      {modelEntries.map(([mName, mBucket]) => {
                        const p = pricing?.models[mName];
                        const mUncached = Math.max(
                          0,
                          mBucket.inputTokens - mBucket.cachedInputTokens,
                        );
                        const mWrite = mBucket.cacheWriteTokens ?? 0;
                        const mSaved = p ? computeBucketSavedUsd(mName, mBucket, pricing) : null;
                        return (
                          <tr key={`am-${agent}-${mName}`} className="model">
                            <td>{mName}</td>
                            <td>—</td>
                            <td>{fmtTokens(mUncached)}</td>
                            <td>{fmtTokens(mBucket.cachedInputTokens)}</td>
                            <td>{fmtTokens(mWrite)}</td>
                            <td>{fmtTokens(mBucket.outputTokens)}</td>
                            <td>
                              {renderHitMetric(
                                mBucket.inputTokens,
                                mBucket.cachedInputTokens,
                                mSaved,
                              )}
                            </td>
                            <td className="v7-u-cost-strong">
                              {fmtUsd(computeBucketCostUsd(mName, mBucket, pricing))}
                            </td>
                            <td className="v7-u-pricing-cell">
                              {p ? (
                                formatModelPricingSummary(mName, p)
                              ) : (
                                <button
                                  type="button"
                                  className="link"
                                  onClick={onOpenPricingSettings}
                                >
                                  未配置单价 · 补录
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </Fragment>
                  );
                })}

                {(!usage.byAgentModel || Object.keys(usage.byAgentModel).length === 0) &&
                  Object.entries(usage.byModel).map(([mName, mBucket]) => {
                    const p = pricing?.models[mName];
                    const mUncached = Math.max(0, mBucket.inputTokens - mBucket.cachedInputTokens);
                    const mWrite = mBucket.cacheWriteTokens ?? 0;
                    const mSaved = p ? computeBucketSavedUsd(mName, mBucket, pricing) : null;
                    return (
                      <tr key={`model-${mName}`} className="model">
                        <td>{mName}</td>
                        <td>—</td>
                        <td>{fmtTokens(mUncached)}</td>
                        <td>{fmtTokens(mBucket.cachedInputTokens)}</td>
                        <td>{fmtTokens(mWrite)}</td>
                        <td>{fmtTokens(mBucket.outputTokens)}</td>
                        <td>
                          {renderHitMetric(mBucket.inputTokens, mBucket.cachedInputTokens, mSaved)}
                        </td>
                        <td className="v7-u-cost-strong">
                          {fmtUsd(computeBucketCostUsd(mName, mBucket, pricing))}
                        </td>
                        <td className="v7-u-pricing-cell">
                          {p ? (
                            formatModelPricingSummary(mName, p)
                          ) : (
                            <button type="button" className="link" onClick={onOpenPricingSettings}>
                              未配置单价 · 补录
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

import type { UsageSnapshot } from "../../api/types";
import { fmtUsd, stageMeta } from "../../state/format";

export interface UsageStageEfficiencySectionProps {
  byStage?: UsageSnapshot["byStage"];
  warmSessionStats?: UsageSnapshot["warmSessionStats"];
}

export function UsageStageEfficiencySection({
  byStage,
  warmSessionStats,
}: UsageStageEfficiencySectionProps) {
  const stageEntries = byStage ? Object.entries(byStage) : [];
  const totalStageCost = stageEntries.reduce((sum, [, b]) => sum + Math.max(0, b.costUsd), 0);
  const maxStageCost = stageEntries.reduce(
    (max, [, b]) => (b.costUsd > max ? b.costUsd : max),
    0.01,
  );
  const totalRuns = stageEntries.reduce((sum, [, b]) => sum + b.runCount, 0);
  const totalReused = stageEntries.reduce((sum, [, b]) => sum + b.reusedRunCount, 0);
  const totalIn = stageEntries.reduce((sum, [, b]) => sum + b.inputTokens, 0);
  const totalCached = stageEntries.reduce((sum, [, b]) => sum + b.cachedInputTokens, 0);
  const totalSaved = stageEntries.reduce((sum, [, b]) => sum + (b.cacheNetSavedUsd ?? 0), 0);
  const avgHitPct = totalIn > 0 ? Math.round((totalCached / totalIn) * 100) : null;

  return (
    <section className="v7-u-section" aria-label="阶段缓存与热复用效率">
      <div className="v7-u-bar">
        <div className="v7-u-bar-left">
          <h3>阶段缓存与热复用效率</h3>
          <span className="v7-u-bar-sub">
            按已落盘回合快照统计（分阶段 Run 复用比、缓存命中与费用）
          </span>
        </div>
        {warmSessionStats && warmSessionStats.totalImplementRuns > 0 ? (
          <span className="v7-warm-summary-pill mono">
            implement 热复用 {warmSessionStats.reusedImplementRuns}/
            {warmSessionStats.totalImplementRuns} 次 · 热命中 {warmSessionStats.warmCacheHitRate}%{" "}
            vs 冷命中 {warmSessionStats.coldCacheHitRate}%
          </span>
        ) : null}
      </div>

      <div className="v7-u-frame">
        {stageEntries.length > 0 ? (
          <div className="v7-table-scroll">
            <table className="v7-stage-table">
              <thead>
                <tr>
                  <th>阶段</th>
                  <th>Run 数</th>
                  <th>热复用</th>
                  <th>缓存命中率</th>
                  <th>缓存净省</th>
                  <th>费用</th>
                </tr>
              </thead>
              <tbody>
                {stageEntries.map(([stageName, bucket]) => {
                  const meta = stageMeta(stageName);
                  const hitNum =
                    bucket.inputTokens > 0
                      ? Math.round((bucket.cachedInputTokens / bucket.inputTokens) * 100)
                      : null;
                  const costSharePct = Math.min(
                    100,
                    Math.round((Math.max(0, bucket.costUsd) / Math.max(maxStageCost, 0.01)) * 100),
                  );
                  const barTone =
                    hitNum === null ? "" : hitNum < 40 ? "is-bad" : hitNum < 70 ? "is-warn" : "";
                  return (
                    <tr key={`stage-${stageName}`}>
                      <td>
                        <span className="v7-stage-cell">
                          <i className="v7-stage-dot" data-stage={stageName} aria-hidden="true" />
                          <span className="v7-stage-label">{meta.label}</span>
                          <code className="v7-stage-key mono">{stageName}</code>
                        </span>
                      </td>
                      <td>{bucket.runCount}</td>
                      <td>
                        {bucket.reusedRunCount > 0 ? (
                          <span className="v7-warm-pill">{bucket.reusedRunCount}</span>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td>
                        <span className="v7-u-hit-cell">
                          {hitNum !== null ? (
                            <span className="v7-u-mini-bar" aria-hidden="true">
                              <i
                                className={barTone}
                                style={{ width: `${Math.min(100, hitNum)}%` }}
                              />
                            </span>
                          ) : null}
                          <span>{hitNum !== null ? `${hitNum}%` : "—"}</span>
                        </span>
                      </td>
                      <td className={(bucket.cacheNetSavedUsd ?? 0) > 0 ? "v7-u-saved-val" : ""}>
                        {(bucket.cacheNetSavedUsd ?? 0) > 0
                          ? fmtUsd(bucket.cacheNetSavedUsd ?? 0)
                          : "—"}
                      </td>
                      <td>
                        <span className="v7-stage-cost-cell">
                          <span className="v7-cost-micro-bar" aria-hidden="true">
                            <i style={{ width: `${costSharePct}%` }} />
                          </span>
                          <span className="v7-u-cost-strong">{fmtUsd(bucket.costUsd)}</span>
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td>合计（{stageEntries.length} 阶段）</td>
                  <td>{totalRuns}</td>
                  <td>{totalReused > 0 ? totalReused : "—"}</td>
                  <td>{avgHitPct !== null ? `均值 ${avgHitPct}%` : "—"}</td>
                  <td className={totalSaved > 0 ? "v7-u-saved-val" : ""}>
                    {totalSaved > 0 ? fmtUsd(totalSaved) : "—"}
                  </td>
                  <td>{fmtUsd(totalStageCost)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <p className="v7-u-empty-cell">尚无分阶段缓存观测数据（执行新 Run 后自动记录）</p>
        )}
      </div>
    </section>
  );
}

import type { TaskStatus } from "@kiln/protocol/web";
import type { BootstrapTask } from "../../api/types";
import { STATUS_CHIP, fmtTokens, fmtUsd } from "../../state/format";

export interface RankedTaskUsage {
  task: BootstrapTask;
  cost: number;
  totalTokens?: number;
  effectiveStatus?: TaskStatus;
  sliceCount?: number;
}

export interface UsageTaskRankingSectionProps {
  rankedTasks: RankedTaskUsage[];
  maxRankedCost: number;
  totalCostUsd: number;
  periodLabel: string;
  onOpenTask: (taskId: string) => void;
  onOpenPricingSettings: () => void;
}

export function UsageTaskRankingSection({
  rankedTasks,
  maxRankedCost,
  totalCostUsd,
  periodLabel,
  onOpenTask,
  onOpenPricingSettings,
}: UsageTaskRankingSectionProps) {
  return (
    <section className="v7-u-section" aria-label="按任务费用排行">
      <div className="v7-u-bar">
        <div className="v7-u-bar-left">
          <h3>按任务（含裂变切片累计消耗，与任务详情一致）</h3>
          <span className="v7-period-chip">区间：{periodLabel} · Top 10</span>
        </div>
        <div className="v7-u-bar-right">
          <button type="button" className="v7-u-ghost-btn" onClick={onOpenPricingSettings}>
            设置 → 模型单价
          </button>
        </div>
      </div>

      <div className="v7-u-frame">
        {rankedTasks.length > 0 ? (
          rankedTasks.map(({ task, cost, totalTokens, effectiveStatus, sliceCount }, index) => {
            const [statusText, statusClass] = STATUS_CHIP[effectiveStatus ?? task.status];
            const displayTokens = totalTokens ?? task.tokens.total_tokens;
            const barWidthPct = Math.min(
              100,
              Math.round((cost / Math.max(maxRankedCost, 0.01)) * 100),
            );
            const sharePct =
              totalCostUsd > 0 ? Math.min(100, Math.round((cost / totalCostUsd) * 100)) : null;

            return (
              <button
                key={task.id}
                type="button"
                className="rank-row v7-rank-row"
                onClick={() => onOpenTask(task.id)}
              >
                <span className="v7-rank-idx">{String(index + 1).padStart(2, "0")}</span>
                <span className="v7-rank-main">
                  <span className="v7-rank-title">{task.title}</span>
                  <span className="v7-rank-id mono">{task.id}</span>
                  {sliceCount && sliceCount > 0 ? (
                    <span className="chip mono">{sliceCount} 切片</span>
                  ) : null}
                  <span className={`chip ${statusClass}`}>{statusText}</span>
                </span>
                <div className="rank-bar" aria-hidden="true">
                  <i style={{ width: `${barWidthPct}%` }} />
                </div>
                <span className="mono">{fmtTokens(displayTokens)}</span>
                <span className="mono v7-rank-cost">{fmtUsd(cost)}</span>
                <span className="mono v7-rank-share">
                  {sharePct !== null ? `${sharePct}%` : "—"}
                </span>
              </button>
            );
          })
        ) : (
          <p className="v7-u-empty-cell">当前时间区间暂无任务消耗记录</p>
        )}
      </div>
    </section>
  );
}

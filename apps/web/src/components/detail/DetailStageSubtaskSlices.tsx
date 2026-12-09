import { fmtTokens, fmtUsd } from "../../state/format";
import { ArrowRightGlyph } from "./DetailStageIcons";
import type { StationCls } from "./kineticFlowTypes";
import {
  agentDotKey,
  type StageLedgerSubtaskSliceItem,
  type StageLedgerSubtaskSlices,
} from "./stageLedgerTypes";

export interface DetailStageSubtaskSlicesProps {
  slices: StageLedgerSubtaskSlices;
  ratesByTask?: Record<string, number>;
  onOpenTask?: (taskId: string) => void;
}

function sliceClsToPillClass(cls: StationCls): string {
  if (cls === "done") return "is-done";
  if (cls === "live") return "is-live";
  if (cls === "blocked" || cls === "paused-manual") return "is-ask";
  if (cls === "returned") return "is-bad";
  return "";
}

function formatSliceDependencyNote(
  item: StageLedgerSubtaskSliceItem,
  itemById: ReadonlyMap<string, StageLedgerSubtaskSliceItem>,
): string {
  if (item.dependsOnIds.length === 0) {
    return "无前置依赖";
  }
  if (item.waitingOnWaveNumbers.length > 0) {
    const pendingIds = item.dependsOnIds.filter((id) => itemById.get(id)?.cls !== "done");
    const idsText = (pendingIds.length > 0 ? pendingIds : item.dependsOnIds).join(", ");
    const waveTag = item.waitingOnWaveNumbers.map((n) => `W${n}`).join("/");
    return `等 ${waveTag} (${idsText}) 合入`;
  }
  return `前置已合入 (${item.dependsOnIds.join(", ")})`;
}

function formatExecutorShort(item: StageLedgerSubtaskSliceItem): string {
  if (item.model) {
    return `${item.agent} · ${item.model}`;
  }
  if (item.agent === "kernel" && item.cls === "todo") {
    return "待派发";
  }
  return item.agent;
}

export function DetailStageSubtaskSlices({
  slices,
  ratesByTask,
  onOpenTask,
}: DetailStageSubtaskSlicesProps) {
  const allItems = slices.waves.flatMap((w) => w.items);
  const itemById = new Map<string, StageLedgerSubtaskSliceItem>(
    allItems.map((item) => [item.task.id, item]),
  );

  return (
    <section className="band-section" aria-label="实施切片产出" data-subtask-slices-console="true">
      <div className="focus-head">
        <span className="band-eyebrow">实施切片产出</span>
        <span className="mono ledger-sub">
          {slices.doneCount}/{slices.totalCount} 已合入 · {slices.modeBadge}
        </span>
      </div>

      <div className="slice-list" role="list" aria-label="实施切片列表">
        {slices.waves.map((wave) => {
          const isParallelWave = wave.items.length > 1;
          const waveDone = wave.items.filter((it) => it.cls === "done").length;

          return (
            <div key={`wave-${wave.waveNumber}`} className="slice-wave-block">
              {isParallelWave ? (
                <div
                  className="slice-wave-subhead"
                  data-wave-number={wave.waveNumber}
                  data-wave-status={wave.status}
                >
                  <span className="slice-wave-subtag mono">W{wave.waveNumber}</span>
                  <span className="slice-wave-submode mono">并行 x{wave.items.length} 并发</span>
                  <span className="slice-wave-subcount mono">
                    {waveDone}/{wave.items.length} 已合入
                  </span>
                </div>
              ) : null}

              {wave.items.map((item) => {
                const child = item.task;
                const isBlocked = item.cls === "blocked";
                const executorShort = formatExecutorShort(item);
                const subNote =
                  isBlocked && child.waiting_reason
                    ? child.waiting_reason
                    : formatSliceDependencyNote(item, itemById);
                const rawRate = child.status === "running" ? ratesByTask?.[child.id] : undefined;
                const liveRate =
                  typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0
                    ? Math.round(rawRate)
                    : 0;
                const showSummary = Boolean(!isBlocked && child.summary);

                return (
                  <div
                    key={child.id}
                    className="slice-item"
                    role="listitem"
                    data-slice-id={child.id}
                    data-slice-status={item.cls}
                    data-wave-number={wave.waveNumber}
                  >
                    <span
                      className="slice-wave-num mono"
                      data-status={item.cls}
                      title={`第 ${wave.waveNumber} 波`}
                    >
                      W{wave.waveNumber}
                    </span>

                    <div className="slice-item-main">
                      <div className="slice-item-title" title={child.title}>
                        {child.title}
                      </div>
                      <div className="slice-item-sub">
                        <span className="slice-id mono">{child.id}</span>
                        <span className="slice-sep" aria-hidden="true">
                          ·
                        </span>
                        <span className="slice-dep mono" title={subNote}>
                          {subNote}
                        </span>
                        {showSummary ? (
                          <>
                            <span className="slice-sep" aria-hidden="true">
                              ·
                            </span>
                            <span className="slice-summary" title={child.summary}>
                              {child.summary}
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    <div className="slice-item-meta mono">
                      <span className="slice-executor" title={executorShort}>
                        <i className="agent-dot" data-agent={agentDotKey(item.agent)} />
                        <span>{executorShort}</span>
                      </span>
                      <span className="slice-cost-line">
                        <span>{fmtTokens(item.tokens)} tok</span>
                        <span>·</span>
                        <b>{fmtUsd(item.costUsd)}</b>
                        {liveRate > 0 ? (
                          <span className="slice-live-rate"> · {liveRate} tok/s</span>
                        ) : null}
                      </span>
                    </div>

                    <div className="slice-item-end">
                      <span className={`pill ${sliceClsToPillClass(item.cls)}`}>
                        {item.stageLabel}
                      </span>
                      {onOpenTask ? (
                        isBlocked ? (
                          <button
                            type="button"
                            className="tui-ghost-btn is-ask"
                            aria-label={`处理子卡 ${child.id} 裁决`}
                            onClick={() => onOpenTask(child.id)}
                          >
                            <span>裁决</span>
                            <ArrowRightGlyph />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="tui-ghost-btn"
                            aria-label={`查看子卡 ${child.id} 详情`}
                            onClick={() => onOpenTask(child.id)}
                          >
                            <span>详情</span>
                            <ArrowRightGlyph />
                          </button>
                        )
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </section>
  );
}

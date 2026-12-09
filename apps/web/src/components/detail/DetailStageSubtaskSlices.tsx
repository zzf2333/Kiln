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

const SLICE_MINI_STEPS = ["实施", "门禁", "审验", "合入"] as const;

type MiniStepState = "done" | "active" | "blocked" | "paused" | "returned" | "todo";

function sliceClsToPillClass(cls: StationCls): string {
  if (cls === "done") return "is-done";
  if (cls === "live") return "is-live";
  if (cls === "blocked" || cls === "paused-manual") return "is-ask";
  if (cls === "returned") return "is-bad";
  return "";
}

function waveStatusLabel(status: StationCls, waveNumber: number): string {
  switch (status) {
    case "done":
      return "已合入";
    case "live":
      return "进行中";
    case "blocked":
      return "待决阻塞";
    case "paused-manual":
      return "已暂停";
    case "returned":
      return "已中止";
    default:
      return waveNumber > 1 ? "等待前置波次" : "排队中";
  }
}

function resolveMiniStepState(item: StageLedgerSubtaskSliceItem, stepNum: number): MiniStepState {
  if (item.task.status === "done") return "done";
  if (item.cls === "todo" || item.miniStepIndex === 0) return "todo";
  if (stepNum < item.miniStepIndex) return "done";
  if (stepNum === item.miniStepIndex) {
    if (item.cls === "blocked") return "blocked";
    if (item.cls === "returned") return "returned";
    if (item.cls === "paused-manual") return "paused";
    return "active";
  }
  return "todo";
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

function formatExecutorLabel(item: StageLedgerSubtaskSliceItem): string {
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

  const progressPct =
    slices.totalCount > 0
      ? Math.min(100, Math.round((slices.doneCount / slices.totalCount) * 100))
      : 0;
  const allDone = slices.totalCount > 0 && slices.doneCount === slices.totalCount;
  const progressTone = allDone ? "done" : slices.waitingCount > 0 ? "blocked" : "live";

  const totalLiveRate = Math.round(
    allItems.reduce((sum, item) => {
      if (item.task.status !== "running") return sum;
      const rate = ratesByTask?.[item.task.id];
      return sum + (typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : 0);
    }, 0),
  );

  const waveProgressSub = allDone
    ? `全部 ${slices.waves.length} 波已合入父工作树`
    : [
        slices.activeWaveNumber ? `当前 W${slices.activeWaveNumber}` : null,
        slices.runningCount > 0 ? `${slices.runningCount} 运行中` : null,
        slices.waitingCount > 0 ? `${slices.waitingCount} 待决` : null,
      ]
        .filter(Boolean)
        .join(" · ") || "等待波次调度";

  return (
    <section
      className="slice-console"
      aria-label="实施阶段裂变子任务切片控制台"
      data-subtask-slices-console="true"
    >
      <div className="slice-tele-strip" data-slice-tele-strip="true">
        <div className="slice-tele-cell">
          <span className="tele-label">调度拓扑机制</span>
          <div className="tele-val">
            <span className="slice-topo-pill mono" data-mode={slices.topologyMode}>
              {slices.modeBadge}
            </span>
            <span className="tele-sub mono">
              {slices.waves.length} 波 · {slices.totalCount} 切片
            </span>
          </div>
          <p className="slice-tele-note">{slices.mechanismNote}</p>
        </div>

        <div className="slice-tele-cell">
          <span className="tele-label">波次推进进度</span>
          <div className="tele-val mono slice-progress-val">
            <span>
              {slices.doneCount}/{slices.totalCount} 已合入
            </span>
            <span className="slice-progress-track" aria-hidden="true">
              <i
                className="slice-progress-fill"
                data-tone={progressTone}
                style={{ width: `${progressPct}%` }}
              />
            </span>
            <span className="tele-sub">{progressPct}%</span>
          </div>
          <span className="tele-sub mono">{waveProgressSub}</span>
        </div>

        <div className="slice-tele-cell">
          <span className="tele-label">切片累计消耗</span>
          <div className="tele-val mono">
            <span>{fmtTokens(slices.totalTokens)} tok</span>
            <span className="slice-metric-sep">·</span>
            <span>{fmtUsd(slices.totalCostUsd)}</span>
          </div>
          <span className="tele-sub mono">
            {totalLiveRate > 0 ? (
              <span className="slice-live-rate">实时 {totalLiveRate} tok/s</span>
            ) : slices.runningCount > 0 ? (
              `${slices.runningCount} 路执行中`
            ) : (
              `累计 ${slices.totalCount} 张切片用量`
            )}
          </span>
        </div>

        <div className="slice-tele-cell">
          <span className="tele-label">父树合入出口</span>
          <div className="tele-val">
            {allDone ? (
              <span className="pill is-done">已全量合入父树</span>
            ) : slices.waitingCount > 0 ? (
              <span className="pill is-ask">{slices.waitingCount} 张切片待人工裁决</span>
            ) : (
              <span>合入汇流门控</span>
            )}
          </div>
          <p className="slice-tele-note">
            {allDone
              ? "全部合入父工作树 → 已自动唤醒 G1 验真与总审查"
              : "全部合入父工作树 → 自动唤醒 G1 验真与总审查"}
          </p>
        </div>
      </div>

      <div className="slice-waves-list">
        {slices.waves.map((wave) => {
          const waveDoneCount = wave.items.filter((it) => it.cls === "done").length;
          return (
            <div
              key={`wave-${wave.waveNumber}`}
              className="slice-wave-group"
              data-wave-number={wave.waveNumber}
              data-wave-status={wave.status}
              data-wave-mode={wave.mode}
            >
              <div className="slice-wave-head">
                <div className="slice-wave-head-left">
                  <span className="slice-wave-tag mono">W{wave.waveNumber}</span>
                  <span className="slice-wave-mode mono">
                    {wave.mode === "parallel" ? `并行 x${wave.items.length} 并发` : "串联接力"}
                  </span>
                  <span className="slice-wave-count mono">
                    {waveDoneCount}/{wave.items.length} 已合入
                  </span>
                </div>
                <span className={`pill ${sliceClsToPillClass(wave.status)}`}>
                  {waveStatusLabel(wave.status, wave.waveNumber)}
                </span>
              </div>

              <div
                className="slice-wave-rows"
                role="list"
                aria-label={`W${wave.waveNumber} 切片列表`}
              >
                {wave.items.map((item) => {
                  const child = item.task;
                  const isBlocked = item.cls === "blocked";
                  const executorText = formatExecutorLabel(item);
                  const depNote = formatSliceDependencyNote(item, itemById);
                  const rawRate = child.status === "running" ? ratesByTask?.[child.id] : undefined;
                  const liveRate =
                    typeof rawRate === "number" && Number.isFinite(rawRate) && rawRate > 0
                      ? Math.round(rawRate)
                      : 0;
                  const summaryCopy =
                    isBlocked && child.waiting_reason
                      ? child.waiting_reason
                      : (child.summary ?? "");

                  return (
                    <div
                      key={child.id}
                      className="slice-row"
                      role="listitem"
                      data-slice-id={child.id}
                      data-slice-status={item.cls}
                    >
                      <div className="slice-main">
                        <div className="slice-head-line">
                          <span
                            className="slice-status-dot"
                            data-status={item.cls}
                            aria-hidden="true"
                          />
                          <span className="slice-id mono">{child.id}</span>
                          <span className="slice-title" title={child.title}>
                            {child.title}
                          </span>
                          <span className={`pill ${sliceClsToPillClass(item.cls)}`}>
                            {item.stageLabel}
                          </span>
                        </div>

                        {summaryCopy ? (
                          <p className="slice-desc" title={summaryCopy}>
                            {summaryCopy}
                          </p>
                        ) : null}

                        <div className="slice-meta-line">
                          <div className="slice-mini-steps" aria-label="切片子闭环进度">
                            {SLICE_MINI_STEPS.map((label, idx) => {
                              const state = resolveMiniStepState(item, idx + 1);
                              return (
                                <span key={label} className="slice-mini-step-wrap">
                                  {idx > 0 ? (
                                    <span className="slice-mini-sep" aria-hidden="true">
                                      →
                                    </span>
                                  ) : null}
                                  <span className="slice-mini-step" data-state={state}>
                                    {label}
                                  </span>
                                </span>
                              );
                            })}
                          </div>
                          <span className="slice-dep-note mono" title={depNote}>
                            {depNote}
                          </span>
                        </div>
                      </div>

                      <div className="slice-usage mono">
                        <span className="slice-executor" title={executorText}>
                          <i className="agent-dot" data-agent={agentDotKey(item.agent)} />
                          <span>{executorText}</span>
                        </span>
                        <div className="slice-metrics-line">
                          <span>{fmtTokens(item.tokens)} tok</span>
                          <span>·</span>
                          <b>{fmtUsd(item.costUsd)}</b>
                          {liveRate > 0 ? (
                            <span className="slice-live-rate">{liveRate} tok/s</span>
                          ) : null}
                        </div>
                      </div>

                      {onOpenTask ? (
                        <div className="slice-actions">
                          {isBlocked ? (
                            <button
                              type="button"
                              className="btn btn-sm slice-action-btn is-ask"
                              aria-label={`处理子卡 ${child.id} 裁决`}
                              onClick={() => onOpenTask(child.id)}
                            >
                              <span>处理切片裁决</span>
                              <ArrowRightGlyph />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm slice-action-btn"
                              aria-label={`查看子卡 ${child.id} 详情`}
                              onClick={() => onOpenTask(child.id)}
                            >
                              <span>查看切片详情</span>
                              <ArrowRightGlyph />
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

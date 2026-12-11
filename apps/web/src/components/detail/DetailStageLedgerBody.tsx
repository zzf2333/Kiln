import type { TaskAttachment } from "../../api/types";
import { fmtTokens, fmtUsd } from "../../state/format";
import { useKilnLiveRates } from "../../state/store";
import { DetailStageEvidence } from "./DetailStageEvidence";
import { TerminalGlyph } from "./DetailStageIcons";
import { DetailStageSpotlight } from "./DetailStageSpotlight";
import { DetailStageSubtaskSlices } from "./DetailStageSubtaskSlices";
import type { StageLedgerGroup, StageLedgerItem } from "./stageLedgerModel";
import { agentDotKey } from "./stageLedgerTypes";

export { agentDotKey };

export interface DetailStageLedgerBodyProps {
  taskId: string;
  group: StageLedgerGroup;
  activeItem: StageLedgerItem;
  authMode: "local" | "remote";
  p2Expanded: boolean;
  filesExpanded: boolean;
  ratesByTask?: Record<string, number>;
  onOpenTask?: (taskId: string) => void;
  onSelectItem: (itemId: string) => void;
  onToggleP2: () => void;
  onToggleFiles: () => void;
  onJumpToItem: (itemId: string) => void;
  onOpenRunTui: (taskId: string, dirName: string) => void;
  onQuickSteer: (message: string, interrupt: boolean) => Promise<boolean>;
  onOpenCustomLightbox: (url: string, att: TaskAttachment) => void;
}

export function DetailStageLedgerBody({
  taskId,
  group,
  activeItem,
  authMode,
  p2Expanded,
  filesExpanded,
  ratesByTask,
  onOpenTask,
  onSelectItem,
  onToggleP2,
  onToggleFiles,
  onJumpToItem,
  onOpenRunTui,
  onQuickSteer,
  onOpenCustomLightbox,
}: DetailStageLedgerBodyProps) {
  const liveRates = useKilnLiveRates();
  const effectiveRates =
    ratesByTask && Object.keys(ratesByTask).length > 0 ? ratesByTask : liveRates.ratesByTask;
  const isRemote = authMode === "remote";
  const canOpenTui = !isRemote && activeItem.tuiSupported && Boolean(activeItem.sourceDirName);
  const tuiTooltip = isRemote
    ? "仅本机端支持打开原生 Agent TUI"
    : (activeItem.tuiPreview ?? activeItem.tuiUnavailableReason ?? "当前轮次暂不支持原生 TUI");

  const slices = group.subtaskSlices ?? null;
  const isSliceOnlySynthetic = Boolean(
    slices && activeItem.isSynthetic && group.items.length === 1,
  );

  const sliceItems = slices ? slices.waves.flatMap((w) => w.items) : [];
  const sliceTotalLiveRate = Math.round(
    sliceItems.reduce((sum, item) => {
      if (item.task.status !== "running") return sum;
      const rate = effectiveRates?.[item.task.id];
      return sum + (typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : 0);
    }, 0),
  );
  const sliceAllDone = Boolean(
    slices && slices.totalCount > 0 && slices.doneCount === slices.totalCount,
  );
  const sliceProgressPct =
    slices && slices.totalCount > 0
      ? Math.min(100, Math.round((slices.doneCount / slices.totalCount) * 100))
      : 0;
  const sliceFocusChild = slices
    ? (sliceItems.find((it) => it.cls === "blocked") ??
      sliceItems.find((it) => it.cls === "live") ??
      sliceItems.find((it) => it.cls === "paused-manual") ??
      null)
    : null;
  const sliceProgressSub = slices
    ? sliceAllDone
      ? "全部波次已合入父树"
      : [
          slices.activeWaveNumber ? `当前 W${slices.activeWaveNumber}` : null,
          slices.runningCount > 0 ? `${slices.runningCount} 运行中` : null,
          slices.waitingCount > 0 ? `${slices.waitingCount} 待决` : null,
        ]
          .filter(Boolean)
          .join(" · ") || "等待波次调度"
    : "";

  return (
    <div className="dossier-body">
      {group.items.length > 1 ? (
        <div className="round-rail" role="tablist" aria-label={`${group.label} 阶段轮次轨`}>
          <div className="round-rail-tabs">
            {group.items.map((it) => (
              <button
                key={it.id}
                type="button"
                role="tab"
                className="round-rail-btn mono"
                data-tone={it.tone}
                aria-selected={it.id === activeItem.id}
                onClick={() => onSelectItem(it.id)}
              >
                <span className="rail-dot" />
                <span>{it.tabLabel}</span>
              </button>
            ))}
          </div>
          <span className="round-rail-hint mono">{group.countText}</span>
        </div>
      ) : null}

      {isSliceOnlySynthetic && slices ? (
        <div className="tele-strip">
          <div className="tele-cell">
            <span className="tele-label">主导 Agent / 模式</span>
            <div className="tele-val">
              <span className="agent-dot" data-agent={agentDotKey(activeItem.agent)} />
              <span
                className="mono tele-agent-text"
                title={`${activeItem.agent} · ${activeItem.model}`}
              >
                {activeItem.agent} · {activeItem.model}
              </span>
            </div>
            <span className="tele-sub">
              {slices.modeBadge}（{slices.totalCount} 张子切片）
            </span>
          </div>

          <div className="tele-cell">
            <span className="tele-label">合入进度</span>
            <div className="tele-val mono">
              {slices.doneCount}/{slices.totalCount} 已合入
            </div>
            <span className="tele-sub mono">{sliceProgressSub}</span>
          </div>

          <div className="tele-cell">
            <span className="tele-label">切片累计 Token</span>
            <div className="tele-val mono">
              <span>{fmtTokens(slices.totalTokens)} tok</span>
              <span className="cache-bar">
                <i className="cache-fill" style={{ width: `${sliceProgressPct}%` }} />
              </span>
              <span className="tele-sub">{sliceProgressPct}%</span>
            </div>
            <span className="tele-sub mono">{slices.waves.length} 个执行波次</span>
          </div>

          <div className="tele-cell">
            <span className="tele-label">累计花费与速率</span>
            <div className="tele-val mono">{fmtUsd(slices.totalCostUsd)}</div>
            <span className="tele-sub mono">
              {sliceTotalLiveRate > 0 ? (
                <span className="slice-live-rate">实时 {sliceTotalLiveRate} tok/s</span>
              ) : sliceAllDone ? (
                "已唤醒 G1 验真"
              ) : (
                "合入后唤醒 G1 验真"
              )}
            </span>
          </div>

          <div className="tele-tui-cell">
            {sliceFocusChild && onOpenTask ? (
              <button
                type="button"
                className={
                  sliceFocusChild.cls === "blocked"
                    ? "btn btn-sm slice-action-btn is-ask"
                    : "btn btn-sm btn-light"
                }
                onClick={() => onOpenTask(sliceFocusChild.task.id)}
              >
                {sliceFocusChild.cls === "blocked" ? "处理待决切片" : "进入当前切片"}
              </button>
            ) : sliceAllDone ? (
              <span className="pill is-done">已合入父树</span>
            ) : (
              <span className="pill">待调度</span>
            )}
          </div>
        </div>
      ) : (
        <div className="tele-strip">
          <div className="tele-cell">
            <span className="tele-label">主导 Agent / 角色</span>
            <div className="tele-val">
              <span className="agent-dot" data-agent={agentDotKey(activeItem.agent)} />
              <span
                className="mono tele-agent-text"
                title={`${activeItem.agent} · ${activeItem.model}`}
              >
                {activeItem.agent} · {activeItem.model}
              </span>
            </div>
            <span className="tele-sub">{activeItem.roleLabel}</span>
          </div>

          <div className="tele-cell">
            <span className="tele-label">执行耗时与时段</span>
            <div className="tele-val mono">{activeItem.durationText}</div>
            <span className="tele-sub mono">{activeItem.timeRange}</span>
          </div>

          <div className="tele-cell">
            <span className="tele-label">Token 用量与缓存命中</span>
            <div className="tele-val mono">
              <span>{activeItem.tokensText}</span>
              <span className="cache-bar">
                <i className="cache-fill" style={{ width: `${activeItem.cacheHitPct}%` }} />
              </span>
              <span className="tele-sub">{activeItem.cacheHitPct}%</span>
            </div>
            <span className="tele-sub mono" title={activeItem.dirName}>
              {activeItem.dirName}
            </span>
          </div>

          <div className="tele-cell">
            <span className="tele-label">花费与事件轨迹</span>
            <div className="tele-val mono">{activeItem.costText}</div>
            <span className="tele-sub mono">
              {activeItem.eventsCount} 事件 · {activeItem.toolCalls} 工具 · {activeItem.toolFails}{" "}
              失败
            </span>
          </div>

          <div className="tele-tui-cell">
            {canOpenTui ? (
              <button
                type="button"
                className="btn btn-sm btn-light"
                title={tuiTooltip}
                onClick={() => onOpenRunTui(taskId, activeItem.sourceDirName)}
              >
                <TerminalGlyph />
                <span>打开原生 TUI</span>
              </button>
            ) : (
              <button type="button" className="btn btn-sm" disabled title={tuiTooltip}>
                <TerminalGlyph />
                <span>{activeItem.isSynthetic ? "内核步" : "无 TUI"}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {isSliceOnlySynthetic && slices ? (
        <div className="goal-band">
          <div className="goal-top">
            <span className="band-eyebrow">本轮目标</span>
            <p className="goal-copy">{activeItem.goal}</p>
          </div>
          <div className="ref-strip mono">
            <span className="ref-chip ledger-spec-v" title={slices.mechanismNote}>
              调度：{slices.modeBadge} · {slices.mechanismNote}
            </span>
            <span className="ref-chip">汇流：全部合入父工作树 → 自动唤醒 G1 验真</span>
          </div>
        </div>
      ) : (
        <div className="goal-band">
          <div className="goal-top">
            <span className="band-eyebrow">本轮目标</span>
            <p className="goal-copy">{activeItem.goal}</p>
          </div>
          <div className="ref-strip mono">
            <span className="ref-chip ledger-spec-v" title={activeItem.inputTitle}>
              输入：{activeItem.inputTitle}
            </span>
            {activeItem.inputRef && activeItem.inputRef !== activeItem.inputTitle ? (
              <span className="ref-chip" title={activeItem.inputRef}>
                依据：{activeItem.inputRef}
              </span>
            ) : null}
            {activeItem.checkpointRef ? (
              <span className="ref-chip">检查点：{activeItem.checkpointRef}</span>
            ) : null}
          </div>
        </div>
      )}

      <DetailStageSpotlight
        key={`spot-${activeItem.id}`}
        taskId={taskId}
        item={activeItem}
        p2Expanded={p2Expanded}
        onToggleP2={onToggleP2}
        onJumpToItem={onJumpToItem}
        onQuickSteer={onQuickSteer}
      />

      {slices ? (
        <DetailStageSubtaskSlices
          slices={slices}
          ratesByTask={effectiveRates}
          onOpenTask={onOpenTask}
        />
      ) : null}

      {!isSliceOnlySynthetic ? (
        <DetailStageEvidence
          key={`ev-${activeItem.id}`}
          taskId={taskId}
          item={activeItem}
          filesExpanded={filesExpanded}
          onToggleFiles={onToggleFiles}
          onJumpToItem={onJumpToItem}
          onOpenCustomLightbox={onOpenCustomLightbox}
        />
      ) : null}
    </div>
  );
}

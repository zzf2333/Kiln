import type { TaskAttachment } from "../../api/types";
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
  const isRemote = authMode === "remote";
  const canOpenTui = !isRemote && activeItem.tuiSupported && Boolean(activeItem.sourceDirName);
  const tuiTooltip = isRemote
    ? "仅本机端支持打开原生 Agent TUI"
    : (activeItem.tuiPreview ?? activeItem.tuiUnavailableReason ?? "当前轮次暂不支持原生 TUI");
  const hideSyntheticRunDetail = Boolean(
    group.subtaskSlices && activeItem.isSynthetic && group.items.length === 1,
  );

  return (
    <div className="dossier-body">
      {group.subtaskSlices ? (
        <DetailStageSubtaskSlices
          slices={group.subtaskSlices}
          ratesByTask={ratesByTask}
          onOpenTask={onOpenTask}
        />
      ) : null}

      {!hideSyntheticRunDetail ? (
        <>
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

          <DetailStageSpotlight
            key={`spot-${activeItem.id}`}
            taskId={taskId}
            item={activeItem}
            p2Expanded={p2Expanded}
            onToggleP2={onToggleP2}
            onJumpToItem={onJumpToItem}
            onQuickSteer={onQuickSteer}
          />

          <DetailStageEvidence
            key={`ev-${activeItem.id}`}
            taskId={taskId}
            item={activeItem}
            filesExpanded={filesExpanded}
            onToggleFiles={onToggleFiles}
            onJumpToItem={onJumpToItem}
            onOpenCustomLightbox={onOpenCustomLightbox}
          />
        </>
      ) : null}
    </div>
  );
}

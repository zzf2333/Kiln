import type { StageId } from "@kiln/protocol/web";
import { useState } from "react";
import type { TaskAttachment } from "../../api/types";
import { ChevronDownGlyph, TerminalGlyph } from "./DetailStageIcons";
import { agentDotKey, DetailStageLedgerBody } from "./DetailStageLedgerBody";
import type { StageLedgerModel, StageLedgerTone } from "./stageLedgerModel";

export interface DetailStageLedgerProps {
  taskId: string;
  model: StageLedgerModel;
  runsCount: number;
  openStageId: StageId | null;
  activeItemByStage: Record<string, string>;
  authMode: "local" | "remote";
  ratesByTask?: Record<string, number>;
  onOpenTask?: (taskId: string) => void;
  onToggleStage: (stageId: StageId) => void;
  onToggleCollapseAll: () => void;
  onSelectItem: (stageId: StageId, itemId: string) => void;
  onJumpToItem: (itemId: string) => void;
  onOpenRunTui: (taskId: string, dirName: string) => void;
  onQuickSteer: (message: string, interrupt: boolean) => Promise<boolean>;
  onOpenCustomLightbox: (url: string, att: TaskAttachment) => void;
}

function pillToneClass(tone: StageLedgerTone): string {
  if (tone === "done") return "is-done";
  if (tone === "live") return "is-live";
  if (tone === "blocked") return "is-ask";
  if (tone === "returned") return "is-bad";
  return "";
}

export function DetailStageLedger({
  taskId,
  model,
  runsCount,
  openStageId,
  activeItemByStage,
  authMode,
  ratesByTask,
  onOpenTask,
  onToggleStage,
  onToggleCollapseAll,
  onSelectItem,
  onJumpToItem,
  onOpenRunTui,
  onQuickSteer,
  onOpenCustomLightbox,
}: DetailStageLedgerProps) {
  const [p2ExpandedId, setP2ExpandedId] = useState<string | null>(null);
  const [filesExpandedId, setFilesExpandedId] = useState<string | null>(null);
  const isRemote = authMode === "remote";
  const totalSliceCount = model.groups.reduce(
    (sum, g) => sum + (g.subtaskSlices?.totalCount ?? 0),
    0,
  );

  return (
    <section className="stage-ledger-section" aria-label="与顶部阶段 1:1 对齐的精密台账手风琴">
      <div className="stage-ledger-bar">
        <div className="stage-ledger-bar-left">
          <span className="stage-ledger-title">
            阶段执行台账（与上方 {model.groups.length} 阶段 1:1 对齐）
          </span>
          <span className="ledger-sub mono">
            {runsCount} 轮执行{totalSliceCount > 0 ? ` · ${totalSliceCount} 裂变切片` : ""}
            按阶段归组 · 单步互斥展开
          </span>
        </div>
        <button type="button" className="btn btn-sm" onClick={onToggleCollapseAll}>
          {openStageId ? "收起当前阶段" : "展开核心阶段"}
        </button>
      </div>

      <div className="stage-ledger" data-stage-ledger="true">
        {model.groups.map((group) => {
          const isOpen = openStageId === group.stageId;
          const activeId = activeItemByStage[group.stageId] ?? group.defaultItemId;
          const activeItem = group.items.find((it) => it.id === activeId) ?? group.latestItem;
          const tuiTarget =
            activeItem.tuiSupported && activeItem.sourceDirName ? activeItem : group.tuiItem;
          const headTone =
            isOpen && !(group.subtaskSlices && activeItem.isSynthetic)
              ? activeItem.tone
              : group.tone;

          return (
            <article
              key={group.stageId}
              id={`stage-${group.stageId}`}
              className="stage-row"
              data-stage-id={group.stageId}
              data-open={isOpen ? "true" : "false"}
              data-tone={headTone}
            >
              <div className="stage-head-row">
                <button
                  type="button"
                  className="stage-col-id"
                  aria-expanded={isOpen}
                  onClick={() => onToggleStage(group.stageId)}
                >
                  <span className="stage-idx mono">{group.num}</span>
                  <span className="stage-name">{group.label}</span>
                  <span className="stage-rounds-meta mono">{group.countText}</span>
                  <span className={`pill ${pillToneClass(group.tone)}`}>{group.statusText}</span>
                </button>

                <button
                  type="button"
                  className="stage-col-summary"
                  onClick={() => onToggleStage(group.stageId)}
                >
                  <span className="agent-chip mono">
                    <i className="agent-dot" data-agent={agentDotKey(group.latestItem.agent)} />
                    <span>{group.latestItem.agent}</span>
                  </span>
                  <span className="stage-one-liner" title={group.latestItem.summary}>
                    {group.latestItem.summary}
                  </span>
                </button>

                <div className="stage-col-right">
                  <span className="stage-metrics mono">
                    {group.totalDurationText} · {group.totalTokensText} ·{" "}
                    <b>{group.totalCostText}</b>
                  </span>
                  {tuiTarget && !isRemote ? (
                    <button
                      type="button"
                      className="tui-ghost-btn mono"
                      title={tuiTarget.tuiPreview ?? "打开原生 TUI"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenRunTui(taskId, tuiTarget.sourceDirName);
                      }}
                    >
                      <TerminalGlyph />
                      <span>TUI</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="stage-chevron"
                    aria-label={`${isOpen ? "收起" : "展开"} ${group.label}`}
                    onClick={() => onToggleStage(group.stageId)}
                  >
                    <ChevronDownGlyph />
                  </button>
                </div>
              </div>

              {isOpen ? (
                <DetailStageLedgerBody
                  taskId={taskId}
                  group={group}
                  activeItem={activeItem}
                  authMode={authMode}
                  p2Expanded={p2ExpandedId === activeItem.id}
                  filesExpanded={filesExpandedId === activeItem.id}
                  ratesByTask={ratesByTask}
                  onOpenTask={onOpenTask}
                  onSelectItem={(itemId) => onSelectItem(group.stageId, itemId)}
                  onToggleP2={() =>
                    setP2ExpandedId((cur) => (cur === activeItem.id ? null : activeItem.id))
                  }
                  onToggleFiles={() =>
                    setFilesExpandedId((cur) => (cur === activeItem.id ? null : activeItem.id))
                  }
                  onJumpToItem={onJumpToItem}
                  onOpenRunTui={onOpenRunTui}
                  onQuickSteer={onQuickSteer}
                  onOpenCustomLightbox={onOpenCustomLightbox}
                />
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );
}

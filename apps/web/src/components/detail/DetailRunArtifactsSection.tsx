import { useEffect, useState } from "react";
import { fetchTaskRunRaw } from "../../api/run-raw";
import type { TaskDetailResponse, TaskRunRawResponse } from "../../api/types";
import { CheckIcon } from "../Icons";
import { MarkdownContent } from "../MarkdownContent";
import { splitFrontmatter } from "../../state/format";
import { DetailSessionOverviewFold } from "./DetailSessionOverviewFold";
import { LedgerFold } from "./LedgerFold";
import { formatRawRunEvent, isGatePassed, type NormalizedRun } from "./detailHelpers";

export interface DetailRunArtifactsSectionProps {
  detail: TaskDetailResponse;
  normalizedRuns: NormalizedRun[];
  selectedIdx: number;
  selectedRun: NormalizedRun;
  nowMs: number;
  isRemote: boolean;
  rosterNames: Record<string, { name?: string } | undefined>;
  showHandoff: boolean;
  showRawEvents: boolean;
  onToggleRawEvents: () => void;
  onSelectRun: (idx: number) => void;
  onOpenRunTui: (taskId: string, dirName: string) => void;
}

export function DetailRunArtifactsSection({
  detail,
  normalizedRuns,
  selectedIdx,
  selectedRun,
  nowMs,
  isRemote,
  rosterNames,
  showHandoff,
  showRawEvents,
  onToggleRawEvents,
  onSelectRun,
  onOpenRunTui,
}: DetailRunArtifactsSectionProps) {
  const [loadedRaw, setLoadedRaw] = useState<TaskRunRawResponse | null>(null);
  const [rawLoading, setRawLoading] = useState(false);

  const runDirName = selectedRun.raw.dirName;
  useEffect(() => {
    setLoadedRaw(null);
    setRawLoading(false);
  }, [detail.card.id, runDirName]);

  const ensureRawLoaded = (): void => {
    if (loadedRaw || rawLoading) return;
    setRawLoading(true);
    void fetchTaskRunRaw(detail.card.id, runDirName)
      .then((res) => setLoadedRaw(res))
      .catch(() => {})
      .finally(() => setRawLoading(false));
  };

  const hasHandoff = Boolean(selectedRun.raw.handoff || selectedRun.raw.hasHandoff);
  const effectiveHandoff = selectedRun.raw.handoff ?? loadedRaw?.handoff ?? null;
  const effectiveEvents = loadedRaw?.events ?? selectedRun.raw.events;
  const totalEventsCount =
    loadedRaw?.eventsCount ?? selectedRun.raw.eventsCount ?? effectiveEvents.length;

  useEffect(() => {
    if ((showHandoff || !selectedRun.raw.receipt) && hasHandoff && !effectiveHandoff) {
      ensureRawLoaded();
    }
  }, [showHandoff, selectedRun.raw.receipt, hasHandoff, effectiveHandoff]);

  useEffect(() => {
    if (showRawEvents && selectedRun.raw.eventsTruncated && !loadedRaw) {
      ensureRawLoaded();
    }
  }, [showRawEvents, selectedRun.raw.eventsTruncated, loadedRaw]);

  return (
    <section className="ledger-section">
      <div className="ledger-sec-bar">
        <span className="ledger-sec-title">本步回执、门禁记录与底层轨迹</span>
        <span className="muted" style={{ fontSize: "11.5px" }}>
          长篇正文默认收起，点击按需展开精读
        </span>
      </div>

      {selectedRun.raw.gate ? (
        <LedgerFold
          key={`${detail.card.id}-gate-${selectedRun.raw.dirName}`}
          foldId="gate"
          defaultOpen={!isGatePassed(selectedRun.raw.gate)}
          forceOpen={!isGatePassed(selectedRun.raw.gate)}
          title="Kiln 门禁执行记录（内核隔离实测 · GATE.yaml）"
          rightMeta={`exit ${selectedRun.raw.gate.accept_exit_code} · ${selectedRun.raw.gate.accept_duration_ms}ms`}
        >
          <div className="ledger-doc-sheet">
            <div className="checks">
              <div className="check">
                <CheckIcon />
                <span>Schema 与租约校验</span>
                <span className="r">{selectedRun.raw.gate.schema_ok ? "通过" : "失败"}</span>
              </div>
              <div className="check">
                <CheckIcon />
                <span>可改范围检查</span>
                <span className="r">
                  {selectedRun.raw.gate.scope_ok
                    ? "0 个越界"
                    : `${selectedRun.raw.gate.out_of_scope_paths.length} 个越界`}
                </span>
              </div>
              <div className="check">
                <CheckIcon />
                <span>冻结测试文件哈希</span>
                <span className="r">
                  {selectedRun.raw.gate.frozen_files_changed.length === 0
                    ? "一致"
                    : `${selectedRun.raw.gate.frozen_files_changed.length} 处变更${selectedRun.raw.gate.escalated_to_l2 ? "（已升轨 L2）" : ""}`}
                </span>
              </div>
              <div className="check">
                <CheckIcon />
                <span>
                  隔离环境验收命令
                  {selectedRun.raw.gate.accept_cmd ? `（${selectedRun.raw.gate.accept_cmd}）` : ""}
                </span>
                <span className="r">
                  exit {selectedRun.raw.gate.accept_exit_code} ·{" "}
                  {selectedRun.raw.gate.accept_duration_ms}ms
                </span>
              </div>
              {selectedRun.raw.gate.invariants_ok !== undefined ? (
                <div
                  className="check"
                  data-gate-invariants-row={String(selectedRun.raw.gate.invariants_ok)}
                >
                  <CheckIcon />
                  <span>契约不变量检查（0-Token 静态门禁）</span>
                  <span className="r">
                    {selectedRun.raw.gate.invariants_ok
                      ? "通过"
                      : `${selectedRun.raw.gate.invariant_failures?.length ?? 1} 项违例`}
                  </span>
                </div>
              ) : null}
            </div>
            {selectedRun.raw.gate.invariant_failures &&
            selectedRun.raw.gate.invariant_failures.length > 0 ? (
              <div className="code" style={{ marginTop: "8px" }} data-gate-invariants="failed">
                {selectedRun.raw.gate.invariant_failures.join("\n")}
              </div>
            ) : null}
            {selectedRun.raw.gate.accept_output !== undefined ? (
              selectedRun.raw.gate.accept_output === "" ? (
                <div className="code muted" style={{ marginTop: "8px" }} data-gate-output="empty">
                  （内核实测标准输出为空，命令静默退出 {selectedRun.raw.gate.accept_exit_code}）
                </div>
              ) : (
                <div className="code" style={{ marginTop: "8px" }} data-gate-output="captured">
                  {selectedRun.raw.gate.accept_output}
                </div>
              )
            ) : null}
          </div>
        </LedgerFold>
      ) : null}

      {selectedRun.raw.receipt
        ? (() => {
            const { metaLines, body } = splitFrontmatter(selectedRun.raw.receipt);
            return (
              <LedgerFold
                key={`${detail.card.id}-receipt-${selectedRun.raw.dirName}`}
                foldId="receipt"
                title="阶段回执（Agent 自报 · RECEIPT.md）"
              >
                <div className="ledger-doc-sheet">
                  <p className="muted" style={{ fontSize: "11.5px", margin: "0 0 8px" }}>
                    以下内容由执行 Agent 自行整理填写；验收命令的真实退出状态与标准输出以上方「Kiln
                    门禁执行记录」为准。
                  </p>
                  {metaLines.length > 0 ? (
                    <div className="code" style={{ marginBottom: "12px" }}>
                      {metaLines.map(([k, v]) => `${k}: ${v}`).join("\n")}
                    </div>
                  ) : null}
                  <MarkdownContent text={body} />
                </div>
              </LedgerFold>
            );
          })()
        : null}

      {hasHandoff ? (
        <LedgerFold
          key={`${detail.card.id}-handoff-${selectedRun.raw.dirName}`}
          foldId="handoff"
          title="本步交接上下文（HANDOFF.md）"
          defaultOpen={showHandoff || !selectedRun.raw.receipt}
          forceOpen={showHandoff}
          onOpenChange={(open) => {
            if (open && !effectiveHandoff) ensureRawLoaded();
          }}
        >
          <div className="ledger-doc-sheet">
            {effectiveHandoff ? (
              <MarkdownContent text={effectiveHandoff} />
            ) : (
              <p className="muted" style={{ fontSize: "12px", margin: 0 }}>
                {rawLoading ? "正在按需加载完整交接单…" : "展开后按需加载交接单正文"}
              </p>
            )}
          </div>
        </LedgerFold>
      ) : null}

      {totalEventsCount > 0 ? (
        <div className="ledger-raw-events">
          <div className="events-toggle-row">
            <span className="ledger-doc-title">执行事件流（{totalEventsCount}）</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                if (!showRawEvents && selectedRun.raw.eventsTruncated && !loadedRaw) {
                  ensureRawLoaded();
                }
                onToggleRawEvents();
              }}
            >
              {showRawEvents ? "收起原始执行事件" : `展开原始执行事件（${totalEventsCount}）`}
            </button>
          </div>
          {!showRawEvents ? (
            <p className="muted events-collapsed-hint">
              完整步骤细节默认折叠；可点击右上角「打开原生 TUI」，或按需展开原始事件流。
            </p>
          ) : rawLoading && selectedRun.raw.eventsTruncated && !loadedRaw ? (
            <p className="muted events-collapsed-hint">正在按需加载完整执行事件…</p>
          ) : (
            <div className="code" style={{ marginTop: "8px" }}>
              {effectiveEvents.map(formatRawRunEvent).join("\n")}
            </div>
          )}
        </div>
      ) : null}

      <DetailSessionOverviewFold
        detail={detail}
        normalizedRuns={normalizedRuns}
        selectedIdx={selectedIdx}
        nowMs={nowMs}
        isRemote={isRemote}
        rosterNames={rosterNames}
        onSelectRun={onSelectRun}
        onOpenRunTui={onOpenRunTui}
      />
    </section>
  );
}

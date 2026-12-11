import { useEffect, useState } from "react";
import { acceptEvidenceUrl } from "../../api/client";
import { fetchTaskRunRaw } from "../../api/run-raw";
import type { TaskAttachment, TaskRunRawResponse } from "../../api/types";
import { MarkdownContent } from "../MarkdownContent";
import { formatRawRunEvent } from "./detailHelpers";
import { ArrowRightGlyph, ImageGlyph, ShieldGlyph, ZoomInGlyph } from "./DetailStageIcons";
import { LedgerFold } from "./LedgerFold";
import type { StageLedgerItem } from "./stageLedgerModel";

export interface DetailStageEvidenceProps {
  taskId: string;
  item: StageLedgerItem;
  filesExpanded: boolean;
  onToggleFiles: () => void;
  onJumpToItem: (itemId: string) => void;
  onOpenCustomLightbox: (url: string, att: TaskAttachment) => void;
}

function relPathSafe(rel: string): string {
  return rel.replace(/[^a-zA-Z0-9._-]+/g, "-");
}

export function DetailStageEvidence({
  taskId,
  item,
  filesExpanded,
  onToggleFiles,
  onJumpToItem,
  onOpenCustomLightbox,
}: DetailStageEvidenceProps) {
  const [showRawEvents, setShowRawEvents] = useState(false);
  const [loadedRaw, setLoadedRaw] = useState<TaskRunRawResponse | null>(null);
  const [rawLoading, setRawLoading] = useState(false);

  const runDirName = item.run?.raw.dirName ?? item.sourceDirName ?? null;
  useEffect(() => {
    setLoadedRaw(null);
    setRawLoading(false);
  }, [taskId, runDirName]);

  const ensureRawLoaded = (): void => {
    if (!runDirName || loadedRaw || rawLoading) return;
    setRawLoading(true);
    void fetchTaskRunRaw(taskId, runDirName)
      .then((res) => setLoadedRaw(res))
      .catch(() => {})
      .finally(() => setRawLoading(false));
  };

  const report = item.acceptReport;
  const scenarios = item.scenarios;
  const validImages = (report?.evidence_files ?? []).filter(
    (ev) => ev.kind === "image" && ev.valid && ev.size_bytes > 0,
  );
  const nonImageFiles = (report?.evidence_files ?? []).filter(
    (ev) => ev.kind !== "image" || !ev.valid,
  );
  const hasAcceptSection = Boolean(report) || scenarios.length > 0;
  const shownPaths = filesExpanded ? item.changedPaths : item.changedPaths.slice(0, 8);
  const rawEvents = loadedRaw?.events ?? item.run?.raw.events ?? [];
  const totalEventsCount = loadedRaw?.eventsCount ?? item.run?.raw.eventsCount ?? rawEvents.length;
  const hasHandoff = Boolean(item.rawHandoff || item.hasHandoff);
  const effectiveHandoff = item.rawHandoff ?? loadedRaw?.handoff ?? null;

  return (
    <>
      {hasAcceptSection ? (
        <section className="band-section" aria-label="真实验收场景与视觉证据">
          <div className="focus-head">
            <span className="focus-title">
              <ImageGlyph />
              <span>
                黑盒验收场景（{scenarios.length} 项 · entry_mode: {item.acceptEntryMode ?? "cli"}）
              </span>
            </span>
            <div className="inline-actions">
              {report?.evidence_policy?.kind === "visual" ? (
                <span className="pill" data-accept-evidence-policy="visual">
                  视觉取证 ≥{report.evidence_policy.min_images} 图
                </span>
              ) : report?.evidence_policy?.kind === "artifacts" ? (
                <span className="pill" data-accept-evidence-policy="artifacts">
                  产物取证 ≥{report.evidence_policy.min_files} 份
                </span>
              ) : null}
              {item.jumpToFixItemId && item.tone === "returned" ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onJumpToItem(item.jumpToFixItemId!)}
                >
                  <span>{item.jumpToFixLabel ?? "定位修复轮"}</span>
                  <ArrowRightGlyph />
                </button>
              ) : null}
            </div>
          </div>

          {report?.command_error ? (
            <div className="stage-warn-line" data-accept-command-error="true">
              验收命令执行异常（{report.command_error.command}
              {typeof report.command_error.exit_code === "number"
                ? ` · exit=${report.command_error.exit_code}`
                : ""}
              ）：{report.command_error.detail}
            </div>
          ) : null}

          {scenarios.length > 0 ? (
            <div className="scenario-checklist">
              {scenarios.map((sc, idx) => (
                <div key={`${sc.name}-${idx}`} className="scenario-line">
                  <div className="scenario-top">
                    <span>{sc.name}</span>
                    <span
                      className={`pill ${sc.status === "pass" ? "is-done" : sc.status === "fail" ? "is-bad" : ""}`}
                    >
                      {sc.status.toUpperCase()}
                    </span>
                  </div>
                  {sc.note ? <p className="scenario-note">{sc.note}</p> : null}
                </div>
              ))}
            </div>
          ) : null}

          <div className="evidence-shelf">
            {report?.evidence_policy?.kind === "visual" &&
            validImages.length < report.evidence_policy.min_images ? (
              <div className="stage-warn-line" data-accept-missing-visual="true">
                尚未落盘足量有效视觉截图证据（已校验 {validImages.length} / 要求至少{" "}
                {report.evidence_policy.min_images} 张有效 PNG/JPEG/WebP）。
              </div>
            ) : null}

            {validImages.length > 0 && item.sourceDirName ? (
              <div className="accept-thumb-grid">
                {validImages.map((ev) => {
                  const url = acceptEvidenceUrl(taskId, item.sourceDirName, ev.rel_path);
                  const att: TaskAttachment = {
                    id: `ev-${relPathSafe(ev.rel_path)}`,
                    filename: ev.rel_path,
                    mime_type:
                      ev.mime_type === "image/jpeg" || ev.mime_type === "image/webp"
                        ? ev.mime_type
                        : "image/png",
                    size_bytes: Math.max(1, ev.size_bytes),
                    sha256: "verified-evidence",
                    rel_path: ev.rel_path,
                    added_at: report?.checked_at ?? new Date().toISOString(),
                  };
                  return (
                    <button
                      key={ev.rel_path}
                      type="button"
                      className="accept-thumb-btn"
                      onClick={() => onOpenCustomLightbox(url, att)}
                    >
                      <div className="thumb-frame">
                        <img className="accept-thumb-img" src={url} alt={ev.rel_path} />
                        <span className="thumb-zoom-badge mono">
                          <ZoomInGlyph />
                          <span>放大</span>
                        </span>
                      </div>
                      <div className="accept-thumb-cap">
                        <span className="accept-thumb-title mono">{ev.rel_path}</span>
                        <div className="inline-between">
                          <span className="ledger-sub mono">{ev.size_bytes} B</span>
                          <span className="pill is-done">已校验</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {nonImageFiles.length > 0 ? (
              <div className="files-wrap" data-accept-evidence-files="true">
                {nonImageFiles.map((ev) => (
                  <span
                    key={ev.rel_path}
                    className={`pill mono ${ev.valid ? "is-done" : "is-bad"}`}
                    title={ev.error}
                  >
                    {ev.rel_path} ·{" "}
                    {ev.valid ? `${ev.size_bytes} B` : `无效 (${ev.error ?? "失败"})`}
                  </span>
                ))}
              </div>
            ) : validImages.length === 0 ? (
              <span className="ledger-sub">
                本次验收入口模式为 {item.acceptEntryMode ?? "cli"}，磁盘无浏览器/图形渲染截图证据。
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

      {item.gate ? (
        <section className="band-section" aria-label="0-Token 隔离门禁核验">
          <div className="focus-head">
            <span className="focus-title">
              <ShieldGlyph />
              <span>Kiln 门禁执行记录（内核隔离实测 · GATE.yaml）</span>
            </span>
            <span className="mono ledger-sub">
              exit {item.gate.accept_exit_code} · {item.gate.accept_duration_ms}ms
              {item.gatePassSummary ? ` · ${item.gatePassSummary}` : ""}
            </span>
          </div>
          <div className="gate-grid mono">
            <div className="gate-cell">
              <span className="tele-label">Schema 完整性</span>
              <span className="tele-val">{item.gate.schema_ok ? "通过" : "失败"}</span>
            </div>
            <div className="gate-cell">
              <span className="tele-label">Scope 范围检查</span>
              <span className="tele-val">
                {item.gate.scope_ok ? "0 越界" : `${item.gate.out_of_scope_paths.length} 越界`}
              </span>
            </div>
            <div className="gate-cell">
              <span className="tele-label">冻结基线校验</span>
              <span className="tele-val">
                {item.gate.frozen_files_changed.length === 0
                  ? "一致未篡改"
                  : `${item.gate.frozen_files_changed.length} 处改动`}
              </span>
            </div>
            <div className="gate-cell">
              <span className="tele-label">执行命令</span>
              <span className="tele-sub" title={item.gate.accept_cmd}>
                {item.gate.accept_cmd || "—"}
              </span>
            </div>
          </div>
          {item.gate.invariants_ok !== undefined ? (
            <div
              className="ledger-sub mono"
              data-gate-invariants-row={String(item.gate.invariants_ok)}
            >
              契约不变量检查：{item.gate.invariants_ok ? "全部通过" : "存在失败"}
            </div>
          ) : null}
          {item.gateOutputTail ? (
            <pre className="raw-pre mono">{item.gateOutputTail}</pre>
          ) : item.gate.accept_exit_code === 0 ? (
            <div className="ledger-sub mono">（内核实测标准输出为空，命令静默退出 0）</div>
          ) : null}
        </section>
      ) : null}

      <section className="band-section" aria-label="本轮产出与回执">
        <div className="focus-head">
          <span className="band-eyebrow">本轮产出</span>
          <span className="mono ledger-sub">{item.changedPaths.length} 个改动文件</span>
        </div>
        <p className="goal-copy">{item.summary}</p>
        {item.retroSummary ? (
          <p className="rich-copy">
            <b>RETRO 复盘：</b>
            {item.retroSummary}
          </p>
        ) : null}
        {item.changedPaths.length > 0 ? (
          <div className="files-wrap mono">
            {shownPaths.map((p) => (
              <span key={p} className="file-chip">
                {p}
              </span>
            ))}
            {item.changedPaths.length > 8 ? (
              <button type="button" className="tui-ghost-btn" onClick={onToggleFiles}>
                {filesExpanded ? "收起清单" : `展开其余 ${item.changedPaths.length - 8} 个文件`}
              </button>
            ) : null}
          </div>
        ) : null}

        {item.rawReceipt ? (
          <LedgerFold
            key={`${taskId}-receipt-${item.id}`}
            foldId="receipt"
            title={
              item.stageId === "intake"
                ? "立项说明原文（BRIEF.md）"
                : "阶段回执（Agent 自报 · RECEIPT.md）"
            }
          >
            <div className="ledger-doc-sheet">
              <MarkdownContent text={item.rawReceipt} />
            </div>
          </LedgerFold>
        ) : null}

        {hasHandoff ? (
          <LedgerFold
            key={`${taskId}-handoff-${item.id}`}
            foldId="handoff"
            title="执行交接单（HANDOFF.md）"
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
          <div className="raw-events-wrap">
            <button
              type="button"
              className="tui-ghost-btn"
              onClick={() => {
                if (!showRawEvents && item.run?.raw.eventsTruncated && !loadedRaw) {
                  ensureRawLoaded();
                }
                setShowRawEvents((v) => !v);
              }}
            >
              {showRawEvents ? "收起原始执行事件" : `展开原始执行事件 (${totalEventsCount})`}
            </button>
            {showRawEvents ? (
              rawLoading && item.run?.raw.eventsTruncated && !loadedRaw ? (
                <p className="muted" style={{ fontSize: "12px", margin: "6px 0 0" }}>
                  正在按需加载完整执行事件…
                </p>
              ) : (
                <pre className="raw-pre mono">
                  {rawEvents
                    .slice(-40)
                    .map((ev) => formatRawRunEvent(ev))
                    .join("\n")}
                </pre>
              )
            ) : null}
          </div>
        ) : null}
      </section>
    </>
  );
}

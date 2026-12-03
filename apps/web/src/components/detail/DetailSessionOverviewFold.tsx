import type { TaskDetailResponse } from "../../api/types";
import { ProviderAvatar } from "../ProviderAvatar";
import { fmtDurationMs, fmtTokens, fmtUsd, stageMeta } from "../../state/format";
import { LedgerFold } from "./LedgerFold";
import { verdictMeta, type NormalizedRun } from "./detailHelpers";

export interface DetailSessionOverviewFoldProps {
  detail: TaskDetailResponse;
  normalizedRuns: NormalizedRun[];
  selectedIdx: number;
  nowMs: number;
  isRemote: boolean;
  rosterNames: Record<string, { name?: string } | undefined>;
  onSelectRun: (idx: number) => void;
  onOpenRunTui: (taskId: string, dirName: string) => void;
}

export function DetailSessionOverviewFold({
  detail,
  normalizedRuns,
  selectedIdx,
  nowMs,
  isRemote,
  rosterNames,
  onSelectRun,
  onOpenRunTui,
}: DetailSessionOverviewFoldProps) {
  const { card } = detail;
  if (normalizedRuns.length === 0) return null;

  return (
    <LedgerFold
      foldId="session-overview"
      title={`Agent · Session 执行总览（${normalizedRuns.length}）`}
      rightMeta={isRemote ? "远程浏览仅展示输入与输出" : "点击展开全轮次会话对照"}
    >
      <section className="session-overview ledger-doc-sheet" aria-label="Agent Session 总览">
        <div className="session-cards">
          {normalizedRuns.map((r, i) => {
            const rMeta = stageMeta(r.stage);
            const [rvText, rvTone] = verdictMeta(r.visualState, r.stage);
            const rs = r.raw.session;
            const rio = r.raw.ioSummary;
            const rAgent = r.raw.meta?.agent ?? "内核";
            const rBadge = rs?.displaySessionId ? `#${rs.displaySessionId}` : "无原生 Session";
            const rCanTui = !isRemote && Boolean(rs?.tuiSupported);
            const rTuiTip = isRemote
              ? "仅本机端支持打开原生 Agent TUI"
              : (rs?.tuiCommandPreview ??
                rs?.tuiUnavailableReason ??
                "该执行轮次暂不支持打开原生 TUI");
            const rDurMs = Math.max(0, (r.endMs ?? nowMs) - r.startMs);

            return (
              <div
                key={r.raw.dirName}
                className={`session-card${i === selectedIdx ? " is-sel" : ""}`}
              >
                <div className="session-card-head">
                  <div className="session-card-title">
                    <span className={`v v-${rvTone === "paused" ? "muted" : rvTone}`}>
                      {rio?.outputVerdict ?? rvText}
                    </span>
                    <strong>
                      {rMeta.label}
                      {r.round > 1 ? ` · 第 ${r.round} 轮` : ""}
                    </strong>
                    {r.raw.meta?.roster_role ? (
                      <span className="chip">
                        {rosterNames[r.raw.meta.roster_role]?.name ?? r.raw.meta.roster_role}
                      </span>
                    ) : r.raw.meta?.role ? (
                      <span className="chip">{r.raw.meta.role}</span>
                    ) : null}
                    <button
                      type="button"
                      className="session-trigger"
                      disabled={!rCanTui}
                      title={rTuiTip}
                      onClick={() => onOpenRunTui(card.id, r.raw.dirName)}
                    >
                      <ProviderAvatar providerId={rAgent} />
                      <span>{rAgent}</span>
                      <span className="mono">{rBadge}</span>
                      {rCanTui ? <span className="session-open-hint">打开 TUI</span> : null}
                    </button>
                    {r.raw.meta?.checkpoint_ref ? (
                      <span
                        className="mono muted"
                        style={{ fontSize: "11px" }}
                        title={r.raw.meta.checkpoint_ref}
                      >
                        快照:{r.raw.meta.checkpoint_ref.split("/").pop()}
                      </span>
                    ) : null}
                  </div>
                  <div className="session-card-meta">
                    <span className="mono">{fmtDurationMs(rDurMs)}</span>
                    {rio && (rio.costUsd > 0 || rio.totalTokens > 0) ? (
                      <span className="mono">
                        {fmtTokens(rio.totalTokens)} tok · {fmtUsd(rio.costUsd)}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="session-io">
                  <div className="session-io-row">
                    <span className="session-io-label">输入</span>
                    <span className="session-io-val">
                      {rio?.inputTitle ?? card.contract.goal}
                      {rio?.inputRef ? <span className="mono muted"> · {rio.inputRef}</span> : null}
                    </span>
                  </div>
                  <div className="session-io-row">
                    <span className="session-io-label">输出</span>
                    <div className="session-io-val">
                      <span>{rio?.outputSummary ?? "已完成本轮动作"}</span>
                      {rio && rio.gatePassed !== null ? (
                        <span className={`chip ${rio.gatePassed ? "is-ok" : "is-bad"}`}>
                          {rio.gatePassed ? "门禁通过" : "门禁未过"}
                        </span>
                      ) : null}
                      {rio && rio.changedPaths.length > 0 ? (
                        <span className="session-paths">
                          {rio.changedPaths.slice(0, 3).map((p) => (
                            <code key={p} className="session-path-chip">
                              {p}
                            </code>
                          ))}
                          {rio.changedPaths.length > 3 ? (
                            <span className="muted">+{rio.changedPaths.length - 3}</span>
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>

                {r.raw.antiDriftSummary ? (
                  <div className="anti-drift-box">
                    <div className="anti-drift-head">
                      <b>防跑偏对齐</b>
                      <div className="gate-proof-row">
                        <span
                          className={`gate-proof-pill ${
                            r.raw.antiDriftSummary.gate_proof.schema_ok ? "is-ok" : "is-bad"
                          }`}
                        >
                          Schema
                        </span>
                        <span
                          className={`gate-proof-pill ${
                            r.raw.antiDriftSummary.gate_proof.scope_ok ? "is-ok" : "is-bad"
                          }`}
                        >
                          范围
                        </span>
                        <span
                          className={`gate-proof-pill ${
                            r.raw.antiDriftSummary.gate_proof.frozen_ok ? "is-ok" : "is-bad"
                          }`}
                        >
                          冻结
                        </span>
                        <span
                          className={`gate-proof-pill ${
                            r.raw.antiDriftSummary.gate_proof.accept_ok ? "is-ok" : "is-bad"
                          }`}
                        >
                          验收
                        </span>
                      </div>
                    </div>
                    {r.raw.antiDriftSummary.alignment_points.length > 0 ? (
                      <ul className="anti-drift-points">
                        {r.raw.antiDriftSummary.alignment_points.map((pt, ptIdx) => (
                          <li key={ptIdx}>{pt}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}

                <div className="session-card-foot">
                  <button type="button" className="btn btn-sm" onClick={() => onSelectRun(i)}>
                    {i === selectedIdx ? "正在查看产物" : "查看产物"}
                  </button>
                  {rs?.cwd ? (
                    <span className="session-cwd mono muted" title={rs.cwd}>
                      cwd: {rs.cwd}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </LedgerFold>
  );
}

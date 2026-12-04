import { useEffect, useRef, useState } from "react";
import type { TaskDetailResponse } from "../../api/types";
import { KilnHearthThinkingIcon, KilnStepFlameIcon } from "../ChatThinkingCard";
import { ProviderAvatar } from "../ProviderAvatar";
import { fmtDurationMs, fmtTime, fmtTokens, fmtUsd, stageMeta } from "../../state/format";
import { DetailRunArtifactsSection } from "./DetailRunArtifactsSection";
import {
  extractLiveBurnSteps,
  summarizeObservedRunTools,
  verdictMeta,
  type NormalizedRun,
} from "./detailHelpers";

export interface DetailActiveRunStageProps {
  detail: TaskDetailResponse;
  normalizedRuns: NormalizedRun[];
  selectedIdx: number;
  selectedRun: NormalizedRun | undefined;
  authMode: "local" | "remote";
  rosterNames: Record<string, { name?: string } | undefined>;
  showHandoff: boolean;
  showRawEvents: boolean;
  onToggleRawEvents: () => void;
  onSelectRun: (idx: number) => void;
  onOpenRunTui: (taskId: string, dirName: string) => void;
  onQuickSteer: (message: string, interrupt: boolean) => Promise<boolean>;
}

export function DetailActiveRunStage({
  detail,
  normalizedRuns,
  selectedIdx,
  selectedRun,
  authMode,
  rosterNames,
  showHandoff,
  showRawEvents,
  onToggleRawEvents,
  onSelectRun,
  onOpenRunTui,
  onQuickSteer,
}: DetailActiveRunStageProps) {
  const { card } = detail;
  const [tickNow, setTickNow] = useState(() => Date.now());
  const [quickSteerText, setQuickSteerText] = useState("");
  const [quickSteerBusy, setQuickSteerBusy] = useState(false);

  const mountedRef = useRef(true);
  const activeCardIdRef = useRef(card.id);
  const steerSeqRef = useRef(0);
  activeCardIdRef.current = card.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    steerSeqRef.current += 1;
    setQuickSteerText("");
    setQuickSteerBusy(false);
  }, [card.id]);

  const isSelectedActive = selectedRun?.visualState === "active";
  useEffect(() => {
    if (!isSelectedActive) return;
    const id = setInterval(() => setTickNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isSelectedActive]);

  if (!selectedRun) return null;

  const nowMs = isSelectedActive ? Math.max(Date.now(), tickNow) : Date.now();
  const meta = stageMeta(selectedRun.stage);
  const [vText, vTone] = verdictMeta(selectedRun.visualState, selectedRun.stage);
  const durationMs = Math.max(0, (selectedRun.endMs ?? nowMs) - selectedRun.startMs);
  const s = selectedRun.raw.session;
  const io = selectedRun.raw.ioSummary;
  const agentName = selectedRun.raw.meta?.agent ?? "内核";
  const modelName = selectedRun.raw.meta?.model ?? "deterministic";
  const sessionBadge = s?.displaySessionId ? `#${s.displaySessionId}` : "无原生 Session";
  const isRemote = authMode === "remote";
  const canOpenSelectedTui = !isRemote && Boolean(s?.tuiSupported);
  const selectedTuiTooltip = isRemote
    ? "仅本机端支持打开原生 Agent TUI"
    : (s?.tuiCommandPreview ?? s?.tuiUnavailableReason ?? "该执行轮次暂不支持打开原生 TUI");

  const toolSummary = summarizeObservedRunTools(selectedRun.raw.events);
  const hasAnyTool =
    toolSummary.shellToolCalls > 0 ||
    toolSummary.mcpToolCalls > 0 ||
    toolSummary.writePaths.length > 0 ||
    toolSummary.failedToolEnds.length > 0;
  const liveBurnSteps = isSelectedActive ? extractLiveBurnSteps(selectedRun.raw.events) : [];

  const rosterRoleLabel = selectedRun.raw.meta?.roster_role
    ? (rosterNames[selectedRun.raw.meta.roster_role]?.name ?? selectedRun.raw.meta.roster_role)
    : selectedRun.raw.meta?.role;

  const submitQuickSteer = async (interrupt = false): Promise<void> => {
    if (quickSteerBusy || quickSteerText.trim().length === 0) return;
    const reqCardId = card.id;
    const seq = ++steerSeqRef.current;
    const isCurrent = () =>
      mountedRef.current && activeCardIdRef.current === reqCardId && steerSeqRef.current === seq;
    setQuickSteerBusy(true);
    const ok = await onQuickSteer(quickSteerText, interrupt);
    if (!isCurrent()) return;
    setQuickSteerBusy(false);
    if (ok) setQuickSteerText("");
  };

  return (
    <div className="ledger-run-stage">
      <header className="ledger-step-head">
        <div className="ledger-step-head-main">
          <div className="ledger-eyebrow">
            <span>步骤 #{String(selectedIdx + 1).padStart(2, "0")}</span>
            <span>·</span>
            <span>{rosterRoleLabel ?? "内核"}</span>
            <span>·</span>
            <span className="mono">{selectedRun.raw.dirName}</span>
            {selectedRun.raw.meta?.checkpoint_ref ? (
              <>
                <span>·</span>
                <span className="mono" title={selectedRun.raw.meta.checkpoint_ref}>
                  快照:{selectedRun.raw.meta.checkpoint_ref.split("/").pop()}
                </span>
              </>
            ) : null}
          </div>
          <div className="ledger-title-line">
            <h2>
              {meta.label}
              {selectedRun.round > 1 ? ` · 第 ${selectedRun.round} 轮` : ""}
            </h2>
            <span className={`chip chip-${vTone === "ask" ? "ask" : vTone}`}>{vText}</span>
          </div>
          <div className="ledger-telemetry-strip">
            <span className="ledger-prov-inline">
              <ProviderAvatar providerId={agentName} />
              <span>{agentName}</span>
              <span className="muted">/</span>
              <b className="mono">{modelName}</b>
            </span>
            <span className="sep">|</span>
            <span className="mono">
              {fmtTime(new Date(selectedRun.startMs).toISOString())} · {fmtDurationMs(durationMs)}
            </span>
            {io && (io.totalTokens > 0 || io.costUsd > 0) ? (
              <>
                <span className="sep">|</span>
                <span className="mono">
                  {fmtTokens(io.totalTokens)} tok · <b>{fmtUsd(io.costUsd)}</b>
                </span>
              </>
            ) : null}
            <span className="sep">|</span>
            <span>产出：{selectedRun.outLabel}</span>
          </div>
        </div>

        <div className="ledger-step-actions">
          <button
            type="button"
            className={`btn btn-sm ${canOpenSelectedTui ? "btn-light" : ""}`}
            disabled={!canOpenSelectedTui}
            title={selectedTuiTooltip}
            onClick={() => onOpenRunTui(card.id, selectedRun.raw.dirName)}
          >
            <span>打开原生 TUI</span>
            <span className="mono">{sessionBadge}</span>
          </button>
        </div>
      </header>

      {isSelectedActive ? (
        <section className="ledger-section" data-live-execution-panel="true">
          <div className="ledger-sec-bar">
            <span className="ledger-sec-title">实时执行动态</span>
            <span className="mono ledger-live-clock">● 正在运行 · {fmtDurationMs(durationMs)}</span>
          </div>
          <div className="ledger-live-panel">
            <div className="ledger-live-stream">
              <div className="ledger-live-head">
                <KilnHearthThinkingIcon />
                <span>
                  {agentName} 正在执行 {meta.label}…
                </span>
              </div>
              {liveBurnSteps.length > 0 ? (
                liveBurnSteps.map((step, sIdx) => {
                  const isLatestActive = !step.done && sIdx === liveBurnSteps.length - 1;
                  const rowCls = step.isError ? "is-error" : step.done ? "is-done" : "is-active";
                  return (
                    <div key={step.id} className={`ledger-live-row ${rowCls}`}>
                      <span className="ledger-live-ico">
                        {isLatestActive ? <KilnStepFlameIcon /> : step.isError ? "✕" : "✓"}
                      </span>
                      <span className={`ledger-live-cmd ${isLatestActive ? "is-shimmer" : ""}`}>
                        {step.label}
                      </span>
                      <span className="mono muted">{step.timeText}</span>
                    </div>
                  );
                })
              ) : (
                <div className="muted" style={{ fontSize: "12px" }}>
                  已建立执行会话，等待首个工具或文本事件返回…
                </div>
              )}
            </div>

            <div className="ledger-live-steer">
              <div className="ledger-steer-caption">
                <b>中途纠偏（不改契约）</b>
                <span className="muted">在不改动范围边界的前提下向当前执行追加提示：</span>
              </div>
              <div className="ledger-steer-row">
                <input
                  type="text"
                  className="input input-sm"
                  aria-label="中途纠偏指令"
                  placeholder="输入指令，Enter 即时切入 / Shift+Enter 排队纠偏…"
                  value={quickSteerText}
                  disabled={quickSteerBusy}
                  onChange={(e) => setQuickSteerText(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submitQuickSteer(!e.shiftKey);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm btn-light"
                  title="追加到后续阶段纠偏队列 (Shift+Enter)"
                  disabled={quickSteerBusy || quickSteerText.trim().length === 0}
                  onClick={() => void submitQuickSteer(false)}
                >
                  发送纠偏
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-quick-steer-interrupt="true"
                  title="温和打断当前回合并在同会话即时注入新指令 (Enter / ⌘+Enter)"
                  disabled={quickSteerBusy || quickSteerText.trim().length === 0}
                  onClick={() => void submitQuickSteer(true)}
                >
                  即时切入
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      <section className="ledger-section">
        <div className="ledger-sec-bar">
          <span className="ledger-sec-title">任务定义与执行结论概论</span>
          {s?.cwd ? (
            <span className="mono muted" style={{ fontSize: "11px" }} title={s.cwd}>
              cwd: {s.cwd}
            </span>
          ) : null}
        </div>
        <div className="ledger-spec-grid">
          <div className="ledger-spec-col">
            <div className="ledger-spec-k">本步输入目标</div>
            <div className="ledger-spec-v">
              {io?.inputTitle ?? card.contract.goal}
              {io?.inputRef ? <span className="mono muted"> · {io.inputRef}</span> : null}
            </div>
          </div>
          <div
            className={`ledger-spec-col ${
              selectedRun.visualState === "active"
                ? "is-live"
                : selectedRun.visualState === "returned"
                  ? "is-bad"
                  : "is-ok"
            }`}
          >
            <div className="ledger-spec-k">
              {selectedRun.visualState === "active" ? "当前执行进展" : "核心结论与门禁"}
            </div>
            <div className="ledger-spec-v">
              <b>
                {io?.outputSummary ?? (isSelectedActive ? "正在执行本轮动作…" : "已完成本轮动作")}
              </b>
              {io && io.gatePassed !== null ? (
                <span
                  className={`chip ${io.gatePassed ? "is-ok" : "is-bad"}`}
                  style={{ marginLeft: "8px" }}
                >
                  {io.gatePassed ? "门禁通过" : "门禁未过"}
                </span>
              ) : null}
            </div>
            {io && io.changedPaths.length > 0 ? (
              <div className="session-paths" style={{ marginTop: "6px" }}>
                {io.changedPaths.slice(0, 5).map((p) => (
                  <code key={p} className="session-path-chip">
                    {p}
                  </code>
                ))}
                {io.changedPaths.length > 5 ? (
                  <span className="muted">+{io.changedPaths.length - 5}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {hasAnyTool ? (
          <div className="ledger-tool-trace" data-observed-tool-trace="true">
            <div className="ledger-tool-chips">
              <span className="muted" style={{ fontSize: "11.5px", fontWeight: 600 }}>
                内核观测轨迹：
              </span>
              {toolSummary.shellToolCalls === 0 && toolSummary.mcpToolCalls > 0 ? (
                <span className="chip">
                  仅调用 MCP 工具，未执行本机 Shell 命令（MCP {toolSummary.mcpToolCalls} 次）
                </span>
              ) : toolSummary.shellToolCalls === 0 && toolSummary.mcpToolCalls === 0 ? (
                <span className="chip">未观测到任何工具调用</span>
              ) : (
                <span className="chip">
                  Shell/工作区工具 {toolSummary.shellToolCalls} 次 · MCP {toolSummary.mcpToolCalls}{" "}
                  次
                </span>
              )}
              <span
                className={`chip ${toolSummary.writePaths.length > 0 ? "is-ok" : ""}`}
                title={toolSummary.writePaths.join(", ")}
              >
                实际写入文件 {toolSummary.writePaths.length} 个
              </span>
              {toolSummary.failedToolEnds.length > 0 ? (
                <span className="chip is-bad">
                  工具执行失败 {toolSummary.failedToolEnds.length} 次
                </span>
              ) : null}
            </div>
            {toolSummary.writePaths.length > 0 ? (
              <div className="muted mono" style={{ fontSize: "11.5px", marginTop: "4px" }}>
                已确认写入：{toolSummary.writePaths.join("、")}
              </div>
            ) : null}
            {toolSummary.repeatedFailure ? (
              <div
                className="warn-line"
                data-repeated-tool-failure="true"
                style={{ marginTop: "6px" }}
              >
                检测到工具 {toolSummary.repeatedFailure.name} 连续失败{" "}
                {toolSummary.repeatedFailure.count} 次，请重点核查下方失败详情与门禁实测。
              </div>
            ) : null}
            {toolSummary.failedToolEnds.length > 0 ? (
              <details
                data-failed-tools-details="true"
                style={{ marginTop: "6px", fontSize: "12px" }}
              >
                <summary style={{ cursor: "pointer" }}>
                  查看失败工具详情（{toolSummary.failedToolEnds.length}）
                </summary>
                <div className="code" style={{ marginTop: "4px", whiteSpace: "pre-wrap" }}>
                  {toolSummary.failedToolEnds
                    .map((ev) => {
                      const exitPart =
                        typeof ev.exitCode === "number" ? ` exit=${ev.exitCode}` : "";
                      const targetPart = ev.target ? ` -> ${ev.target}` : "";
                      return `${ev.name}${targetPart}${exitPart}${ev.detail ? `: ${ev.detail}` : ""}`;
                    })
                    .join("\n")}
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </section>

      <DetailRunArtifactsSection
        detail={detail}
        normalizedRuns={normalizedRuns}
        selectedIdx={selectedIdx}
        selectedRun={selectedRun}
        nowMs={nowMs}
        isRemote={isRemote}
        rosterNames={rosterNames}
        showHandoff={showHandoff}
        showRawEvents={showRawEvents}
        onToggleRawEvents={onToggleRawEvents}
        onSelectRun={onSelectRun}
        onOpenRunTui={onOpenRunTui}
      />
    </div>
  );
}

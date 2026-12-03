import { Fragment, type KeyboardEvent } from "react";
import type { StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse } from "../../api/types";
import { KilnStepFlameIcon } from "../ChatThinkingCard";
import { FlameCanvas } from "../FlameCanvas";
import { ProviderAvatar } from "../ProviderAvatar";
import { fmtDurationMs, fmtTime, heatOf, stageMeta } from "../../state/format";
import {
  computeStationStatus,
  extractLiveBurnSteps,
  verdictMeta,
  type NormalizedRun,
} from "./detailHelpers";

export interface DetailFlowRailProps {
  detail: TaskDetailResponse;
  pipelineStages: StageId[];
  normalizedRuns: NormalizedRun[];
  selectedIdx: number;
  nowMs: number;
  taskRate: number;
  onSelectRun: (idx: number) => void;
}

function VerticalConnector({ mode }: { mode: "done" | "active" | "idle" }) {
  if (mode === "active") {
    return (
      <div className="flow-v-conn" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24">
          <line x1="12" y1="0" x2="12" y2="20" className="flow-conn-rail" />
          <line x1="12" y1="0" x2="12" y2="20" className="flow-conn-stream" />
          <line x1="12" y1="0" x2="12" y2="20" pathLength={100} className="flow-conn-pulse" />
          <path d="M 8.5 16 L 12 21 L 15.5 16" className="flow-conn-arrow active" />
        </svg>
      </div>
    );
  }
  if (mode === "done") {
    return (
      <div className="flow-v-conn" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24">
          <line x1="12" y1="0" x2="12" y2="20" className="flow-conn-done" />
          <path d="M 8.5 16 L 12 21 L 15.5 16" className="flow-conn-arrow done" />
        </svg>
      </div>
    );
  }
  return (
    <div className="flow-v-conn" aria-hidden="true">
      <svg width="24" height="24" viewBox="0 0 24 24">
        <line x1="12" y1="0" x2="12" y2="20" className="flow-conn-rail" strokeDasharray="3 4" />
        <path d="M 8.5 16 L 12 21 L 15.5 16" className="flow-conn-arrow idle" />
      </svg>
    </div>
  );
}

export function DetailFlowRail({
  detail,
  pipelineStages,
  normalizedRuns,
  selectedIdx,
  nowMs,
  taskRate,
  onSelectRun,
}: DetailFlowRailProps) {
  const { card, state: taskState } = detail;

  const findLatestRunIndexForStage = (st: StageId): number => {
    for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
      if (normalizedRuns[i]!.stage === st) return i;
    }
    return -1;
  };

  const selectedStage = selectedIdx >= 0 ? normalizedRuns[selectedIdx]?.stage : undefined;

  // Group implement..review into a visual loop box when both exist in pipelineStages
  const implPos = pipelineStages.indexOf("implement");
  const revPos = pipelineStages.indexOf("review");
  const hasLoopBox = implPos >= 0 && revPos > implPos;

  const renderStationItem = (st: StageId, numIdx: number) => {
    const meta = stageMeta(st);
    const info = computeStationStatus(st, normalizedRuns, detail);
    const runIdx = findLatestRunIndexForStage(st);
    const matchedRun = runIdx >= 0 ? normalizedRuns[runIdx] : undefined;
    const isSelected = selectedStage === st;
    const stepNum = st === "verify" ? "G1" : String(numIdx + 1).padStart(2, "0");

    let microDigest = "";
    if (matchedRun) {
      if (matchedRun.visualState === "active") {
        const steps = extractLiveBurnSteps(matchedRun.raw.events);
        const lastStep = steps[steps.length - 1];
        microDigest = lastStep ? `▸ ${lastStep.label}` : "正在执行当前阶段…";
      } else {
        microDigest =
          matchedRun.raw.ioSummary?.outputSummary ??
          matchedRun.raw.antiDriftSummary?.output ??
          matchedRun.outLabel;
      }
    } else if (st === "intake") {
      microDigest = card.contract.goal;
    } else if (st === "verify") {
      microDigest = `验收命令：${card.contract.accept_cmd}`;
    } else if (st === "deliver") {
      microDigest = card.contract.end;
    }

    const stationContent = (
      <>
        <div className="flow-st-row1">
          <div className="flow-st-left">
            <span className="st-mark" />
            <span className="flow-st-num">{stepNum}</span>
            <span className="st-name">{meta.label}</span>
          </div>
          <span className="st-sub">
            {info.cls === "live" ? <KilnStepFlameIcon /> : null}
            {info.sub}
          </span>
        </div>
        {matchedRun?.raw.meta ? (
          <div className="flow-st-agent">
            <ProviderAvatar providerId={matchedRun.raw.meta.agent} />
            <span className="mono">{matchedRun.raw.meta.model}</span>
          </div>
        ) : null}
        {microDigest ? (
          <div className={`flow-st-micro${info.cls === "live" ? " is-shimmer" : ""}`}>
            {microDigest}
          </div>
        ) : null}
      </>
    );

    if (runIdx >= 0) {
      return (
        <button
          key={st}
          type="button"
          className={`station ${info.cls}`}
          data-flow-selected={isSelected ? "true" : undefined}
          data-flow-clickable="true"
          style={{ "--c": `var(${meta.colorVar})` } as Record<string, string>}
          onClick={() => onSelectRun(runIdx)}
        >
          {stationContent}
        </button>
      );
    }

    return (
      <div
        key={st}
        className={`station ${info.cls}`}
        data-flow-selected={isSelected ? "true" : undefined}
        style={{ "--c": `var(${meta.colorVar})` } as Record<string, string>}
      >
        {stationContent}
      </div>
    );
  };

  const connectorModeBetween = (prevSt: StageId, nextSt: StageId): "done" | "active" | "idle" => {
    const prevInfo = computeStationStatus(prevSt, normalizedRuns, detail);
    const nextInfo = computeStationStatus(nextSt, normalizedRuns, detail);
    if (nextInfo.cls === "live") return "active";
    if (prevInfo.cls === "done" && (nextInfo.cls === "done" || nextInfo.cls === "blocked")) {
      return "done";
    }
    return "idle";
  };

  // Optional compact Gantt bounds
  const ganttMin =
    normalizedRuns.length > 0 ? Math.min(...normalizedRuns.map((r) => r.startMs)) : nowMs;
  const ganttMax =
    normalizedRuns.length > 0
      ? Math.max(
          ...normalizedRuns.map((r) => (r.endMs === null ? nowMs : r.endMs)),
          ganttMin + 60_000,
        )
      : nowMs + 60_000;
  const ganttSpan = Math.max(ganttMax - ganttMin, 1);
  const pctAt = (ms: number): number =>
    Math.max(0, Math.min(100, ((ms - ganttMin) / ganttSpan) * 100));
  const ganttStages = Array.from(new Set(normalizedRuns.map((r) => r.stage)));

  return (
    <aside className="detail-flow-rail" aria-label="实况执行流程轨">
      <div className="flow-rail-head">
        <span>实况执行流水线</span>
        <span className="mono muted">{pipelineStages.length} 站</span>
      </div>

      <div className="stations flow-stations" aria-label="阶段流水线节点">
        {hasLoopBox
          ? (() => {
              const before = pipelineStages.slice(0, implPos);
              const inLoop = pipelineStages.slice(implPos, revPos + 1);
              const after = pipelineStages.slice(revPos + 1);
              return (
                <>
                  {before.map((st, idx) => {
                    const nextSt = pipelineStages[idx + 1]!;
                    return (
                      <Fragment key={st}>
                        {renderStationItem(st, idx)}
                        <VerticalConnector mode={connectorModeBetween(st, nextSt)} />
                      </Fragment>
                    );
                  })}

                  <div className="flow-loop-box" role="group" aria-label="自动纠偏闭环">
                    <div className="flow-loop-head">
                      <span>自动纠偏闭环</span>
                      <span className="mono">↺ 上限 {card.limits.review_rounds} 轮</span>
                    </div>
                    {inLoop.map((st, localIdx) => {
                      const globalIdx = implPos + localIdx;
                      const nextInLoop = inLoop[localIdx + 1];
                      return (
                        <Fragment key={st}>
                          {renderStationItem(st, globalIdx)}
                          {nextInLoop ? (
                            <VerticalConnector mode={connectorModeBetween(st, nextInLoop)} />
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </div>

                  {after.map((st, localIdx) => {
                    const globalIdx = revPos + 1 + localIdx;
                    const prevSt = pipelineStages[globalIdx - 1]!;
                    return (
                      <Fragment key={st}>
                        <VerticalConnector mode={connectorModeBetween(prevSt, st)} />
                        {renderStationItem(st, globalIdx)}
                      </Fragment>
                    );
                  })}
                </>
              );
            })()
          : pipelineStages.map((st, idx) => {
              const prevSt = idx > 0 ? pipelineStages[idx - 1] : null;
              return (
                <Fragment key={st}>
                  {prevSt ? <VerticalConnector mode={connectorModeBetween(prevSt, st)} /> : null}
                  {renderStationItem(st, idx)}
                </Fragment>
              );
            })}
      </div>

      <nav className="runs flow-runs-nav" aria-label="执行轮次">
        <div className="runs-title">
          <span>分步执行记录</span>
          <span className="mono">{normalizedRuns.length} 次执行</span>
        </div>
        {normalizedRuns.length > 0 ? (
          normalizedRuns.map((r, i) => {
            const meta = stageMeta(r.stage);
            const [vText, vTone] = verdictMeta(r.visualState, r.stage);
            const barCls =
              r.visualState === "active"
                ? "live"
                : r.visualState === "paused"
                  ? "paused"
                  : r.visualState === "paused_manual"
                    ? "paused_manual"
                    : "";
            const durMs = (r.endMs ?? nowMs) - r.startMs;
            return (
              <button
                key={r.raw.dirName}
                type="button"
                className={`run ${i === selectedIdx ? "on" : ""}`}
                onClick={() => onSelectRun(i)}
              >
                <span
                  className={`run-bar ${barCls}`}
                  style={{ "--c": `var(${meta.colorVar})` } as Record<string, string>}
                />
                <span className="flow-run-body">
                  <span className="run-top">
                    <span className="flow-run-title">
                      <span className="mono muted">#{String(i + 1).padStart(2, "0")}</span>
                      <span>
                        {meta.label}
                        {r.round > 1 ? ` · 第 ${r.round} 轮` : ""}
                      </span>
                    </span>
                    <span className={`v v-${vTone === "paused" ? "muted" : vTone}`}>
                      {r.visualState === "active" ? <KilnStepFlameIcon /> : null}
                      {r.visualState === "active" ? fmtDurationMs(durMs) : vText}
                    </span>
                  </span>
                  <span className="run-meta">
                    {fmtTime(new Date(r.startMs).toISOString())}
                    {r.endMs ? `–${fmtTime(new Date(r.endMs).toISOString())}` : " 起"} ·{" "}
                    {r.raw.meta
                      ? `${r.raw.meta.agent}${r.raw.session?.displaySessionId ? ` #${r.raw.session.displaySessionId}` : ""}`
                      : "内核"}
                  </span>
                </span>
              </button>
            );
          })
        ) : (
          <p className="muted" style={{ padding: "6px 4px", fontSize: "12px" }}>
            尚未派发执行轮次
          </p>
        )}
      </nav>

      {normalizedRuns.length > 0 ? (
        <details className="flow-gantt-fold">
          <summary>展开时序横道图</summary>
          <div className="flow-mini-gantt">
            {ganttStages.map((st) => {
              const meta = stageMeta(st);
              const stageRuns = normalizedRuns
                .map((r, i) => ({ r, i }))
                .filter((x) => x.r.stage === st);
              return (
                <div key={st} className="flow-mg-row">
                  <span className="flow-mg-label">{meta.label}</span>
                  <div className="g-track">
                    {stageRuns.map(({ r, i }) => {
                      const left = pctAt(r.startMs);
                      const right = pctAt(r.endMs === null ? ganttMax : r.endMs);
                      const width = Math.min(100 - left, Math.max(right - left, 3));
                      const selCls = i === selectedIdx ? " is-sel" : "";
                      const barAriaLabel = `查看第 ${i + 1} 次执行（${meta.label}）`;
                      const onBarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectRun(i);
                        }
                      };
                      if (r.visualState === "active") {
                        return (
                          <div
                            key={i}
                            role="button"
                            tabIndex={0}
                            aria-label={barAriaLabel}
                            className={`flame fire${selCls}`}
                            style={
                              {
                                left: `${left}%`,
                                width: `${width}%`,
                                "--speed": `${(260 / (taskRate || 120)).toFixed(2)}s`,
                              } as Record<string, string>
                            }
                            onClick={() => onSelectRun(i)}
                            onKeyDown={onBarKeyDown}
                          >
                            <div className="flame-bar" />
                            <FlameCanvas heat={heatOf(taskRate)} />
                          </div>
                        );
                      }
                      return (
                        <div
                          key={i}
                          role="button"
                          tabIndex={0}
                          aria-label={barAriaLabel}
                          className={`bar is-${r.visualState}${selCls}`}
                          style={
                            {
                              left: `${left}%`,
                              width: `${width}%`,
                              "--c": `var(${meta.colorVar})`,
                            } as Record<string, string>
                          }
                          onClick={() => onSelectRun(i)}
                          onKeyDown={onBarKeyDown}
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })}
            <div className="flow-mg-ticks mono muted">
              <span>{fmtTime(new Date(ganttMin).toISOString())}</span>
              <span>
                {taskState.status === "running"
                  ? `现在 ${fmtTime(new Date(ganttMax).toISOString())}`
                  : fmtTime(new Date(ganttMax).toISOString())}
              </span>
            </div>
          </div>
        </details>
      ) : null}
    </aside>
  );
}

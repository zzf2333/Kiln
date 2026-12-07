import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskDetailResponse } from "../../api/types";
import { fmtDurationMs, fmtTime, heatOf, stageMeta } from "../../state/format";
import { FlameCanvas } from "../FlameCanvas";
import { type NormalizedRun, verdictMeta } from "./detailHelpers";
import { useKineticFlowCanvas } from "./kineticFlowCanvas";
import { deriveKineticCircuitModel, type KineticStageNode } from "./kineticFlowModel";
import type { StageId } from "@kiln/protocol/web";

export interface DetailFlowRailProps {
  detail: TaskDetailResponse;
  pipelineStages: StageId[];
  normalizedRuns: NormalizedRun[];
  selectedIdx: number;
  nowMs: number;
  taskRate: number;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onSelectRun: (idx: number) => void;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const sync = () => {
      const rootReduced = document.documentElement.getAttribute("data-reduced-motion") === "true";
      setReduced(Boolean(mq?.matches || rootReduced));
    };
    sync();
    mq?.addEventListener?.("change", sync);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduced-motion"],
    });
    return () => {
      mq?.removeEventListener?.("change", sync);
      mo?.disconnect();
    };
  }, []);

  return reduced;
}

function CheckMarkSvg() {
  return (
    <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
      <path
        d="M2.5 6.2 5 8.7 9.6 3.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ReturnMarkSvg() {
  return (
    <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
      <path
        d="M4 3 1.8 5.2 4 7.4M2 5.2h5.5a2.3 2.3 0 0 1 0 4.6H5.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function OrbitRingSvg() {
  return (
    <svg className="k-orbit-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle
        cx="12"
        cy="12"
        r="10.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeDasharray="24 40"
        strokeLinecap="round"
      />
    </svg>
  );
}

function EqBars() {
  return (
    <span className="k-eq" aria-hidden="true">
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
      <i className="k-eq-bar" />
    </span>
  );
}

function KineticStageStation(props: {
  node: KineticStageNode;
  isSelected: boolean;
  hasTopPin: boolean;
  hasBotPin: boolean;
  onSelectRun: (idx: number) => void;
}) {
  const { node, isSelected, hasTopPin, hasBotPin, onSelectRun } = props;
  const clickable = node.runIdx >= 0;

  const badgeInner =
    node.cls === "done" ? (
      <CheckMarkSvg />
    ) : node.cls === "returned" ? (
      <ReturnMarkSvg />
    ) : (
      <span>{node.roleCode.slice(0, 2)}</span>
    );

  const inner = (
    <>
      <span className="k-pin in" aria-hidden="true" />
      <span className="k-pin out" aria-hidden="true" />
      {hasTopPin ? <span className="k-pin top" aria-hidden="true" /> : null}
      {hasBotPin ? <span className="k-pin bot" aria-hidden="true" /> : null}

      <div className="k-head">
        <div className="k-title-wrap">
          <span className="st-mark k-badge-ring">
            {node.cls === "live" ? <OrbitRingSvg /> : null}
            {badgeInner}
          </span>
          <span className="st-name">{node.label}</span>
        </div>
        <span className="k-role-tag mono">{node.roleCode}</span>
      </div>

      <div className="k-sub-row">
        <span className="st-sub">{node.sub}</span>
      </div>

      <div className="k-foot">
        {node.cls === "live" ? <EqBars /> : null}
        <span className="k-agent" title={node.executorLabel || node.stepText}>
          {node.executorLabel ||
            (node.cls === "todo" ? "等待触发" : node.stepText || node.roleCode)}
        </span>
        {node.durText ? <span className="k-dur mono">{node.durText}</span> : null}
      </div>
    </>
  );

  if (clickable) {
    return (
      <button
        type="button"
        className={`station ${node.cls}`}
        data-kinetic-id={node.id}
        data-node-kind={node.isGate ? "gate" : "stage"}
        data-selected={isSelected ? "true" : "false"}
        aria-pressed={isSelected}
        title={`点击查看 ${node.label} 步骤详情`}
        onClick={() => onSelectRun(node.runIdx)}
      >
        {inner}
      </button>
    );
  }

  return (
    <div
      className={`station ${node.cls}`}
      data-kinetic-id={node.id}
      data-node-kind={node.isGate ? "gate" : "stage"}
      data-selected="false"
    >
      {inner}
    </div>
  );
}

export function DetailFlowRail(props: DetailFlowRailProps) {
  const {
    detail,
    pipelineStages,
    normalizedRuns,
    selectedIdx,
    nowMs,
    taskRate,
    detailsOpen,
    onToggleDetails,
    onSelectRun,
  } = props;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();

  const model = useMemo(
    () =>
      deriveKineticCircuitModel({
        pipelineStages,
        normalizedRuns,
        detail,
        nowMs,
        taskRate,
      }),
    [pipelineStages, normalizedRuns, detail, nowMs, taskRate],
  );

  useKineticFlowCanvas({
    canvasRef,
    stageRef,
    model,
    taskRate,
    reducedMotion,
  });

  const activeRunIdx = selectedIdx >= 0 && selectedIdx < normalizedRuns.length ? selectedIdx : -1;
  const ganttSpan = useMemo(() => {
    if (normalizedRuns.length === 0) return { minStart: 0, totalSpan: 1 };
    const minStart = normalizedRuns.reduce(
      (acc, r) => Math.min(acc, r.startMs),
      Number.POSITIVE_INFINITY,
    );
    const maxEnd = normalizedRuns.reduce(
      (acc, r) => Math.max(acc, r.endMs ?? nowMs),
      minStart + 1000,
    );
    return { minStart, totalSpan: Math.max(1000, maxEnd - minStart) };
  }, [normalizedRuns, nowMs]);

  const renderStageNode = (st: StageId) => {
    const node = model.nodes[st];
    if (!node) return null;
    const isSelected = node.runIdx >= 0 && node.runIdx === activeRunIdx;
    const hasTopPin = st === "implement" && model.advisor.visible;
    const hasBotPin =
      model.reworkBus.visible &&
      (st === model.reworkBus.targetId || st === model.reworkBus.sourceId);

    return (
      <KineticStageStation
        key={st}
        node={node}
        isSelected={isSelected}
        hasTopPin={hasTopPin}
        hasBotPin={hasBotPin}
        onSelectRun={onSelectRun}
      />
    );
  };

  const advisor = model.advisor;
  const advisorClickable = advisor.runIdx >= 0;
  const advisorSelected = advisorClickable && advisor.runIdx === activeRunIdx;

  const advisorCardContent = (
    <>
      <span className="k-pin in" aria-hidden="true" />
      <span className="k-pin bot" aria-hidden="true" />
      <div className="k-head">
        <div className="k-title-wrap">
          <span className="st-mark k-badge-ring">
            {advisor.cls === "live" ? <OrbitRingSvg /> : null}
            <span>{advisor.code}</span>
          </span>
          <span className="k-adv-title">{advisor.label}</span>
        </div>
        <span className="k-adv-sub">{advisor.sub}</span>
      </div>
      <div className="k-foot">
        {advisor.cls === "live" ? <EqBars /> : null}
        <span className="k-agent" title={advisor.stepText}>
          {advisor.stepText}
        </span>
        {advisor.durText ? <span className="k-dur mono">{advisor.durText}</span> : null}
      </div>
    </>
  );

  return (
    <aside className="detail-flow-rail kinetic-flow-rail" aria-label="实况执行流程轨">
      <div className="kinetic-flow-card">
        <header className="kinetic-card-head">
          <div className="kinetic-head-left">
            <span className="kinetic-beacon" data-tone={model.dockTicker.tone} aria-hidden="true" />
            <span className="kinetic-headline">{model.headline}</span>
            <span className="kinetic-head-sub">
              {model.isParallelVerify
                ? "并行验收审查 · 顾问高架旁路 · 自动闭环打回"
                : "闭环执行主干 · 顾问旁路"}
            </span>
          </div>
          <div className="kinetic-head-actions">
            <span className="kinetic-click-hint">点击节点查看详情</span>
            <button
              type="button"
              className="btn btn-sm kinetic-drawer-btn"
              aria-expanded={detailsOpen}
              onClick={onToggleDetails}
            >
              {detailsOpen ? "收起详情台账" : "展开详情台账"}
            </button>
          </div>
        </header>

        <div className="kinetic-board-scroll">
          <div className="kinetic-stage" ref={stageRef}>
            <canvas ref={canvasRef} className="kinetic-canvas" aria-hidden="true" />

            {advisor.visible ? (
              <div className="k-row-top">
                <div className="k-adv-slot">
                  {advisorClickable ? (
                    <button
                      type="button"
                      className="kinetic-advisor-node"
                      data-kinetic-id="advise"
                      data-status={advisor.cls}
                      data-selected={advisorSelected ? "true" : "false"}
                      aria-pressed={advisorSelected}
                      onClick={() => onSelectRun(advisor.runIdx)}
                    >
                      {advisorCardContent}
                    </button>
                  ) : (
                    <div
                      className="kinetic-advisor-node"
                      data-kinetic-id="advise"
                      data-status={advisor.cls}
                      data-selected="false"
                    >
                      {advisorCardContent}
                    </div>
                  )}
                </div>
                <span
                  className={`k-redline-hint${advisor.cls === "live" || advisor.cls === "blocked" ? " is-hot" : ""}`}
                >
                  {advisor.cls === "live"
                    ? "已介入会诊 · 仅重大分歧/硬红线升级人工"
                    : "5 条硬红线守卫 · 常规分歧顾问自决"}
                </span>
              </div>
            ) : null}

            <div className="stations kinetic-stations k-row-main">
              {model.isParallelVerify && model.forkPair ? (
                <>
                  {model.preForkStages.map(renderStageNode)}
                  <div className="k-fork-stack">
                    {renderStageNode(model.forkPair[0])}
                    {renderStageNode(model.forkPair[1])}
                  </div>
                  <div
                    className="kinetic-sync-pill"
                    data-kinetic-id="sync"
                    data-sync-status={model.syncGate.cls}
                    role="status"
                  >
                    <span className="k-pin in" aria-hidden="true" />
                    <span className="k-pin out" aria-hidden="true" />
                    <strong className="mono">AND</strong>
                    <span>{model.syncGate.label}</span>
                  </div>
                  {model.postForkStages.map(renderStageNode)}
                </>
              ) : (
                model.linearStages.map(renderStageNode)
              )}
            </div>

            {model.reworkBus.visible ? (
              <div className="k-row-bus">
                <span
                  className={`k-bus-pill${model.reworkBus.active || model.reworkBus.hasHistory ? " is-rework" : ""}`}
                >
                  {model.reworkBus.badgeText}
                </span>
              </div>
            ) : null}
          </div>
        </div>

        <footer className="kinetic-dock">
          <div className="flow-dock-ticker" data-dock-tone={model.dockTicker.tone}>
            <span className="kinetic-flame-badge" aria-hidden="true">
              <span className="flame fire">
                <FlameCanvas heat={heatOf(taskRate)} />
              </span>
            </span>
            <span className="kinetic-ticker-stage mono">{model.dockTicker.badge}</span>
            <span className="kinetic-ticker-msg" title={model.dockTicker.text}>
              {model.dockTicker.text}
            </span>
            <span className="kinetic-ticker-rate mono">{model.dockTicker.rateText}</span>
          </div>

          {normalizedRuns.length > 0 ? (
            <details className="flow-gantt-fold kinetic-runs-fold">
              <summary className="kinetic-runs-summary">
                <span>执行记录与时序甘特（{normalizedRuns.length} 棒）</span>
                <span className="ledger-fold-chevron mono">▾</span>
              </summary>

              <div className="kinetic-runs-body">
                <div className="runs flow-runs-nav">
                  {normalizedRuns.map((run, idx) => {
                    const meta = stageMeta(run.stage);
                    const isSelected = idx === activeRunIdx;
                    const [vText, vCls] = verdictMeta(run.visualState, run.stage);
                    const dur = fmtDurationMs(Math.max(0, (run.endMs ?? nowMs) - run.startMs));
                    return (
                      <button
                        key={run.raw.dirName || `${run.stage}-${idx}`}
                        type="button"
                        className={`run ${run.visualState === "active" ? "is-live" : ""}`}
                        data-selected={isSelected ? "true" : "false"}
                        aria-pressed={isSelected}
                        onClick={() => onSelectRun(idx)}
                      >
                        <span className="r-no mono">#{idx + 1}</span>
                        <span className="r-st">{meta.label}</span>
                        <span className="r-round mono">R{run.round}</span>
                        <span className={`r-verdict ${vCls}`}>{vText}</span>
                        <span className="r-dur mono">{dur}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flow-mini-gantt" aria-label="阶段耗时分布">
                  {normalizedRuns.map((run, idx) => {
                    const meta = stageMeta(run.stage);
                    const endMs = run.endMs ?? nowMs;
                    const leftPct = Math.max(
                      0,
                      Math.min(
                        96,
                        ((run.startMs - ganttSpan.minStart) / ganttSpan.totalSpan) * 100,
                      ),
                    );
                    const widthPct = Math.max(
                      4,
                      Math.min(100 - leftPct, ((endMs - run.startMs) / ganttSpan.totalSpan) * 100),
                    );
                    const isSelected = idx === activeRunIdx;
                    return (
                      <div key={`gantt-${run.raw.dirName || idx}`} className="g-row">
                        <span className="g-label">{meta.label}</span>
                        <div className="g-track">
                          <div
                            role="button"
                            tabIndex={0}
                            className={`bar ${run.visualState === "active" ? "is-live" : ""}`}
                            data-selected={isSelected ? "true" : "false"}
                            aria-label={`查看第 ${idx + 1} 次执行（${meta.label}）`}
                            style={{
                              left: `${leftPct.toFixed(1)}%`,
                              width: `${widthPct.toFixed(1)}%`,
                              background: `var(${meta.colorVar})`,
                            }}
                            title={`${meta.label} · ${fmtTime(run.raw.startedAt)}`}
                            onClick={() => onSelectRun(idx)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectRun(idx);
                              }
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </details>
          ) : null}
        </footer>
      </div>
    </aside>
  );
}

import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { PricingConfig, StageId } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse } from "../../api/types";
import { fmtDurationMs, fmtTime, stageMeta } from "../../state/format";
import { KilnStepFlameIcon } from "../ChatThinkingCard";
import { type NormalizedRun, verdictMeta } from "./detailHelpers";
import { useKineticFlowCanvas } from "./kineticFlowCanvas";
import { CheckMarkSvg, EqBars, OrbitRingSvg, ReturnMarkSvg } from "./kineticFlowIcons";
import {
  deriveKineticCircuitModel,
  type KineticImplementSubmodule,
  type KineticStageNode,
  type SubtaskMiniStepState,
  type SubtaskWaveLinkState,
} from "./kineticFlowModel";

export interface DetailFlowRailProps {
  detail: TaskDetailResponse;
  childTasks?: readonly BootstrapTask[];
  pipelineStages: StageId[];
  normalizedRuns: NormalizedRun[];
  selectedIdx: number;
  nowMs: number;
  taskRate: number;
  ratesByTask?: Readonly<Record<string, number>>;
  pricing?: PricingConfig | null;
  detailsOpen: boolean;
  onToggleDetails: () => void;
  onSelectRun: (idx: number) => void;
  onOpenTask?: (taskId: string) => void;
  activeStageId?: StageId | null;
  clickableStageIds?: ReadonlySet<StageId>;
  onSelectStage?: (stageId: StageId, preferredRunIdx?: number) => void;
  onSelectAdvisor?: (runIdx: number) => void;
}

function readReducedMotion(): boolean {
  if (typeof document === "undefined") return false;
  const rootReduced = document.documentElement.getAttribute("data-reduced-motion") === "true";
  const mq =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  return Boolean(mq?.matches || rootReduced);
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(readReducedMotion);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const sync = () => setReduced(readReducedMotion());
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

function KineticStageStation(props: {
  node: KineticStageNode;
  isSelected: boolean;
  clickable: boolean;
  hasInPin: boolean;
  hasOutPin: boolean;
  hasTopPin: boolean;
  hasTopReturnPin: boolean;
  hasBotPin: boolean;
  onActivate: () => void;
}) {
  const {
    node,
    isSelected,
    clickable,
    hasInPin,
    hasOutPin,
    hasTopPin,
    hasTopReturnPin,
    hasBotPin,
    onActivate,
  } = props;

  const badgeInner =
    node.cls === "done" ? (
      <CheckMarkSvg />
    ) : node.cls === "returned" ? (
      <ReturnMarkSvg />
    ) : (
      <span>{node.badgeText}</span>
    );

  const inner = (
    <>
      {node.cls === "live" ? (
        <span className="k-laser-track" aria-hidden="true">
          <i className="k-laser-bar" />
        </span>
      ) : null}
      {hasInPin ? <span className="k-pin in" aria-hidden="true" /> : null}
      {hasOutPin ? <span className="k-pin out" aria-hidden="true" /> : null}
      {hasTopPin ? <span className="k-pin top" aria-hidden="true" /> : null}
      {hasTopReturnPin ? <span className="k-pin top-ret" aria-hidden="true" /> : null}
      {hasBotPin ? <span className="k-pin bot" aria-hidden="true" /> : null}

      <div className="k-head">
        <div className="k-title-wrap">
          <span className="st-mark k-badge-ring mono">
            {node.cls === "live" ? <OrbitRingSvg /> : null}
            {badgeInner}
          </span>
          <span className="st-name">{node.label}</span>
        </div>
        <div className="k-status-wrap">
          <span className="st-sub">{node.sub}</span>
          {node.cls === "live" && node.durText ? (
            <span className="k-live-clock mono">
              {node.run && node.run.round > 1
                ? `R${node.run.round} · ${node.durText}`
                : node.durText}
            </span>
          ) : null}
        </div>
      </div>

      <div className="k-foot">
        <span className="k-agent mono" title={node.agentDisplay}>
          {node.agentDisplay}
        </span>
        {node.cls === "live" ? (
          <EqBars />
        ) : node.durText ? (
          <span className="k-dur mono">{node.durText}</span>
        ) : null}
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
        title={`点击展开「${node.label}」台账`}
        onClick={onActivate}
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

function miniStepStateText(state: SubtaskMiniStepState): string {
  switch (state) {
    case "done":
      return "已完成";
    case "live":
      return "进行中";
    case "blocked":
      return "需你拍板";
    case "returned":
      return "已中止";
    default:
      return "待执行";
  }
}

function waveLinkTitle(
  prevWaveNumber: number,
  nextWaveNumber: number,
  linkState: SubtaskWaveLinkState,
): string {
  if (linkState === "active") {
    return `W${prevWaveNumber} 已合入父工作树 → 解锁并推进 W${nextWaveNumber}`;
  }
  if (linkState === "done") {
    return `W${prevWaveNumber} 已合入父工作树 → 已解锁 W${nextWaveNumber}`;
  }
  if (linkState === "blocked") {
    return `W${prevWaveNumber} 已合入父工作树 → W${nextWaveNumber} 待拍板`;
  }
  return `等待 W${prevWaveNumber} 合入父工作树后解锁 W${nextWaveNumber}`;
}

function KineticImplementSubmoduleStation(props: {
  node: KineticStageNode;
  submodule: KineticImplementSubmodule;
  hasVerifyStage: boolean;
  isSelected: boolean;
  clickable: boolean;
  hasInPin: boolean;
  hasOutPin: boolean;
  hasTopPin: boolean;
  hasTopReturnPin: boolean;
  hasBotPin: boolean;
  onActivate: () => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const {
    node,
    submodule,
    hasVerifyStage,
    isSelected,
    clickable,
    hasInPin,
    hasOutPin,
    hasTopPin,
    hasTopReturnPin,
    hasBotPin,
    onActivate,
    onOpenTask,
  } = props;

  const badgeInner =
    node.cls === "done" ? (
      <CheckMarkSvg />
    ) : node.cls === "returned" ? (
      <ReturnMarkSvg />
    ) : (
      <span>{node.badgeText}</span>
    );

  const headInner = (
    <>
      <div className="k-title-wrap">
        <span className="st-mark k-badge-ring mono">
          {node.cls === "live" ? <OrbitRingSvg /> : null}
          {badgeInner}
        </span>
        <span className="st-name">{node.label}</span>
        <span className="k-impl-topo-badge mono" data-mode={submodule.topologyMode}>
          {submodule.modeBadge}
        </span>
      </div>
      <div className="k-impl-mod-meta">
        <span className="st-sub mono">{node.sub}</span>
        {node.cls === "live" ? <EqBars /> : null}
      </div>
    </>
  );

  const allMerged = submodule.doneCount === submodule.totalCount && submodule.totalCount > 0;
  const barrierTone = allMerged
    ? "done"
    : submodule.aggregateCls === "blocked"
      ? "blocked"
      : submodule.aggregateCls === "live"
        ? "live"
        : "idle";
  const downstreamLabel = hasVerifyStage ? "G1 验真" : "后续阶段";

  return (
    <div
      className={`station k-impl-module ${node.cls}`}
      data-kinetic-id={node.id}
      data-node-kind="stage"
      data-selected={isSelected ? "true" : "false"}
    >
      {node.cls === "live" ? (
        <span className="k-laser-track" aria-hidden="true">
          <i className="k-laser-bar" />
        </span>
      ) : null}
      {hasInPin ? <span className="k-pin in" aria-hidden="true" /> : null}
      {hasOutPin ? <span className="k-pin out" aria-hidden="true" /> : null}
      {hasTopPin ? <span className="k-pin top" aria-hidden="true" /> : null}
      {hasTopReturnPin ? <span className="k-pin top-ret" aria-hidden="true" /> : null}
      {hasBotPin ? <span className="k-pin bot" aria-hidden="true" /> : null}

      {clickable ? (
        <button
          type="button"
          className="k-impl-mod-head k-impl-mod-head-btn"
          aria-pressed={isSelected}
          title="点击展开「实施」阶段台账"
          onClick={onActivate}
        >
          {headInner}
        </button>
      ) : (
        <div className="k-impl-mod-head">{headInner}</div>
      )}

      <div className="k-sub-waves" aria-label="实施裂变子卡波次">
        {submodule.waves.map((wave, waveIdx) => {
          const prevWave = waveIdx > 0 ? submodule.waves[waveIdx - 1] : null;
          const linkState = wave.inboundLinkState ?? "idle";
          const waveModeFull = `${wave.modeLabel} · ${wave.mechanismHint}`;
          return (
            <Fragment key={`wave-${wave.waveNumber}`}>
              {prevWave ? (
                <span
                  className="k-wave-link"
                  data-state={linkState}
                  title={waveLinkTitle(prevWave.waveNumber, wave.waveNumber, linkState)}
                  aria-hidden="true"
                >
                  <span className="k-wave-link-bar" />
                </span>
              ) : null}
              <div className="k-wave-col" data-wave-status={wave.status} data-wave-mode={wave.mode}>
                <div className="k-wave-head">
                  <span className="k-wave-tag mono">W{wave.waveNumber}</span>
                  <span className="k-wave-mode mono" title={waveModeFull}>
                    {waveModeFull}
                  </span>
                </div>
                <div className="k-wave-cards" role="list">
                  {wave.items.map((item) => {
                    const miniSummary = item.miniSteps
                      .map((s) => `${s.label}:${miniStepStateText(s.state)}`)
                      .join(" / ");
                    return (
                      <div
                        key={item.task.id}
                        className="k-sub-card"
                        data-status={item.cls}
                        role="listitem"
                      >
                        <div className="k-sub-card-head">
                          <span className="k-sub-dot" aria-hidden="true" />
                          {onOpenTask ? (
                            <button
                              type="button"
                              className="k-sub-card-trigger mono"
                              title={`${item.task.id} · ${item.task.title} (${miniSummary})`}
                              onClick={() => onOpenTask(item.task.id)}
                            >
                              {item.task.id}
                            </button>
                          ) : (
                            <span className="k-sub-card-id mono">{item.task.id}</span>
                          )}
                          <span className="k-sub-stage mono">{item.stageLabel}</span>
                        </div>
                        <div className="k-sub-card-title" title={item.task.title}>
                          {item.task.title}
                        </div>
                        <div className="k-sub-card-meta mono" data-tone={item.metaTone}>
                          <span className="k-sub-meta-primary" title={item.metaText}>
                            {item.metaText}
                          </span>
                          {item.metaRight ? (
                            <span className="k-sub-meta-stat">{item.metaRight}</span>
                          ) : null}
                        </div>
                        <div
                          className="k-sub-mini-track"
                          role="img"
                          aria-label={`子闭环进度：${miniSummary}`}
                        >
                          {item.miniSteps.map((step) => (
                            <span
                              key={step.key}
                              className="k-sub-mini-seg"
                              data-step={step.key}
                              data-state={step.state}
                              title={`${step.label} · ${miniStepStateText(step.state)}`}
                            />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>

      <div className="k-impl-mod-foot" data-tone={barrierTone}>
        <span className="k-barrier-left mono">
          <span>方案裂变</span>
          <span className="k-barrier-sep" aria-hidden="true">
            →
          </span>
          <span className="k-barrier-wave">
            {allMerged
              ? "全波已完成"
              : `当前 W${submodule.activeWaveNumber ?? 1}/${submodule.waves.length}`}
          </span>
        </span>
        <div
          className="k-barrier-track"
          role="progressbar"
          aria-label="子卡合入父工作树进度"
          aria-valuenow={submodule.doneCount}
          aria-valuemin={0}
          aria-valuemax={submodule.totalCount}
          data-tone={barrierTone}
        >
          <span className="k-barrier-fill" style={{ width: `${submodule.mergeProgressPct}%` }} />
        </div>
        <span className="k-barrier-right mono" data-tone={barrierTone}>
          {`合入父树 (${submodule.doneCount}/${submodule.totalCount}) → 唤醒 ${downstreamLabel}`}
        </span>
      </div>
    </div>
  );
}

export function DetailFlowRail(props: DetailFlowRailProps) {
  const {
    detail,
    childTasks,
    pipelineStages,
    normalizedRuns,
    selectedIdx,
    nowMs,
    taskRate,
    ratesByTask,
    pricing,
    detailsOpen,
    onToggleDetails,
    onSelectRun,
    onOpenTask,
    activeStageId,
    clickableStageIds,
    onSelectStage,
    onSelectAdvisor,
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
        childTasks,
        nowMs,
        taskRate,
        ratesByTask,
        pricing,
      }),
    [pipelineStages, normalizedRuns, detail, childTasks, nowMs, taskRate, ratesByTask, pricing],
  );

  const svgTracks = useKineticFlowCanvas({
    canvasRef,
    stageRef,
    model,
    taskRate: model.effectiveRate,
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

  const orderedStages = useMemo(
    () => pipelineStages.filter((s) => s !== "advise" && s !== "triage"),
    [pipelineStages],
  );
  const firstStageId = orderedStages[0];
  const lastStageId = orderedStages[orderedStages.length - 1];

  const rateRatio = Math.max(0.65, Math.min(2.2, Math.max(model.effectiveRate, 110) / 165));
  const motionVars = {
    "--spin-dur": `${(3.2 / rateRatio).toFixed(2)}s`,
  } as CSSProperties;

  const renderStageNode = (st: StageId) => {
    const node = model.nodes[st];
    if (!node) return null;
    const isSelected =
      activeStageId !== undefined
        ? activeStageId === st
        : node.runIdx >= 0 && node.runIdx === activeRunIdx;
    const clickable = node.runIdx >= 0 || Boolean(clickableStageIds?.has(st));
    const hasTopPin = st === "implement" && model.advisor.visible;
    const hasBotPin =
      model.reworkBus.visible &&
      (st === model.reworkBus.targetId || st === model.reworkBus.sourceId);
    const activate = () => {
      if (onSelectStage) {
        onSelectStage(st, node.runIdx >= 0 ? node.runIdx : undefined);
      } else if (node.runIdx >= 0) {
        onSelectRun(node.runIdx);
      }
    };

    if (st === "implement" && model.implementSubmodule) {
      return (
        <KineticImplementSubmoduleStation
          key={st}
          node={node}
          submodule={model.implementSubmodule}
          hasVerifyStage={Boolean(model.nodes.verify)}
          isSelected={isSelected}
          clickable={clickable}
          hasInPin={st !== firstStageId}
          hasOutPin={st !== lastStageId}
          hasTopPin={hasTopPin}
          hasTopReturnPin={hasTopPin}
          hasBotPin={hasBotPin}
          onActivate={activate}
          onOpenTask={onOpenTask}
        />
      );
    }

    return (
      <KineticStageStation
        key={st}
        node={node}
        isSelected={isSelected}
        clickable={clickable}
        hasInPin={st !== firstStageId}
        hasOutPin={st !== lastStageId}
        hasTopPin={hasTopPin}
        hasTopReturnPin={hasTopPin}
        hasBotPin={hasBotPin}
        onActivate={activate}
      />
    );
  };

  const advisor = model.advisor;
  const advisorClickable = advisor.runIdx >= 0 || Boolean(onSelectAdvisor);
  const advisorSelected = advisor.runIdx >= 0 && advisor.runIdx === activeRunIdx;

  const advisorCardContent = (
    <>
      <span className="k-pin in" aria-hidden="true" />
      <span className="k-pin bot" aria-hidden="true" />
      <div className="k-head">
        <div className="k-title-wrap">
          <span className="st-mark k-badge-ring mono">
            {advisor.cls === "live" ? <OrbitRingSvg /> : null}
            <span>{advisor.code}</span>
          </span>
          {advisor.cls === "live" || advisor.cls === "blocked" ? (
            <span className="k-adv-radar" aria-hidden="true" />
          ) : null}
          <span className="k-adv-title">{advisor.label}</span>
        </div>
        <span className="k-adv-sub">{advisor.sub}</span>
      </div>
      <div className="k-foot">
        <span className="k-agent mono" title={advisor.agentDisplay}>
          {advisor.agentDisplay}
        </span>
        {advisor.cls === "live" ? (
          <EqBars />
        ) : advisor.durText ? (
          <span className="k-dur mono">{advisor.durText}</span>
        ) : null}
      </div>
    </>
  );

  return (
    <aside className="detail-flow-rail kinetic-flow-rail" aria-label="实况执行流程轨">
      <div className="kinetic-flow-card" style={motionVars}>
        <header className="kinetic-card-head">
          <div className="kinetic-head-left">
            <span className="kinetic-beacon" data-tone={model.dockTicker.tone} aria-hidden="true" />
            <div className="kinetic-head-copy">
              <span className="kinetic-headline">{model.headline}</span>
              <span className="kinetic-head-sub">{model.subline}</span>
            </div>
          </div>
          <span className="kinetic-head-stat mono">{model.headerStatText}</span>
        </header>

        <div className="kinetic-board-scroll">
          <div
            className="kinetic-stage"
            ref={stageRef}
            style={{ minWidth: `${model.stageMinWidthPx}px` }}
          >
            <svg className="kinetic-wires-svg" aria-hidden="true">
              {svgTracks.map((tr) => (
                <path
                  key={tr.id}
                  className="k-wire-path"
                  data-wire-id={tr.id}
                  data-state={tr.state}
                  data-tone={tr.tone}
                  d={tr.d}
                />
              ))}
              {!reducedMotion
                ? svgTracks
                    .filter((tr) => tr.state === "active")
                    .map((tr) => (
                      <path
                        key={`${tr.id}-flow`}
                        className="k-wire-flow"
                        data-tone={tr.tone}
                        d={tr.d}
                      />
                    ))
                : null}
            </svg>
            <canvas ref={canvasRef} className="kinetic-canvas" aria-hidden="true" />

            {advisor.visible ? (
              <div className="k-row-top" style={{ gridTemplateColumns: model.gridTemplateColumns }}>
                <div className="k-adv-anchor" style={{ gridColumn: `${model.advColStart}` }}>
                  <div className="k-adv-slot">
                    {advisorClickable ? (
                      <button
                        type="button"
                        className="kinetic-advisor-node"
                        data-kinetic-id="advise"
                        data-status={advisor.cls}
                        data-selected={advisorSelected ? "true" : "false"}
                        aria-pressed={advisorSelected}
                        onClick={() => {
                          if (onSelectAdvisor) {
                            onSelectAdvisor(advisor.runIdx);
                          } else if (advisor.runIdx >= 0) {
                            onSelectRun(advisor.runIdx);
                          }
                        }}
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
                </div>
                {model.hasRightRedlineSlot ? (
                  <span
                    className={`k-redline-hint mono${advisor.cls === "live" || advisor.cls === "blocked" ? " is-hot" : ""}`}
                    style={{ gridColumn: `${model.redlineColStart} / -1` }}
                  >
                    {advisor.cls === "live"
                      ? "顾问会诊中 · 仅重大分歧/硬红线升级人工"
                      : "五条人类硬红线守卫 · 常规分歧顾问自决"}
                  </span>
                ) : null}
              </div>
            ) : null}

            <div
              className="stations kinetic-stations k-row-main"
              style={{ gridTemplateColumns: model.gridTemplateColumns }}
            >
              {model.isParallelVerify && model.forkPair ? (
                <>
                  {model.preForkStages.map(renderStageNode)}
                  <div className="k-fork-stack">
                    {renderStageNode(model.forkPair[0])}
                    {renderStageNode(model.forkPair[1])}
                  </div>
                  <div
                    className="kinetic-sync-node"
                    data-kinetic-id="sync"
                    data-sync-status={model.syncGate.cls}
                    role="status"
                  >
                    <span className="k-pin in" aria-hidden="true" />
                    <span className="k-pin out" aria-hidden="true" />
                    <div className="k-sync-head">
                      <span className="k-sync-badge mono">AND</span>
                      <span className="k-sync-title">双绿合闸</span>
                    </div>
                    <span className="k-sync-sub mono">{model.syncGate.label}</span>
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
                  className={`k-bus-pill mono${model.reworkBus.active || model.reworkBus.hasHistory ? " is-rework" : ""}`}
                >
                  {model.reworkBus.badgeText}
                </span>
              </div>
            ) : null}
          </div>
        </div>

        <footer className="kinetic-dock">
          <div className="flow-dock-ticker" data-dock-tone={model.dockTicker.tone}>
            {model.isFlowActive ? (
              <span className="kinetic-flame-badge" aria-hidden="true">
                <KilnStepFlameIcon />
              </span>
            ) : null}
            <span className="kinetic-ticker-stage mono">{model.dockTicker.badge}</span>
            <span
              className={`kinetic-ticker-msg mono${model.isFlowActive && !reducedMotion ? " is-heat-text" : ""}`}
              title={model.dockTicker.text}
            >
              &gt; {model.dockTicker.text}
            </span>
          </div>

          <button
            type="button"
            className={`btn btn-sm kinetic-drawer-btn${detailsOpen ? "" : " btn-light"}`}
            aria-expanded={detailsOpen}
            onClick={onToggleDetails}
          >
            {detailsOpen ? "收起时间轴" : "展开轮次时间轴"}
          </button>
        </footer>

        {normalizedRuns.length > 0 ? (
          <div className="kinetic-runs-strip" data-open={detailsOpen ? "true" : "false"}>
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
                  Math.min(96, ((run.startMs - ganttSpan.minStart) / ganttSpan.totalSpan) * 100),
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
        ) : null}
      </div>
    </aside>
  );
}

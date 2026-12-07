import { useEffect, useRef, useState } from "react";
import { fmtDurationMs } from "../../state/format";
import { KilnHearthThinkingIcon, KilnStepFlameIcon } from "../ChatThinkingCard";
import { extractLiveBurnSteps, summarizeObservedRunTools } from "./detailHelpers";
import {
  AdvisorGlyph,
  ArrowLeftGlyph,
  ArrowRightGlyph,
  CheckGlyph,
  ErrorGlyph,
  ReturnGlyph,
} from "./DetailStageIcons";
import type { StageLedgerItem } from "./stageLedgerModel";

export interface DetailStageSpotlightProps {
  taskId: string;
  item: StageLedgerItem;
  p2Expanded: boolean;
  onToggleP2: () => void;
  onJumpToItem: (itemId: string) => void;
  onQuickSteer: (message: string, interrupt: boolean) => Promise<boolean>;
}

function renderInlineCodeNodes(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={idx} className="rich-code mono">
        {part.slice(1, -1)}
      </code>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

function renderInlineMarkdownNodes(line: string) {
  const tokens = line.split(/(\*\*[^*]+\*\*)/g);
  return tokens.map((tok, idx) => {
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return <b key={idx}>{renderInlineCodeNodes(tok.slice(2, -2))}</b>;
    }
    return <span key={idx}>{renderInlineCodeNodes(tok)}</span>;
  });
}

function FormattedCopy({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return null;
  return (
    <div className="rich-copy">
      {lines.map((line, i) => (
        <p key={i} className="rich-para">
          {renderInlineMarkdownNodes(line)}
        </p>
      ))}
    </div>
  );
}

export function DetailStageSpotlight({
  taskId,
  item,
  p2Expanded,
  onToggleP2,
  onJumpToItem,
  onQuickSteer,
}: DetailStageSpotlightProps) {
  const [steerText, setSteerText] = useState("");
  const [steerBusy, setSteerBusy] = useState(false);
  const [tickNow, setTickNow] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const activeTaskRef = useRef(taskId);
  const steerSeqRef = useRef(0);
  activeTaskRef.current = taskId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    steerSeqRef.current += 1;
    setSteerText("");
    setSteerBusy(false);
  }, [taskId]);

  const isLive = item.tone === "live" && item.run !== null;
  useEffect(() => {
    if (!isLive) return;
    const id = window.setInterval(() => setTickNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isLive]);

  const liveSteps = isLive && item.run ? extractLiveBurnSteps(item.run.raw.events) : [];
  const liveDurMs =
    isLive && item.run ? Math.max(0, Math.max(Date.now(), tickNow) - item.run.startMs) : 0;
  const toolSummary = !isLive && item.run ? summarizeObservedRunTools(item.run.raw.events) : null;
  const hasObservedToolTrace =
    toolSummary !== null &&
    (toolSummary.shellToolCalls > 0 ||
      toolSummary.mcpToolCalls > 0 ||
      toolSummary.writePaths.length > 0 ||
      toolSummary.failedToolEnds.length > 0);

  const submitSteer = async (interrupt: boolean): Promise<void> => {
    if (steerBusy || steerText.trim().length === 0) return;
    const reqTaskId = taskId;
    const seq = ++steerSeqRef.current;
    const isCurrent = () =>
      mountedRef.current && activeTaskRef.current === reqTaskId && steerSeqRef.current === seq;
    setSteerBusy(true);
    try {
      const ok = await onQuickSteer(steerText, interrupt);
      if (!isCurrent()) return;
      if (ok) setSteerText("");
    } finally {
      if (isCurrent()) setSteerBusy(false);
    }
  };

  const blockingFindings = item.findings.filter((f) => f.severity === "P0" || f.severity === "P1");
  const p2Findings = item.findings.filter((f) => f.severity === "P2");
  const visibleFindings = p2Expanded ? [...blockingFindings, ...p2Findings] : blockingFindings;

  return (
    <>
      {isLive ? (
        <section className="band-section" data-live-execution-panel="true">
          <div className="focus-head">
            <span className="focus-title">实时执行动态</span>
            <span className="mono ledger-live-clock">正在运行 · {fmtDurationMs(liveDurMs)}</span>
          </div>
          <div className="ledger-live-panel">
            <div className="ledger-live-stream">
              <div className="ledger-live-head">
                <KilnHearthThinkingIcon />
                <span>
                  {item.agent} 正在执行 {item.tabLabel}…
                </span>
              </div>
              {liveSteps.length > 0 ? (
                liveSteps.map((step, sIdx) => {
                  const isLatest = !step.done && sIdx === liveSteps.length - 1;
                  const rowCls = step.isError ? "is-error" : step.done ? "is-done" : "is-active";
                  return (
                    <div key={step.id} className={`ledger-live-row ${rowCls}`}>
                      <span className="ledger-live-ico">
                        {isLatest ? (
                          <KilnStepFlameIcon />
                        ) : step.isError ? (
                          <ErrorGlyph />
                        ) : (
                          <CheckGlyph />
                        )}
                      </span>
                      <span className="ledger-live-cmd" title={step.label}>
                        {step.label}
                      </span>
                      <span className="ledger-live-ts">{step.timeText}</span>
                    </div>
                  );
                })
              ) : (
                <div className="ledger-live-row is-active">
                  <span className="ledger-live-ico">
                    <KilnStepFlameIcon />
                  </span>
                  <span className="ledger-live-cmd">已唤醒执行器，等待工具调用或输出流…</span>
                  <span className="ledger-live-ts">实时</span>
                </div>
              )}
            </div>

            <div className="ledger-live-steer">
              <div className="ledger-steer-caption">
                <b>随时中途纠偏</b>
                <span className="ledger-sub">
                  默认回车立即中断当前棒切入；Shift+Enter 排队下一棒
                </span>
              </div>
              <div className="ledger-steer-row">
                <input
                  type="text"
                  className="input input-sm"
                  aria-label="中途纠偏指令"
                  placeholder="补充约束或修正方向…"
                  value={steerText}
                  disabled={steerBusy}
                  onChange={(e) => setSteerText((e.currentTarget as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void submitSteer(true);
                    } else if (e.key === "Enter" && e.shiftKey) {
                      e.preventDefault();
                      void submitSteer(false);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm btn-light"
                  disabled={steerBusy || steerText.trim().length === 0}
                  onClick={() => void submitSteer(false)}
                >
                  {steerBusy ? "发送中…" : "发送纠偏"}
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {hasObservedToolTrace && toolSummary ? (
        <section className="tool-trace-strip mono" data-observed-tool-trace="true">
          <span className="tele-label">内核观测轨迹：</span>
          {toolSummary.shellToolCalls === 0 && toolSummary.mcpToolCalls > 0 ? (
            <span className="pill">
              仅调用 MCP 工具，未执行本机 Shell 命令（MCP {toolSummary.mcpToolCalls} 次）
            </span>
          ) : toolSummary.shellToolCalls === 0 && toolSummary.mcpToolCalls === 0 ? (
            <span className="pill">未观测到任何工具调用</span>
          ) : (
            <span className="pill">
              Shell/工作区工具 {toolSummary.shellToolCalls} 次 · MCP {toolSummary.mcpToolCalls} 次
            </span>
          )}
          <span className={`pill ${toolSummary.writePaths.length > 0 ? "is-done" : ""}`}>
            实际写入文件 {toolSummary.writePaths.length} 个
          </span>
          {toolSummary.failedToolEnds.length > 0 ? (
            <span className="pill is-bad">工具执行失败 {toolSummary.failedToolEnds.length} 次</span>
          ) : null}
          {toolSummary.repeatedFailure ? (
            <span className="pill is-ask" data-repeated-tool-failure="true">
              同工具连续报错停滞：{toolSummary.repeatedFailure.name} ×{" "}
              {toolSummary.repeatedFailure.count}
            </span>
          ) : null}
        </section>
      ) : null}

      {item.advisorDetail ? (
        <section className="focus-band is-advise" aria-label="技术顾问救援裁决">
          <div className="focus-head">
            <span className="focus-title">
              <AdvisorGlyph />
              <span>AD 技术顾问救援（卡点诊断与裁决 · {item.advisorDetail.decisionKind}）</span>
            </span>
            {item.jumpToFixItemId ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onJumpToItem(item.jumpToFixItemId!)}
              >
                <span>查看下轮如何执行</span>
                <ArrowRightGlyph />
              </button>
            ) : null}
          </div>
          <div className="split-cols">
            <div className="split-col">
              <span className="col-cap">01 · 实证根因与触发问题</span>
              <FormattedCopy text={item.advisorDetail.triggerProblem} />
            </div>
            <div className="split-col">
              <span className="col-cap">02 · 裁决方案与执行指令</span>
              <p className="rich-copy">
                <b>{item.advisorDetail.chosenApproach}</b>
              </p>
              {item.advisorDetail.actionPlan ? (
                <FormattedCopy text={item.advisorDetail.actionPlan} />
              ) : null}
              <div>
                <span
                  className={`pill ${item.advisorDetail.redlineTriggered ? "is-ask" : "is-done"}`}
                >
                  {item.advisorDetail.redlineVerdict}
                </span>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {item.findings.length > 0 && item.tone === "returned" ? (
        <section className="focus-band is-return" aria-label="审查打回缺陷清单">
          <div className="focus-head">
            <span className="focus-title">
              <ReturnGlyph />
              <span>
                审查打回缺陷清单（{blockingFindings.length} 项阻塞项 · {p2Findings.length} 项 P2
                建议）
              </span>
            </span>
            <div className="inline-actions">
              {p2Findings.length > 0 ? (
                <button type="button" className="btn btn-sm" onClick={onToggleP2}>
                  {p2Expanded ? "收起 P2 建议" : `展开其余 ${p2Findings.length} 项 P2`}
                </button>
              ) : null}
              {item.jumpToFixItemId ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onJumpToItem(item.jumpToFixItemId!)}
                >
                  <span>{item.jumpToFixLabel ?? "查看修复轮"}</span>
                  <ArrowRightGlyph />
                </button>
              ) : null}
            </div>
          </div>
          <div className="findings-list">
            {visibleFindings.map((f, idx) => (
              <div key={`${f.severity}-${idx}`} className="finding-item">
                <div className="finding-head">
                  <div className="finding-left">
                    <span className={`sev-tag mono ${f.severity === "P2" ? "is-p2" : ""}`}>
                      {f.severity}
                    </span>
                    <span className="finding-title">{f.title}</span>
                  </div>
                  {f.location ? <span className="finding-loc mono">{f.location}</span> : null}
                </div>
                {f.detail ? <p className="finding-detail">{f.detail}</p> : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {item.upstreamTrigger ? (
        <section className="focus-band is-fix" aria-label="本轮承接修复闭环">
          <div className="focus-head">
            <span className="focus-title">
              <CheckGlyph />
              <span>本轮承接修复来源：{item.upstreamTrigger.sourceTitle}</span>
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onJumpToItem(item.upstreamTrigger!.sourceItemId)}
            >
              <ArrowLeftGlyph />
              <span>回看打回或诊断来源</span>
            </button>
          </div>
          <div className="split-cols">
            <div className="split-col">
              <span className="col-cap">上游打回 / 触发问题</span>
              <div className="files-wrap">
                {item.upstreamTrigger.issues.slice(0, 6).map((issue, idx) => (
                  <span key={idx} className="file-chip">
                    {issue}
                  </span>
                ))}
              </div>
            </div>
            <div className="split-col">
              <span className="col-cap">本轮真实修复内容</span>
              <FormattedCopy text={item.fixExcerpt || item.summary} />
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}

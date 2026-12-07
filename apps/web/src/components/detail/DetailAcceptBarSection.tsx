import { useEffect, useRef, useState } from "react";
import { describeTaskAcceptanceMode, type GateReport, type StageId } from "@kiln/protocol/web";
import { acceptEvidenceUrl, fetchAcceptServiceLog } from "../../api/client";
import type {
  AcceptServiceStatus,
  AcceptVerificationReport,
  TaskAttachment,
  TaskDetailResponse,
  TaskRunDetail,
} from "../../api/types";
import { FileTextIcon, ShieldIcon } from "../Icons";
import { formatAcceptanceModeSummary, isSafeHttpUrl } from "../../state/format";
import { isGatePassed, type NormalizedRun } from "./detailHelpers";

export interface AntiDriftGateBadge {
  label: string;
  text: string;
  tone: "ok" | "warn" | "bad";
}

export interface DetailAcceptBarSectionProps {
  detail: TaskDetailResponse;
  normalizedRuns: NormalizedRun[];
  pipelineStages: StageId[];
  authMode: "local" | "remote";
  alignHeadline: string;
  antiDriftGates: AntiDriftGateBadge[];
  reviewSkippedByFastForward: boolean;
  acceptSkippedByFastForward: boolean;
  onOpenBriefModal: () => void;
  onOpenCustomLightbox: (url: string, att: TaskAttachment) => void;
}

export function DetailAcceptBarSection({
  detail,
  normalizedRuns,
  pipelineStages,
  authMode,
  alignHeadline,
  antiDriftGates,
  reviewSkippedByFastForward,
  acceptSkippedByFastForward,
  onOpenBriefModal,
  onOpenCustomLightbox,
}: DetailAcceptBarSectionProps) {
  const { card, state: taskState } = detail;
  const [acceptLogPreview, setAcceptLogPreview] = useState<{
    runDir: string;
    service: string;
    text: string;
    loading: boolean;
    error?: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const activeCardIdRef = useRef(card.id);
  const logReqSeqRef = useRef(0);
  activeCardIdRef.current = card.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    logReqSeqRef.current += 1;
    setAcceptLogPreview(null);
  }, [card.id]);

  let latestAcceptRun: TaskRunDetail | null = null;
  for (let i = detail.runs.length - 1; i >= 0; i -= 1) {
    const candidate = detail.runs[i]!;
    if (candidate.acceptReport || candidate.meta?.stage === "accept") {
      latestAcceptRun = candidate;
      if (candidate.acceptReport) break;
    }
  }
  const latestReport: AcceptVerificationReport | undefined = latestAcceptRun?.acceptReport;
  const liveEnv = detail.activeAcceptEnv;
  const displayedServices: AcceptServiceStatus[] =
    liveEnv?.services && liveEnv.services.length > 0
      ? liveEnv.services
      : (latestReport?.services ?? []);
  const logRunDir =
    latestAcceptRun?.dirName ??
    normalizedRuns.find((r) => r.stage === "accept" && r.visualState === "active")?.raw.dirName ??
    null;
  const validImages =
    latestReport?.evidence_files.filter((ev) => ev.valid && ev.kind === "image") ?? [];
  const acceptMode = describeTaskAcceptanceMode({
    track: card.track,
    human_accept: card.contract.human_accept,
    workflow: card.workflow,
  });
  const acceptModeDesc = formatAcceptanceModeSummary(acceptMode);

  let latestGate: GateReport | undefined;
  for (let i = detail.runs.length - 1; i >= 0; i -= 1) {
    const g = detail.runs[i]?.gate;
    if (g) {
      latestGate = g;
      break;
    }
  }
  const latestReviewRun = [...normalizedRuns].reverse().find((r) => r.stage === "review");
  const hasReviewStage = pipelineStages.includes("review");
  const gateMatrixPassed = latestGate ? isGatePassed(latestGate) : false;
  const gateFailedReason = latestGate
    ? !latestGate.schema_ok
      ? "Schema 异常"
      : !latestGate.scope_ok
        ? "范围越界"
        : latestGate.artifacts_ok === false
          ? "产物缺失"
          : latestGate.probes_ok === false
            ? "冻结探针未通过"
            : latestGate.invariants_ok === false
              ? "契约不变量未通过"
              : `exit ${latestGate.accept_exit_code}`
    : "";
  const gateMatrixStatus = latestGate
    ? gateMatrixPassed
      ? "通过"
      : `失败 (${gateFailedReason})`
    : "待执行";
  const reviewMatrixStatus = !hasReviewStage
    ? "未启用"
    : !latestReviewRun
      ? reviewSkippedByFastForward
        ? "已跳过"
        : "待执行"
      : latestReviewRun.visualState === "done"
        ? "已审查"
        : latestReviewRun.visualState === "active"
          ? "进行中"
          : "待决策/退回";
  const acceptMatrixStatus = latestReport?.command_error
    ? "命令执行异常"
    : latestReport
      ? latestReport.verdict === "pass" && latestReport.gate_ok
        ? "通过"
        : latestReport.verdict === "blocked"
          ? "已拦截（防假门禁）"
          : "未通过"
      : acceptSkippedByFastForward
        ? "已跳过"
        : acceptMode === "human_approval"
          ? taskState.status === "waiting" && taskState.stage === "accept"
            ? "等待人工审批"
            : taskState.status === "done"
              ? "已审批通过"
              : "待人工审批"
          : acceptMode === "none"
            ? "仅门禁核验"
            : "待执行";

  const openServiceLog = async (svcName: string) => {
    if (!logRunDir) return;
    if (acceptLogPreview?.service === svcName && acceptLogPreview.runDir === logRunDir) {
      logReqSeqRef.current += 1;
      setAcceptLogPreview(null);
      return;
    }
    const reqCardId = card.id;
    const reqRunDir = logRunDir;
    const seq = ++logReqSeqRef.current;
    const isCurrent = () =>
      mountedRef.current && activeCardIdRef.current === reqCardId && logReqSeqRef.current === seq;

    setAcceptLogPreview({ runDir: reqRunDir, service: svcName, text: "", loading: true });
    try {
      const text = await fetchAcceptServiceLog(reqCardId, reqRunDir, svcName);
      if (!isCurrent()) return;
      setAcceptLogPreview({ runDir: reqRunDir, service: svcName, text, loading: false });
    } catch (err) {
      if (!isCurrent()) return;
      setAcceptLogPreview({
        runDir: reqRunDir,
        service: svcName,
        text: "",
        loading: false,
        error: err instanceof Error ? err.message : "读取服务日志失败",
      });
    }
  };

  return (
    <div className="ledger-guard-band">
      <div className="v7-sec-bar">
        <span className="v7-sec-title">门禁与真实验收总览</span>
        <span className="v7-sec-sub">防跑偏对齐 · 三联验真矩阵 · 被测环境与视觉证据</span>
      </div>
      <div className="v7-gov-frame">
        <section className="ledger-align-bar" aria-label="防跑偏门禁状态">
          <div className="ledger-align-head">
            <span className="ledger-align-label">
              <ShieldIcon />
              <b>防跑偏对齐</b>
            </span>
            <span className="ledger-align-headline" title={alignHeadline}>
              {alignHeadline}
            </span>
            <button type="button" className="tui-ghost-btn" onClick={onOpenBriefModal}>
              <FileTextIcon />
              <span>BRIEF.md</span>
            </button>
          </div>
          <div className="ledger-align-pills">
            {antiDriftGates.map((g) => (
              <span key={g.label} className={`ledger-gate-pill is-${g.tone}`}>
                <span className="muted">{g.label}</span>
                <b className="mono">{g.text}</b>
              </span>
            ))}
          </div>
        </section>

        <section
          className="ledger-accept-matrix"
          data-accept-matrix="true"
          aria-label="验真与验收矩阵"
        >
          <div className="ledger-matrix-cell">
            <span>隔离门禁（verify）</span>
            <span className={`chip ${latestGate ? (gateMatrixPassed ? "is-ok" : "is-bad") : ""}`}>
              {gateMatrixStatus}
            </span>
          </div>
          <div className="ledger-matrix-cell">
            <span>代码审查（review）</span>
            <span
              className={`chip ${
                reviewMatrixStatus === "已审查" || reviewMatrixStatus === "已跳过" ? "is-ok" : ""
              }`}
            >
              {reviewMatrixStatus}
            </span>
          </div>
          <div className="ledger-matrix-cell">
            <span>验收：{acceptModeDesc.label}</span>
            <span
              className={`chip ${
                acceptMatrixStatus === "通过" ||
                acceptMatrixStatus === "已审批通过" ||
                acceptMatrixStatus === "已跳过"
                  ? "is-ok"
                  : acceptMatrixStatus === "命令执行异常" ||
                      acceptMatrixStatus === "已拦截（防假门禁）" ||
                      acceptMatrixStatus === "未通过"
                    ? "is-bad"
                    : ""
              }`}
            >
              {acceptMatrixStatus}
            </span>
          </div>
        </section>

        {displayedServices.length > 0 ? (
          <section className="ledger-svc-bar" aria-label="被测服务状态">
            <div className="accept-svc-pills">
              <b className="v7-gov-svc-title">{liveEnv ? "被测环境运行中" : "最近验收被测服务"}</b>
              {displayedServices.map((svc) => (
                <span key={svc.name} className="accept-svc-pill">
                  <span
                    className={`dot ${
                      svc.status === "ready" || svc.status === "stopped" ? "dot-ok" : "dot-bad"
                    }`}
                  />
                  <span className="mono">{svc.name}</span>
                  {svc.proxy_port || svc.port ? (
                    <span className="mono muted">:{svc.proxy_port ?? svc.port}</span>
                  ) : null}
                  <span>
                    {svc.status === "ready"
                      ? "就绪"
                      : svc.status === "stopped"
                        ? "已清理"
                        : svc.status}
                  </span>
                  {liveEnv && authMode === "local" && isSafeHttpUrl(svc.url) ? (
                    <a
                      href={svc.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="link mono"
                    >
                      打开
                    </a>
                  ) : null}
                  {logRunDir ? (
                    <button
                      type="button"
                      className="link"
                      onClick={() => void openServiceLog(svc.name)}
                    >
                      日志
                    </button>
                  ) : null}
                </span>
              ))}
            </div>
            {acceptLogPreview ? (
              <div className="code v7-gov-log">
                {acceptLogPreview.loading
                  ? `正在加载 ${acceptLogPreview.service} 日志…`
                  : acceptLogPreview.error
                    ? acceptLogPreview.error
                    : acceptLogPreview.text || "(日志为空)"}
              </div>
            ) : null}
          </section>
        ) : null}

        {latestReport && latestAcceptRun ? (
          <section className="ledger-evidence-box" aria-label="真实验收证据">
            <div className="accept-evidence-head">
              <div className="v7-gov-inline">
                <b className="v7-gov-ev-title">真实验收证据（{latestAcceptRun.dirName}）</b>
                <span
                  className={`chip ${
                    !latestReport.command_error &&
                    latestReport.verdict === "pass" &&
                    latestReport.gate_ok
                      ? "is-ok"
                      : "is-bad"
                  }`}
                >
                  {latestReport.command_error
                    ? "命令执行异常"
                    : latestReport.verdict === "pass" && latestReport.gate_ok
                      ? "真实验收通过"
                      : latestReport.verdict === "blocked"
                        ? "防假验收拦截"
                        : "验收未通过"}
                </span>
                {latestReport.entry_mode ? (
                  <span className="chip">{latestReport.entry_mode}</span>
                ) : null}
                {latestReport.evidence_policy?.kind === "visual" ? (
                  <span className="chip" data-accept-evidence-policy="visual">
                    视觉取证 ·{" "}
                    {latestReport.evidence_policy.source === "tui_or_render"
                      ? "TUI/渲染"
                      : latestReport.evidence_policy.source === "browser"
                        ? "浏览器"
                        : "桌面"}{" "}
                    ≥{latestReport.evidence_policy.min_images}图
                  </span>
                ) : latestReport.evidence_policy?.kind === "artifacts" ? (
                  <span className="chip" data-accept-evidence-policy="artifacts">
                    产物取证 ≥{latestReport.evidence_policy.min_files}份
                  </span>
                ) : null}
                {latestReport.traffic.observed ? (
                  <span className="chip">
                    代理观测 {latestReport.traffic.total_requests} 次请求 · 4xx/5xx:{" "}
                    {latestReport.traffic.error_responses.length}
                  </span>
                ) : null}
              </div>
              {latestReport.rejection_reasons.length > 0 ? (
                <div className="v7-gov-chips">
                  {latestReport.rejection_reasons.map((reason) => (
                    <span key={reason} className="chip is-bad mono">
                      {reason}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            {latestReport.command_error ? (
              <div className="warn-line" data-accept-command-error="true">
                验收命令执行异常（{latestReport.command_error.command}
                {typeof latestReport.command_error.exit_code === "number"
                  ? ` · exit=${latestReport.command_error.exit_code}`
                  : ""}
                ）：{latestReport.command_error.detail}
              </div>
            ) : null}

            {latestReport.scenarios.length > 0 ? (
              <div className="accept-scenario-list">
                {latestReport.scenarios.map((sc, sIdx) => (
                  <span
                    key={`${sc.name}-${sIdx}`}
                    className={`chip ${
                      sc.status === "pass" ? "is-ok" : sc.status === "fail" ? "is-bad" : ""
                    }`}
                    title={sc.note}
                  >
                    {sc.status === "pass" ? "通过 · " : sc.status === "fail" ? "未过 · " : "- "}
                    {sc.name}
                  </span>
                ))}
              </div>
            ) : null}

            {latestReport.evidence_policy?.kind === "visual" &&
            validImages.length < latestReport.evidence_policy.min_images ? (
              <div className="warn-line" data-accept-missing-visual="true">
                尚未落盘足量有效视觉截图证据（已校验 {validImages.length} / 要求至少{" "}
                {latestReport.evidence_policy.min_images} 张有效 PNG/JPEG/WebP）。
              </div>
            ) : null}

            {latestReport.evidence_files.length > 0 ? (
              <div data-accept-evidence-files="true" className="v7-gov-chips">
                {latestReport.evidence_files.map((ev) => (
                  <span
                    key={`ev-meta-${ev.rel_path}`}
                    className={`chip mono ${ev.valid ? "is-ok" : "is-bad"}`}
                    title={ev.error}
                  >
                    {ev.rel_path} · {ev.valid ? "有效" : `无效(${ev.error ?? "校验失败"})`}
                  </span>
                ))}
              </div>
            ) : null}

            {validImages.length > 0 ? (
              <div className="accept-thumb-grid">
                {validImages.map((ev) => (
                  <button
                    key={ev.rel_path}
                    type="button"
                    className="accept-thumb-btn"
                    onClick={() =>
                      onOpenCustomLightbox(
                        acceptEvidenceUrl(card.id, latestAcceptRun!.dirName, ev.rel_path),
                        {
                          id: `ev-${relPathSafe(ev.rel_path)}`,
                          filename: ev.rel_path,
                          mime_type:
                            ev.mime_type === "image/jpeg" || ev.mime_type === "image/webp"
                              ? ev.mime_type
                              : "image/png",
                          size_bytes: Math.max(1, ev.size_bytes),
                          sha256: "verified-evidence",
                          rel_path: ev.rel_path,
                          added_at: latestReport.checked_at ?? new Date().toISOString(),
                        },
                      )
                    }
                  >
                    <img
                      src={acceptEvidenceUrl(card.id, latestAcceptRun!.dirName, ev.rel_path)}
                      alt={ev.rel_path}
                    />
                    <span className="mono">{ev.rel_path}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function relPathSafe(p: string): string {
  return p.replace(/[^a-zA-Z0-9._-]/g, "_");
}

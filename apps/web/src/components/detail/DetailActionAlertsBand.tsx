import { useEffect, useRef, useState } from "react";
import type { PendingDecision } from "@kiln/protocol/web";
import type { BootstrapTask, TaskDetailResponse } from "../../api/types";
import { fmtTime, stageMeta } from "../../state/format";
import { useKilnStore } from "../../state/store";
import { HostStagedDiffSection } from "../HostStagedDiffSection";
import { DecisionBox } from "../DecisionBox";
import { ReviewChecklistPanel } from "../ReviewChecklistPanel";

export interface WaitingChildDecisionItem {
  child: BootstrapTask;
  decision: PendingDecision | null;
}

export interface DetailActionAlertsBandProps {
  detail: TaskDetailResponse;
  pendingDecision: TaskDetailResponse["pendingDecision"] | null | undefined;
  latestExternalEvent: NonNullable<TaskDetailResponse["stateEvents"]>[number] | undefined;
  showChecklistAboveDecision: boolean;
  steerOpen: boolean;
  onToggleSteer: () => void;
  onCloseSteer: () => void;
  waitingChildDecisions?: ReadonlyArray<WaitingChildDecisionItem>;
  onOpenTask?: (taskId: string) => void;
}

/**
 * 始终外露的高后果动作与阻断提示带：
 * 人工裁定（DecisionBox）、外部等待（external-box）、宿主暂存 diff、
 * 冲突恢复拦截（conflict-box）与运行中补充纠偏（steer-panel），
 * 绝不折叠进次级台账抽屉。正常巡航时若无内容则零占位。
 */
export function DetailActionAlertsBand(props: DetailActionAlertsBandProps) {
  const {
    detail,
    pendingDecision,
    latestExternalEvent,
    showChecklistAboveDecision,
    steerOpen,
    onToggleSteer,
    onCloseSteer,
    waitingChildDecisions,
    onOpenTask,
  } = props;
  const { store, state } = useKilnStore();
  const [steerText, setSteerText] = useState("");
  const [steerSubmitting, setSteerSubmitting] = useState(false);

  const card = detail.card;
  const taskState = detail.state;
  const restoreErr = state.restoreResult && !state.restoreResult.ok ? state.restoreResult : null;
  const openChildTask = onOpenTask ?? ((id: string) => store.openTask(id));
  const showChildDecisions =
    taskState.status !== "waiting" &&
    Boolean(waitingChildDecisions && waitingChildDecisions.length > 0);
  const activeTaskIdRef = useRef(card.id);
  const steerReqSeqRef = useRef(0);
  activeTaskIdRef.current = card.id;

  useEffect(() => {
    steerReqSeqRef.current += 1;
    setSteerText("");
    setSteerSubmitting(false);
  }, [card.id]);

  const canSteer =
    taskState.status === "running" ||
    taskState.status === "queued" ||
    taskState.status === "paused";

  const submitSteer = async (interrupt: boolean) => {
    if (steerSubmitting || steerText.trim().length === 0) return;
    const reqTaskId = card.id;
    const seq = ++steerReqSeqRef.current;
    const isCurrent = () => activeTaskIdRef.current === reqTaskId && steerReqSeqRef.current === seq;
    setSteerSubmitting(true);
    const ok = await store.steerTask(reqTaskId, steerText, interrupt);
    if (!isCurrent()) return;
    setSteerSubmitting(false);
    if (ok) {
      setSteerText("");
      onCloseSteer();
    }
  };

  return (
    <div className="detail-alerts-band">
      {restoreErr ? (
        <div className="conflict-box" role="alert">
          <div className="conflict-head">
            <span>
              {restoreErr.code === "hash_mismatch"
                ? "拦截恢复：目标文件已被后续修改（409 hash_mismatch）"
                : restoreErr.message}
            </span>
            <button type="button" className="btn btn-sm" onClick={() => store.clearRestoreResult()}>
              关闭
            </button>
          </div>
          {restoreErr.conflicts && restoreErr.conflicts.length > 0 ? (
            restoreErr.conflicts.map((c, idx) => (
              <div key={idx} style={{ marginTop: "8px" }}>
                <div className="conflict-meta">
                  <div>冲突路径：{c.targetCanonicalPath}</div>
                  <div>期望 SHA256：{c.expectedPostSha256 ?? "<none>"}</div>
                  <div>实际 SHA256：{c.actualSha256 ?? "<missing>"}</div>
                </div>
                {c.diff ? <div className="code">{c.diff}</div> : null}
              </div>
            ))
          ) : restoreErr.hashMismatch ? (
            <div className="conflict-meta">
              <div>冲突路径：{restoreErr.hashMismatch.path}</div>
              <div>期望 SHA256：{restoreErr.hashMismatch.expectedSha256}</div>
              <div>实际 SHA256：{restoreErr.hashMismatch.actualSha256}</div>
              {restoreErr.hashMismatch.diff ? (
                <div className="code">{restoreErr.hashMismatch.diff}</div>
              ) : null}
            </div>
          ) : null}
          {restoreErr.lockConflicts && restoreErr.lockConflicts.length > 0 ? (
            <div className="conflict-meta">
              {restoreErr.lockConflicts
                .map((lc) => `${lc.path}（被 ${lc.heldByTaskId} 占用）`)
                .join("；")}
            </div>
          ) : null}
        </div>
      ) : null}

      {showChecklistAboveDecision ? (
        <ReviewChecklistPanel
          taskId={card.id}
          taskStatus={taskState.status}
          taskStage={taskState.stage}
          items={detail.reviewChecklist ?? []}
          onResolved={() => store.loadTaskDetail(card.id)}
        />
      ) : null}

      {taskState.status === "waiting" && pendingDecision ? (
        <DecisionBox
          decision={pendingDecision}
          currentAcceptCmd={card.contract.accept_cmd}
          onSubmit={(payload) => store.submitDecision(card.id, payload)}
          onOpenResolve={() => store.openResolve(card.id)}
        />
      ) : null}

      {showChildDecisions ? (
        <div
          className="child-decisions-stack"
          aria-label="待决子切片裁决列表"
          data-child-waiting-decisions="true"
        >
          {waitingChildDecisions!.map(({ child, decision }) => (
            <section
              key={child.id}
              className="child-decision-card"
              data-child-decision-id={child.id}
              aria-label={`子切片 ${child.id} 待决裁决`}
            >
              <div className="child-decision-banner">
                <div className="child-decision-banner-left">
                  <span className="child-decision-pill">子切片待决</span>
                  <span className="child-decision-id mono">{child.id}</span>
                  <span className="child-decision-title" title={child.title}>
                    {child.title}
                  </span>
                  {child.stage ? (
                    <span className="child-decision-stage mono">
                      {stageMeta(child.stage).label}阶段
                    </span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  title={`查看子切片 ${child.id} 详情`}
                  onClick={() => openChildTask(child.id)}
                >
                  查看子切片详情
                </button>
              </div>

              {decision ? (
                <DecisionBox
                  decision={decision}
                  task={child}
                  onSubmit={(payload) => store.submitDecision(child.id, payload)}
                  onOpenResolve={() => store.openResolve(child.id)}
                />
              ) : (
                <div className="child-decision-fallback" role="status">
                  <p className="child-decision-fallback-copy">
                    {child.waiting_reason
                      ? `子切片阻塞原因：${child.waiting_reason}。请进入子切片详情查看完整裁决上下文。`
                      : "该子切片处于人工待决状态，请进入子切片详情或开启对话处理。"}
                  </p>
                  <div className="child-decision-fallback-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-light"
                      onClick={() => openChildTask(child.id)}
                    >
                      进入子切片处理
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => store.openResolve(child.id)}
                    >
                      开对话讨论
                    </button>
                  </div>
                </div>
              )}
            </section>
          ))}
        </div>
      ) : null}

      {taskState.status === "external" ? (
        <section className="external-box" role="status">
          <div className="external-head">
            <span>外部等待中（当前不会自动继续推进）</span>
            {latestExternalEvent ? (
              <span className="muted mono">{fmtTime(latestExternalEvent.at)}</span>
            ) : null}
          </div>
          <p className="external-meta">
            {latestExternalEvent?.type === "external" && latestExternalEvent.detail
              ? `说明：${latestExternalEvent.detail}。`
              : latestExternalEvent?.type === "decided"
                ? `于 ${fmtTime(latestExternalEvent.at)} 经人工选择转入外部等待（decision ${latestExternalEvent.decision_id}）。`
                : "当前任务处于外部等待挂起状态。"}
            请确认外部前置条件已就绪后点「继续推进」，或直接点「标记已完成」结束任务。
          </p>
          <div className="external-actions">
            <button
              type="button"
              className="btn btn-light"
              onClick={() => void store.resumeTask(card.id)}
            >
              继续推进
            </button>
            <button type="button" className="btn" onClick={() => void store.completeTask(card.id)}>
              标记已完成
            </button>
          </div>
        </section>
      ) : null}

      <HostStagedDiffSection detail={detail} />

      {(steerOpen && canSteer) || (detail.steers && detail.steers.length > 0) ? (
        <section className="steer-panel" aria-label="运行中补充纠偏">
          <div className="steer-head">
            <b>运行中补充纠偏（不改动契约）</b>
            {canSteer ? (
              <button type="button" className="btn btn-sm" onClick={onToggleSteer}>
                {steerOpen ? "收起输入" : "追加提示"}
              </button>
            ) : null}
          </div>
          {steerOpen && canSteer ? (
            <div className="steer-form">
              <textarea
                className="steer-input"
                rows={2}
                aria-label="补充纠偏指令"
                placeholder="在不修改目标与 scope 的前提下补充执行提示（如：优先复用现有 helper）"
                value={steerText}
                disabled={steerSubmitting}
                onChange={(e) => setSteerText(e.target.value)}
              />
              <div className="steer-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-light"
                  disabled={steerSubmitting || steerText.trim().length === 0}
                  onClick={() => void submitSteer(false)}
                >
                  下一棒生效
                </button>
                {taskState.status === "running" ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={steerSubmitting || steerText.trim().length === 0}
                    onClick={() => void submitSteer(true)}
                  >
                    中断当前棒并立即重跑
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          {detail.steers && detail.steers.length > 0 ? (
            <ul className="steer-list">
              {detail.steers.map((s) => (
                <li key={s.id} className="steer-item">
                  <span className="mono muted">{fmtTime(s.at)}</span>
                  <span className="chip">{s.interrupt ? "中断重跑" : "下一棒生效"}</span>
                  <span className="steer-msg">{s.message}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

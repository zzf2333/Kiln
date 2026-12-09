import type { Priority } from "@kiln/protocol/web";
import type { ReactNode } from "react";
import { CloseIcon } from "../components/Icons";
import { KilnSelect } from "../components/KilnSelect";
import { MiniRail } from "../components/MiniRail";
import { PrioritySelect } from "../components/PrioritySelect";
import { ProviderAvatar } from "../components/ProviderAvatar";
import { ViewFrame } from "../components/ViewFrame";
import {
  DoneCardDigestRow,
  PERIOD_OPTIONS,
  formatBoardRef,
  isInPeriod,
  waitingCategoryLabel,
} from "../components/boardDigest";
import {
  TRACK_LABEL,
  fmtDateShort,
  fmtRelativeSince,
  fmtTokens,
  fmtUsd,
  stageMeta,
  summarizeDecisionQuestion,
} from "../state/format";
import { diagnoseDispatchErrorCard, summarizeProviderReadiness } from "../state/readiness";
import { getProjectSpaces, useKilnStore } from "../state/store";
import {
  collectWaitingTasks,
  describeQueuedRequirement,
  describeRunningRequirement,
  partitionBoardRequirements,
  resolveMergeQueueTarget,
  rollupTopLevelTasks,
  type RolledUpRequirement,
} from "../state/task-rollup";

export function BoardView() {
  const { store, state } = useKilnStore();
  const {
    tasks,
    pendingDecisions,
    spaces,
    spaceFilter,
    periodFilter,
    priorityFilter,
    ratesByTask,
    pricing,
    limits,
    mergeQueue,
  } = state;

  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const globalWaitingCount = collectWaitingTasks(tasks).length;
  const mergeQueueByTaskId = new Map(mergeQueue.map((entry) => [entry.task_id, entry]));
  const providerSummary = summarizeProviderReadiness(state.providerStatuses);
  const projectSpaces = getProjectSpaces(spaces);
  const showZeroReadyBanner =
    tasks.length === 0 &&
    state.bootstrapLoaded &&
    providerSummary.hasTelemetry &&
    providerSummary.readyCount === 0;

  const {
    waitingCol,
    activeCol,
    externalCol,
    doneCol,
    runningReqCount,
    pausedReqCount,
    waitingCount,
  } = partitionBoardRequirements(
    rollupTopLevelTasks(tasks, pendingDecisions, ratesByTask, pricing),
    {
      spaceFilter,
      priorityFilter,
      matchPeriod: (iso) => isInPeriod(iso, periodFilter),
    },
  );

  const cols: Array<{
    key: "waiting" | "active" | "external" | "done";
    name: string;
    hint: string;
    color: string;
    items: RolledUpRequirement[];
  }> = [
    {
      key: "waiting",
      name: "等你决定",
      hint: "拍板后自动继续",
      color: "var(--ask)",
      items: waitingCol,
    },
    {
      key: "active",
      name: "进行中",
      hint: "运行中 · 排队 · 手动暂停",
      color: "var(--ember-2)",
      items: activeCol,
    },
    {
      key: "external",
      name: "外部等待",
      hint: "上游有回应时唤醒",
      color: "var(--s-intake)",
      items: externalCol,
    },
    { key: "done", name: "已完成", hint: "已到达交付终点", color: "var(--ok)", items: doneCol },
  ];

  const renderCard = (req: RolledUpRequirement) => {
    const t = req.task;
    const spaceName = spaces[t.space]?.name ?? t.space;
    const p0Class = req.effectivePriority === "P0" ? " is-p0" : "";
    const metaLeft = (showTrack: boolean, extra?: ReactNode) => (
      <span>
        <PrioritySelect
          value={t.priority}
          onChange={(next) => void store.updatePriority(t.id, next)}
        />
        <span className="card-space">
          {showTrack ? `${spaceName} · ${TRACK_LABEL[t.track]}` : spaceName}
        </span>
        {extra}
      </span>
    );

    if (req.effectiveStatus === "waiting") {
      const waitTarget = req.activeWaitingTarget ?? t;
      const isChildWaiting = waitTarget.id !== t.id;
      const dec = req.activeWaitingDecision ?? undefined;
      const dispatchDiag = diagnoseDispatchErrorCard(state, waitTarget, dec);
      const isConfigDispatch = dispatchDiag.kind !== "normal";
      const recOpt = isConfigDispatch
        ? dec?.options.find((o) => o.recommended)
        : (dec?.options.find((o) => o.recommended) ?? dec?.options[0]);
      const waitAnchorIso = dec?.created_at ?? waitTarget.waiting_since ?? waitTarget.updated_at;
      const waitMs = Date.now() - Date.parse(waitAnchorIso);
      const isOverdue = Number.isFinite(waitMs) && waitMs >= 30 * 60_000;
      const categoryText =
        dispatchDiag.kind !== "normal"
          ? dispatchDiag.badgeLabel
          : waitingCategoryLabel(dec?.category ?? waitTarget.waiting_reason);
      const askSummary = summarizeDecisionQuestion(dec ? dec.question : waitTarget.waiting_reason);

      return (
        <article key={t.id} className={`card${p0Class}`} onClick={() => store.openTask(t.id)}>
          <div className="card-meta">
            {metaLeft(
              false,
              <>
                {isChildWaiting ? (
                  <span className="chip chip-ask board-slice-chip mono">
                    子切片待决 · {waitTarget.id}
                  </span>
                ) : null}
                {req.waitingCount > 1 ? (
                  <span className="chip board-split-chip mono">共 {req.waitingCount} 处待决</span>
                ) : null}
                <span className="chip">{categoryText}</span>
              </>,
            )}
            <span className={`wait-badge${isOverdue ? " is-overdue" : ""}`}>
              等了 {fmtRelativeSince(waitAnchorIso)}
            </span>
          </div>
          <h3 className="card-title" title={t.title}>
            {t.title}
          </h3>
          <div className="ask-box">
            {dispatchDiag.kind === "needs_config" ? (
              <>
                <div className="ask-q">{dispatchDiag.headline}</div>
                <div className="ask-meta">{dispatchDiag.nextStepHint}</div>
                <div className="ask-rec">
                  <span className="rec">下一步</span>
                  {dispatchDiag.primaryAction.label}
                </div>
              </>
            ) : dispatchDiag.kind === "ready_to_resume" ? (
              <>
                <div className="ask-q">执行配置已补齐</div>
                <div className="ask-meta">{dispatchDiag.nextStepHint}</div>
                <div className="ask-rec">
                  <span className="rec">就绪</span>
                  恢复推进原卡
                </div>
              </>
            ) : (
              <>
                <div className="ask-q">{askSummary.headline}</div>
                {askSummary.detailHint ? (
                  <div className="ask-meta">{askSummary.detailHint}</div>
                ) : null}
                {dec && recOpt ? (
                  <div className="ask-rec">
                    <span className="rec">推荐</span>
                    {recOpt.label}
                  </div>
                ) : null}
              </>
            )}
          </div>
          <MiniRail
            track={t.track}
            workflow={t.workflow}
            status="waiting"
            activeStage={isChildWaiting ? "implement" : t.stage}
          />
          <div className="card-actions">
            {dispatchDiag.kind === "needs_config" ? (
              <button
                type="button"
                className="btn btn-sm btn-light"
                onClick={(e) => {
                  e.stopPropagation();
                  store.openConfigForBlockedTask(waitTarget.id, dispatchDiag.primaryAction);
                }}
              >
                {dispatchDiag.primaryAction.label}
              </button>
            ) : dispatchDiag.kind === "ready_to_resume" && dec ? (
              <button
                type="button"
                className="btn btn-sm btn-light"
                onClick={(e) => {
                  e.stopPropagation();
                  void store.submitDecision(waitTarget.id, {
                    decision_id: dec.id,
                    option_id: dispatchDiag.resumeOptionId,
                    action: "resume",
                    apply_ledger_rule: false,
                  });
                }}
              >
                恢复原卡
              </button>
            ) : dec && recOpt ? (
              <button
                type="button"
                className="btn btn-sm btn-light"
                onClick={(e) => {
                  e.stopPropagation();
                  void store.submitDecision(waitTarget.id, {
                    decision_id: dec.id,
                    option_id: recOpt.id,
                    action: recOpt.action,
                    apply_ledger_rule: false,
                  });
                }}
              >
                采纳推荐
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                if (dec) {
                  store.openResolve(waitTarget.id);
                } else {
                  store.openTask(waitTarget.id);
                }
              }}
            >
              讨论
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                const cancelOpt = dec?.options.find((o) => o.action === "cancel");
                if (dec && cancelOpt) {
                  void store.submitDecision(waitTarget.id, {
                    decision_id: dec.id,
                    option_id: cancelOpt.id,
                    action: "cancel",
                    apply_ledger_rule: false,
                  });
                } else {
                  void store.cancelTask(waitTarget.id, "用户在待裁决列取消任务");
                }
              }}
            >
              取消
            </button>
          </div>
        </article>
      );
    }

    if (req.effectiveStatus === "running") {
      const rate = Math.round(req.liveRate);
      const isSplit = req.hasSplitChildren;
      const done = req.doneChildren.length;
      const total = req.children.length;
      const { isChildRunning, stageTitle, execSource, execLabel, stallSec } =
        describeRunningRequirement(req, stageMeta(t.stage ?? "implement").label);
      const footMetric =
        isSplit && req.rolledUpTokens.total_tokens > 0
          ? `${fmtTokens(req.rolledUpTokens.total_tokens)} · ${fmtUsd(req.rolledUpCostUsd)}`
          : fmtTokens(req.rolledUpTokens.total_tokens);

      return (
        <article key={t.id} className={`card${p0Class}`} onClick={() => store.openTask(t.id)}>
          <div className="card-meta">
            {metaLeft(true)}
            {isSplit ? (
              <span className="chip board-split-chip mono">
                已裂变 {done}/{total}
              </span>
            ) : (
              <span className="mono">{t.id}</span>
            )}
          </div>
          <h3 className="card-title" title={t.title}>
            {t.title}
          </h3>
          {t.summary ? <p className="card-desc">{t.summary}</p> : null}
          {stallSec !== undefined ? (
            <div className="board-stall-row">
              <span className="chip chip-warn">停滞告警 · {stallSec}s</span>
            </div>
          ) : null}
          <div className="live-row">
            <span className="live-stage">
              <span className="dot live-dot" />
              {stageTitle}
            </span>
            <span className="mono muted" data-rate={t.id}>
              {rate} tok/s
            </span>
          </div>
          <MiniRail
            track={t.track}
            workflow={t.workflow}
            status="running"
            activeStage={isChildRunning ? "implement" : t.stage}
            rate={rate}
          />
          <div className="card-foot">
            <span className="card-exec">
              {execLabel ? (
                <>
                  <ProviderAvatar providerId={execSource.agent ?? execLabel} size="xs" />
                  <span>{execLabel}</span>
                </>
              ) : isSplit ? (
                <span>
                  {done} 完成 · {req.runningChildren.length} 在跑
                  {req.queuedChildren.length > 0 ? ` · ${req.queuedChildren.length} 排队` : ""}
                </span>
              ) : null}
            </span>
            <span className="mono">{footMetric}</span>
          </div>
        </article>
      );
    }

    if (req.effectiveStatus === "paused") {
      const stMeta = stageMeta(t.stage);
      const isChildPaused =
        req.hasSplitChildren && req.pausedChildren.length > 0 && t.status !== "paused";
      return (
        <article key={t.id} className={`card${p0Class}`} onClick={() => store.openTask(t.id)}>
          <div className="card-meta">
            {metaLeft(true)}
            <span className="board-meta-chips">
              {req.hasSplitChildren ? (
                <span className="chip board-split-chip mono">
                  已裂变 {req.doneChildren.length}/{req.children.length}
                </span>
              ) : null}
              <span className="chip chip-paused board-paused-chip">已暂停</span>
            </span>
          </div>
          <h3 className="card-title" title={t.title}>
            {t.title}
          </h3>
          {t.summary ? <p className="card-desc">{t.summary}</p> : null}
          <MiniRail
            track={t.track}
            workflow={t.workflow}
            status="paused"
            activeStage={isChildPaused ? "implement" : t.stage}
          />
          <div className="card-actions board-paused-actions">
            <span className="muted board-paused-hint">
              {isChildPaused
                ? `实施 · ${req.pausedChildren.length}/${req.children.length} 切片已暂停`
                : t.stage
                  ? `${stMeta.label} · 现场已保留`
                  : "已暂停 · 现场已保留"}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-light"
              onClick={(e) => {
                e.stopPropagation();
                if (isChildPaused) {
                  for (const child of req.pausedChildren) {
                    void store.resumeTask(child.id);
                  }
                } else {
                  void store.resumeTask(t.id);
                }
              }}
            >
              继续推进
            </button>
          </div>
        </article>
      );
    }

    if (req.effectiveStatus === "queued") {
      const queueReason = describeQueuedRequirement(
        req,
        taskById,
        mergeQueueByTaskId,
        globalWaitingCount,
        limits.max_waiting_wip,
      );
      return (
        <article key={t.id} className={`card${p0Class}`} onClick={() => store.openTask(t.id)}>
          <div className="card-meta">
            {metaLeft(true)}
            {req.hasSplitChildren ? (
              <span className="chip board-split-chip mono">
                已裂变 {req.doneChildren.length}/{req.children.length}
              </span>
            ) : (
              <span className="wait-badge">排队 · {fmtRelativeSince(req.effectiveUpdatedAt)}</span>
            )}
          </div>
          <h3 className="card-title" title={t.title}>
            {t.title}
          </h3>
          {t.summary ? <p className="card-desc">{t.summary}</p> : null}
          <MiniRail
            track={t.track}
            workflow={t.workflow}
            status="queued"
            activeStage={
              req.hasSplitChildren && req.queuedChildren.length > 0 ? "implement" : t.stage
            }
          />
          <div className="card-foot">
            <span className="block-reason">{queueReason}</span>
            {req.hasSplitChildren && req.rolledUpTokens.total_tokens > 0 ? (
              <span className="mono">
                {fmtTokens(req.rolledUpTokens.total_tokens)} · {fmtUsd(req.rolledUpCostUsd)}
              </span>
            ) : null}
          </div>
        </article>
      );
    }

    if (req.effectiveStatus === "external") {
      return (
        <article key={t.id} className={`card${p0Class}`} onClick={() => store.openTask(t.id)}>
          <div className="card-meta">
            {metaLeft(false)}
            <span className="wait-badge">{fmtRelativeSince(req.effectiveUpdatedAt)}</span>
          </div>
          <h3 className="card-title" title={t.title}>
            {t.title}
          </h3>
          <p className="card-desc">{t.summary ?? "等待外部回应"}</p>
          <MiniRail track={t.track} workflow={t.workflow} status={t.status} activeStage={t.stage} />
          <div className="card-foot">
            <span className="mono">{t.id}</span>
            <span>
              外部等待
              {req.hasSplitChildren && req.children.length > 0
                ? ` · ${req.children.length} 切片`
                : ""}
            </span>
          </div>
        </article>
      );
    }

    const totalTokens = req.rolledUpTokens.total_tokens;
    const sliceSuffix =
      req.hasSplitChildren && req.children.length > 0 ? ` · ${req.children.length} 切片` : "";
    return (
      <article key={t.id} className="card card-done" onClick={() => store.openTask(t.id)}>
        <h3 className="card-title" title={t.title}>
          {t.title}
        </h3>
        <DoneCardDigestRow digest={t.done_digest} />
        <div className="card-foot">
          <span className="mono" title={t.delivered_ref ?? undefined}>
            {t.delivered_ref
              ? `${formatBoardRef(t.delivered_ref)}${sliceSuffix}`
              : totalTokens > 0
                ? `${fmtTokens(totalTokens)} · ${fmtUsd(req.rolledUpCostUsd)}${sliceSuffix}`
                : `${t.id}${sliceSuffix}`}
          </span>
          <span>{fmtDateShort(req.effectiveUpdatedAt)}</span>
        </div>
      </article>
    );
  };

  return (
    <ViewFrame
      isBoard
      left={
        <>
          <h1 className="tb-title">总览</h1>
          {spaceFilter !== "all" ? (
            <button
              type="button"
              className="tb-scope"
              title="查看全部项目"
              aria-label="清除空间筛选"
              onClick={() => store.setSpaceFilter("all")}
            >
              <span>{spaces[spaceFilter]?.name ?? spaceFilter}</span>
              <CloseIcon />
            </button>
          ) : null}
          <span className="tb-sub">
            {runningReqCount} 个任务在跑
            {pausedReqCount > 0 ? `，${pausedReqCount} 个已暂停` : ""}
            {waitingCount > 0 ? `，${waitingCount} 件事等你决定` : ""}
          </span>
        </>
      }
      right={
        <>
          <KilnSelect
            className="select board-priority-select"
            ariaLabel="筛选优先级"
            value={priorityFilter}
            options={[
              { value: "all", label: "全部优先级" },
              { value: "P0", label: "P0 紧急" },
              { value: "P1", label: "P1 重要" },
              { value: "P2", label: "P2 普通" },
              { value: "P3", label: "P3 有空再做" },
            ]}
            onChange={(next) => store.setPriorityFilter(next as "all" | Priority)}
          />
          <div className="seg" role="group" aria-label="时间范围">
            {PERIOD_OPTIONS.map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={periodFilter === key ? "on" : ""}
                onClick={() => store.setPeriodFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </>
      }
    >
      {state.bootstrapError && !state.bootstrapLoaded ? (
        <div className="page">
          <div className="conflict-box">
            <div className="conflict-head">
              <span>无法连接 Kiln 内核</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void store.retryConnection()}
              >
                重试
              </button>
            </div>
            <p>{state.bootstrapError}</p>
          </div>
        </div>
      ) : (
        <div className="board-wrap">
          {showZeroReadyBanner ? (
            <section className="board-setup-banner" aria-label="首次使用环境引导">
              <div className="board-setup-copy">
                <span className="board-setup-badge">当前可用 Agent：0 个</span>
                <span className="board-setup-text">
                  {providerSummary.authRequiredProviders.length > 0
                    ? `检测到 ${providerSummary.authRequiredProviders
                        .map((p) => p.label)
                        .join(
                          "、",
                        )} 待登录认证；请先在终端完成登录并在设置测试连通，即可自动分配默认工作流。`
                    : "尚未检测到已安装并就绪的本机 Agent CLI（已内置 6 个订阅模板，当前均未启用）。先接入一个可用底座，即可开始自动立项与交付。"}
                </span>
              </div>
              <div className="board-setup-actions">
                {state.authMode === "local" ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-light"
                    onClick={() =>
                      store.navigateToReadinessTarget({
                        view: "settings_providers",
                        label: "接入 Agent 底座",
                        ...(providerSummary.authRequiredProviders[0]?.provider_id
                          ? { providerId: providerSummary.authRequiredProviders[0].provider_id }
                          : {}),
                      })
                    }
                  >
                    接入 Agent 底座
                  </button>
                ) : (
                  <button type="button" className="btn btn-sm" onClick={() => store.go("lineup")}>
                    查看工作流
                  </button>
                )}
                {projectSpaces.length === 0 ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => store.openAddSpaceModal(false)}
                  >
                    + 绑定本地项目
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}
          {state.mergeQueue.length > 0 ? (
            <div className="merge-queue-bar" aria-label="串行合并队列">
              <span className="merge-queue-title">串行合并队列</span>
              {state.mergeQueue.map((mq) => {
                const { targetId, displayTitle } = resolveMergeQueueTarget(mq, taskById);
                return (
                  <button
                    key={mq.task_id}
                    type="button"
                    className={`chip ${mq.state === "merging" ? "chip-ok" : ""}`}
                    onClick={() => store.openTask(targetId)}
                  >
                    <span className="mono">{mq.space}</span>
                    <span>·</span>
                    <span>{mq.state === "merging" ? "正在合入" : `排队 #${mq.position}`}</span>
                    <span>·</span>
                    <span>{displayTitle}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <div className="board">
            {cols.map((col) => (
              <section
                key={col.key}
                className="col"
                data-col-status={col.key}
                data-col-has-items={col.items.length > 0 ? "true" : "false"}
              >
                <div className="col-head">
                  <div className="col-name">
                    <span className="dot" style={{ background: col.color }} />
                    <span>{col.name}</span>
                    <span className="nav-count">{col.items.length}</span>
                  </div>
                  <div className="col-hint">{col.hint}</div>
                </div>
                <div className="col-body">
                  {col.items.length > 0 ? (
                    col.items.map(renderCard)
                  ) : (
                    <div className="col-empty">这一列现在是空的</div>
                  )}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}
    </ViewFrame>
  );
}

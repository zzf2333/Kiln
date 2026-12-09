import {
  PRIORITY_RANK,
  type MergeQueueEntry,
  type PendingDecision,
  type PricingConfig,
  type Priority,
  type TaskStatus,
} from "@kiln/protocol/web";
import type { BootstrapTask } from "../api/types";
import { computeTaskCostUsd } from "./pricing";

export interface RolledUpTokens {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
}

export interface RolledUpRequirement {
  task: BootstrapTask;
  children: BootstrapTask[];
  allChildren: BootstrapTask[];
  hasSplitChildren: boolean;
  runningChildren: BootstrapTask[];
  waitingChildren: BootstrapTask[];
  doneChildren: BootstrapTask[];
  queuedChildren: BootstrapTask[];
  pausedChildren: BootstrapTask[];
  effectiveStatus: TaskStatus;
  hasLiveWork: boolean;
  effectivePriority: Priority;
  effectiveUpdatedAt: string;
  liveRate: number;
  rolledUpTokens: RolledUpTokens;
  rolledUpCostUsd: number;
  activeWaitingTarget: BootstrapTask | null;
  activeWaitingDecision: PendingDecision | null;
  waitingCount: number;
  activeRunningChild: BootstrapTask | null;
}

export function isInternalChildTask(
  task: BootstrapTask,
  taskById: ReadonlyMap<string, BootstrapTask>,
): boolean {
  return Boolean(task.parent_id && task.parent_id !== task.id && taskById.has(task.parent_id));
}

export function collectWaitingTasks(tasks: readonly BootstrapTask[]): BootstrapTask[] {
  const taskById = new Map<string, BootstrapTask>(tasks.map((t) => [t.id, t]));
  return tasks.filter((t) => {
    if (t.status !== "waiting") return false;
    if (isInternalChildTask(t, taskById)) {
      const parent = taskById.get(t.parent_id!);
      if (parent?.status === "cancelled") return false;
    }
    return true;
  });
}

function safeRate(ratesByTask: Readonly<Record<string, number>>, taskId: string): number {
  const raw = ratesByTask[taskId];
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function pickMostUrgentPriority(items: readonly BootstrapTask[]): Priority {
  let best: Priority = items[0]?.effective_priority ?? "P2";
  let bestRank = PRIORITY_RANK[best];
  for (const item of items) {
    const rank = PRIORITY_RANK[item.effective_priority];
    if (rank < bestRank) {
      best = item.effective_priority;
      bestRank = rank;
    }
  }
  return best;
}

function pickLatestIso(items: readonly BootstrapTask[]): string {
  let best = "";
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const candidate = item.updated_at || item.created_at || "";
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (Number.isFinite(ms)) {
      if (ms > bestMs || (!Number.isFinite(bestMs) && best === "")) {
        best = candidate;
        bestMs = ms;
      }
    } else if (!Number.isFinite(bestMs) && candidate.localeCompare(best) > 0) {
      best = candidate;
    }
  }
  return best;
}

function computeEffectiveStatus(
  task: BootstrapTask,
  children: readonly BootstrapTask[],
  runningChildren: readonly BootstrapTask[],
  waitingChildren: readonly BootstrapTask[],
  doneChildren: readonly BootstrapTask[],
  queuedChildren: readonly BootstrapTask[],
  pausedChildren: readonly BootstrapTask[],
): TaskStatus {
  if (task.status === "cancelled") return "cancelled";
  if (task.status === "done") return "done";
  if (task.status === "waiting" || waitingChildren.length > 0) return "waiting";
  if (task.status === "running" || runningChildren.length > 0) return "running";
  if (task.status === "external") return "external";
  if (
    task.status === "paused" ||
    (children.length > 0 &&
      pausedChildren.length > 0 &&
      runningChildren.length === 0 &&
      queuedChildren.length === 0 &&
      doneChildren.length + pausedChildren.length === children.length)
  ) {
    return "paused";
  }
  return task.status;
}

function buildRequirementRollup(
  task: BootstrapTask,
  allChildren: BootstrapTask[],
  decisionByTask: ReadonlyMap<string, PendingDecision>,
  ratesByTask: Readonly<Record<string, number>>,
  pricing: PricingConfig | null,
): RolledUpRequirement {
  const children = allChildren.filter((c) => c.status !== "cancelled");
  const hasSplitChildren = children.length > 0 || task.kind === "epic";

  const runningChildren = children
    .filter((c) => c.status === "running")
    .sort((a, b) => safeRate(ratesByTask, b.id) - safeRate(ratesByTask, a.id));
  const waitingChildren = children
    .filter((c) => c.status === "waiting")
    .sort((a, b) => PRIORITY_RANK[a.effective_priority] - PRIORITY_RANK[b.effective_priority]);
  const doneChildren = children.filter((c) => c.status === "done");
  const queuedChildren = children.filter((c) => c.status === "queued");
  const pausedChildren = children.filter((c) => c.status === "paused");

  const effectiveStatus = computeEffectiveStatus(
    task,
    children,
    runningChildren,
    waitingChildren,
    doneChildren,
    queuedChildren,
    pausedChildren,
  );

  const hasLiveWork =
    task.status !== "cancelled" &&
    task.status !== "done" &&
    (task.status === "running" || runningChildren.length > 0);

  const effectivePriority = pickMostUrgentPriority([task, ...waitingChildren, ...runningChildren]);
  const effectiveUpdatedAt = pickLatestIso([task, ...children]);

  let liveRate = safeRate(ratesByTask, task.id);
  for (const child of runningChildren) {
    liveRate += safeRate(ratesByTask, child.id);
  }

  const rolledUpTokens: RolledUpTokens = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
  };
  let rolledUpCostUsd = 0;
  for (const member of [task, ...allChildren]) {
    rolledUpTokens.input_tokens += member.tokens.input_tokens;
    rolledUpTokens.cached_input_tokens += member.tokens.cached_input_tokens;
    rolledUpTokens.cache_write_tokens += member.tokens.cache_write_tokens ?? 0;
    rolledUpTokens.output_tokens += member.tokens.output_tokens;
    rolledUpTokens.reasoning_tokens += member.tokens.reasoning_tokens ?? 0;
    rolledUpTokens.total_tokens += member.tokens.total_tokens;
    rolledUpCostUsd += computeTaskCostUsd(member, pricing);
  }

  const activeWaitingTarget: BootstrapTask | null =
    task.status === "cancelled"
      ? null
      : task.status === "waiting"
        ? task
        : (waitingChildren[0] ?? null);
  const activeWaitingDecision: PendingDecision | null = activeWaitingTarget
    ? (decisionByTask.get(activeWaitingTarget.id) ?? null)
    : null;
  const waitingCount =
    task.status === "cancelled" ? 0 : (task.status === "waiting" ? 1 : 0) + waitingChildren.length;
  const activeRunningChild = runningChildren[0] ?? null;

  return {
    task,
    children,
    allChildren,
    hasSplitChildren,
    runningChildren,
    waitingChildren,
    doneChildren,
    queuedChildren,
    pausedChildren,
    effectiveStatus,
    hasLiveWork,
    effectivePriority,
    effectiveUpdatedAt,
    liveRate,
    rolledUpTokens,
    rolledUpCostUsd,
    activeWaitingTarget,
    activeWaitingDecision,
    waitingCount,
    activeRunningChild,
  };
}

export function rollupTopLevelTasks(
  tasks: readonly BootstrapTask[],
  pendingDecisions: readonly PendingDecision[] = [],
  ratesByTask: Readonly<Record<string, number>> = {},
  pricing: PricingConfig | null = null,
): RolledUpRequirement[] {
  const taskById = new Map<string, BootstrapTask>(tasks.map((t) => [t.id, t]));
  const decisionByTask = new Map<string, PendingDecision>(
    pendingDecisions.map((d) => [d.task_id, d]),
  );

  const childrenByParent = new Map<string, BootstrapTask[]>();
  const topLevel: BootstrapTask[] = [];

  for (const task of tasks) {
    if (isInternalChildTask(task, taskById)) {
      const parentId = task.parent_id!;
      const list = childrenByParent.get(parentId);
      if (list) {
        list.push(task);
      } else {
        childrenByParent.set(parentId, [task]);
      }
    } else {
      topLevel.push(task);
    }
  }

  return topLevel.map((task) =>
    buildRequirementRollup(
      task,
      childrenByParent.get(task.id) ?? [],
      decisionByTask,
      ratesByTask,
      pricing,
    ),
  );
}

export function computeParentRollup(
  parentId: string,
  tasks: readonly BootstrapTask[],
  pendingDecisions: readonly PendingDecision[] = [],
  ratesByTask: Readonly<Record<string, number>> = {},
  pricing: PricingConfig | null = null,
): RolledUpRequirement | null {
  const parent = tasks.find((t) => t.id === parentId);
  if (!parent) return null;

  const decisionByTask = new Map<string, PendingDecision>(
    pendingDecisions.map((d) => [d.task_id, d]),
  );
  const allChildren = tasks.filter((t) => t.parent_id === parentId && t.id !== parentId);
  return buildRequirementRollup(parent, allChildren, decisionByTask, ratesByTask, pricing);
}

export interface BoardPartitionResult {
  waitingCol: RolledUpRequirement[];
  activeCol: RolledUpRequirement[];
  externalCol: RolledUpRequirement[];
  doneCol: RolledUpRequirement[];
  runningReqCount: number;
  pausedReqCount: number;
  waitingCount: number;
}

export function partitionBoardRequirements(
  rolledUp: readonly RolledUpRequirement[],
  filters: {
    spaceFilter: string;
    priorityFilter: "all" | Priority;
    matchPeriod: (iso: string) => boolean;
  },
): BoardPartitionResult {
  const visible = rolledUp
    .filter(
      (req) =>
        req.effectiveStatus !== "cancelled" &&
        (filters.spaceFilter === "all" || req.task.space === filters.spaceFilter) &&
        filters.matchPeriod(req.effectiveUpdatedAt) &&
        (filters.priorityFilter === "all" ||
          req.effectivePriority === filters.priorityFilter ||
          req.task.priority === filters.priorityFilter),
    )
    .sort((a, b) => {
      const pa = PRIORITY_RANK[a.effectivePriority];
      const pb = PRIORITY_RANK[b.effectivePriority];
      if (pa !== pb) return pa - pb;
      return b.effectiveUpdatedAt.localeCompare(a.effectiveUpdatedAt);
    });

  const waitingCol = visible.filter((r) => r.effectiveStatus === "waiting");
  const activeCol = visible.filter(
    (r) =>
      r.effectiveStatus === "running" ||
      r.effectiveStatus === "queued" ||
      r.effectiveStatus === "paused",
  );
  const externalCol = visible.filter((r) => r.effectiveStatus === "external");
  const doneCol = visible.filter((r) => r.effectiveStatus === "done");

  return {
    waitingCol,
    activeCol,
    externalCol,
    doneCol,
    runningReqCount: visible.filter((r) => r.hasLiveWork).length,
    pausedReqCount: visible.filter((r) => r.effectiveStatus === "paused").length,
    waitingCount: visible.reduce((sum, r) => sum + r.waitingCount, 0),
  };
}

export function resolveMergeQueueTarget(
  entry: MergeQueueEntry,
  taskById: ReadonlyMap<string, BootstrapTask>,
): { targetId: string; displayTitle: string } {
  const mqTask = taskById.get(entry.task_id);
  if (mqTask && isInternalChildTask(mqTask, taskById)) {
    const parent = taskById.get(mqTask.parent_id!);
    if (parent) {
      return {
        targetId: parent.id,
        displayTitle: `${parent.title} (切片 ${entry.task_id})`,
      };
    }
  }
  return { targetId: entry.task_id, displayTitle: entry.title };
}

export function describeRunningRequirement(
  req: RolledUpRequirement,
  stageLabel: string,
): {
  isChildRunning: boolean;
  stageTitle: string;
  execSource: BootstrapTask;
  execLabel: string;
  stallSec: number | undefined;
} {
  const { task: t } = req;
  const running = req.runningChildren.length;
  const isChildRunning = req.hasSplitChildren && running > 0;
  const stageTitle =
    running > 1
      ? `实施 · ${running} 切片并行`
      : isChildRunning
        ? `实施 · 1/${req.children.length} 切片推进中`
        : stageLabel + (t.round && t.round > 1 ? ` · 第 ${t.round} 轮` : "");
  const execSource = isChildRunning ? (req.activeRunningChild ?? t) : t;
  const execLabel =
    execSource.executor ??
    (execSource.agent && execSource.model
      ? `${execSource.agent} · ${execSource.model}`
      : (execSource.agent ?? ""));
  const stallSec = [t, ...req.runningChildren]
    .map((x) => x.stall_silent_sec)
    .filter((v): v is number => v !== undefined)
    .sort((a, b) => b - a)[0];
  return { isChildRunning, stageTitle, execSource, execLabel, stallSec };
}

export function describeQueuedRequirement(
  req: RolledUpRequirement,
  taskById: ReadonlyMap<string, BootstrapTask>,
  mergeQueueByTaskId: ReadonlyMap<string, MergeQueueEntry>,
  globalWaitingCount: number,
  maxWaitingWip: number,
): string {
  if (req.hasSplitChildren && req.queuedChildren.length > 0) {
    return `实施 · ${req.doneChildren.length}/${req.children.length} 完成 · ${req.queuedChildren.length} 切片排队中`;
  }
  const childIds = new Set(req.allChildren.map((c) => c.id));
  const unfinishedDeps = req.task.depends_on.filter(
    (depId) => !childIds.has(depId) && taskById.get(depId)?.status !== "done",
  );
  if (unfinishedDeps.length > 0) {
    return `阻塞于前置依赖：${unfinishedDeps.join("、")}`;
  }
  const mqEntry = mergeQueueByTaskId.get(req.task.id);
  if (mqEntry) {
    return `合并队列 #${mqEntry.position} · 等当前合入完成`;
  }
  const attentionBlocked =
    globalWaitingCount >= maxWaitingWip &&
    (req.effectivePriority === "P2" || req.effectivePriority === "P3");
  if (attentionBlocked) {
    return `注意力闸门限流（待决 ${globalWaitingCount}/${maxWaitingWip}）`;
  }
  return "等执行槽位";
}

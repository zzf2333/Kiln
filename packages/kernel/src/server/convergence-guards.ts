import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_RAW_TOKENS,
  DEFAULT_MAX_TOTAL_IMPLEMENT_ROUNDS,
  DEFAULT_MAX_TURNS_PER_RUN,
  PendingDecisionSchema,
  RunMetaSchema,
  TaskCardSchema,
  type CardLimits,
  type DecisionOption,
  type PendingDecision,
  type RunMeta,
  type StageId,
  type TaskCard,
} from "@kiln/protocol";
import type { StageCounters } from "../state/index.js";
import {
  assertSafeSegment,
  readYamlOptional,
  writeYamlAtomic,
  type KilnStore,
} from "../store/index.js";
import { isParallelSiblingInSlice } from "./advisor-sovereignty.js";
import { computeTaskSpentUsd } from "./budget.js";
import {
  AUTO_BUMP_STEP_TOKENS,
  MAX_AUTO_BUMPED_TOKENS,
  MAX_EFFECTIVE_TOKEN_BUMP_STEP,
  computeEffectiveTokenBump,
  computeNextBumpedCardMaxTokens,
  resolveChildCardMaxTokens,
  resolveLastRunEffectiveTokens,
} from "./token-cap-policy.js";

export {
  AUTO_BUMP_STEP_TOKENS,
  MAX_AUTO_BUMPED_TOKENS,
  MAX_EFFECTIVE_TOKEN_BUMP_STEP,
  computeEffectiveTokenBump,
  computeNextBumpedCardMaxTokens,
  resolveChildCardMaxTokens,
  resolveLastRunEffectiveTokens,
};

export type ConvergenceLimitReason =
  | "run_turns_exceeded"
  | "max_raw_tokens_exceeded"
  | "max_total_implement_rounds_exceeded";

export function isConvergenceLimitReason(reason: string): reason is ConvergenceLimitReason {
  return (
    reason === "run_turns_exceeded" ||
    reason === "max_raw_tokens_exceeded" ||
    reason === "max_total_implement_rounds_exceeded"
  );
}

export interface StreamingUsageGuardResult {
  tripped: boolean;
  reason?: "run_turns_exceeded" | "max_raw_tokens_exceeded";
  detail?: string;
}

export function evaluateStreamingUsageGuard(params: {
  seenUsageTurns: number;
  taskRawTokens: number;
  limits?: CardLimits;
}): StreamingUsageGuardResult {
  const maxTurns = params.limits?.max_turns_per_run ?? DEFAULT_MAX_TURNS_PER_RUN;
  if (params.seenUsageTurns > maxTurns) {
    return {
      tripped: true,
      reason: "run_turns_exceeded",
      detail: `run_turns_exceeded: 单次运行回合数 (${params.seenUsageTurns}) 超过上限 (${maxTurns})，内核已实时熔断中止空转。`,
    };
  }
  const maxRawTokens = params.limits?.max_raw_tokens ?? DEFAULT_MAX_RAW_TOKENS;
  if (params.taskRawTokens >= maxRawTokens) {
    return {
      tripped: true,
      reason: "max_raw_tokens_exceeded",
      detail: `max_raw_tokens_exceeded: 累计原始 Token (${params.taskRawTokens.toLocaleString()}，含缓存读取) 达到上限 (${maxRawTokens.toLocaleString()})，内核已实时熔断止损。`,
    };
  }
  return { tripped: false };
}

/**
 * Counts all non-rate-limited `implement` runs for the card's current `contract_version`.
 * Unlike window counters, this lifetime count is NEVER reset by `decided(action="resume")`.
 */
export function countLifetimeImplementRuns(
  store: KilnStore,
  taskId: string,
  contractVersion: number,
): number {
  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) return 0;
  let count = 0;
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    let dirName: string;
    try {
      dirName = assertSafeSegment(entry.name, "runDirName");
    } catch {
      continue;
    }
    if (fs.existsSync(path.join(store.paths.runDir(taskId, dirName), "RATE_LIMITED"))) {
      continue;
    }
    const meta = readYamlOptional(store.paths.runYaml(taskId, dirName), RunMetaSchema);
    if (meta && meta.contract_version === contractVersion && meta.stage === "implement") {
      count += 1;
    }
  }
  return count;
}

export const MAX_AUTO_BUMPED_RAW_TOKENS = 100_000_000;
export const MIN_RAW_TOKEN_BUMP = 1_000_000;
export const DEFAULT_RAW_TOKEN_BUMP_FLOOR = 10_000_000;
export const MAX_RAW_TOKEN_BUMP_STEP = 20_000_000;
export const MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP = 30;

export function computeRawTokenBump(params: {
  currentLimit: number;
  lastRunRawTokens?: number;
}): number {
  const { currentLimit, lastRunRawTokens } = params;
  const baseRatio = Math.ceil(currentLimit * 0.35);
  const dynamicFromLastRun =
    lastRunRawTokens !== undefined && lastRunRawTokens > 0 ? Math.ceil(lastRunRawTokens * 2) : 0;
  const floor =
    currentLimit >= DEFAULT_RAW_TOKEN_BUMP_FLOOR
      ? DEFAULT_RAW_TOKEN_BUMP_FLOOR
      : MIN_RAW_TOKEN_BUMP;
  return Math.min(MAX_RAW_TOKEN_BUMP_STEP, Math.max(floor, baseRatio, dynamicFromLastRun));
}

export function resolveLastRunRawTokens(
  store: KilnStore,
  taskId: string,
  runId?: string,
): number | undefined {
  const turns = runId
    ? store.listUsageTurns({ taskId, runId })
    : (() => {
        const all = store.listUsageTurns({ taskId });
        const lastRunId = all[all.length - 1]?.run_id;
        return lastRunId ? all.filter((t) => t.run_id === lastRunId) : [];
      })();
  if (turns.length === 0) return undefined;
  let total = 0;
  for (const t of turns) {
    total += t.input_tokens + t.output_tokens;
  }
  return total > 0 ? total : undefined;
}

export function sanitizeSchemaErrorLine(err: string): string {
  return err
    .replace(/\s+at\s+[^\r\n]*?[\\/]tasks[\\/][^\\/\r\n]+[\\/]runs[\\/][^\r\n]*/g, "")
    .replace(/[^\r\n]*?[\\/]tasks[\\/][^\\/\r\n]+[\\/]runs[\\/][^\r\n]*/g, "[run-path-redacted]")
    .trim();
}

export function formatGatePassedTokenCapQuestion(title: string, reason: string): string {
  if (reason === "max_raw_tokens_exceeded") {
    return `任务 "${title}" 实施与确定性门禁已通过，但触及单卡原始 Token 安全上限 (${reason})，请确认是否追加上限并继续推进下一阶段。`;
  }
  return `任务 "${title}" 实施与确定性门禁已通过，但触及单卡 Token 软上限 (${reason})，请确认是否继续推进下一阶段。`;
}

export function buildConvergenceLimitPendingDecision(params: {
  taskId: string;
  card: TaskCard;
  stage: StageId;
  reason: ConvergenceLimitReason;
  runId?: string;
  totalRawTokens?: number;
  lastRunRawTokens?: number;
  lifetimeImplementRounds?: number;
  detail?: string;
}): PendingDecision {
  const { taskId, card, stage, reason, runId } = params;
  const now = new Date().toISOString();

  if (reason === "max_total_implement_rounds_exceeded") {
    const used = params.lifetimeImplementRounds ?? 0;
    const limit = card.limits.max_total_implement_rounds ?? DEFAULT_MAX_TOTAL_IMPLEMENT_ROUNDS;
    const currentFloor = Math.max(limit, used);
    const nextCap = Math.min(MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP, currentFloor + 2);
    const canExtend = nextCap > currentFloor;
    return PendingDecisionSchema.parse({
      id: `dec-${randomUUID().slice(0, 8)}`,
      task_id: taskId,
      ...(runId ? { run_id: runId } : {}),
      contract_version: card.contract_version,
      reason,
      category: "budget_exceeded",
      question: canExtend
        ? `任务 "${card.title}" 触发全局实施轮次安全上限 (${reason})：当前契约生命周期累计实施 ${used} 轮 >= 上限 ${limit} 轮（常规 resume 不会重置此全局安全上限）。请选择显式追加轮次或取消任务：`
        : `任务 "${card.title}" 已达全局实施轮次硬上限 (${reason}：累计 ${used} 轮 >= 硬上限 ${MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP} 轮)，无法继续自动追加，请拆卡或取消任务：`,
      options: [
        ...(canExtend
          ? [
              {
                id: "opt-extend-implement-rounds",
                label: `显式追加 ${nextCap - currentFloor} 轮实施上限（至 ${nextCap} 轮）并继续`,
                action: "resume" as const,
                target_stage: "implement" as const,
                recommended: false,
              },
            ]
          : []),
        { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
      ],
      created_at: now,
    });
  }

  if (reason === "max_raw_tokens_exceeded") {
    const used = params.totalRawTokens ?? 0;
    const limit = card.limits.max_raw_tokens ?? DEFAULT_MAX_RAW_TOKENS;
    const currentFloor = Math.max(limit, used);
    const bump = computeRawTokenBump({
      currentLimit: limit,
      ...(params.lastRunRawTokens !== undefined
        ? { lastRunRawTokens: params.lastRunRawTokens }
        : {}),
    });
    const nextRawCap = Math.min(Math.max(limit, MAX_AUTO_BUMPED_RAW_TOKENS), currentFloor + bump);
    const canRaise = nextRawCap > currentFloor;
    return PendingDecisionSchema.parse({
      id: `dec-${randomUUID().slice(0, 8)}`,
      task_id: taskId,
      ...(runId ? { run_id: runId } : {}),
      contract_version: card.contract_version,
      reason,
      category: "budget_exceeded",
      question: canRaise
        ? `任务 "${card.title}" 触发原始 Token 实时熔断 (${reason})：累计原始 Token（含缓存读取）已达 ${used.toLocaleString()} >= 上限 ${limit.toLocaleString()}。请选择显式追加上限或取消任务：`
        : `任务 "${card.title}" 已达原始 Token 硬上限 (${reason}：累计 ${used.toLocaleString()} >= 硬上限 ${Math.max(limit, MAX_AUTO_BUMPED_RAW_TOKENS).toLocaleString()})，无法继续自动追加，请拆卡或取消任务：`,
      options: [
        ...(canRaise
          ? [
              {
                id: "opt-raise-raw-tokens",
                label: `显式追加原始 Token 上限（+${(nextRawCap - currentFloor).toLocaleString()}）并继续`,
                action: "resume" as const,
                target_stage: stage,
                recommended: false,
              },
            ]
          : []),
        { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
      ],
      created_at: now,
    });
  }

  const maxTurns = card.limits.max_turns_per_run ?? DEFAULT_MAX_TURNS_PER_RUN;
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: taskId,
    ...(runId ? { run_id: runId } : {}),
    contract_version: card.contract_version,
    reason: "run_turns_exceeded",
    category: "budget_exceeded",
    question:
      params.detail?.trim() ||
      `任务 "${card.title}" 单次运行回合数超过上限 (${maxTurns})，内核已实时熔断中止空转。请核查任务拆解或指令后决定是否重试：`,
    options: [
      {
        id: "opt-retry-stage",
        label: "人工确认后重新执行当前阶段",
        action: "resume",
        target_stage: stage,
        recommended: false,
      },
      { id: "opt-cancel", label: "取消任务", action: "cancel", recommended: false },
    ],
    created_at: now,
  });
}

export function buildPreDispatchConvergenceGuardDecision(params: {
  store: KilnStore;
  taskId: string;
  card: TaskCard;
  stage: StageId;
}): PendingDecision | null {
  const { store, taskId, card, stage } = params;
  if (stage !== "deliver") {
    const rawTokens = store.getTaskTotalTokens(taskId).total_tokens;
    const maxRaw = card.limits.max_raw_tokens ?? DEFAULT_MAX_RAW_TOKENS;
    if (rawTokens >= maxRaw) {
      return buildConvergenceLimitPendingDecision({
        taskId,
        card,
        stage,
        reason: "max_raw_tokens_exceeded",
        totalRawTokens: rawTokens,
        lastRunRawTokens: resolveLastRunRawTokens(store, taskId),
      });
    }
  }
  if (stage === "implement") {
    const lifetimeImpl = countLifetimeImplementRuns(store, taskId, card.contract_version);
    const maxImpl = card.limits.max_total_implement_rounds ?? DEFAULT_MAX_TOTAL_IMPLEMENT_ROUNDS;
    if (lifetimeImpl >= maxImpl) {
      return buildConvergenceLimitPendingDecision({
        taskId,
        card,
        stage,
        reason: "max_total_implement_rounds_exceeded",
        lifetimeImplementRounds: lifetimeImpl,
      });
    }
  }
  return null;
}

/**
 * Applies bounded, explicit limit overrides on human `resume` decisions:
 * - `max_tokens_exceeded`: bounded additive headroom (+250k, hard cap 10M; no exponential 2x doubling).
 * - `max_raw_tokens_exceeded`: bounded additive bump only on explicit raise/forward options.
 * - `max_total_implement_rounds_exceeded`: bounded +2 bump ONLY on `opt-extend-implement-rounds`.
 */
export function applyConvergenceLimitOverrideOnResume(params: {
  store: KilnStore;
  taskId: string;
  pending: PendingDecision;
  selectedOption: DecisionOption;
}): void {
  const { store, taskId, pending, selectedOption } = params;
  if (selectedOption.action !== "resume") return;

  const isTokenLimitExceeded =
    pending.reason === "max_tokens_exceeded" ||
    (pending.reason !== "max_raw_tokens_exceeded" &&
      pending.question.includes("max_tokens_exceeded"));
  if (isTokenLimitExceeded) {
    const card = store.readTaskCard(taskId);
    if (card.limits.max_tokens === undefined) return;
    const totals = store.getTaskTotalTokens(taskId);
    const effectiveTokens =
      Math.max(0, totals.input_tokens - totals.cached_input_tokens) + totals.output_tokens;
    if (card.limits.max_tokens <= effectiveTokens) {
      const lastRunEffective = resolveLastRunEffectiveTokens(store, taskId, pending.run_id);
      const nextMaxTokens = computeNextBumpedCardMaxTokens({
        currentLimit: card.limits.max_tokens,
        effectiveTokens,
        ...(lastRunEffective !== undefined ? { lastRunEffectiveTokens: lastRunEffective } : {}),
      });
      writeYamlAtomic(
        store.paths.cardYaml(taskId),
        TaskCardSchema.parse({
          ...card,
          limits: { ...card.limits, max_tokens: nextMaxTokens },
          updated_at: new Date().toISOString(),
        }),
        TaskCardSchema,
      );
    }
    return;
  }

  if (
    pending.reason === "max_raw_tokens_exceeded" &&
    (selectedOption.id === "opt-raise-raw-tokens" ||
      selectedOption.id === "opt-send-review" ||
      selectedOption.id === "opt-proceed-next" ||
      selectedOption.id === "opt-retry-implement")
  ) {
    const card = store.readTaskCard(taskId);
    const rawTokens = store.getTaskTotalTokens(taskId).total_tokens;
    const curMaxRaw = card.limits.max_raw_tokens ?? DEFAULT_MAX_RAW_TOKENS;
    const lastRunRaw = resolveLastRunRawTokens(store, taskId, pending.run_id);
    const bump = computeRawTokenBump({
      currentLimit: curMaxRaw,
      ...(lastRunRaw !== undefined ? { lastRunRawTokens: lastRunRaw } : {}),
    });
    const nextMaxRaw = Math.min(
      Math.max(curMaxRaw, MAX_AUTO_BUMPED_RAW_TOKENS),
      Math.max(curMaxRaw, rawTokens) + bump,
    );
    if (nextMaxRaw > curMaxRaw) {
      writeYamlAtomic(
        store.paths.cardYaml(taskId),
        TaskCardSchema.parse({
          ...card,
          limits: { ...card.limits, max_raw_tokens: nextMaxRaw },
          updated_at: new Date().toISOString(),
        }),
        TaskCardSchema,
      );
    }
    return;
  }

  if (
    pending.reason === "max_total_implement_rounds_exceeded" &&
    selectedOption.id === "opt-extend-implement-rounds"
  ) {
    const card = store.readTaskCard(taskId);
    const lifetimeImpl = countLifetimeImplementRuns(store, taskId, card.contract_version);
    const curMaxImpl = card.limits.max_total_implement_rounds ?? DEFAULT_MAX_TOTAL_IMPLEMENT_ROUNDS;
    const nextMaxImpl = Math.min(
      Math.max(curMaxImpl, MAX_LIFETIME_IMPLEMENT_ROUNDS_CAP),
      Math.max(curMaxImpl, lifetimeImpl) + 2,
    );
    writeYamlAtomic(
      store.paths.cardYaml(taskId),
      TaskCardSchema.parse({
        ...card,
        limits: { ...card.limits, max_total_implement_rounds: nextMaxImpl },
        updated_at: new Date().toISOString(),
      }),
      TaskCardSchema,
    );
  }
}

export interface WindowRunLike {
  meta: RunMeta;
  hasReceipt: boolean;
}

export function computeTaskStageCounters(params: {
  store: KilnStore;
  taskId: string;
  card: TaskCard;
  currentStage: StageId;
  currentRunId: string;
  windowRuns: readonly WindowRunLike[];
  segmentRuns: readonly WindowRunLike[];
  lifetimeRuns: readonly WindowRunLike[];
}): { counters: StageCounters; triageAttempted: boolean } {
  const { store, taskId, currentStage, currentRunId, windowRuns, segmentRuns, lifetimeRuns } =
    params;

  let advisorCalls = 0;
  for (const r of windowRuns) {
    if (r.meta.stage === "advise") advisorCalls += 1;
  }

  let totalImplementRounds = 0;
  for (const r of lifetimeRuns) {
    if (r.meta.stage === "implement") totalImplementRounds += 1;
  }

  const currentIdx = segmentRuns.findIndex((r) => r.meta.run_id === currentRunId);
  const slice = currentIdx >= 0 ? segmentRuns.slice(0, currentIdx + 1) : segmentRuns;
  const currentStepIndex = currentIdx >= 0 ? segmentRuns[currentIdx]!.meta.step_index : undefined;

  let lastImplIdx = -1;
  for (let i = slice.length - 1; i >= 0; i--) {
    if (slice[i]!.meta.stage === "implement") {
      lastImplIdx = i;
      break;
    }
  }

  let reviewRounds = 0;
  let inReviewCycle = false;
  let acceptRounds = 0;
  let inAcceptCycle = false;
  const priorBound = lastImplIdx >= 0 ? lastImplIdx : 0;
  for (let idx = 0; idx < priorBound; idx++) {
    const r = slice[idx]!;
    if (r.meta.stage === "implement") {
      inReviewCycle = false;
      inAcceptCycle = false;
      continue;
    }
    if (r.meta.run_id === currentRunId || !r.hasReceipt) continue;
    if (r.meta.stage === "review" && !inReviewCycle) {
      reviewRounds += 1;
      inReviewCycle = true;
    } else if (r.meta.stage === "accept" && !inAcceptCycle) {
      acceptRounds += 1;
      inAcceptCycle = true;
    }
  }

  let sameStageStreak = 0;
  for (let i = slice.length - 1; i >= 0; i--) {
    const item = slice[i]!;
    const sameStep =
      currentStepIndex === undefined ||
      item.meta.step_index === undefined ||
      item.meta.step_index === currentStepIndex;
    if (item.meta.stage === currentStage && sameStep) {
      sameStageStreak += 1;
    } else if (isParallelSiblingInSlice(slice, i, currentStage)) {
      continue;
    } else {
      break;
    }
  }
  const stageRetries = Math.max(0, sameStageStreak - 1);

  const loopStages = new Set<StageId>(["implement", "verify", "accept", "review", "advise"]);
  const inExecutionLoop = loopStages.has(currentStage);
  let triageAttempted = false;
  for (let i = slice.length - 1; i >= 0; i--) {
    const s = slice[i]!.meta.stage;
    if (s === "triage") {
      triageAttempted = true;
      break;
    }
    if (inExecutionLoop ? !loopStages.has(s) : s !== currentStage && s !== "advise") {
      break;
    }
  }

  const taskTotals = store.getTaskTotalTokens(taskId);
  const totalTokens =
    Math.max(0, taskTotals.input_tokens - taskTotals.cached_input_tokens) +
    taskTotals.output_tokens;
  const totalCostUsd = computeTaskSpentUsd(store, taskId);
  return {
    counters: {
      stageRetries,
      reviewRounds,
      acceptRounds,
      advisorCalls,
      totalTokens,
      totalRawTokens: taskTotals.total_tokens,
      totalImplementRounds,
      totalCostUsd,
    },
    triageAttempted,
  };
}

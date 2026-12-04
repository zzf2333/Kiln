import { randomUUID } from "node:crypto";
import {
  TaskCardSchema,
  type BackendCapabilities,
  type PendingDecision,
  type RunMeta,
  type StageId,
  type SteerNote,
  type SteerTaskRequest,
  type TaskCard,
  type TaskStatus,
} from "@kiln/protocol";
import {
  assertSafeSegment,
  deriveTaskStatus,
  readYamlOptional,
  type DerivedTaskState,
  type KilnStore,
} from "../store/index.js";
import { ServerHttpError } from "./errors.js";
import { extractActiveSteerNotes } from "./orchestrator-handoff.js";
import {
  WARM_CONTEXT_PERCENT_LIMIT,
  WARM_MAX_CONSECUTIVE_REUSES,
} from "./orchestrator-warm-pool.js";
import {
  buildSteerReadOnlyMutationDecision,
  interruptActiveRunForSteer,
  resolveStageContinuityForRun,
  type SoftSteerHandleLike,
  type WarmSessionMapsContext,
} from "./orchestrator-soft-steer.js";
import { probeSessionWithTimeout } from "./stall-watchdog.js";

export type SteerMode = "interrupt_in_place" | "interrupt_rework" | "queued";

export interface InPlaceSteerWaiterHandle extends SoftSteerHandleLike {
  abortController: AbortController;
  stallRecovering: boolean;
  lastEventAtMs: number;
  inPlaceSteerWaiter?: Promise<"sent" | "fallback">;
}

export interface ExecuteInterruptSteerContext extends WarmSessionMapsContext {
  taskId: string;
  message: string;
  at: string;
  beforeState: DerivedTaskState;
  handle: InPlaceSteerWaiterHandle | undefined;
  inFlightRunId?: string | undefined;
  hasActiveAcceptEnv: boolean;
  nowMs: () => number;
  isStopped: () => boolean;
  addAbortingBeforeDispatch: (taskId: string) => void;
  removeAbortingBeforeDispatch: (taskId: string) => void;
  clearRateTracker: (taskId: string) => void;
  clearActiveRunIfMatching: (taskId: string, runId: string) => void;
  checkReadOnlyWorkspaceMutated: (
    card: TaskCard,
    runId: string,
    keepBaseline?: boolean,
  ) => Promise<boolean>;
  abortActiveRun: (taskId: string, opts?: { preserveReadOnlySignature?: boolean }) => Promise<void>;
  expireActiveLease: (taskId: string) => void;
  transitionTaskToWaiting: (
    taskId: string,
    decision: PendingDecision,
    expected?: { runId: string; contractVersion: number },
  ) => boolean;
}

function buildInPlaceSteerPrompt(input: {
  taskId: string;
  runMeta: RunMeta;
  message: string;
  at: string;
}): string {
  return [
    `[用户即时纠偏（同轮续跑 · ${input.at}）]`,
    `当前阶段仍沿用运行 \`${input.runMeta.run_id}\`（contract_version: v${input.runMeta.contract_version}，任务 ${input.taskId}），未改契约边界与工作区租约。`,
    `请立即吸收以下纠偏要求并在本回合继续推进至提交阶段回执：`,
    input.message,
  ].join("\n\n");
}

function readLatestTaskDiskState(
  store: KilnStore,
  taskId: string,
): { card: TaskCard | null; state: DerivedTaskState | null } {
  const card = readYamlOptional(store.paths.cardYaml(taskId), TaskCardSchema);
  if (!card) {
    return { card: null, state: null };
  }
  return {
    card,
    state: deriveTaskStatus(card, store.readStateEvents(taskId)),
  };
}

async function isHandleEligibleForInPlaceSteer(ctx: {
  store: KilnStore;
  agentCapabilitiesMap: ReadonlyMap<string, BackendCapabilities>;
  runRuntime: WarmSessionMapsContext["runRuntime"];
  handle: InPlaceSteerWaiterHandle | undefined;
  hasActiveAcceptEnv: boolean;
  hasInFlightOperation: boolean;
}): Promise<boolean> {
  const { handle, hasActiveAcceptEnv, hasInFlightOperation } = ctx;
  if (
    !handle ||
    handle.cancelledByControl ||
    handle.abortController.signal.aborted ||
    handle.stallRecovering ||
    hasActiveAcceptEnv ||
    hasInFlightOperation ||
    handle.inPlaceSteerWaiter !== undefined ||
    typeof handle.backend.interruptTurn !== "function" ||
    typeof handle.backend.send !== "function"
  ) {
    return false;
  }

  const card = ctx.store.readTaskCard(handle.taskId);
  const stepMeta = ctx.runRuntime.getWarmStepMeta(handle.runId);
  const effectiveStepIndex = stepMeta?.stepIndex ?? handle.runMeta.step_index ?? null;
  const continuity = resolveStageContinuityForRun(card, handle.runMeta, effectiveStepIndex);
  const reuseCount = ctx.runRuntime.getReuseCount(handle.runId) ?? 0;
  const lastContextPercent = ctx.runRuntime.getContextPercent(handle.runId) ?? null;
  const caps =
    ctx.agentCapabilitiesMap.get(handle.runMeta.agent) ??
    (await handle.backend.capabilities(handle.runMeta.agent).catch(() => undefined));

  return (
    continuity === "persistent" &&
    caps?.warmSessionReuse === true &&
    reuseCount < WARM_MAX_CONSECUTIVE_REUSES &&
    (lastContextPercent === null || lastContextPercent < WARM_CONTEXT_PERCENT_LIMIT)
  );
}

/**
 * Executes an interrupting steer (`interrupt: true`) with per-step disk & control re-validation:
 * - Always resolves `inPlaceSteerWaiter` inside `finally`.
 * - Enforces `{ runId, contractVersion }` (`ExpectedRunGuard`) before lease expiration or `waiting` escalation.
 * - Never returns stale `"running"` state or `"interrupt_rework"` when a concurrent `pause`/`cancel`/`stop()` intervened.
 */
export async function executeInterruptSteer(
  ctx: ExecuteInterruptSteerContext,
): Promise<{ nextState?: DerivedTaskState; interrupted: boolean; mode: SteerMode }> {
  const { taskId, handle, inFlightRunId } = ctx;
  const eligible = await isHandleEligibleForInPlaceSteer({
    store: ctx.store,
    agentCapabilitiesMap: ctx.agentCapabilitiesMap,
    runRuntime: ctx.runRuntime,
    handle,
    hasActiveAcceptEnv: ctx.hasActiveAcceptEnv,
    hasInFlightOperation: inFlightRunId !== undefined,
  });

  if (!eligible || !handle || typeof handle.backend.interruptTurn !== "function") {
    if (ctx.isStopped() || handle?.abortController.signal.aborted) {
      const latest = readLatestTaskDiskState(ctx.store, taskId);
      return {
        ...(latest.state ? { nextState: latest.state } : {}),
        interrupted: false,
        mode: "queued",
      };
    }
    const fallback = await interruptActiveRunForSteer(ctx);
    return {
      ...fallback,
      mode: fallback.interrupted ? "interrupt_rework" : "queued",
    };
  }

  let waiterSettled = false;
  let resolveWaiter!: (outcome: "sent" | "fallback") => void;
  handle.inPlaceSteerWaiter = new Promise<"sent" | "fallback">((resolve) => {
    resolveWaiter = resolve;
  });
  const settleWaiter = (outcome: "sent" | "fallback") => {
    if (!waiterSettled) {
      waiterSettled = true;
      resolveWaiter(outcome);
    }
  };

  const checkStillActiveRunning = (): {
    active: boolean;
    card: TaskCard | null;
    state: DerivedTaskState | null;
  } => {
    const latest = readLatestTaskDiskState(ctx.store, taskId);
    if (!latest.card || !latest.state) {
      return { active: false, card: null, state: null };
    }
    const active =
      !ctx.isStopped() &&
      !handle.abortController.signal.aborted &&
      !handle.stallRecovering &&
      latest.card.contract_version === handle.contractVersion &&
      latest.state.status === "running" &&
      latest.state.activeRunId === handle.runId;
    return {
      active,
      card: latest.card,
      state: latest.state,
    };
  };

  ctx.addAbortingBeforeDispatch(taskId);
  let fallbackNeeded = false;
  try {
    ctx.clearRateTracker(taskId);
    handle.cancelledByControl = true;

    const intRes = await handle.backend
      .interruptTurn(handle.sessionRef, { timeoutMs: 2_500 })
      .catch(() => ({ interrupted: false, sessionReusable: false }));

    const afterInterrupt = checkStillActiveRunning();
    if (!afterInterrupt.active) {
      settleWaiter("fallback");
      return {
        ...(afterInterrupt.state ? { nextState: afterInterrupt.state } : {}),
        interrupted: false,
        mode: "queued",
      };
    }

    if (!intRes.interrupted || !intRes.sessionReusable) {
      settleWaiter("fallback");
      fallbackNeeded = true;
    } else {
      const probe = await probeSessionWithTimeout(handle.backend, handle.sessionRef, 2_000);
      const afterProbe = checkStillActiveRunning();
      if (!afterProbe.active) {
        settleWaiter("fallback");
        return {
          ...(afterProbe.state ? { nextState: afterProbe.state } : {}),
          interrupted: false,
          mode: "queued",
        };
      }
      if (
        !probe ||
        !probe.alive ||
        probe.status !== "idle" ||
        (probe.activeTurnId ?? null) !== null
      ) {
        settleWaiter("fallback");
        fallbackNeeded = true;
      } else {
        const card = ctx.store.readTaskCard(taskId);
        const readOnlyMutated =
          handle.stage !== "accept"
            ? await ctx.checkReadOnlyWorkspaceMutated(card, handle.runId, true).catch(() => true)
            : false;
        const afterTamperCheck = checkStillActiveRunning();
        if (!afterTamperCheck.active) {
          if (readOnlyMutated) {
            ctx.warmPool.evictTask(taskId);
          }
          settleWaiter("fallback");
          return {
            ...(afterTamperCheck.state ? { nextState: afterTamperCheck.state } : {}),
            interrupted: false,
            mode: "queued",
          };
        }
        if (readOnlyMutated) {
          settleWaiter("fallback");
          ctx.runRuntime.clearWarmTracking(handle.runId);
          ctx.clearActiveRunIfMatching(handle.taskId, handle.runId);
          ctx.warmPool.evictTask(taskId);
          await handle.backend.cancel(handle.sessionRef).catch(() => {});
          await handle.consumePromise.catch(() => {});
          const afterCancel = checkStillActiveRunning();
          if (!afterCancel.active || !afterCancel.card) {
            return {
              ...(afterCancel.state ? { nextState: afterCancel.state } : {}),
              interrupted: false,
              mode: "queued",
            };
          }
          ctx.expireActiveLease(taskId);
          const pending = buildSteerReadOnlyMutationDecision(afterCancel.card, handle.runId);
          ctx.transitionTaskToWaiting(taskId, pending, {
            runId: handle.runId,
            contractVersion: afterCancel.card.contract_version,
          });
          const updated = readLatestTaskDiskState(ctx.store, taskId);
          return {
            ...(updated.state ? { nextState: updated.state } : {}),
            interrupted: false,
            mode: "queued",
          };
        }

        const prompt = buildInPlaceSteerPrompt({
          taskId,
          runMeta: handle.runMeta,
          message: ctx.message,
          at: ctx.at,
        });
        try {
          await handle.backend.send(handle.sessionRef, prompt);
          const afterSend = checkStillActiveRunning();
          if (!afterSend.active) {
            await handle.backend.cancel(handle.sessionRef).catch(() => {});
            settleWaiter("fallback");
            const latestAfterCancel = readLatestTaskDiskState(ctx.store, taskId);
            return {
              ...(latestAfterCancel.state ? { nextState: latestAfterCancel.state } : {}),
              interrupted: false,
              mode: "queued",
            };
          }
          handle.lastEventAtMs = ctx.nowMs();
          handle.cancelledByControl = false;
          settleWaiter("sent");
          return {
            nextState: afterSend.state!,
            interrupted: true,
            mode: "interrupt_in_place",
          };
        } catch {
          settleWaiter("fallback");
          fallbackNeeded = !ctx.isStopped() && !handle.abortController.signal.aborted;
        }
      }
    }
  } finally {
    settleWaiter("fallback");
    ctx.removeAbortingBeforeDispatch(taskId);
  }

  if (fallbackNeeded && checkStillActiveRunning().active) {
    const fallback = await interruptActiveRunForSteer({
      ...ctx,
      skipSoftInterrupt: true,
    });
    return {
      ...fallback,
      mode: fallback.interrupted ? "interrupt_rework" : "queued",
    };
  }

  const latest = readLatestTaskDiskState(ctx.store, taskId);
  return {
    ...(latest.state ? { nextState: latest.state } : {}),
    interrupted: false,
    mode: "queued",
  };
}

/**
 * Validates state/card, enforces per-task interrupt lock (returning 409 `steer_in_progress`),
 * appends durable `"steered"` event, and runs either same-session soft steer or cold rework fallback.
 */
export async function performTaskSteer(
  ctx: Omit<
    ExecuteInterruptSteerContext,
    "taskId" | "message" | "at" | "beforeState" | "handle" | "inFlightRunId" | "hasActiveAcceptEnv"
  > & {
    taskId: string;
    input: SteerTaskRequest;
    getHandle: (taskId: string) => InPlaceSteerWaiterHandle | undefined;
    getInFlightRunId: (taskId: string) => string | undefined;
    hasActiveAcceptEnv: (taskId: string) => boolean;
    syncCaffeinate: () => void;
    publishTaskUpdated: (
      taskId: string,
      patch: { status?: TaskStatus; stage?: StageId; contractVersion?: number },
    ) => void;
    wake: () => Promise<void>;
  },
): Promise<{ steer: SteerNote; state: DerivedTaskState; interrupted: boolean; mode: SteerMode }> {
  const safeTaskId = assertSafeSegment(ctx.taskId, "taskId");
  const card = readYamlOptional(ctx.store.paths.cardYaml(safeTaskId), TaskCardSchema);
  if (!card) {
    throw new ServerHttpError(404, {
      error: "task_not_found",
      taskId: safeTaskId,
      message: `Task "${safeTaskId}" does not exist`,
    });
  }

  const before = deriveTaskStatus(card, ctx.store.readStateEvents(safeTaskId));
  if (before.status !== "queued" && before.status !== "running" && before.status !== "paused") {
    throw new ServerHttpError(409, {
      error: "invalid_task_state",
      taskId: safeTaskId,
      status: before.status,
      message: `Cannot steer task "${safeTaskId}" in status "${before.status}"`,
    });
  }

  const wantsInterrupt = Boolean(ctx.input.interrupt) && before.status === "running";
  let acquiredSteerLock = false;
  if (wantsInterrupt) {
    if (
      ctx.getHandle(safeTaskId)?.inPlaceSteerWaiter !== undefined ||
      !ctx.runRuntime.tryAcquireTaskSteerLock(safeTaskId)
    ) {
      throw new ServerHttpError(409, {
        error: "steer_in_progress",
        taskId: safeTaskId,
        message: `Task "${safeTaskId}" already has an interrupt steer in progress`,
      });
    }
    acquiredSteerLock = true;
  }

  const now = new Date().toISOString();
  const steerId = `steer-${randomUUID().slice(0, 8)}`;
  try {
    let nextState = ctx.store.appendStateEvent(safeTaskId, {
      type: "steered",
      at: now,
      steer_id: steerId,
      message: ctx.input.message,
      interrupt: wantsInterrupt,
      contract_version: before.contractVersion,
      ...(before.stage !== null ? { stage: before.stage } : {}),
    });

    let interrupted = false;
    let mode: SteerMode = "queued";
    if (wantsInterrupt) {
      const steerRes = await executeInterruptSteer({
        ...ctx,
        taskId: safeTaskId,
        message: ctx.input.message,
        at: now,
        beforeState: before,
        handle: ctx.getHandle(safeTaskId),
        inFlightRunId: ctx.getInFlightRunId(safeTaskId),
        hasActiveAcceptEnv: ctx.hasActiveAcceptEnv(safeTaskId),
      });
      interrupted = steerRes.interrupted;
      mode = steerRes.mode;
      nextState =
        steerRes.nextState ??
        (!interrupted
          ? (readLatestTaskDiskState(ctx.store, safeTaskId).state ?? nextState)
          : nextState);
    }

    ctx.syncCaffeinate();
    ctx.publishTaskUpdated(safeTaskId, {
      status: nextState.status,
      ...(nextState.stage !== null ? { stage: nextState.stage } : {}),
      contractVersion: nextState.contractVersion,
    });
    if (interrupted && mode === "interrupt_rework") {
      void ctx.wake();
    }

    const activeSteers = extractActiveSteerNotes(
      ctx.store.readStateEvents(safeTaskId),
      before.contractVersion,
    );
    const createdSteer = activeSteers.find((s) => s.id === steerId) ?? {
      id: steerId,
      at: now,
      message: ctx.input.message,
      interrupt: wantsInterrupt,
      contract_version: before.contractVersion,
      ...(before.stage !== null ? { stage: before.stage } : {}),
    };

    return {
      steer: createdSteer,
      state: nextState,
      interrupted,
      mode,
    };
  } finally {
    if (acquiredSteerLock) {
      ctx.runRuntime.releaseTaskSteerLock(safeTaskId);
    }
  }
}

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  TaskCardSchema,
  type BackendCapabilities,
  type PendingDecision,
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
import {
  buildInPlaceSteerPrompt,
  extractActiveSteerNotes,
  extractUnconsumedPostDispatchSteers,
} from "./orchestrator-steer-notes.js";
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
  runDirName?: string;
  streamAcceptingSteer: boolean;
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
  persistSteered: (opts?: {
    inPlaceRunId?: string;
    absorbedSteerIds?: readonly string[];
  }) => DerivedTaskState;
}

function hasActiveUncompletedRunLease(store: KilnStore, handle: InPlaceSteerWaiterHandle): boolean {
  const lease = store.getStageLease(handle.taskId);
  if (
    !lease ||
    lease.state !== "active" ||
    lease.run_id !== handle.runId ||
    lease.contract_version !== handle.contractVersion
  ) {
    return false;
  }
  if (handle.runDirName && fs.existsSync(store.paths.receiptMd(handle.taskId, handle.runDirName))) {
    return false;
  }
  return true;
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
  isStopped: () => boolean;
}): Promise<boolean> {
  const { handle, hasActiveAcceptEnv, hasInFlightOperation } = ctx;
  if (
    ctx.isStopped() ||
    !handle ||
    !handle.streamAcceptingSteer ||
    handle.cancelledByControl ||
    handle.abortController.signal.aborted ||
    handle.stallRecovering ||
    hasActiveAcceptEnv ||
    hasInFlightOperation ||
    handle.inPlaceSteerWaiter !== undefined ||
    typeof handle.backend.interruptTurn !== "function" ||
    typeof handle.backend.send !== "function" ||
    !hasActiveUncompletedRunLease(ctx.store, handle)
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

  if (
    ctx.isStopped() ||
    handle.cancelledByControl ||
    handle.abortController.signal.aborted ||
    handle.stallRecovering ||
    !handle.streamAcceptingSteer ||
    handle.inPlaceSteerWaiter !== undefined ||
    !hasActiveUncompletedRunLease(ctx.store, handle)
  ) {
    return false;
  }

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
    isStopped: ctx.isStopped,
  });

  if (!eligible || !handle || typeof handle.backend.interruptTurn !== "function") {
    if (ctx.isStopped() || handle?.abortController.signal.aborted) {
      const persisted = ctx.persistSteered();
      const latest = readLatestTaskDiskState(ctx.store, taskId);
      return {
        nextState: latest.state ?? persisted,
        interrupted: false,
        mode: "queued",
      };
    }
    ctx.persistSteered();
    const skipSoft = Boolean(
      handle && (!handle.streamAcceptingSteer || !hasActiveUncompletedRunLease(ctx.store, handle)),
    );
    const fallback = await interruptActiveRunForSteer({
      ...ctx,
      ...(skipSoft ? { skipSoftInterrupt: true } : {}),
    });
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
      ctx.persistSteered();
      const latest = readLatestTaskDiskState(ctx.store, taskId);
      settleWaiter("fallback");
      return {
        ...(latest.state ? { nextState: latest.state } : {}),
        interrupted: false,
        mode: "queued",
      };
    }

    if (
      !intRes.interrupted ||
      !intRes.sessionReusable ||
      !hasActiveUncompletedRunLease(ctx.store, handle)
    ) {
      settleWaiter("fallback");
      fallbackNeeded = true;
    } else {
      const probe = await probeSessionWithTimeout(handle.backend, handle.sessionRef, 2_000);
      const afterProbe = checkStillActiveRunning();
      if (!afterProbe.active) {
        ctx.persistSteered();
        const latest = readLatestTaskDiskState(ctx.store, taskId);
        settleWaiter("fallback");
        return {
          ...(latest.state ? { nextState: latest.state } : {}),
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
          ctx.persistSteered();
          const latest = readLatestTaskDiskState(ctx.store, taskId);
          settleWaiter("fallback");
          return {
            ...(latest.state ? { nextState: latest.state } : {}),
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
            ctx.persistSteered();
            const latest = readLatestTaskDiskState(ctx.store, taskId);
            return {
              ...(latest.state ? { nextState: latest.state } : {}),
              interrupted: false,
              mode: "queued",
            };
          }
          ctx.persistSteered();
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

        if (!handle.streamAcceptingSteer || !hasActiveUncompletedRunLease(ctx.store, handle)) {
          settleWaiter("fallback");
          fallbackNeeded = true;
        } else {
          const queuedSteers = extractUnconsumedPostDispatchSteers(
            ctx.store.readStateEvents(taskId),
            handle.runId,
            handle.runMeta.started_at,
            handle.contractVersion,
          );
          const absorbedSteerIds = queuedSteers.map((q) => q.steer_id);
          const prompt = buildInPlaceSteerPrompt({
            taskId,
            runMeta: handle.runMeta,
            queuedMessages: queuedSteers.map((q) => q.message),
            message: ctx.message,
            at: ctx.at,
          });
          try {
            await handle.backend.send(handle.sessionRef, prompt);
            const afterSend = checkStillActiveRunning();
            if (!afterSend.active) {
              await handle.backend.cancel(handle.sessionRef).catch(() => {});
              ctx.persistSteered();
              settleWaiter("fallback");
              const latestAfterCancel = readLatestTaskDiskState(ctx.store, taskId);
              return {
                ...(latestAfterCancel.state ? { nextState: latestAfterCancel.state } : {}),
                interrupted: false,
                mode: "queued",
              };
            }
            const persistedState = ctx.persistSteered({
              inPlaceRunId: handle.runId,
              absorbedSteerIds,
            });
            handle.lastEventAtMs = ctx.nowMs();
            handle.cancelledByControl = false;
            settleWaiter("sent");
            return {
              nextState: persistedState,
              interrupted: true,
              mode: "interrupt_in_place",
            };
          } catch {
            settleWaiter("fallback");
            fallbackNeeded = !ctx.isStopped() && !handle.abortController.signal.aborted;
          }
        }
      }
    }
  } finally {
    settleWaiter("fallback");
    ctx.removeAbortingBeforeDispatch(taskId);
  }

  if (fallbackNeeded && checkStillActiveRunning().active) {
    ctx.persistSteered();
    const fallback = await interruptActiveRunForSteer({
      ...ctx,
      skipSoftInterrupt: true,
    });
    return {
      ...fallback,
      mode: fallback.interrupted ? "interrupt_rework" : "queued",
    };
  }

  ctx.persistSteered();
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
    | "taskId"
    | "message"
    | "at"
    | "beforeState"
    | "handle"
    | "inFlightRunId"
    | "hasActiveAcceptEnv"
    | "persistSteered"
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
    let nextState = before;
    let persisted = false;
    const persistSteered = (opts?: {
      inPlaceRunId?: string;
      absorbedSteerIds?: readonly string[];
    }): DerivedTaskState => {
      if (persisted) return nextState;
      persisted = true;
      if (opts?.inPlaceRunId === undefined) {
        const latest = readLatestTaskDiskState(ctx.store, safeTaskId);
        if (
          !latest.state ||
          (latest.state.status !== "queued" &&
            latest.state.status !== "running" &&
            latest.state.status !== "paused")
        ) {
          nextState = latest.state ?? nextState;
          return nextState;
        }
      }
      nextState = ctx.store.appendStateEvent(safeTaskId, {
        type: "steered",
        at: now,
        steer_id: steerId,
        message: ctx.input.message,
        interrupt: wantsInterrupt,
        contract_version: before.contractVersion,
        ...(before.stage !== null ? { stage: before.stage } : {}),
        ...(opts?.inPlaceRunId !== undefined
          ? {
              in_place_run_id: opts.inPlaceRunId,
              absorbed_steer_ids: [...(opts.absorbedSteerIds ?? [])],
            }
          : {}),
      });
      return nextState;
    };

    let interrupted = false;
    let mode: SteerMode = "queued";
    if (!wantsInterrupt) {
      persistSteered();
    } else {
      const steerRes = await executeInterruptSteer({
        ...ctx,
        taskId: safeTaskId,
        message: ctx.input.message,
        at: now,
        beforeState: before,
        handle: ctx.getHandle(safeTaskId),
        inFlightRunId: ctx.getInFlightRunId(safeTaskId),
        hasActiveAcceptEnv: ctx.hasActiveAcceptEnv(safeTaskId),
        persistSteered,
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

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import {
  PendingDecisionSchema,
  TaskCardSchema,
  resolveStageSessionContinuity,
  resolveWorkflowStepAt,
  type BackendCapabilities,
  type PendingDecision,
  type RoleId,
  type RunEvent,
  type RunMeta,
  type SessionRef,
  type StageId,
  type TaskCard,
} from "@kiln/protocol";
import type { ExecutionBackend } from "../backend/index.js";
import { buildSanitizedEnv } from "../gate/index.js";
import {
  deriveTaskStatus,
  readYamlOptional,
  type DerivedTaskState,
  type KilnStore,
} from "../store/index.js";
import {
  WARM_CONTEXT_PERCENT_LIMIT,
  WARM_MAX_CONSECUTIVE_REUSES,
  WAITING_WARM_CACHE_TTL_MS,
  WarmSessionPool,
  buildStageSessionSlotKey,
} from "./orchestrator-warm-pool.js";
import type { RunRuntimeTracker } from "./run-runtime-tracker.js";
import { probeSessionWithTimeout } from "./stall-watchdog.js";

const execFileAsync = promisify(execFile);

export const STAGE_LABEL_ZH: Readonly<Record<StageId, string>> = {
  intake: "立项",
  plan: "技术方案",
  advise: "技术顾问",
  research: "调研",
  implement: "实施",
  verify: "门禁验证",
  review: "独立审查",
  accept: "真实验收",
  triage: "故障诊断",
  deliver: "交付合入",
};

export function unwrapShellCommandInvocation(raw: string): string {
  let text = raw.trim();
  const wrapper = /^\/bin\/(?:ba|z)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(text);
  if (wrapper?.[1]) {
    text = wrapper[1].trim();
    if (
      (text.startsWith("'") && text.endsWith("'")) ||
      (text.startsWith('"') && text.endsWith('"'))
    ) {
      text = text.slice(1, -1).replace(/'\\''/g, "'");
    }
  }
  return text;
}

export function isModelOrAuthConfigErrorMessage(msg: string): boolean {
  return (
    /Model\s+["']?[^"'\r\n]+["']?\s+(?:not found|does not exist|is not available|is invalid)/i.test(
      msg,
    ) ||
    /\b(?:model_not_found|unknown model|invalid model)\b|Use --list-models to see available models/i.test(
      msg,
    ) ||
    /\brequiresOpenaiAuth\b|authentication required|not logged in|API key (?:not found|missing|invalid)/i.test(
      msg,
    )
  );
}

export function isWriteToolName(name: string): boolean {
  return /^(?:edit|write|edit_file|write_file|create_file|apply_patch|replace|multi_edit|str_replace_editor)$/i.test(
    name,
  );
}

export function isShellLaunchOrSyntaxFailure(
  exitCode: number | null | undefined,
  text: string,
): boolean {
  if (exitCode === 126 || exitCode === 127) {
    return true;
  }
  return /(?:\/bin\/(?:ba|z)?sh|sh|zsh|bash)[^\r\n]*?(?:syntax error|unterminated|unexpected EOF|unmatched|not found|permission denied|cannot execute)|syntax error:\s*unterminated|unexpected EOF while looking for matching|unmatched\s+["'`]|command not found/i.test(
    text,
  );
}

export async function detectShellSyntaxIssue(rawCmd: string): Promise<string | null> {
  const cmd = unwrapShellCommandInvocation(rawCmd);
  if (!cmd || process.platform === "win32") {
    return null;
  }
  const shells =
    process.platform === "darwin" && fs.existsSync("/bin/zsh") ? ["/bin/zsh", "sh"] : ["sh"];
  for (const shellBin of shells) {
    try {
      await execFileAsync(shellBin, ["-n", "-c", cmd], {
        env: buildSanitizedEnv(),
        encoding: "utf8",
        timeout: 2_000,
      });
    } catch (err) {
      const stderr =
        err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
          ? err.stderr.trim()
          : err instanceof Error
            ? err.message
            : String(err);
      return stderr || `${shellBin} syntax error`;
    }
  }
  return null;
}

export function formatStageFailureQuestion(
  title: string,
  stage: StageId,
  reason: string,
  receiptBlocked: boolean,
): string {
  const stageLabel = STAGE_LABEL_ZH[stage] ?? stage;
  if (receiptBlocked) {
    return `任务 "${title}" 在「${stageLabel}」阶段多次未产出合规回执（${reason}）。当前绑定底座可能与只读/回执协议不兼容，建议先前往「工作流」切换阶段底座后再恢复推进（也可取消任务）。`;
  }
  return `任务 "${title}" 在「${stageLabel}」阶段多次失败待人工处理（${reason}），请选择后续处理方式。`;
}

export function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:markdown|md|yaml)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed);
  return match?.[1] ? match[1].trim() : trimmed;
}

export function buildAssistantTurnTexts(events: readonly RunEvent[]): string[] {
  const texts: string[] = [];
  let deltaBuf = "";
  const flushDelta = () => {
    if (deltaBuf.trim().length > 0) {
      texts.push(deltaBuf);
    }
    deltaBuf = "";
  };

  for (const ev of events) {
    if (ev.kind === "message") {
      if (ev.delta) {
        deltaBuf += ev.text;
      } else {
        flushDelta();
        if (ev.text.trim().length > 0) {
          texts.push(ev.text);
        }
      }
    } else if (ev.kind === "tool" || ev.kind === "exit") {
      flushDelta();
    }
  }
  flushDelta();
  return texts;
}

export interface SoftSteerHandleLike {
  taskId: string;
  runId: string;
  role: RoleId;
  stage: StageId;
  contractVersion: number;
  runMeta: RunMeta;
  backend: ExecutionBackend;
  sessionRef: SessionRef;
  consumePromise: Promise<void>;
  cancelledByControl: boolean;
  abortController?: AbortController;
  inPlaceSteerWaiter?: Promise<"sent" | "fallback">;
}

export interface WarmSessionMapsContext {
  store: KilnStore;
  warmPool: WarmSessionPool;
  agentCapabilitiesMap: ReadonlyMap<string, BackendCapabilities>;
  runRuntime: RunRuntimeTracker;
  getGitWorktreeDir: (taskId: string) => string;
  getWarmCacheTtlMs: () => number;
}

export function resolveStageContinuityForRun(
  card: TaskCard,
  runMeta: RunMeta,
  stepIndex: number | null,
): "cold" | "persistent" {
  const runStepNode = resolveWorkflowStepAt(card, stepIndex, runMeta.stage, card.track)?.node;
  return (
    runMeta.session_continuity ??
    resolveStageSessionContinuity({
      stage: runMeta.stage,
      node: runStepNode ?? null,
      ...(runMeta.escalated_from !== undefined ? { escalatedFrom: runMeta.escalated_from } : {}),
    })
  );
}

export interface SoftInterruptResult {
  parked: boolean;
  readOnlyMutated: boolean;
}

/**
 * Attempts a zero-kill `interruptTurn()` + idle verification + `WarmSessionPool.park()` for
 * `steerTask({ interrupt: true })`. Enforces read-only workspace mutation verification before
 * parking or falling back so dirty worktree edits never silently pass or re-baseline.
 */
export async function trySoftInterruptAndParkActiveRun(
  ctx: WarmSessionMapsContext & {
    handle: SoftSteerHandleLike | undefined;
    hasActiveAcceptEnv: boolean;
    hasInFlightOperation: boolean;
    clearRateTracker: (taskId: string) => void;
    clearActiveRunIfMatching: (taskId: string, runId: string) => void;
    checkReadOnlyWorkspaceMutated?: (card: TaskCard, runId: string) => Promise<boolean>;
  },
): Promise<SoftInterruptResult> {
  const { handle, hasActiveAcceptEnv, hasInFlightOperation } = ctx;
  if (
    !handle ||
    handle.cancelledByControl ||
    handle.abortController?.signal.aborted ||
    handle.inPlaceSteerWaiter !== undefined ||
    hasActiveAcceptEnv ||
    hasInFlightOperation ||
    typeof handle.backend.interruptTurn !== "function"
  ) {
    return { parked: false, readOnlyMutated: false };
  }

  const card = ctx.store.readTaskCard(handle.taskId);
  const stepMeta = ctx.runRuntime.getWarmStepMeta(handle.runId);
  const effectiveStepIndex = stepMeta?.stepIndex ?? handle.runMeta.step_index ?? null;
  const continuity = resolveStageContinuityForRun(card, handle.runMeta, effectiveStepIndex);
  const sessionKey = ctx.runRuntime.getSessionKey(handle.runId);
  const reuseCount = ctx.runRuntime.getReuseCount(handle.runId) ?? 0;
  const lastContextPercent = ctx.runRuntime.getContextPercent(handle.runId) ?? null;
  const caps =
    ctx.agentCapabilitiesMap.get(handle.runMeta.agent) ??
    (await handle.backend.capabilities(handle.runMeta.agent).catch(() => undefined));

  if (
    continuity !== "persistent" ||
    sessionKey === undefined ||
    caps?.warmSessionReuse !== true ||
    reuseCount >= WARM_MAX_CONSECUTIVE_REUSES ||
    (lastContextPercent !== null && lastContextPercent >= WARM_CONTEXT_PERCENT_LIMIT)
  ) {
    return { parked: false, readOnlyMutated: false };
  }

  ctx.clearRateTracker(handle.taskId);
  handle.cancelledByControl = true;
  const intRes = await handle.backend
    .interruptTurn(handle.sessionRef, { timeoutMs: 3_000 })
    .catch(() => ({ interrupted: false, sessionReusable: false }));

  const cleanupRunMaps = () => {
    ctx.runRuntime.clearWarmTracking(handle.runId);
    ctx.clearActiveRunIfMatching(handle.taskId, handle.runId);
  };

  if (!intRes.interrupted || !intRes.sessionReusable) {
    await handle.backend.cancel(handle.sessionRef).catch(() => {});
    await handle.consumePromise.catch(() => {});
    cleanupRunMaps();
    return { parked: false, readOnlyMutated: false };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const consumedInTime = await Promise.race([
    handle.consumePromise.then(
      () => true,
      () => true,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), 2_000);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);

  if (!consumedInTime) {
    await handle.backend.cancel(handle.sessionRef).catch(() => {});
    await handle.consumePromise.catch(() => {});
    cleanupRunMaps();
    return { parked: false, readOnlyMutated: false };
  }

  cleanupRunMaps();

  const probe = await probeSessionWithTimeout(handle.backend, handle.sessionRef, 2_000);
  if (!probe || !probe.alive || probe.status !== "idle" || (probe.activeTurnId ?? null) !== null) {
    await handle.backend.cancel(handle.sessionRef).catch(() => {});
    return { parked: false, readOnlyMutated: false };
  }

  // Check read-only workspace tampering ONLY after confirming session reusability & idle probe
  // so fallback `abortActiveRun` retains `advisorPreRunDirtySignatures` if interrupt/probe fails.
  const readOnlyMutated =
    handle.stage !== "accept"
      ? ((await ctx.checkReadOnlyWorkspaceMutated?.(card, handle.runId).catch(() => true)) ?? false)
      : false;
  if (readOnlyMutated) {
    ctx.warmPool.evictTask(handle.taskId);
    await handle.backend.cancel(handle.sessionRef).catch(() => {});
    return { parked: false, readOnlyMutated: true };
  }

  const stageSlot = buildStageSessionSlotKey(
    handle.stage,
    handle.stage === "plan" || handle.stage === "advise" ? null : effectiveStepIndex,
  );
  const cwd =
    handle.runMeta.cwd ??
    (card.workspace_mode === "git_worktree"
      ? ctx.getGitWorktreeDir(handle.taskId)
      : ctx.store.paths.workspaceDir(handle.taskId));

  ctx.warmPool.park(
    {
      taskId: handle.taskId,
      stageSlot,
      sessionRef: handle.sessionRef,
      sessionKey,
      backend: handle.backend,
      backendId: handle.runMeta.backend_id,
      agent: handle.runMeta.agent,
      model: handle.runMeta.model,
      cwd,
      rosterRoleId: handle.runMeta.roster_role,
      contractVersion: handle.contractVersion,
      stepIndex: effectiveStepIndex,
      stepLabel: stepMeta?.stepLabel,
      customInstructions: stepMeta?.customInstructions,
      isolationMode: handle.runMeta.isolation_mode,
      lastRunId: handle.runId,
      reuseCount,
      lastContextPercent,
      lastUsedAtMs: Date.now(),
    },
    ctx.getWarmCacheTtlMs(),
  );
  return { parked: true, readOnlyMutated: false };
}

export function buildSteerReadOnlyMutationDecision(card: TaskCard, runId: string): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: card.id,
    run_id: runId,
    contract_version: card.contract_version,
    reason: "read_only_workspace_mutation",
    category: "read_only_guardrail_escalation",
    question: `异常研判在只读阶段修改了任务工作区文件（已拦截），请核查工作区改动后决定退回实施或取消任务。`,
    options: [
      {
        id: "opt-retry-impl",
        label: "退回实施阶段",
        action: "resume",
        target_stage: "implement",
        recommended: true,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        recommended: false,
      },
    ],
    created_at: new Date().toISOString(),
  });
}

export async function interruptActiveRunForSteer(
  ctx: WarmSessionMapsContext & {
    taskId: string;
    beforeState: DerivedTaskState;
    handle: SoftSteerHandleLike | undefined;
    inFlightRunId?: string | undefined;
    hasActiveAcceptEnv: boolean;
    addAbortingBeforeDispatch: (taskId: string) => void;
    removeAbortingBeforeDispatch: (taskId: string) => void;
    clearRateTracker: (taskId: string) => void;
    clearActiveRunIfMatching: (taskId: string, runId: string) => void;
    checkReadOnlyWorkspaceMutated: (
      card: TaskCard,
      runId: string,
      keepBaseline?: boolean,
    ) => Promise<boolean>;
    abortActiveRun: (
      taskId: string,
      opts?: { preserveReadOnlySignature?: boolean },
    ) => Promise<void>;
    expireActiveLease: (taskId: string) => void;
    transitionTaskToWaiting: (
      taskId: string,
      decision: PendingDecision,
      expected?: { runId: string; contractVersion: number },
    ) => boolean;
    isStopped?: () => boolean;
    skipSoftInterrupt?: boolean;
  },
): Promise<{ nextState?: DerivedTaskState; interrupted: boolean }> {
  const { taskId, beforeState, handle, inFlightRunId } = ctx;
  const effectiveRunId = handle?.runId ?? inFlightRunId;
  const effectiveStage = handle?.stage ?? beforeState.stage;
  ctx.addAbortingBeforeDispatch(taskId);
  try {
    const softRes = ctx.skipSoftInterrupt
      ? { parked: false, readOnlyMutated: false }
      : await trySoftInterruptAndParkActiveRun({
          store: ctx.store,
          warmPool: ctx.warmPool,
          agentCapabilitiesMap: ctx.agentCapabilitiesMap,
          runRuntime: ctx.runRuntime,
          getGitWorktreeDir: ctx.getGitWorktreeDir,
          getWarmCacheTtlMs: ctx.getWarmCacheTtlMs,
          handle,
          hasActiveAcceptEnv: ctx.hasActiveAcceptEnv,
          hasInFlightOperation: inFlightRunId !== undefined,
          clearRateTracker: ctx.clearRateTracker,
          clearActiveRunIfMatching: ctx.clearActiveRunIfMatching,
          checkReadOnlyWorkspaceMutated: ctx.checkReadOnlyWorkspaceMutated,
        });

    let readOnlyMutated = softRes.readOnlyMutated;
    const checkSteerReadOnly = effectiveStage !== "accept" || inFlightRunId !== undefined;
    if (!softRes.parked && !readOnlyMutated) {
      await ctx.abortActiveRun(taskId, {
        preserveReadOnlySignature: effectiveRunId !== undefined && checkSteerReadOnly,
      });
      if (effectiveRunId !== undefined && checkSteerReadOnly) {
        const card = ctx.store.readTaskCard(taskId);
        readOnlyMutated = await ctx
          .checkReadOnlyWorkspaceMutated(card, effectiveRunId)
          .catch(() => true);
      }
    }

    if (readOnlyMutated && effectiveRunId !== undefined) {
      ctx.warmPool.evictTask(taskId);
    }

    const latestCard = readYamlOptional(ctx.store.paths.cardYaml(taskId), TaskCardSchema);
    if (!latestCard) {
      return { interrupted: false };
    }
    const currentDerived = deriveTaskStatus(latestCard, ctx.store.readStateEvents(taskId));
    const stillCurrentRunning =
      !ctx.isStopped?.() &&
      latestCard.contract_version === beforeState.contractVersion &&
      currentDerived.status === "running" &&
      (effectiveRunId === undefined || currentDerived.activeRunId === effectiveRunId);

    if (!stillCurrentRunning) {
      return { nextState: currentDerived, interrupted: false };
    }

    ctx.expireActiveLease(taskId);

    if (readOnlyMutated && effectiveRunId !== undefined) {
      const pending = buildSteerReadOnlyMutationDecision(latestCard, effectiveRunId);
      ctx.transitionTaskToWaiting(taskId, pending, {
        runId: effectiveRunId,
        contractVersion: latestCard.contract_version,
      });
      return {
        nextState: deriveTaskStatus(latestCard, ctx.store.readStateEvents(taskId)),
        interrupted: false,
      };
    }

    const targetStage = currentDerived.stage ?? beforeState.stage ?? "implement";
    const targetStepIndex =
      currentDerived.stepIndex !== null ? currentDerived.stepIndex : beforeState.stepIndex;
    const resumedState = ctx.store.appendStateEvent(taskId, {
      type: "resumed",
      at: new Date().toISOString(),
      stage: targetStage,
      ...(targetStepIndex !== null ? { step_index: targetStepIndex } : {}),
    });
    return { nextState: resumedState, interrupted: true };
  } finally {
    ctx.removeAbortingBeforeDispatch(taskId);
  }
}

/**
 * Parks an eligible completed `persistent` session into `WarmSessionPool` for 900s when a run
 * transitions into `waiting` via `wb_ask_decision`, or cleanly cancels ineligible sessions.
 */
export async function parkWaitingRunSessionIfEligible(
  ctx: WarmSessionMapsContext & {
    taskId: string;
    card: TaskCard;
    runMeta: RunMeta;
    exitEvent: Extract<RunEvent, { kind: "exit" }> | null;
    backend: ExecutionBackend | undefined;
  },
): Promise<boolean> {
  const { taskId, card, runMeta, exitEvent, backend } = ctx;
  const sessionKey = ctx.runRuntime.getSessionKey(runMeta.run_id);
  const reuseCount = ctx.runRuntime.getReuseCount(runMeta.run_id) ?? 0;
  const warmStepMeta = ctx.runRuntime.getWarmStepMeta(runMeta.run_id);
  const lastContextPercent = ctx.runRuntime.getContextPercent(runMeta.run_id) ?? null;
  ctx.runRuntime.clearWarmTracking(runMeta.run_id);

  const effectiveStepIndex = warmStepMeta?.stepIndex ?? runMeta.step_index ?? null;
  const continuity = resolveStageContinuityForRun(card, runMeta, effectiveStepIndex);
  const caps =
    ctx.agentCapabilitiesMap.get(runMeta.agent) ??
    (backend ? await backend.capabilities(runMeta.agent).catch(() => undefined) : undefined);

  if (
    continuity === "persistent" &&
    exitEvent?.reason === "completed" &&
    sessionKey !== undefined &&
    backend &&
    caps?.warmSessionReuse === true &&
    reuseCount < WARM_MAX_CONSECUTIVE_REUSES &&
    (lastContextPercent === null || lastContextPercent < WARM_CONTEXT_PERCENT_LIMIT)
  ) {
    const stageSlot = buildStageSessionSlotKey(
      runMeta.stage,
      runMeta.stage === "plan" || runMeta.stage === "advise" ? null : effectiveStepIndex,
    );
    const cwd =
      runMeta.cwd ??
      (card.workspace_mode === "git_worktree"
        ? ctx.getGitWorktreeDir(taskId)
        : ctx.store.paths.workspaceDir(taskId));
    ctx.warmPool.park(
      {
        taskId,
        stageSlot,
        sessionRef: runMeta.session_ref,
        sessionKey,
        backend,
        backendId: runMeta.backend_id,
        agent: runMeta.agent,
        model: runMeta.model,
        cwd,
        rosterRoleId: runMeta.roster_role,
        contractVersion: runMeta.contract_version,
        stepIndex: effectiveStepIndex,
        stepLabel: warmStepMeta?.stepLabel,
        customInstructions: warmStepMeta?.customInstructions,
        isolationMode: runMeta.isolation_mode,
        lastRunId: runMeta.run_id,
        reuseCount,
        lastContextPercent,
        lastUsedAtMs: Date.now(),
      },
      Math.max(ctx.getWarmCacheTtlMs(), WAITING_WARM_CACHE_TTL_MS),
    );
    return true;
  }

  if (backend) {
    await backend.cancel(runMeta.session_ref).catch(() => {});
  }
  return false;
}

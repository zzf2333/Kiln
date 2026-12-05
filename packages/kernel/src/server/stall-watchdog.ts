import type { RunEvent, SessionRef } from "@kiln/protocol";
import type { ExecutionBackend, SessionProbeResult } from "../backend/types.js";

export const DEFAULT_STALL_TIMEOUT_SEC = 600;
export const DEFAULT_TOOL_STALL_TIMEOUT_SEC = 180;
export const TOOL_SOFT_WARN_RATIO = 2 / 3;
export const DEFAULT_STALL_CHECK_INTERVAL_MS = 15_000;
export const HARD_STALL_MULTIPLIER = 2;
export const STALL_PROBE_TIMEOUT_MS = 5_000;

export interface StalledToolInfo {
  name: string;
  target: string | null;
}

export interface RunActivityState {
  inFlightToolName: string | null;
  inFlightToolTarget: string | null;
  inFlightToolStartedAtMs: number | null;
}

export function createRunActivityState(): RunActivityState {
  return {
    inFlightToolName: null,
    inFlightToolTarget: null,
    inFlightToolStartedAtMs: null,
  };
}

/**
 * Tracks whether a run is currently blocked inside an external tool invocation vs thinking/idle.
 */
export function updateRunActivityFromEvent(
  state: RunActivityState,
  ev: RunEvent,
  nowMs: number,
): void {
  if (ev.kind === "tool") {
    if (ev.phase === "end") {
      state.inFlightToolName = null;
      state.inFlightToolTarget = null;
      state.inFlightToolStartedAtMs = null;
    } else {
      state.inFlightToolName = ev.name || "tool";
      state.inFlightToolTarget = ev.target ?? null;
      state.inFlightToolStartedAtMs = nowMs;
    }
    return;
  }
  if (ev.kind === "message" || ev.kind === "thinking" || ev.kind === "exit") {
    state.inFlightToolName = null;
    state.inFlightToolTarget = null;
    state.inFlightToolStartedAtMs = null;
  }
}

export function getInFlightTool(state: RunActivityState): StalledToolInfo | null {
  if (!state.inFlightToolName) {
    return null;
  }
  return {
    name: state.inFlightToolName,
    target: state.inFlightToolTarget,
  };
}

export function resolveEffectiveStallThresholds(
  stallTimeoutMs: number,
  toolStallTimeoutMs: number | undefined,
  hasInFlightTool: boolean,
): { softMs: number; hardMs: number } {
  if (stallTimeoutMs <= 0) {
    return { softMs: 0, hardMs: 0 };
  }
  if (hasInFlightTool && toolStallTimeoutMs !== undefined && toolStallTimeoutMs > 0) {
    const hardMs = Math.min(stallTimeoutMs * HARD_STALL_MULTIPLIER, toolStallTimeoutMs);
    const softMs = Math.min(
      stallTimeoutMs,
      Math.max(1_000, Math.floor(hardMs * TOOL_SOFT_WARN_RATIO)),
    );
    return { softMs, hardMs };
  }
  return {
    softMs: stallTimeoutMs,
    hardMs: stallTimeoutMs * HARD_STALL_MULTIPLIER,
  };
}

export interface EvaluateRunStallInput {
  silentMs: number;
  stallTimeoutMs: number;
  alreadyWarned: boolean;
  probeResult: SessionProbeResult | null;
  toolStallTimeoutMs?: number;
  inFlightTool?: StalledToolInfo | null;
}

export type EvaluateRunStallResult =
  | { action: "none"; silentSec: number }
  | { action: "soft_warn"; silentSec: number; stalledTool?: StalledToolInfo }
  | { action: "abort_dead"; silentSec: number; stalledTool?: StalledToolInfo }
  | { action: "abort_hard_timeout"; silentSec: number; stalledTool?: StalledToolInfo };

/**
 * Pure Witness decision policy for evaluating whether a silent running turn needs
 * a soft alert, an immediate dead-process abort, a hard timeout abort, or no action.
 * Applies tighter thresholds when an external tool invocation is in flight.
 */
export function evaluateRunStallState(input: EvaluateRunStallInput): EvaluateRunStallResult {
  const silentSec = Math.max(0, Math.floor(input.silentMs / 1_000));
  const stalledTool = input.inFlightTool ?? null;
  const { softMs, hardMs } = resolveEffectiveStallThresholds(
    input.stallTimeoutMs,
    input.toolStallTimeoutMs,
    stalledTool !== null,
  );
  if (softMs <= 0 || input.silentMs < softMs) {
    return { action: "none", silentSec };
  }

  const toolSuffix = stalledTool ? { stalledTool } : {};

  if (
    input.probeResult !== null &&
    (!input.probeResult.alive || input.probeResult.status === "closed")
  ) {
    return { action: "abort_dead", silentSec, ...toolSuffix };
  }

  if (input.silentMs >= hardMs) {
    return { action: "abort_hard_timeout", silentSec, ...toolSuffix };
  }

  if (!input.alreadyWarned) {
    return { action: "soft_warn", silentSec, ...toolSuffix };
  }

  return { action: "none", silentSec };
}

export function decideStallRecoveryAction(input: {
  stalledCountOnStage: number;
  stageRetries: number;
  maxStageRetries: number;
  canAdvise: boolean;
  stalledTool: StalledToolInfo | null;
}): "retry_stage" | "invoke_advisor" | "escalate_failure" {
  // Repeating a stalled external command blindly wastes another full timeout cycle; route directly to advisor.
  if (input.stalledTool !== null && input.canAdvise) {
    return "invoke_advisor";
  }
  if (input.stalledCountOnStage === 1 && input.stageRetries < input.maxStageRetries) {
    return "retry_stage";
  }
  if (input.canAdvise) {
    return "invoke_advisor";
  }
  return "escalate_failure";
}

export function formatStallTargetPreview(target: string | null, maxLen = 240): string {
  if (!target) {
    return "";
  }
  const compact = target.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) {
    return compact;
  }
  return `${compact.slice(0, Math.max(1, maxLen - 3))}...`;
}

export function formatStallWarningDetail(
  silentSec: number,
  probeStatus: string | undefined,
  stalledTool?: StalledToolInfo,
): string {
  const toolNote = stalledTool
    ? ` while tool "${stalledTool.name}"${stalledTool.target ? ` (${formatStallTargetPreview(stalledTool.target, 160)})` : ""} produced no output`
    : "";
  return `No run events for ${silentSec}s${toolNote} while session status is ${probeStatus ?? "unknown"}`;
}

export function formatStallAbortDetail(
  action: "abort_dead" | "abort_hard_timeout",
  silentSec: number,
  stalledTool?: StalledToolInfo,
): string {
  const base =
    action === "abort_dead"
      ? `Session probe reported dead/closed after ${silentSec}s silence`
      : `Hard stall timeout reached after ${silentSec}s silence`;
  if (!stalledTool) {
    return base;
  }
  const preview = formatStallTargetPreview(stalledTool.target);
  return `${base} (hung tool: ${stalledTool.name}${preview ? `: ${preview}` : ""})`;
}

export function formatStallAdvisorQuestion(params: {
  title: string;
  stage: string;
  stalledCountOnStage: number;
  abortReason: string;
  stalledTool?: StalledToolInfo;
}): string {
  const toolHint = params.stalledTool
    ? `；卡死工具指纹为 \`${params.stalledTool.name}${params.stalledTool.target ? `: ${formatStallTargetPreview(params.stalledTool.target)}` : ""}\`，禁止直接重试同一阻塞命令，请拆解或改用非阻塞命令/局部探针`
    : "";
  return `任务 "${params.title}" 在阶段 ${params.stage} 第 ${params.stalledCountOnStage} 次发生心跳停滞（${params.abortReason}${toolHint}），请在不改动契约目标与 scope 的前提下评估卡点并给出收敛执行方案。`;
}

/**
 * Bounded-timeout wrapper around `backend.probe(sessionRef)` so stalled/hung backends
 * never block the watchdog sweep loop.
 */
export async function probeSessionWithTimeout(
  backend: ExecutionBackend,
  sessionRef: SessionRef,
  timeoutMs = STALL_PROBE_TIMEOUT_MS,
): Promise<SessionProbeResult | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      backend.probe(sessionRef),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(10, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

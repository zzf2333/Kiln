import type { ProviderEntry } from "@kiln/protocol";
import type { TurnEventQueue } from "./stdio-rpc.js";

export const DEFAULT_INTERRUPT_TURN_TIMEOUT_MS = 3_000;

/**
 * Races `promise` against a bounded timeout, clearing the timer on completion.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (timeoutMs <= 0) {
    return await promise;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Computes a stable serialization key for a `ProviderEntry` to detect config diffs in `CompositeBackend`.
 */
export function stableProviderConfigKey(entry: ProviderEntry): string {
  const sortedEnv = Object.entries(entry.env).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({
    id: entry.id,
    label: entry.label,
    adapter: entry.adapter,
    enabled: entry.enabled,
    command: entry.command ?? null,
    args: entry.args,
    env: sortedEnv,
    custom_models: entry.custom_models,
    usage_rule: entry.usage_rule ?? null,
    quota: entry.quota ?? null,
    isolation_mode: entry.isolation_mode ?? null,
  });
}

/**
 * Waits for `queue.waitForFinish()` within `timeoutMs`, returning `true` when the turn finished
 * cleanly before the deadline or `false` on timeout.
 */
export async function waitForQueueFinishWithin(
  queue: TurnEventQueue,
  timeoutMs: number,
): Promise<boolean> {
  if (queue.isFinished()) {
    return true;
  }
  const bounded = Math.max(10, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      queue.waitForFinish().then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          timer = null;
          resolve(queue.isFinished());
        }, bounded);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

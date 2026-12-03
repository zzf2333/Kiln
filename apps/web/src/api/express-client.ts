import type { AutonomyMode, ExpressTaskRequest } from "@kiln/protocol/web";

export interface ExpressClarificationError {
  ok?: false;
  error: "express_requires_clarification";
  reason: string;
  space?: string;
  prompt?: string;
  message: string;
}

export interface ExpressTaskResponse {
  ok: true;
  card: {
    id: string;
    title: string;
    space: string;
    autonomy?: AutonomyMode;
  };
  state: {
    status: string;
    stage: string | null;
  };
}

let pendingIntakePrompt: string | null = null;
let pendingIntakeReason: string | null = null;

export function queueIntakeClarificationPrompt(prompt: string, reason?: string): void {
  pendingIntakePrompt = prompt;
  pendingIntakeReason = reason ?? null;
}

export function consumeIntakeClarificationPrompt(): {
  prompt: string;
  reason: string | null;
} | null {
  if (!pendingIntakePrompt) return null;
  const result = { prompt: pendingIntakePrompt, reason: pendingIntakeReason };
  pendingIntakePrompt = null;
  pendingIntakeReason = null;
  return result;
}

export type ExpressSubmitResult =
  | { kind: "created"; response: ExpressTaskResponse }
  | { kind: "clarify"; error: ExpressClarificationError }
  | { kind: "error"; message: string };

export async function submitExpressTask(
  payload: Partial<ExpressTaskRequest> & { prompt: string },
): Promise<ExpressSubmitResult> {
  try {
    const res = await fetch("/api/tasks/express", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => null)) as
      | ExpressTaskResponse
      | ExpressClarificationError
      | { message?: string; error?: string }
      | null;

    if (res.ok && body && "ok" in body && body.ok === true) {
      return { kind: "created", response: body };
    }
    if (
      res.status === 409 &&
      body &&
      "error" in body &&
      body.error === "express_requires_clarification"
    ) {
      return {
        kind: "clarify",
        error: body as ExpressClarificationError,
      };
    }
    const msg =
      body && "message" in body && typeof body.message === "string"
        ? body.message
        : `HTTP ${res.status}`;
    return { kind: "error", message: msg };
  } catch (err) {
    return {
      kind: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

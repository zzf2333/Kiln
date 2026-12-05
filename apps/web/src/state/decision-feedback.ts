import type { PendingDecision, SseEvent } from "@kiln/protocol/web";

export interface RecentDecisionSubmit {
  taskId: string;
  decisionId: string;
  at: number;
}

const REBLOCK_WINDOW_MS = 10_000;

export function formatDecisionPostToast(opts: {
  applyLedgerRule: boolean;
  submittedDecisionId: string;
  currentPending?: PendingDecision | null;
}): string {
  if (opts.currentPending && opts.currentPending.id !== opts.submittedDecisionId) {
    return `操作仍被阻塞：${opts.currentPending.question}`;
  }
  return opts.applyLedgerRule ? "已提交决定并写入长期决策账本" : "已记录决定";
}

export function shouldSurfaceReblockedSseToast(
  recent: RecentDecisionSubmit | null,
  event: Extract<SseEvent, { type: "decision.requested" }>,
  nowMs: number,
): boolean {
  if (!recent) return false;
  if (recent.taskId !== event.taskId) return false;
  if (nowMs - recent.at > REBLOCK_WINDOW_MS) return false;
  return Boolean(event.question && event.question.trim().length > 0);
}

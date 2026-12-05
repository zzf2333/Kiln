import { describe, expect, it } from "vitest";
import {
  formatDecisionPostToast,
  shouldSurfaceReblockedSseToast,
} from "../state/decision-feedback";

describe("decision re-block Toast feedback", () => {
  it("surfaces new pending decision question immediately when decision re-blocks", () => {
    expect(
      formatDecisionPostToast({
        applyLedgerRule: false,
        submittedDecisionId: "dec-1",
        currentPending: null,
      }),
    ).toBe("已记录决定");

    expect(
      formatDecisionPostToast({
        applyLedgerRule: true,
        submittedDecisionId: "dec-1",
        currentPending: {
          id: "dec-1",
          task_id: "t-1",
          contract_version: 1,
          reason: "x",
          category: "y",
          question: "old",
          options: [{ id: "o1", label: "L", action: "resume", recommended: true }],
          created_at: "2026-12-05T00:00:00Z",
        },
      }),
    ).toBe("已提交决定并写入长期决策账本");

    expect(
      formatDecisionPostToast({
        applyLedgerRule: false,
        submittedDecisionId: "dec-1",
        currentPending: {
          id: "dec-2",
          task_id: "t-1",
          contract_version: 1,
          reason: "main_repo_not_ready_for_merge",
          category: "deliver_merge_blocked",
          question: "同文件 src/a.ts 重叠",
          options: [{ id: "o1", label: "L", action: "resume", recommended: true }],
          created_at: "2026-12-05T00:00:01Z",
        },
      }),
    ).toBe("操作仍被阻塞：同文件 src/a.ts 重叠");
  });

  it("triggers SSE re-block toast only within window for the recently submitted task", () => {
    const recent = { taskId: "t-1", decisionId: "dec-1", at: 1000 };
    expect(
      shouldSurfaceReblockedSseToast(
        recent,
        {
          seq: 1,
          type: "decision.requested",
          taskId: "t-1",
          priority: "P2",
          question: "同文件冲突",
        },
        2000,
      ),
    ).toBe(true);
    expect(
      shouldSurfaceReblockedSseToast(
        recent,
        {
          seq: 2,
          type: "decision.requested",
          taskId: "t-2",
          priority: "P2",
          question: "同文件冲突",
        },
        2000,
      ),
    ).toBe(false);
    expect(
      shouldSurfaceReblockedSseToast(
        recent,
        {
          seq: 3,
          type: "decision.requested",
          taskId: "t-1",
          priority: "P2",
          question: "同文件冲突",
        },
        20_000,
      ),
    ).toBe(false);
  });
});

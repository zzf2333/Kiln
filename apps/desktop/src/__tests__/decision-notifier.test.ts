import { describe, expect, it, vi } from "vitest";
import {
  DesktopDecisionNotifier,
  buildTaskDetailUrl,
  parsePendingDecisionsFromBootstrapJson,
  type DesktopNotificationLike,
  type PendingDecisionSummary,
} from "../decision-notifier.js";
import { isAllowedNavigationUrl, validateKilndUrl } from "../model.js";

class FakeNotification implements DesktopNotificationLike {
  readonly title: string;
  readonly body: string;
  readonly silent: boolean;
  shown = false;
  private readonly listeners = new Map<"click" | "close", Array<() => void>>();

  constructor(opts: { title: string; body: string; silent: boolean }) {
    this.title = opts.title;
    this.body = opts.body;
    this.silent = opts.silent;
  }

  show(): void {
    this.shown = true;
  }

  on(event: "click" | "close", listener: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  emit(event: "click" | "close"): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn();
    }
  }
}

describe("DesktopDecisionNotifier", () => {
  it("parses pending decisions with task titles from bootstrap JSON and builds valid loopback deep links", () => {
    const raw = JSON.stringify({
      runningCount: 1,
      tasks: [{ id: "t-slice-1", title: "图表子切片" }],
      pendingDecisions: [
        {
          id: "dec-1",
          task_id: "t-slice-1",
          reason: "review_escalation",
          question: "审查未通过，请确认是否继续。",
        },
      ],
    });
    const parsed = parsePendingDecisionsFromBootstrapJson(raw);
    expect(parsed).toEqual([
      {
        id: "dec-1",
        taskId: "t-slice-1",
        taskTitle: "图表子切片",
        question: "审查未通过，请确认是否继续。",
        reason: "review_escalation",
      },
    ]);

    const origin = validateKilndUrl("http://127.0.0.1:4310");
    const url = buildTaskDetailUrl(origin, "t-slice-1");
    expect(url).toBe("http://127.0.0.1:4310/#task=t-slice-1");
    expect(isAllowedNavigationUrl(url, origin)).toBe(true);
  });

  it("seeds initial pending decisions silently, notifies on new arrivals when unfocused, retains strong refs until click/close, and deduplicates across reconnects", () => {
    let focused = false;
    const opened: string[] = [];
    const onAttention = vi.fn();
    const created: FakeNotification[] = [];

    const notifier = new DesktopDecisionNotifier({
      isSupported: () => true,
      isWindowFocused: () => focused,
      onOpenTask: (id) => opened.push(id),
      onAttention,
      createNotification: (opts) => {
        const n = new FakeNotification(opts);
        created.push(n);
        return n;
      },
    });

    const initial: PendingDecisionSummary = {
      id: "dec-old",
      taskId: "t-old",
      taskTitle: "旧任务",
      question: "已有待决项",
      reason: null,
    };

    // Initial seed does not spam existing decisions
    expect(notifier.reconcile([initial])).toBe(0);
    expect(created).toHaveLength(0);

    // Brand-new decision while window is unfocused fires native notification
    const fresh: PendingDecisionSummary = {
      id: "dec-new-1",
      taskId: "t-103",
      taskTitle: "量化重构",
      question: "请确认是否合并交付",
      reason: "deliver_approval",
    };
    expect(notifier.reconcile([initial, fresh])).toBe(1);
    expect(onAttention).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
    expect(created[0]!.shown).toBe(true);
    expect(created[0]!.silent).toBe(false);
    expect(created[0]!.title).toBe("Kiln 需要你拍板");
    expect(created[0]!.body).toContain("量化重构");
    expect(notifier.activeCount).toBe(1);

    // Reconnect / empty poll then same decision returning never re-fires
    expect(notifier.reconcile([])).toBe(0);
    expect(notifier.reconcile([fresh])).toBe(0);
    expect(created).toHaveLength(1);

    // Clicking notification opens target task and releases strong reference
    created[0]!.emit("click");
    expect(opened).toEqual(["t-103"]);
    expect(notifier.activeCount).toBe(0);

    // Second decision on same task with a new decision ID does fire when unfocused,
    // and is suppressed when window IS focused
    focused = true;
    expect(
      notifier.reconcile([
        {
          id: "dec-new-2",
          taskId: "t-103",
          taskTitle: "量化重构",
          question: "聚焦时不弹窗",
          reason: null,
        },
      ]),
    ).toBe(0);
    expect(created).toHaveLength(1);

    focused = false;
    expect(
      notifier.reconcile([
        {
          id: "dec-new-3",
          taskId: "t-103",
          taskTitle: "量化重构",
          question: "失焦时再次弹窗",
          reason: null,
        },
      ]),
    ).toBe(1);
    expect(created).toHaveLength(2);
    expect(notifier.activeCount).toBe(1);
    created[1]!.emit("close");
    expect(notifier.activeCount).toBe(0);
  });

  it("safely no-ops when OS notifications are unsupported", () => {
    const onAttention = vi.fn();
    const notifier = new DesktopDecisionNotifier({
      isSupported: () => false,
      isWindowFocused: () => false,
      onOpenTask: () => {},
      onAttention,
    });
    notifier.reconcile([]);
    expect(
      notifier.reconcile([
        {
          id: "dec-1",
          taskId: "t-1",
          taskTitle: "Task",
          question: "Need decision",
          reason: null,
        },
      ]),
    ).toBe(0);
    expect(onAttention).toHaveBeenCalledTimes(1);
  });
});

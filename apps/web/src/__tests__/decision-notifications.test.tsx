// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import type { PendingDecision } from "@kiln/protocol/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapTask } from "../api/types";
import {
  formatWorkbenchDocumentTitle,
  isKilnDesktopHost,
  useDecisionNotifications,
} from "../lib/decisionNotifications";

function TestHarness(props: {
  pendingDecisions: PendingDecision[];
  tasks: BootstrapTask[];
  bootstrapped: boolean;
  onOpenTask: (id: string) => void;
}) {
  useDecisionNotifications(props);
  return null;
}

function makeDecision(id: string, taskId: string, question: string): PendingDecision {
  return {
    id,
    task_id: taskId,
    contract_version: 1,
    reason: "review_escalation",
    category: "review_escalation",
    question,
    options: [],
    created_at: "2026-12-10T00:00:00.000Z",
  };
}

describe("Web decision notifications & document title badge", () => {
  afterEach(() => {
    cleanup();
    document.title = "Kiln";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("formats document title and detects KilnDesktop host UA", () => {
    expect(formatWorkbenchDocumentTitle(0)).toBe("Kiln");
    expect(formatWorkbenchDocumentTitle(2)).toBe("(2 待决) Kiln");
    expect(isKilnDesktopHost("Mozilla/5.0 KilnDesktop/mac")).toBe(true);
    expect(isKilnDesktopHost("Mozilla/5.0 KilnDesktop")).toBe(true);
    expect(isKilnDesktopHost("Mozilla/5.0 Chrome/130")).toBe(false);
  });

  it("updates document.title and fires Web Notification only when tab is hidden outside KilnDesktop", () => {
    const opened: string[] = [];
    const created: Array<{
      title: string;
      options?: NotificationOptions;
      onclick?: (() => void) | null;
      close: () => void;
    }> = [];

    class MockNotification {
      static permission: NotificationPermission = "granted";
      title: string;
      options?: NotificationOptions;
      onclick: (() => void) | null = null;
      close = vi.fn();
      constructor(title: string, options?: NotificationOptions) {
        this.title = title;
        this.options = options;
        created.push(this);
      }
    }
    vi.stubGlobal("Notification", MockNotification);
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Chrome/130",
    });

    const tasks = [{ id: "t-1", title: "测试任务" } as BootstrapTask];
    const d1 = makeDecision("dec-1", "t-1", "旧待决");
    const d2 = makeDecision("dec-2", "t-1", "新待决请确认");

    // First bootstrapped render seeds d1 without firing Notification
    const { rerender } = render(
      <TestHarness
        pendingDecisions={[d1]}
        tasks={tasks}
        bootstrapped={true}
        onOpenTask={(id) => opened.push(id)}
      />,
    );
    expect(document.title).toBe("(1 待决) Kiln");
    expect(created).toHaveLength(0);

    // New decision arrives while tab hidden -> fires Notification
    rerender(
      <TestHarness
        pendingDecisions={[d1, d2]}
        tasks={tasks}
        bootstrapped={true}
        onOpenTask={(id) => opened.push(id)}
      />,
    );
    expect(document.title).toBe("(2 待决) Kiln");
    expect(created).toHaveLength(1);
    expect(created[0]!.title).toBe("Kiln 需要你拍板");
    expect(created[0]!.options?.body).toContain("测试任务");

    // Clicking notification opens task
    created[0]!.onclick?.();
    expect(opened).toEqual(["t-1"]);

    // Inside KilnDesktop Electron host -> suppresses duplicate Web Notification
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 KilnDesktop/mac",
    });
    const d3 = makeDecision("dec-3", "t-1", "桌面壳内不重复弹窗");
    rerender(
      <TestHarness
        pendingDecisions={[d1, d2, d3]}
        tasks={tasks}
        bootstrapped={true}
        onOpenTask={(id) => opened.push(id)}
      />,
    );
    expect(document.title).toBe("(3 待决) Kiln");
    expect(created).toHaveLength(1);

    // Clearing pending decisions resets title
    rerender(
      <TestHarness
        pendingDecisions={[]}
        tasks={tasks}
        bootstrapped={true}
        onOpenTask={(id) => opened.push(id)}
      />,
    );
    expect(document.title).toBe("Kiln");
  });
});

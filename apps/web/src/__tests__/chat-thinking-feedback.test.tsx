// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTimeline } from "../components/ChatTimeline";
import type { IntakeProgressItem } from "../state/store";

describe("ChatTimeline Kiln Hearth thinking animation & progressive interaction", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders compact Kiln Hearth SVG card with live timer on 0 steps, escalates copy after 8s, and expands with active step highlight when logs stream in", () => {
    const baseProps = {
      messages: [{ who: "me" as const, text: "帮我检查本机 Obsidian 插件" }],
      busy: true,
      busyLabel: "正在思考并整理产品方案…",
      roleLabel: "立项助手",
      defaultAgentName: "intake",
    };

    const { rerender } = render(<ChatTimeline {...baseProps} progressLogs={[]} />);

    // 1. 0 steps: compact pill container + Kiln Hearth SVG + initial copy + 00s timer
    const liveCard = document.querySelector(".worklog.is-live");
    expect(liveCard).toBeTruthy();
    expect(liveCard?.classList.contains("is-hearth-compact")).toBe(true);
    expect(liveCard?.querySelector("svg.kiln-hearth-svg")).toBeTruthy();
    expect(liveCard?.querySelector(".worklog-live-head")?.textContent).toContain(
      "正在思考并整理产品方案…",
    );
    expect(liveCard?.querySelector('[data-thinking-timer="true"]')?.textContent).toBe("00s");

    // 2. Advance 9s without tool logs -> progressive copy & 09s timer
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(liveCard?.querySelector('[data-thinking-timer="true"]')?.textContent).toBe("09s");
    expect(liveCard?.querySelector(".worklog-live-head")?.textContent).toContain(
      "正在深度推演边界与执行契约…",
    );

    // 3. Tool logs stream in -> expands to .is-hearth-expanded, step 0 settled, step 1 active
    const logs: IntakeProgressItem[] = [
      { kind: "thinking", text: "正在梳理需求并整理方案…", at: "2026-12-01T10:00:01Z" },
      {
        kind: "tool",
        toolName: "list_dir",
        text: "正在读取/调用 list_dir · .obsidian/plugins",
        at: "2026-12-01T10:00:05Z",
      },
    ];
    rerender(<ChatTimeline {...baseProps} progressLogs={logs} />);

    expect(liveCard?.classList.contains("is-hearth-expanded")).toBe(true);
    expect(liveCard?.querySelector(".worklog-live-head")?.textContent).toContain("2 步");
    expect(liveCard?.querySelector(".worklog-live-head")?.textContent).toContain(
      "正在查阅环境与项目细节…",
    );

    const rail = screen.getByRole("list", { name: "立项探索进度" });
    const items = rail.querySelectorAll(".worklog-item");
    expect(items).toHaveLength(2);
    expect(items[0]?.classList.contains("is-settled")).toBe(true);
    expect(items[0]?.classList.contains("is-active")).toBe(false);
    expect(items[1]?.classList.contains("is-active")).toBe(true);

    // 4. draft_updated arrives -> header updates & last item becomes .is-ok
    const syncedLogs: IntakeProgressItem[] = [
      ...logs,
      {
        kind: "draft_updated",
        toolName: "wb_plan",
        text: "已同步《产品方案》与立项草稿",
        at: "2026-12-01T10:00:08Z",
      },
    ];
    rerender(<ChatTimeline {...baseProps} progressLogs={syncedLogs} />);
    expect(liveCard?.querySelector(".worklog-live-head")?.textContent).toContain(
      "已同步右侧《产品方案》，正在整理回复…",
    );
    const updatedItems = rail.querySelectorAll(".worklog-item");
    expect(updatedItems[2]?.classList.contains("is-ok")).toBe(true);
  });
});

// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatTimeline } from "../components/ChatTimeline";
import type { IntakeProgressItem } from "../state/store";

describe("ChatTimeline Kiln Hearth V2 thinking animation & step flame handoff", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("renders enlarged Kiln Hearth SVG, hands off text heat-shimmer + mini-flame to the latest active step, progresses copy on long thinking, and separates step/timer metrics", () => {
    const baseProps = {
      messages: [{ who: "me" as const, text: "帮我检查本机 Obsidian 插件" }],
      busy: true,
      busyLabel: "正在思考并整理产品方案…",
      roleLabel: "立项助手",
      defaultAgentName: "intake",
    };

    const { rerender } = render(<ChatTimeline {...baseProps} progressLogs={[]} />);

    // 1. 0 steps: compact capsule + enlarged tight-viewBox Kiln Hearth SVG + header heat-text + 00s timer
    const liveCard = document.querySelector(".worklog.is-live");
    expect(liveCard).toBeTruthy();
    expect(liveCard?.classList.contains("is-hearth-compact")).toBe(true);
    const hearthSvg = liveCard?.querySelector("svg.kiln-hearth-svg");
    expect(hearthSvg?.getAttribute("viewBox")).toBe("2.5 2.5 19 19");
    const headTitle = liveCard?.querySelector(".worklog-live-title");
    expect(headTitle?.classList.contains("is-heat-text")).toBe(true);
    expect(headTitle?.textContent).toBe("正在思考并整理产品方案…");
    expect(liveCard?.querySelector('[data-thinking-timer="true"]')?.textContent).toBe("00s");

    // 2. Even with a `thinking` step present, advancing past 8s & 20s escalates header copy (fixing 31s freeze)
    const thinkingOnlyLogs: IntakeProgressItem[] = [
      { kind: "thinking", text: "正在梳理需求并整理方案…", at: "2026-12-01T10:00:01Z" },
    ];
    rerender(<ChatTimeline {...baseProps} progressLogs={thinkingOnlyLogs} />);
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(headTitle?.textContent).toBe("正在深度推演边界与执行契约…");
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(headTitle?.textContent).toBe("正在组织定稿结构与验收条件…");
    expect(liveCard?.querySelector('[data-thinking-timer="true"]')?.textContent).toBe("21s");

    // 3. Multiple steps: header drops heat-text; ONLY latest active step gets mini-flame SVG + .is-heat-text; metrics show split steps & separator
    const multiLogs: IntakeProgressItem[] = [
      ...thinkingOnlyLogs,
      {
        kind: "tool",
        toolName: "list_dir",
        text: "正在读取/调用 list_dir · .obsidian/plugins",
        at: "2026-12-01T10:00:05Z",
      },
    ];
    rerender(<ChatTimeline {...baseProps} progressLogs={multiLogs} />);

    expect(liveCard?.classList.contains("is-hearth-expanded")).toBe(true);
    expect(headTitle?.classList.contains("is-heat-text")).toBe(false);
    expect(liveCard?.querySelector(".worklog-live-head")?.textContent).toContain("2 步");
    expect(liveCard?.querySelector(".worklog-meta-steps .worklog-meta-num")?.textContent).toBe("2");
    expect(liveCard?.querySelector(".worklog-meta-sep")).toBeTruthy();

    const rail = screen.getByRole("list", { name: "立项探索进度" });
    const items = rail.querySelectorAll(".worklog-item");
    expect(items).toHaveLength(2);
    // Settled step 0: plain dot, no flame SVG, no heat-text
    expect(items[0]?.classList.contains("is-settled")).toBe(true);
    expect(items[0]?.querySelector("svg.kiln-step-flame-svg")).toBeNull();
    expect(items[0]?.querySelector(".worklog-detail")?.classList.contains("is-heat-text")).toBe(
      false,
    );
    // Active step 1: burning mini-flame SVG + heat-text on .worklog-detail
    expect(items[1]?.classList.contains("is-active")).toBe(true);
    expect(items[1]?.querySelector("svg.kiln-step-flame-svg")).toBeTruthy();
    expect(items[1]?.querySelector(".worklog-detail")?.classList.contains("is-heat-text")).toBe(
      true,
    );

    // 4. draft_updated arrives: step 2 becomes .is-ok dot, header resumes heat-text
    const syncedLogs: IntakeProgressItem[] = [
      ...multiLogs,
      {
        kind: "draft_updated",
        toolName: "wb_plan",
        text: "已同步《产品方案》与立项草稿",
        at: "2026-12-01T10:00:08Z",
      },
    ];
    rerender(<ChatTimeline {...baseProps} progressLogs={syncedLogs} />);
    expect(headTitle?.textContent).toBe("已同步右侧《产品方案》，正在整理回复…");
    expect(headTitle?.classList.contains("is-heat-text")).toBe(true);
    const updatedItems = rail.querySelectorAll(".worklog-item");
    expect(updatedItems[2]?.classList.contains("is-ok")).toBe(true);
    expect(updatedItems[2]?.querySelector("svg.kiln-step-flame-svg")).toBeNull();
  });
});

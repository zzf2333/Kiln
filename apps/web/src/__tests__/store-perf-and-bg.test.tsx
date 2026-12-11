// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import type { RunEvent } from "@kiln/protocol/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BootstrapTask, TaskDetailResponse } from "../api/types";
import { useBackgroundAnimationPause } from "../lib/backgroundVisibility";
import {
  appendCappedRunEvent,
  applyRunEventBatchToTaskDetails,
  areLiveRatesEqual,
  collectPinnedTaskFamilyIds,
  pruneTaskDetailsLru,
} from "../state/store-perf";

function BgPauseHarness({ graceMs }: { graceMs: number }) {
  useBackgroundAnimationPause(graceMs);
  return null;
}

describe("store-perf helpers and background animation freeze", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.bgPaused;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("coalesces streaming delta messages and thinking heartbeats while preserving anchor events[0] under cap", () => {
    const t0: RunEvent = {
      kind: "session_bound",
      at: "2026-12-10T00:00:00Z",
      providerSessionId: "s1",
    };
    let events: RunEvent[] = [t0];
    events = appendCappedRunEvent(
      events,
      { kind: "message", at: "2026-12-10T00:00:01Z", text: "Hello ", delta: true },
      5,
    );
    events = appendCappedRunEvent(
      events,
      { kind: "message", at: "2026-12-10T00:00:02Z", text: "world", delta: true },
      5,
    );
    expect(events).toHaveLength(2);
    expect(events[1]!.kind === "message" ? events[1]!.text : "").toBe("Hello world");

    events = appendCappedRunEvent(
      events,
      { kind: "thinking", at: "2026-12-10T00:00:03Z", chars: 10 },
      5,
    );
    events = appendCappedRunEvent(
      events,
      { kind: "thinking", at: "2026-12-10T00:00:04Z", chars: 15 },
      5,
    );
    expect(events).toHaveLength(3);
    expect(events[2]!.kind === "thinking" ? events[2]!.chars : 0).toBe(25);

    for (let i = 0; i < 10; i++) {
      events = appendCappedRunEvent(
        events,
        {
          kind: "tool",
          at: `2026-12-10T00:01:${String(i).padStart(2, "0")}Z`,
          name: `t${i}`,
          phase: "start",
        },
        5,
      );
    }
    expect(events).toHaveLength(5);
    expect(events[0]).toEqual(t0);
    expect(events[4]!.kind === "tool" ? events[4]!.name : "").toBe("t9");
  });

  it("pins active parent/child family in LRU pruning and evicts oldest unpinned entries", () => {
    const tasks = [
      { id: "p-1", parent_id: null } as BootstrapTask,
      ...Array.from({ length: 8 }, (_, i) => ({ id: `c-${i}`, parent_id: "p-1" }) as BootstrapTask),
      { id: "other-1", parent_id: null } as BootstrapTask,
      { id: "other-2", parent_id: null } as BootstrapTask,
      { id: "other-3", parent_id: null } as BootstrapTask,
    ];
    const pinned = collectPinnedTaskFamilyIds(tasks, "p-1");
    expect(pinned.has("p-1")).toBe(true);
    expect(pinned.has("c-0")).toBe(true);
    expect(pinned.has("c-7")).toBe(true);
    expect(pinned.has("other-1")).toBe(false);

    const details: Record<string, TaskDetailResponse> = {};
    const order: string[] = [];
    for (const t of tasks) {
      details[t.id] = { runs: [] } as unknown as TaskDetailResponse;
      order.push(t.id);
    }

    const { nextDetails } = pruneTaskDetailsLru(details, order, pinned, 2);
    // All 9 family members stay pinned; oldest unpinned other-1 evicted while other-2/other-3 remain
    expect(nextDetails["p-1"]).toBeDefined();
    expect(nextDetails["c-0"]).toBeDefined();
    expect(nextDetails["c-7"]).toBeDefined();
    expect(nextDetails["other-1"]).toBeUndefined();
    expect(nextDetails["other-2"]).toBeDefined();
    expect(nextDetails["other-3"]).toBeDefined();
  });

  it("shallow-compares live rates and applies batched run events without mutating unrelated tasks", () => {
    const snap = { ratesByTask: { "t-1": 42 }, liveTotals: { costUsd: 1.5, tokPerSec: 42 } };
    expect(areLiveRatesEqual(snap, { "t-1": 42 }, { costUsd: 1.5, tokPerSec: 42 })).toBe(true);
    expect(areLiveRatesEqual(snap, { "t-1": 43 }, { costUsd: 1.5, tokPerSec: 43 })).toBe(false);

    const baseDetails = {
      "t-1": {
        runs: [{ dirName: "001-implement", meta: { run_id: "r-1" }, events: [], eventsCount: 0 }],
      } as unknown as TaskDetailResponse,
    };
    const next = applyRunEventBatchToTaskDetails(baseDetails, [
      {
        taskId: "t-1",
        runId: "r-1",
        event: { kind: "message", at: "2026-12-10T00:00:01Z", text: "A", delta: true },
      },
      {
        taskId: "t-1",
        runId: "r-1",
        event: { kind: "message", at: "2026-12-10T00:00:02Z", text: "B", delta: true },
      },
    ]);
    expect(next).not.toBeNull();
    expect(next!["t-1"]!.runs[0]!.events).toHaveLength(1);
    expect(next!["t-1"]!.runs[0]!.eventsCount).toBe(2);
  });

  it("freezes CSS animations on hidden and unfocused blur grace, and resumes immediately on focus", () => {
    vi.useFakeTimers();
    let hidden = false;
    let focused = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);

    render(<BgPauseHarness graceMs={2000} />);
    expect(document.documentElement.dataset.bgPaused).toBeUndefined();

    // Unfocused blur pauses after grace period
    focused = false;
    window.dispatchEvent(new Event("blur"));
    expect(document.documentElement.dataset.bgPaused).toBeUndefined();
    vi.advanceTimersByTime(2000);
    expect(document.documentElement.dataset.bgPaused).toBe("true");

    // Focus resumes immediately
    focused = true;
    window.dispatchEvent(new Event("focus"));
    expect(document.documentElement.dataset.bgPaused).toBeUndefined();

    // Hidden pauses immediately without waiting
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.dataset.bgPaused).toBe("true");
  });
});

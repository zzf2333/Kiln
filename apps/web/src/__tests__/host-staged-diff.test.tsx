// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { buildWorkflowPreset } from "@kiln/protocol/web";
import { afterEach, describe, expect, it } from "vitest";
import type { HostStagedDiffEntry, TaskDetailResponse } from "../api/types";
import { HostStagedDiffSection } from "../components/HostStagedDiffSection";
import { KilnWebStore, StoreContext } from "../state/store";

function makeDetailWithDiffs(
  taskId: string,
  hostStagedDiffs: HostStagedDiffEntry[],
  status: "staged_awaiting_approval" | "applied" = "staged_awaiting_approval",
): TaskDetailResponse {
  const now = "2026-12-09T09:00:00.000Z";
  return {
    card: {
      schema_version: 1,
      id: taskId,
      title: `宿主暂存任务 ${taskId}`,
      space: "local",
      priority: "P1",
      track: "L1",
      workspace_mode: "host_scoped",
      parent: null,
      depends_on: [],
      workflow: buildWorkflowPreset("standard_dev", { includeResearch: false, includePlan: false }),
      contract_version: 1,
      contract: {
        goal: "修改宿主目录文件并等待人工批准",
        end: "暂存变更经批准落盘",
        accept_cmd: "echo ok",
        accept_files_hash: "sha256:host",
        scope: ["/Users/me/.config/kiln/**"],
        non_goals: [],
        deliver: { mode: "manual", cmd: null },
        human_accept: true,
        external_actions: "ask",
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_tokens: 100_000,
        max_cost_usd: 5,
      },
      created_at: now,
      updated_at: now,
    },
    state: {
      status: "waiting",
      stage: "deliver",
      round: 1,
      activeRunId: null,
      priority: "P1",
      effectivePriority: "P1",
      track: "L1",
      contractVersion: 1,
      updatedAt: now,
    },
    brief: "# Host Diff",
    decisions: "",
    pendingDecision: null,
    ledgerProposals: [],
    runs: [],
    usageTurns: [],
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      byAgent: {},
      byModel: {},
    },
    hostBackup: {
      schema_version: 1,
      task_id: taskId,
      status,
      files: [],
      created_at: now,
      updated_at: now,
    },
    hostStagedDiffs,
  };
}

function makeSampleDiffs(count: number): HostStagedDiffEntry[] {
  return Array.from({ length: count }, (_, idx) => {
    const isMod = idx % 2 === 0;
    const targetPath = isMod
      ? `/Users/me/.config/kiln/Service-${idx}.conf`
      : `/Users/me/.local/share/kiln/new-file-${idx}.txt`;
    return {
      targetPath,
      existedBefore: isMod,
      preSha256: isMod ? `sha256:pre-${idx}` : null,
      stagedBytes: 256 + idx * 64,
      diff: isMod
        ? `--- ${targetPath} (before)\n+++ ${targetPath} (staged)\n@@ -1,2 +1,2 @@\n-old=${idx}\n+new=${idx}\n context`
        : `--- /dev/null\n+++ ${targetPath} (staged)\n@@ -0,0 +1,2 @@\n+lineA=${idx}\n+lineB=${idx}`,
      truncated: false,
    };
  });
}

describe("HostStagedDiffSection", () => {
  afterEach(() => {
    cleanup();
  });

  it("expands all files by default when file count <= 3, preserves verbatim diff text, highlights lines, and supports single/bulk collapse", () => {
    const store = new KilnWebStore();
    const diffs = makeSampleDiffs(2);
    const detail = makeDetailWithDiffs("t-few", diffs);

    const { container } = render(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={detail} />
      </StoreContext.Provider>,
    );

    expect(screen.getByText("2 个文件待写入")).toBeTruthy();
    expect(container.querySelector(".staged-diffs-toolbar")).toBeNull();

    const preEls = Array.from(container.querySelectorAll("pre.staged-diff-pre"));
    expect(preEls).toHaveLength(2);
    expect(preEls[0]?.textContent).toBe(diffs[0]!.diff);
    expect(preEls[1]?.textContent).toBe(diffs[1]!.diff);

    expect(preEls[0]?.querySelector(".tok-hunk")?.textContent).toBe("@@ -1,2 +1,2 @@");
    expect(preEls[0]?.querySelector(".tok-del")?.textContent).toBe(`-old=0`);
    expect(preEls[0]?.querySelector(".tok-add")?.textContent).toBe(`+new=0`);

    // Single file toggle
    const toggleButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.staged-diff-toggle"),
    );
    expect(toggleButtons).toHaveLength(2);
    expect(toggleButtons[0]?.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggleButtons[0]!);
    expect(toggleButtons[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(1);

    // Bulk expand then bulk collapse
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "全部收起" }));
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(0);
  });

  it("collapses files after the first by default when file count >= 4 and supports bulk expand/collapse", () => {
    const store = new KilnWebStore();
    const diffs = makeSampleDiffs(12);
    const detail = makeDetailWithDiffs("t-many", diffs);

    const { container } = render(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={detail} />
      </StoreContext.Provider>,
    );

    expect(screen.getByText("12 个文件待写入")).toBeTruthy();
    expect(container.querySelector(".staged-diffs-toolbar")).not.toBeNull();

    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(1);
    const toggleButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.staged-diff-toggle"),
    );
    expect(toggleButtons).toHaveLength(12);
    expect(toggleButtons[0]?.getAttribute("aria-expanded")).toBe("true");
    for (let i = 1; i < 12; i += 1) {
      expect(toggleButtons[i]?.getAttribute("aria-expanded")).toBe("false");
    }

    // Expand a collapsed row
    fireEvent.click(toggleButtons[5]!);
    expect(toggleButtons[5]?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(2);

    // Bulk expand all 12, then bulk collapse to 0
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(12);
    fireEvent.click(screen.getByRole("button", { name: "全部收起" }));
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(0);
  });

  it("filters by change kind and case-insensitive path search, with empty-state reset", () => {
    const store = new KilnWebStore();
    const diffs = makeSampleDiffs(6); // 3 mod, 3 add
    const detail = makeDetailWithDiffs("t-filter", diffs);

    const { container } = render(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={detail} />
      </StoreContext.Provider>,
    );

    const filterGroup = screen.getByRole("group", { name: "按变更类型筛选" });
    fireEvent.click(within(filterGroup).getByRole("button", { name: "新增 3" }));
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(3);
    expect(screen.getByText("显示 3/6")).toBeTruthy();

    fireEvent.click(within(filterGroup).getByRole("button", { name: "修改 3" }));
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(3);

    const searchInput = screen.getByRole("searchbox", { name: "按文件路径筛选" });
    fireEvent.change(searchInput, { target: { value: "SERVICE-4" } });
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(1);
    expect(screen.getByText("/Users/me/.config/kiln/Service-4.conf")).toBeTruthy();

    // Unmatched query renders empty state and reset restores all
    fireEvent.change(searchInput, { target: { value: "does-not-exist" } });
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(0);
    expect(screen.getByText("未匹配到符合条件的暂存文件")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(6);
  });

  it("preserves expand and search state across SSE detail refreshes for the same taskId, and resets when switching tasks", () => {
    const store = new KilnWebStore();
    const diffsA = makeSampleDiffs(5);
    const diffsB = makeSampleDiffs(5).map((d, idx) => ({
      ...d,
      targetPath: `/Users/me/other/file-${idx}.conf`,
    }));

    const { container, rerender } = render(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={makeDetailWithDiffs("t-alpha", diffsA)} />
      </StoreContext.Provider>,
    );

    const toggleButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button.staged-diff-toggle"),
    );
    fireEvent.click(toggleButtons[2]!);
    expect(toggleButtons[2]?.getAttribute("aria-expanded")).toBe("true");

    const searchInput = screen.getByRole("searchbox", { name: "按文件路径筛选" });
    fireEvent.change(searchInput, { target: { value: "Service-2" } });
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(1);

    // Same taskId, fresh detail object reference (SSE refresh)
    rerender(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={makeDetailWithDiffs("t-alpha", [...diffsA])} />
      </StoreContext.Provider>,
    );
    expect(
      (screen.getByRole("searchbox", { name: "按文件路径筛选" }) as HTMLInputElement).value,
    ).toBe("Service-2");
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(1);

    // Switch to another taskId -> state resets
    rerender(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={makeDetailWithDiffs("t-beta", diffsB)} />
      </StoreContext.Provider>,
    );
    expect(
      (screen.getByRole("searchbox", { name: "按文件路径筛选" }) as HTMLInputElement).value,
    ).toBe("");
    expect(container.querySelectorAll(".staged-diff-file")).toHaveLength(5);
    expect(container.querySelectorAll("pre.staged-diff-pre")).toHaveLength(1);
  });

  it("escapes XSS payloads in diff lines as plain text without injecting script or img nodes", () => {
    const store = new KilnWebStore();
    const xssPayload =
      '--- /Users/me/.zshrc (before)\n+++ /Users/me/.zshrc (staged)\n@@ -1 +1 @@\n-<script>window.__xss=1</script>\n+<img src=x onerror="window.__xss=2">';
    const detail = makeDetailWithDiffs("t-xss", [
      {
        targetPath: "/Users/me/.zshrc",
        existedBefore: true,
        preSha256: "aaa",
        diff: xssPayload,
        truncated: false,
      },
    ]);

    const { container } = render(
      <StoreContext.Provider value={store}>
        <HostStagedDiffSection detail={detail} />
      </StoreContext.Provider>,
    );

    const pre = container.querySelector("pre.staged-diff-pre");
    expect(pre?.textContent).toBe(xssPayload);
    expect(container.querySelectorAll("script")).toHaveLength(0);
    expect(container.querySelectorAll("img")).toHaveLength(0);
  });
});

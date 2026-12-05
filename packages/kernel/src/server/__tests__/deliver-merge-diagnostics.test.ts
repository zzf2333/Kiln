import { describe, expect, it } from "vitest";
import {
  buildMainRepoNotReadyQuestion,
  buildWorktreeDirtyQuestion,
  formatGitDirtySummary,
} from "../deliver-merge-diagnostics.js";

describe("deliver merge-blocked diagnostics", () => {
  it("formats porcelain dirty lines and truncates past maxItems", () => {
    expect(formatGitDirtySummary("")).toBe("");
    expect(formatGitDirtySummary(" D .claude/commands/release.md")).toBe(
      "D .claude/commands/release.md",
    );
    expect(
      formatGitDirtySummary(
        [" M a.ts", " D b.ts", "?? c.ts", "A  d.ts", " M e.ts", " M f.ts", "?? g.ts"].join("\n"),
        5,
      ),
    ).toBe("M a.ts、D b.ts、?? c.ts、A  d.ts、M e.ts 等共 7 项");
  });

  it("includes worktree path, branch, deliver mode, and dirty files in buildWorktreeDirtyQuestion", () => {
    const q = buildWorktreeDirtyQuestion({
      taskId: "t-101",
      deliverMode: "merge_main",
      worktreePath: "/tmp/kiln/workspaces/t-101/worktree",
      statusOut: "?? scratch.tmp\n M src/index.ts",
    });
    expect(q).toContain("kiln/t-101");
    expect(q).toContain("/tmp/kiln/workspaces/t-101/worktree");
    expect(q).toContain("merge_main");
    expect(q).toContain("?? scratch.tmp、M src/index.ts");
  });

  it("includes target repo path, dirty files, branch mismatch, and hints in buildMainRepoNotReadyQuestion", () => {
    const dirtyOnly = buildMainRepoNotReadyQuestion({
      taskId: "t-101",
      aheadCount: 6,
      baseRef: "main",
      mergeTargetLabel: "主仓库",
      mergeTargetDir: "/Users/dev/ink-hud",
      currentBranch: "main",
      mainStatus: " D .claude/commands/release.md",
    });
    expect(dirtyOnly).toContain("6 个提交");
    expect(dirtyOnly).toContain("/Users/dev/ink-hud");
    expect(dirtyOnly).toContain("D .claude/commands/release.md");
    expect(dirtyOnly).toContain("git status");

    const branchOnly = buildMainRepoNotReadyQuestion({
      taskId: "t-102",
      aheadCount: 2,
      baseRef: "main",
      mergeTargetLabel: "主仓库",
      mergeTargetDir: "/Users/dev/ink-hud",
      currentBranch: "feature-side",
      mainStatus: "",
    });
    expect(branchOnly).toContain('当前位于 "feature-side" 而非 "main"');
    expect(branchOnly).toContain("切回 main");

    const combined = buildMainRepoNotReadyQuestion({
      taskId: "t-103",
      aheadCount: 1,
      baseRef: "main",
      mergeTargetLabel: "主仓库",
      mergeTargetDir: "/Users/dev/ink-hud",
      currentBranch: "feature-side",
      mainStatus: " M README.md",
    });
    expect(combined).toContain("M README.md");
    expect(combined).toContain('当前位于 "feature-side" 而非 "main"');
  });
});

import { describe, expect, it } from "vitest";
import {
  buildLocalOverlapMergeBlockedQuestion,
  buildMainRepoNotReadyQuestion,
  buildWorktreeDirtyQuestion,
  findOverlappingDirtyPaths,
  formatGitDirtySummary,
  parseGitPorcelainPaths,
  wasDecisionOptionChosen,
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

  it("parses raw porcelain paths without losing leading-space files and detects overlap", () => {
    const raw = [
      " D .claude/commands/release.md",
      "M  notes.md",
      "?? scratch/",
      "R  old/name.ts -> src/new name.ts",
    ].join("\n");
    expect(parseGitPorcelainPaths(raw)).toEqual([
      ".claude/commands/release.md",
      "notes.md",
      "old/name.ts",
      "scratch/",
      "src/new name.ts",
    ]);
    expect(findOverlappingDirtyPaths(raw, "src/other.ts\nREADME.md")).toEqual([]);
    expect(findOverlappingDirtyPaths(raw, "scratch/foo.ts\nsrc/new name.ts")).toEqual([
      "scratch",
      "src/new name.ts",
    ]);
  });

  it("checks chosen_option_id per decision block in decisions.md", () => {
    const md = [
      "---",
      "id: dec-old",
      "chosen_option_id: opt-retry-deliver",
      "---",
      "",
      "---",
      "id: dec-new",
      "chosen_option_id: opt-stash-and-merge",
      "---",
    ].join("\n");
    expect(wasDecisionOptionChosen(md, "dec-new", "opt-stash-and-merge")).toBe(true);
    expect(wasDecisionOptionChosen(md, "dec-old", "opt-stash-and-merge")).toBe(false);
    expect(wasDecisionOptionChosen("", "dec-new", "opt-stash-and-merge")).toBe(false);
  });

  it("formats local overlap merge blocked message with exact overlapping files", () => {
    const q = buildLocalOverlapMergeBlockedQuestion({
      taskId: "t-101",
      aheadCount: 6,
      baseRef: "main",
      mergeTargetLabel: "主仓库",
      mergeTargetDir: "/Users/dev/ink-hud",
      overlappingFiles: ["src/a.ts", "src/b.ts"],
    });
    expect(q).toContain("src/a.ts、src/b.ts");
    expect(q).toContain("备份冲突改动到 git stash 并立即合并");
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

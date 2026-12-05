import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeAtomicFastForwardMerge } from "../deliver-git-merge.js";

const tempDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function setupRepoWithTaskBranch(): { repoDir: string; wtDir: string; taskHead: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-atomic-merge-"));
  tempDirs.push(root);
  const repoDir = path.join(root, "repo");
  const wtDir = path.join(root, "wt");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Kiln Test");
  git(repoDir, "config", "user.email", "test@kiln.local");

  fs.mkdirSync(path.join(repoDir, ".claude", "commands"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".claude", "commands", "release.md"), "release\n");
  fs.writeFileSync(path.join(repoDir, "unrelated.txt"), "v1\n");
  fs.writeFileSync(path.join(repoDir, "src", "a.ts"), "export const a = 1;\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "init");

  git(repoDir, "worktree", "add", "-b", "kiln/t-101", wtDir, "main");
  fs.writeFileSync(path.join(wtDir, "src", "a.ts"), "export const a = 2;\n");
  fs.writeFileSync(path.join(wtDir, "src", "b.ts"), "export const b = 2;\n");
  git(wtDir, "add", ".");
  git(wtDir, "commit", "-m", "feat: add b and update a");
  const taskHead = git(wtDir, "rev-parse", "HEAD");
  return { repoDir, wtDir, taskHead };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("executeAtomicFastForwardMerge", () => {
  it("merges cleanly when main has unrelated delete, staged edit, and untracked files", async () => {
    const { repoDir, taskHead } = setupRepoWithTaskBranch();
    fs.rmSync(path.join(repoDir, ".claude", "commands", "release.md"));
    fs.writeFileSync(path.join(repoDir, "unrelated.txt"), "v2-staged\n");
    git(repoDir, "add", "unrelated.txt");
    fs.writeFileSync(path.join(repoDir, "note.txt"), "keep-me\n");

    const res = await executeAtomicFastForwardMerge({
      taskId: "t-101",
      mergeTargetDir: repoDir,
      baseRef: "main",
    });

    expect(res).toEqual({
      ok: true,
      deliverRef: taskHead,
      strategy: "ff_only",
      stashedFiles: [],
    });
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(taskHead);
    expect(fs.existsSync(path.join(repoDir, ".claude", "commands", "release.md"))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, "unrelated.txt"), "utf8")).toBe("v2-staged\n");
    expect(fs.readFileSync(path.join(repoDir, "note.txt"), "utf8")).toBe("keep-me\n");
    expect(fs.readFileSync(path.join(repoDir, "src", "a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );
  });

  it("atomically advances refs/heads/main via CAS when repo HEAD is on another branch", async () => {
    const { repoDir, taskHead } = setupRepoWithTaskBranch();
    git(repoDir, "checkout", "-b", "feature-side");
    fs.rmSync(path.join(repoDir, ".claude", "commands", "release.md"));
    fs.writeFileSync(path.join(repoDir, "src", "a.ts"), "export const a = 999;\n");

    const res = await executeAtomicFastForwardMerge({
      taskId: "t-101",
      mergeTargetDir: repoDir,
      baseRef: "main",
    });

    expect(res).toEqual({
      ok: true,
      deliverRef: taskHead,
      strategy: "update_ref",
      stashedFiles: [],
    });
    expect(git(repoDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature-side");
    expect(git(repoDir, "rev-parse", "refs/heads/main")).toBe(taskHead);
    expect(fs.readFileSync(path.join(repoDir, "src", "a.ts"), "utf8")).toBe(
      "export const a = 999;\n",
    );
  });

  it("fails atomically on same-file overlap and merges via selective stash when approved", async () => {
    const { repoDir, taskHead } = setupRepoWithTaskBranch();
    const baseHead = git(repoDir, "rev-parse", "HEAD");
    fs.rmSync(path.join(repoDir, ".claude", "commands", "release.md"));
    fs.writeFileSync(path.join(repoDir, "note.txt"), "keep-me\n");
    fs.writeFileSync(path.join(repoDir, "src", "a.ts"), "export const a = 999;\n");

    const blocked = await executeAtomicFastForwardMerge({
      taskId: "t-101",
      mergeTargetDir: repoDir,
      baseRef: "main",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.kind).toBe("local_overlap");
      expect(blocked.overlappingFiles).toEqual(["src/a.ts"]);
    }
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(baseHead);
    expect(fs.readFileSync(path.join(repoDir, "src", "a.ts"), "utf8")).toBe(
      "export const a = 999;\n",
    );

    const resolved = await executeAtomicFastForwardMerge({
      taskId: "t-101",
      mergeTargetDir: repoDir,
      baseRef: "main",
      allowSelectiveStash: true,
    });
    expect(resolved).toEqual({
      ok: true,
      deliverRef: taskHead,
      strategy: "ff_only",
      stashedFiles: ["src/a.ts"],
    });
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(taskHead);
    expect(git(repoDir, "stash", "list")).toContain("kiln-backup-t-101");
    expect(fs.existsSync(path.join(repoDir, ".claude", "commands", "release.md"))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, "note.txt"), "utf8")).toBe("keep-me\n");
  });
});

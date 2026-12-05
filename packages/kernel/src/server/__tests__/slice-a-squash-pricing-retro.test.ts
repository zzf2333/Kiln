import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SpaceConfigSchema, TaskCardSchema, type TaskCard } from "@kiln/protocol";
import { cleanupGitWorktree } from "../../gate/index.js";
import { KilnStore } from "../../store/index.js";
import {
  cleanupCancelledTaskWorktree,
  executeAtomicFastForwardMerge,
} from "../deliver-git-merge.js";

const tempDirs: string[] = [];
const stores: KilnStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

afterEach(() => {
  while (stores.length > 0) stores.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Slice A1: Squash merge & branch cleanup", () => {
  it("A1: squashes multi-round task branch cleanly without touching unrelated staged main files and deletes merged branch", async () => {
    const root = makeTempDir("kiln-slice-a1-");
    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.name", "Kiln Test");
    git(repoDir, "config", "user.email", "test@kiln.local");

    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 0;\n");
    fs.writeFileSync(path.join(repoDir, "unrelated.txt"), "base\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "init");
    const baseMain = git(repoDir, "rev-parse", "main");

    git(repoDir, "worktree", "add", "-b", "kiln/t-a1", wtDir, "main");
    fs.writeFileSync(path.join(wtDir, "src", "app.ts"), "export const v = 1;\n");
    git(wtDir, "add", ".");
    git(wtDir, "commit", "-m", "kiln(t-a1): test task (round 1)");

    fs.writeFileSync(path.join(wtDir, "src", "app.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(wtDir, "src", "extra.ts"), "export const extra = true;\n");
    git(wtDir, "add", ".");
    git(wtDir, "commit", "-m", "kiln(t-a1): test task (round 2)");
    const rawTreeSha = git(wtDir, "rev-parse", "HEAD^{tree}");

    fs.writeFileSync(path.join(repoDir, "unrelated.txt"), "staged-user-edit\n");
    git(repoDir, "add", "unrelated.txt");

    const res = await executeAtomicFastForwardMerge({
      taskId: "t-a1",
      mergeTargetDir: repoDir,
      baseRef: "main",
      cardTitle: "干净交付功能",
      worktreePath: wtDir,
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(git(repoDir, "rev-list", "--count", `${baseMain}..${res.deliverRef}`)).toBe("1");
      expect(git(repoDir, "log", "-1", "--format=%s", res.deliverRef)).toBe(
        "kiln(t-a1): 干净交付功能",
      );
      expect(git(repoDir, "rev-parse", `${res.deliverRef}^{tree}`)).toBe(rawTreeSha);
    }
    expect(fs.readFileSync(path.join(repoDir, "unrelated.txt"), "utf8")).toBe("staged-user-edit\n");

    const cleaned = await cleanupGitWorktree({
      repoPath: repoDir,
      worktreePath: wtDir,
      taskStatus: "done",
      gatePassed: true,
      awaitingHumanReview: false,
      deleteBranch: "kiln/t-a1",
    });
    expect(cleaned.deleted).toBe(true);
    if (cleaned.deleted) expect(cleaned.branchDeleted).toBe(true);
    expect(git(repoDir, "branch", "--list", "kiln/t-a1")).toBe("");
  });

  it("A1c: refuses squash overwrite when baseRef has diverged (on-branch & off-branch update_ref)", async () => {
    const root = makeTempDir("kiln-slice-a1-div-");
    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.name", "Kiln Test");
    git(repoDir, "config", "user.email", "test@kiln.local");

    fs.writeFileSync(path.join(repoDir, "base.ts"), "export const x = 0;\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "init");

    git(repoDir, "worktree", "add", "-b", "kiln/t-div", wtDir, "main");
    fs.writeFileSync(path.join(wtDir, "feat.ts"), "export const f = 1;\n");
    git(wtDir, "add", ".");
    git(wtDir, "commit", "-m", "kiln(t-div): r1 (round 1)");
    fs.writeFileSync(path.join(wtDir, "feat.ts"), "export const f = 2;\n");
    git(wtDir, "add", ".");
    git(wtDir, "commit", "-m", "kiln(t-div): r2 (round 2)");
    const rawTaskHead = git(wtDir, "rev-parse", "HEAD");

    fs.writeFileSync(path.join(repoDir, "main-only.ts"), "export const m = 1;\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "concurrent main commit");
    const divergedMainHead = git(repoDir, "rev-parse", "main");

    const res = await executeAtomicFastForwardMerge({
      taskId: "t-div",
      mergeTargetDir: repoDir,
      baseRef: "main",
      cardTitle: "Should not overwrite diverged main",
      worktreePath: wtDir,
    });
    expect(res.ok).toBe(false);
    expect(git(repoDir, "rev-parse", "main")).toBe(divergedMainHead);
    expect(git(wtDir, "rev-parse", "HEAD")).toBe(rawTaskHead);

    git(repoDir, "checkout", "-b", "feature-side");
    const offBranchRes = await executeAtomicFastForwardMerge({
      taskId: "t-div",
      mergeTargetDir: repoDir,
      baseRef: "main",
      cardTitle: "Should not overwrite diverged main off-branch",
      worktreePath: wtDir,
    });
    expect(offBranchRes.ok).toBe(false);
    expect(git(repoDir, "rev-parse", "refs/heads/main")).toBe(divergedMainHead);
  });

  it("A1d: allowSelectiveStash never stashes unrelated files when overlapping is empty", async () => {
    const root = makeTempDir("kiln-slice-a1-nostash-");
    const repoDir = path.join(root, "repo");
    const wtDir = path.join(root, "wt");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.name", "Kiln Test");
    git(repoDir, "config", "user.email", "test@kiln.local");
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 0;\n");
    fs.writeFileSync(path.join(repoDir, "keep-me.txt"), "orig\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "init");

    git(repoDir, "worktree", "add", "-b", "kiln/t-ns", wtDir, "main");
    fs.writeFileSync(path.join(wtDir, "a.ts"), "export const a = 1;\n");
    git(wtDir, "add", ".");
    git(wtDir, "commit", "-m", "feat a");

    fs.writeFileSync(path.join(repoDir, "keep-me.txt"), "dirty-unrelated\n");
    fs.writeFileSync(path.join(repoDir, "untracked-note.txt"), "keep-untracked\n");

    const res = await executeAtomicFastForwardMerge({
      taskId: "t-ns",
      mergeTargetDir: repoDir,
      baseRef: "main",
      allowSelectiveStash: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.stashedFiles).toEqual([]);
    expect(fs.readFileSync(path.join(repoDir, "keep-me.txt"), "utf8")).toBe("dirty-unrelated\n");
    expect(fs.readFileSync(path.join(repoDir, "untracked-note.txt"), "utf8")).toBe(
      "keep-untracked\n",
    );
  });

  it("A1b: cleanupCancelledTaskWorktree guards non-cancelled status, deletes clean cancelled worktree+branch, preserves dirty", async () => {
    const root = makeTempDir("kiln-slice-a1-cancel-");
    const kilnHome = path.join(root, "kiln");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.name", "Kiln Test");
    git(repoDir, "config", "user.email", "test@kiln.local");
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "init");

    const store = new KilnStore({ kilnHome });
    stores.push(store);
    store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "proj",
        name: "Proj",
        repo_path: repoDir,
        default_branch: "main",
      }),
    );
    const card: TaskCard = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-cancel-clean",
      title: "Cancel clean",
      space: "proj",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "G",
        end: "E",
        accept_cmd: "echo ok",
        accept_files_hash: "sha256:x",
        scope: ["a.ts"],
        deliver: { mode: "merge_main", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 1, review_rounds: 1, advisor_calls: 0, max_tokens: 100000 },
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-01T00:00:00.000Z",
    });
    store.createTask(card, "# B");

    const wtClean = path.join(store.paths.workspaceDir("t-cancel-clean"), "worktree");
    git(repoDir, "worktree", "add", "-b", "kiln/t-cancel-clean", wtClean, "main");
    // Non-cancelled (queued) must not be deleted
    await cleanupCancelledTaskWorktree({ store, worktreePath: wtClean, taskId: "t-cancel-clean" });
    expect(fs.existsSync(wtClean)).toBe(true);

    store.appendStateEvent("t-cancel-clean", {
      type: "cancelled",
      at: "2026-12-01T00:05:00.000Z",
      reason: "user_cancelled",
    });
    await cleanupCancelledTaskWorktree({ store, worktreePath: wtClean, taskId: "t-cancel-clean" });
    expect(fs.existsSync(wtClean)).toBe(false);
    expect(git(repoDir, "branch", "--list", "kiln/t-cancel-clean")).toBe("");

    const dirtyCard: TaskCard = { ...card, id: "t-cancel-dirty" };
    store.createTask(dirtyCard, "# B");
    store.appendStateEvent("t-cancel-dirty", {
      type: "cancelled",
      at: "2026-12-01T00:05:00.000Z",
      reason: "user_cancelled",
    });
    const wtDirty = path.join(store.paths.workspaceDir("t-cancel-dirty"), "worktree");
    git(repoDir, "worktree", "add", "-b", "kiln/t-cancel-dirty", wtDirty, "main");
    fs.writeFileSync(path.join(wtDirty, "wip.ts"), "export const wip = true;\n");
    await cleanupCancelledTaskWorktree({ store, worktreePath: wtDirty, taskId: "t-cancel-dirty" });
    expect(fs.existsSync(wtDirty)).toBe(true);
    expect(git(repoDir, "branch", "--list", "kiln/t-cancel-dirty")).toContain(
      "kiln/t-cancel-dirty",
    );
  });
});

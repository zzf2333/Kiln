import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SpaceConfigSchema, buildWorkflowPreset } from "@kiln/protocol";
import { TaskStateMachine } from "../../state/index.js";
import { KilnStore } from "../../store/index.js";
import { CaffeinateController } from "../caffeinate.js";
import { ServerHttpError } from "../errors.js";
import { PendingDecisionStore } from "../pending-decisions.js";
import { RunRuntimeTracker } from "../run-runtime-tracker.js";
import { SseHub } from "../sse.js";
import { commitTaskCardsBatch } from "../task-commit.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "kiln-v011-commit-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@kiln.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Kiln Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Test\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function setupCommitDeps() {
  const root = makeTempDir();
  const kilnHome = path.join(root, "kiln-home");
  const repoPath = initGitRepo(path.join(root, "repo"));
  const store = new KilnStore({ kilnHome });
  store.writeSpace(
    SpaceConfigSchema.parse({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      default_branch: "main",
    }),
  );
  const stateMachine = new TaskStateMachine(store);
  const pendingDecisions = new PendingDecisionStore(store);
  const sseHub = new SseHub();
  const caffeinate = new CaffeinateController({ existsSync: () => false });
  const queuedIds: string[] = [];
  return {
    root,
    store,
    stateMachine,
    pendingDecisions,
    sseHub,
    caffeinate,
    queuedIds,
    onTaskQueued: (id: string) => queuedIds.push(id),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.0.11 Step 3: commitTaskCardsBatch & RunRuntimeTracker", () => {
  it("commits multi-card DAG, detects cycles, rolls back partial failures preserving upstream effective_priority, and creates upstream_cancelled decision", () => {
    const deps = setupCommitDeps();
    try {
      // Existing P2 upstream task + cancelled upstream task
      const existingRes = commitTaskCardsBatch(deps, [
        {
          id: "t-up",
          title: "Upstream P2",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          contract: {
            goal: "Upstream goal",
            end: "Done",
            accept_cmd: "true",
            scope: ["src/**"],
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Upstream",
        },
        {
          id: "t-dead",
          title: "Already cancelled",
          space: "demo",
          priority: "P2",
          track: "L1",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("quick"),
          contract: {
            goal: "Dead goal",
            end: "Done",
            accept_cmd: "true",
            scope: ["src/**"],
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Dead",
        },
      ]);
      expect(existingRes.items).toHaveLength(2);
      deps.store.appendStateEvent("t-dead", { type: "cancelled", at: new Date().toISOString() });

      // Cyclic batch rejected with 400 dependency_cycle
      let cycleErr: unknown;
      try {
        commitTaskCardsBatch(deps, [
          {
            id: "t-c1",
            title: "C1",
            space: "demo",
            depends_on: ["t-c2"],
            contract: {
              goal: "g",
              end: "e",
              accept_cmd: "true",
              scope: ["src/**"],
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# C1",
          },
          {
            id: "t-c2",
            title: "C2",
            space: "demo",
            depends_on: ["t-c1"],
            contract: {
              goal: "g",
              end: "e",
              accept_cmd: "true",
              scope: ["src/**"],
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# C2",
          },
        ]);
      } catch (err) {
        cycleErr = err;
      }
      expect(cycleErr).toBeInstanceOf(ServerHttpError);
      expect((cycleErr as ServerHttpError).payload).toMatchObject({ error: "dependency_cycle" });

      // Partial batch failure on second item rolls back first P0 item and restores upstream P2 priority
      expect(() =>
        commitTaskCardsBatch(deps, [
          {
            id: "t-p0-tmp",
            title: "P0 Child",
            space: "demo",
            priority: "P0",
            depends_on: ["t-up"],
            contract: {
              goal: "g",
              end: "e",
              accept_cmd: "true",
              scope: ["src/**"],
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# P0 Child",
          },
          {
            id: "t-up",
            title: "Colliding ID",
            space: "demo",
            contract: {
              goal: "g",
              end: "e",
              accept_cmd: "true",
              scope: ["src/**"],
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# Collide",
          },
        ]),
      ).toThrow();
      expect(deps.store.getTaskIndex("t-p0-tmp")).toBeNull();
      expect(deps.store.getTaskIndex("t-up")?.effective_priority).toBe("P2");

      // Dependent on cancelled upstream enters waiting with upstream_cancelled PendingDecision
      const blockedRes = commitTaskCardsBatch(deps, [
        {
          id: "t-blocked",
          title: "Blocked by cancelled",
          space: "demo",
          priority: "P1",
          depends_on: ["t-dead"],
          contract: {
            goal: "Wait cleanly",
            end: "Done",
            accept_cmd: "true",
            scope: ["src/**"],
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Blocked",
        },
      ]);
      expect(blockedRes.items[0]?.state.status).toBe("waiting");
      expect(deps.pendingDecisions.get("t-blocked")?.reason).toBe("upstream_cancelled");
      expect(deps.queuedIds).not.toContain("t-blocked");

      // Cross-namespace key vs explicit id collision in same batch must throw 400
      expect(() =>
        commitTaskCardsBatch(deps, [
          {
            key: "shared-ref",
            title: "By Key",
            space: "demo",
            contract: {
              goal: "g",
              end: "e",
              accept_cmd: "true",
              scope: ["src/**"],
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# Key",
          },
          {
            id: "shared-ref",
            title: "By ID",
            space: "demo",
            contract: {
              goal: "g",
              end: "e",
              accept_cmd: "true",
              scope: ["src/**"],
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# ID",
          },
        ]),
      ).toThrow();
    } finally {
      deps.store.close();
    }
  });

  it("manages per-runId runtime entries and clears isolated runs cleanly without touching peers", () => {
    const tracker = new RunRuntimeTracker();
    tracker.setAdvisorPreRunDirtySig("r-1", "sig-a");
    tracker.setTestFirstLockPreHead("r-1", "abc123");
    tracker.setContextPercent("r-1", 42);
    tracker.setSessionKey("r-1", "k-1");
    tracker.setReuseCount("r-1", 2);
    tracker.setWarmStepMeta("r-1", { stepIndex: 1, stepLabel: "impl", customInstructions: "x" });
    tracker.setAuxiliaryReceipt("r-1", { taskId: "t-1", contractVersion: 1 });

    tracker.setSessionKey("r-2", "k-2");
    tracker.setContextPercent("r-2", 77);

    // preserveReadOnlySignature retains advisor baseline for fallback tamper audit
    tracker.clearRun("r-1", { preserveReadOnlySignature: true });
    expect(tracker.getAdvisorPreRunDirtySig("r-1")).toBe("sig-a");
    expect(tracker.getTestFirstLockPreHead("r-1")).toBeUndefined();
    expect(tracker.getContextPercent("r-1")).toBeUndefined();
    expect(tracker.getSessionKey("r-1")).toBeUndefined();
    expect(tracker.getReuseCount("r-1")).toBeUndefined();
    expect(tracker.getWarmStepMeta("r-1")).toBeUndefined();
    expect(tracker.getAuxiliaryReceipt("r-1")).toBeUndefined();

    // Sibling run untouched
    expect(tracker.getSessionKey("r-2")).toBe("k-2");
    expect(tracker.getContextPercent("r-2")).toBe(77);

    tracker.clearRun("r-1");
    expect(tracker.getAdvisorPreRunDirtySig("r-1")).toBeUndefined();
    expect(tracker.getSessionKey("r-2")).toBe("k-2");

    tracker.clearAll();
    expect(tracker.getSessionKey("r-2")).toBeUndefined();
  });
});

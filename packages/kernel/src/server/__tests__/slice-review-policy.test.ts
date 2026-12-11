import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SLICE_REVIEW_POLICY,
  RunMetaSchema,
  TaskCardSchema,
  type MidFlightSubtaskSpec,
  type TaskCard,
} from "@kiln/protocol";
import { TaskStateMachine } from "../../state/index.js";
import { KilnStore, ensureDir, writeYamlAtomic } from "../../store/index.js";
import {
  buildIncrementalParentReviewGuidanceSync,
  decideSubtaskIntegrationVerifyFailure,
  evaluateParentSliceReviewCoverage,
  resolveAllSlicesReviewedFastForward,
  resolveChildSliceIncludeReview,
  resolveEffectiveSliceReviewPolicy,
} from "../slice-review-policy.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function makeSubtask(tempId: string, deps: string[], includeReview = true): MidFlightSubtaskSpec {
  return {
    temp_id: tempId,
    title: `Slice ${tempId}`,
    track: "L2",
    depends_on_temp_ids: deps,
    include_review: includeReview,
    contract: {
      goal: `goal ${tempId}`,
      end: `end ${tempId}`,
      scope: [`src/${tempId}/**`],
      non_goals: [],
    },
    brief_markdown: `# ${tempId}`,
  };
}

function makeCard(id: string, overrides?: Partial<TaskCard>): TaskCard {
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: `Task ${id}`,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    workflow: {
      schema_version: 1,
      preset: "standard_dev",
      steps: [
        { kind: "agent", stage: "plan", role: "advisor", fresh_context: true },
        {
          kind: "loop",
          max_rounds: 3,
          stuck_threshold: 2,
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            { kind: "agent", stage: "accept", role: "verifier", fresh_context: true },
            { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
          ],
        },
        {
          kind: "command",
          stage: "deliver",
          apply_staged: false,
          run_deliver_cmd: false,
          verify_sha256: false,
          final_accept_gate: false,
        },
      ],
    },
    contract_version: 1,
    contract: {
      goal: "goal",
      end: "end",
      accept_cmd: "echo ok",
      accept_files_hash: "sha256:abc",
      scope: ["src/**"],
      deliver: { mode: "merge_main", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 3,
    },
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
    ...overrides,
  });
}

function recordChildRuns(params: {
  store: KilnStore;
  childId: string;
  reviewed: boolean;
  deliverBackend?: string;
  deliverRef: string;
}): void {
  const { store, childId, reviewed, deliverBackend = "deterministic", deliverRef } = params;
  ensureDir(store.paths.runDir(childId, "001-implement"));
  writeYamlAtomic(
    store.paths.runYaml(childId, "001-implement"),
    RunMetaSchema.parse({
      schema_version: 1,
      run_id: `run-${childId}-impl-1`,
      task_id: childId,
      stage: "implement",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "fake",
      agent: "pi",
      model: "m",
      session_ref: { backendId: "fake", sessionId: "s1" },
      cwd: "/tmp",
      started_at: "2026-12-10T01:00:00.000Z",
    }),
    RunMetaSchema,
  );
  if (reviewed) {
    ensureDir(store.paths.runDir(childId, "002-review"));
    writeYamlAtomic(
      store.paths.runYaml(childId, "002-review"),
      RunMetaSchema.parse({
        schema_version: 1,
        run_id: `run-${childId}-rev-1`,
        task_id: childId,
        stage: "review",
        round: 1,
        role: "reviewer",
        contract_version: 1,
        backend_id: "fake",
        agent: "agy",
        model: "m2",
        session_ref: { backendId: "fake", sessionId: "s2" },
        cwd: "/tmp",
        started_at: "2026-12-10T01:05:00.000Z",
      }),
      RunMetaSchema,
    );
    fs.writeFileSync(
      store.paths.receiptMd(childId, "002-review"),
      [
        "---",
        `run_id: run-${childId}-rev-1`,
        "contract_version: 1",
        `reviewed_ref: ${deliverRef}`,
        "verdict: pass",
        "p0: 0",
        "p1: 0",
        "p2: 0",
        "---",
        "## 结论",
        "通过",
        "## 缺陷清单",
        "无",
        "## 测试真实性与复现核查",
        "已核查通过",
      ].join("\n"),
    );
  }
  ensureDir(store.paths.runDir(childId, "003-deliver"));
  writeYamlAtomic(
    store.paths.runYaml(childId, "003-deliver"),
    RunMetaSchema.parse({
      schema_version: 1,
      run_id: `run-${childId}-del-1`,
      task_id: childId,
      stage: "deliver",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: deliverBackend,
      agent: deliverBackend === "deterministic" ? "kilnd-deliver" : "pi",
      model: deliverBackend === "deterministic" ? "deterministic" : "m",
      session_ref: { backendId: deliverBackend, sessionId: "s3" },
      cwd: "/tmp",
      started_at: "2026-12-10T01:10:00.000Z",
    }),
    RunMetaSchema,
  );
  store.appendStateEvent(childId, {
    type: "done",
    at: "2026-12-10T01:10:05.000Z",
    deliver_ref: deliverRef,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("slice-review-policy, parent coverage fast-forward, and integration verify self-heal", () => {
  it("defaults to final_only and resolves child includeReview accurately across all 3 policies", () => {
    expect(resolveEffectiveSliceReviewPolicy(null)).toBe(DEFAULT_SLICE_REVIEW_POLICY);
    expect(resolveEffectiveSliceReviewPolicy(null)).toBe("final_only");

    const subtasks = [
      makeSubtask("base", [], true),
      makeSubtask("leafA", ["base"], true),
      makeSubtask("leafB", ["base"], true),
    ];

    // final_only: none of the slices run internal review
    for (const s of subtasks) {
      expect(
        resolveChildSliceIncludeReview({
          policy: "final_only",
          tempId: s.temp_id,
          allSubtasks: subtasks,
          specIncludeReview: s.include_review,
          track: "L2",
        }),
      ).toBe(false);
    }

    // tiered_dedup: foundation ("base") reviewed, leaves deferred to parent
    expect(
      resolveChildSliceIncludeReview({
        policy: "tiered_dedup",
        tempId: "base",
        allSubtasks: subtasks,
        specIncludeReview: true,
        track: "L2",
      }),
    ).toBe(true);
    expect(
      resolveChildSliceIncludeReview({
        policy: "tiered_dedup",
        tempId: "leafA",
        allSubtasks: subtasks,
        specIncludeReview: true,
        track: "L2",
      }),
    ).toBe(false);

    // every_slice: respects specIncludeReview (default true), L1 always false
    expect(
      resolveChildSliceIncludeReview({
        policy: "every_slice",
        tempId: "leafA",
        allSubtasks: subtasks,
        specIncludeReview: undefined,
        track: "L2",
      }),
    ).toBe(true);
    expect(
      resolveChildSliceIncludeReview({
        policy: "every_slice",
        tempId: "base",
        allSubtasks: subtasks,
        specIncludeReview: true,
        track: "L1",
      }),
    ).toBe(false);
  });

  it("verifies git commit coverage fail-closed and fast-forwards review to next step (never skipping accept)", async () => {
    const root = makeTempDir("kiln-slice-cov-");
    const store = new KilnStore({ kilnHome: path.join(root, "home") });
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "test@kiln.local"]);
    git(repo, ["config", "user.name", "Kiln Test"]);
    fs.writeFileSync(path.join(repo, "base.txt"), "v0\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    // Commit for child 1
    fs.writeFileSync(path.join(repo, "c1.txt"), "c1\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "child 1"]);
    const c1Sha = git(repo, ["rev-parse", "HEAD"]);

    // Commit for child 2
    fs.writeFileSync(path.join(repo, "c2.txt"), "c2\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "child 2"]);
    const c2Sha = git(repo, ["rev-parse", "HEAD"]);

    const sm = new TaskStateMachine(store);
    const parent = makeCard("t-parent");
    const c1 = makeCard("t-c1", { parent: "t-parent" });
    const c2 = makeCard("t-c2", { parent: "t-parent" });
    sm.createTask(parent, "# parent");
    sm.createTask(c1, "# c1");
    sm.createTask(c2, "# c2");

    store.appendStateEvent("t-parent", {
      type: "subtasks_spawned",
      at: "2026-12-10T00:10:00.000Z",
      run_id: "r-plan-1",
      contract_version: 1,
      child_task_ids: ["t-c1", "t-c2"],
      base_ref_sha: baseSha,
      resume_stage: "verify",
      resume_step_index: 2,
    });

    // Case 1: c1 reviewed, c2 leaf unreviewed -> CANNOT fast-forward, incremental guidance generated
    recordChildRuns({ store, childId: "t-c1", reviewed: true, deliverRef: c1Sha });
    recordChildRuns({ store, childId: "t-c2", reviewed: false, deliverRef: c2Sha });

    const partialCov = await evaluateParentSliceReviewCoverage({
      store,
      parentCard: parent,
      parentEvents: store.readStateEvents("t-parent"),
      parentWorktreePath: repo,
    });
    expect(partialCov.allChildrenReviewedCleanly).toBe(false);
    expect(partialCov.reviewedChildIds).toEqual(["t-c1"]);
    expect(partialCov.unreviewedChildIds).toEqual(["t-c2"]);
    const guidance = buildIncrementalParentReviewGuidanceSync(store, parent);
    expect(guidance).toContain("[已通过异构审查] `t-c1`");
    expect(guidance).toContain("[待父卡审查] `t-c2`");

    // Case 2: Both children reviewed cleanly -> allChildrenReviewedCleanly = true
    recordChildRuns({ store, childId: "t-c2", reviewed: true, deliverRef: c2Sha });
    const fullCov = await evaluateParentSliceReviewCoverage({
      store,
      parentCard: parent,
      parentEvents: store.readStateEvents("t-parent"),
      parentWorktreePath: repo,
    });
    expect(fullCov.allChildrenReviewedCleanly).toBe(true);

    // Check fast-forward targets next step: on verify->accept->review->deliver, lands on deliver
    const ffAfterAccept = await resolveAllSlicesReviewedFastForward({
      store,
      card: parent,
      reviewStep: { stage: "review", stepIndex: 4 },
      parentWorktreePath: repo,
    });
    expect(ffAfterAccept?.toStage).toBe("deliver");

    // Check workflow with review BEFORE accept: skipping review lands on accept (NEVER skips accept!)
    const reviewBeforeAcceptParent = makeCard("t-parent", {
      depends_on: ["t-c1", "t-c2"],
      workflow: {
        schema_version: 1,
        preset: "custom",
        steps: [
          {
            kind: "loop",
            max_rounds: 2,
            stuck_threshold: 2,
            steps: [
              { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
              { kind: "gate", stage: "verify", check: "full" },
              { kind: "agent", stage: "review", role: "reviewer", fresh_context: true },
              { kind: "agent", stage: "accept", role: "verifier", fresh_context: true },
            ],
          },
          {
            kind: "command",
            stage: "deliver",
            apply_staged: false,
            run_deliver_cmd: false,
            verify_sha256: false,
            final_accept_gate: false,
          },
        ],
      },
    });
    const ffBeforeAccept = await resolveAllSlicesReviewedFastForward({
      store,
      card: reviewBeforeAcceptParent,
      reviewStep: { stage: "review", stepIndex: 2 },
      parentWorktreePath: repo,
    });
    expect(ffBeforeAccept?.toStage).toBe("accept");

    // Case 3: A post-spawn parent implement self-heal run invalidates clean coverage even before extra commits
    ensureDir(store.paths.runDir("t-parent", "002-implement"));
    writeYamlAtomic(
      store.paths.runYaml("t-parent", "002-implement"),
      RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-t-parent-self-heal",
        task_id: "t-parent",
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "pi",
        model: "m",
        session_ref: { backendId: "fake", sessionId: "s-heal" },
        cwd: repo,
        started_at: "2026-12-10T02:00:00.000Z",
      }),
      RunMetaSchema,
    );
    const afterSelfHeal = await evaluateParentSliceReviewCoverage({
      store,
      parentCard: parent,
      parentEvents: store.readStateEvents("t-parent"),
      parentWorktreePath: repo,
    });
    expect(afterSelfHeal.allChildrenReviewedCleanly).toBe(false);

    // Case 4: Extra unreviewed commit on parent branch also fails closed
    fs.rmSync(store.paths.runDir("t-parent", "002-implement"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, "extra.txt"), "unreviewed\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "parent hotfix"]);
    const afterHotfix = await evaluateParentSliceReviewCoverage({
      store,
      parentCard: parent,
      parentEvents: store.readStateEvents("t-parent"),
      parentWorktreePath: repo,
    });
    expect(afterHotfix.allChildrenReviewedCleanly).toBe(false);
  });

  it("self-heals technical integration_verify_failed to implement, then advisor, and keeps redlines human", () => {
    const root = makeTempDir("kiln-int-fail-");
    const store = new KilnStore({ kilnHome: path.join(root, "home") });
    const sm = new TaskStateMachine(store);
    const parent = makeCard("t-int");
    sm.createTask(parent, "# parent");
    store.appendStateEvent("t-int", {
      type: "subtasks_spawned",
      at: "2026-12-10T01:00:00.000Z",
      run_id: "r-plan-1",
      contract_version: 1,
      child_task_ids: ["t-c1", "t-c2"],
      resume_stage: "verify",
      resume_step_index: 2,
    });

    // Redline failures stay human immediately
    expect(
      decideSubtaskIntegrationVerifyFailure({
        store,
        parentCard: parent,
        parentEvents: store.readStateEvents("t-int"),
        scopeOk: false,
        frozenFilesChanged: [],
        invariantsOk: true,
        advisorAvailable: true,
      }),
    ).toBe("wait_human");
    expect(
      decideSubtaskIntegrationVerifyFailure({
        store,
        parentCard: parent,
        parentEvents: store.readStateEvents("t-int"),
        scopeOk: true,
        frozenFilesChanged: ["test/frozen.test.ts"],
        invariantsOk: true,
        advisorAvailable: true,
      }),
    ).toBe("wait_human");

    // Pure technical failure -> self_heal_implement first
    expect(
      decideSubtaskIntegrationVerifyFailure({
        store,
        parentCard: parent,
        parentEvents: store.readStateEvents("t-int"),
        scopeOk: true,
        frozenFilesChanged: [],
        invariantsOk: true,
        advisorAvailable: true,
      }),
    ).toBe("self_heal_implement");

    // After 1 post-spawn self-heal implement run -> invoke_advisor
    ensureDir(store.paths.runDir("t-int", "002-implement"));
    writeYamlAtomic(
      store.paths.runYaml("t-int", "002-implement"),
      RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-t-int-impl-heal",
        task_id: "t-int",
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "pi",
        model: "m",
        session_ref: { backendId: "fake", sessionId: "s" },
        cwd: "/tmp",
        started_at: "2026-12-10T02:00:00.000Z",
      }),
      RunMetaSchema,
    );
    expect(
      decideSubtaskIntegrationVerifyFailure({
        store,
        parentCard: parent,
        parentEvents: store.readStateEvents("t-int"),
        scopeOk: true,
        frozenFilesChanged: [],
        invariantsOk: true,
        advisorAvailable: true,
      }),
    ).toBe("invoke_advisor");

    // After advisor also ran -> falls back to wait_human
    ensureDir(store.paths.runDir("t-int", "003-advise"));
    writeYamlAtomic(
      store.paths.runYaml("t-int", "003-advise"),
      RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-t-int-adv-1",
        task_id: "t-int",
        stage: "advise",
        round: 1,
        role: "advisor",
        contract_version: 1,
        backend_id: "fake",
        agent: "agy",
        model: "m2",
        session_ref: { backendId: "fake", sessionId: "s2" },
        cwd: "/tmp",
        started_at: "2026-12-10T02:05:00.000Z",
      }),
      RunMetaSchema,
    );
    expect(
      decideSubtaskIntegrationVerifyFailure({
        store,
        parentCard: parent,
        parentEvents: store.readStateEvents("t-int"),
        scopeOk: true,
        frozenFilesChanged: [],
        invariantsOk: true,
        advisorAvailable: true,
      }),
    ).toBe("wait_human");
  });
});

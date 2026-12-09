import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AdvisorReceiptFrontmatterSchema,
  RunMetaSchema,
  SpaceConfigSchema,
  type PendingDecision,
} from "@kiln/protocol";
import { KilnStore, deriveTaskStatus } from "../../store/index.js";
import { executeAdvisorContractAmendment } from "../orchestrator-advisor-amendment.js";
import {
  createAmendmentTaskCard,
  initBlockRendererRepo,
} from "./advisor-contract-amendment-helpers.js";

function makeAdvisorRunMeta(taskId: string, runId: string, contractVersion: number) {
  const now = "2026-12-09T00:01:00.000Z";
  return RunMetaSchema.parse({
    schema_version: 1,
    run_id: runId,
    task_id: taskId,
    stage: "advise",
    round: 1,
    contract_version: contractVersion,
    backend_id: "mock",
    agent: "claude",
    model: "claude-opus",
    role: "advisor",
    session_ref: { backendId: "mock", sessionId: `${runId}-s` },
    started_at: now,
  });
}

function makeValidAmendmentFrontmatter(runId: string, contractVersion: number, paths?: string[]) {
  return AdvisorReceiptFrontmatterSchema.parse({
    run_id: runId,
    contract_version: contractVersion,
    outcome: "resolved",
    chosen_approach: "Amend test scope for transparent rendering",
    decision_kind: "contract_amendment",
    requires_scope_expansion: true,
    requires_human_approval: false,
    contract_amendment: {
      rationale:
        "BRIEF requires transparent rendering while legacy test asserts inverted glyph and black bg.",
      add_scope_paths: paths ?? ["test/core/block.test.mjs"],
      clarification_note:
        "Update test/core/block.test.mjs to assert transparent rendering; do not weaken assertions or skip tests.",
    },
  });
}

describe("Advisor contract_amendment concurrency, paused isolation, and freeze_patterns regressions", () => {
  const roots: string[] = [];
  const stores: KilnStore[] = [];

  afterEach(() => {
    while (stores.length > 0) stores.pop()!.close();
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("P1-1a: aborts without touching CARD.yaml, state_events.ndjson, or decisions.md when task is paused across await", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-amend-paused-"));
    roots.push(root);
    const repoPath = path.join(root, "repo");
    initBlockRendererRepo(repoPath);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);
    store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "hud",
        name: "HUD",
        repo_path: repoPath,
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: [],
      }),
    );

    const card = createAmendmentTaskCard({
      id: "t-paused",
      title: "Paused isolation test",
      scope: ["src/core/block.mjs"],
    });
    store.createTask(card, "# BRIEF\nTest paused isolation.\n");
    const runMeta = makeAdvisorRunMeta("t-paused", "run-adv-1", 1);
    store.persistRunBeforeDispatch(runMeta, "001-advise");
    // Simulate user pausing the task while detectAdvisorWorkspaceMutation was awaited.
    store.appendStateEvent("t-paused", {
      type: "paused",
      at: "2026-12-09T00:02:00.000Z",
      stage: "advise",
      reason: "user_pause",
    });

    let synced = 0;
    let cleared = 0;
    let woken = 0;
    let waitingDecision: PendingDecision | null = null;
    const isRunStillCurrent = (): boolean => {
      const fresh = store.readTaskCard("t-paused");
      const derived = deriveTaskStatus(fresh, store.readStateEvents("t-paused"));
      return (
        fresh.contract_version === 1 &&
        derived.status === "running" &&
        derived.activeRunId === "run-adv-1"
      );
    };

    const res = executeAdvisorContractAmendment({
      store,
      taskId: "t-paused",
      card,
      runMeta,
      parsed: {
        frontmatter: makeValidAmendmentFrontmatter("run-adv-1", 1),
        body: "## 技术取舍\nok\n## 授权裁决\nok\n",
      },
      advisorReq: null,
      pipelineStages: ["implement", "review", "deliver"],
      resumeTargetStage: "implement",
      workspaceMutated: false,
      frozenBaselineFilePath: path.join(store.paths.taskDir("t-paused"), "frozen_baseline.json"),
      activeContractTestsLockFiles: [],
      isRunStillCurrent,
      clearAdvisorRequest: () => {
        cleared += 1;
      },
      transitionTaskToWaiting: (p) => {
        waitingDecision = p;
      },
      evictWarmTask: () => {},
      syncCaffeinate: () => {
        synced += 1;
      },
      publishTaskUpdated: () => {},
      wake: () => {
        woken += 1;
      },
    });

    expect(res).toEqual({ applied: false });
    expect(synced).toBe(1);
    expect(cleared).toBe(0);
    expect(woken).toBe(0);
    expect(waitingDecision).toBeNull();
    expect(store.readTaskCard("t-paused").contract_version).toBe(1);
    expect(store.readTaskCard("t-paused").contract.scope).toEqual(["src/core/block.mjs"]);
    expect(store.readStateEvents("t-paused").some((e) => e.type === "contract_updated")).toBe(
      false,
    );
    expect(fs.existsSync(store.paths.decisionsMd("t-paused"))).toBe(false);
  });

  it("P1-1b: aborts without overwriting human v2 contract scope when contract bumped concurrently across await", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-amend-race-"));
    roots.push(root);
    const repoPath = path.join(root, "repo");
    initBlockRendererRepo(repoPath);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);
    store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "hud",
        name: "HUD",
        repo_path: repoPath,
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: [],
      }),
    );

    const staleV1Card = createAmendmentTaskCard({
      id: "t-race",
      title: "Concurrent human update test",
      scope: ["src/core/block.mjs"],
    });
    store.createTask(staleV1Card, "# BRIEF\nTest concurrent contract bump.\n");
    const runMeta = makeAdvisorRunMeta("t-race", "run-adv-v1", 1);
    store.persistRunBeforeDispatch(runMeta, "001-advise");

    // Human concurrently bumps contract v1 -> v2 with a different scope!
    store.bumpContractVersion({
      taskId: "t-race",
      contractPatch: { scope: ["src/core/block.mjs", "src/core/human-owned.mjs"] },
      affectedStages: ["implement", "review", "deliver"],
      amendedBy: "human",
      rationale: "Human expanded scope manually",
      now: "2026-12-09T00:02:00.000Z",
    });

    let synced = 0;
    const res = executeAdvisorContractAmendment({
      store,
      taskId: "t-race",
      card: staleV1Card,
      runMeta,
      parsed: {
        frontmatter: makeValidAmendmentFrontmatter("run-adv-v1", 1),
        body: "## 技术取舍\nok\n## 授权裁决\nok\n",
      },
      advisorReq: null,
      pipelineStages: ["implement", "review", "deliver"],
      resumeTargetStage: "implement",
      workspaceMutated: false,
      frozenBaselineFilePath: path.join(store.paths.taskDir("t-race"), "frozen_baseline.json"),
      activeContractTestsLockFiles: [],
      // Even if a caller's isRunStillCurrent missed the bump, freshCard.contract_version check still guards!
      isRunStillCurrent: () => store.readTaskCard("t-race").contract_version === 1,
      clearAdvisorRequest: () => {},
      transitionTaskToWaiting: () => {},
      evictWarmTask: () => {},
      syncCaffeinate: () => {
        synced += 1;
      },
      publishTaskUpdated: () => {},
      wake: () => {},
    });

    expect(res).toEqual({ applied: false });
    expect(synced).toBe(1);
    const currentCard = store.readTaskCard("t-race");
    expect(currentCard.contract_version).toBe(2);
    expect(currentCard.contract.scope).toEqual(["src/core/block.mjs", "src/core/human-owned.mjs"]);
    expect(
      store
        .readStateEvents("t-race")
        .filter((e) => e.type === "contract_updated" && e.amended_by === "advisor"),
    ).toHaveLength(0);
    expect(fs.existsSync(store.paths.decisionsMd("t-race"))).toBe(false);
  });

  it("P2: blocks case-variant paths matching space freeze_patterns even before frozen_baseline.json exists", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-amend-freeze-case-"));
    roots.push(root);
    const repoPath = path.join(root, "repo");
    initBlockRendererRepo(repoPath);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    stores.push(store);
    store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "hud",
        name: "HUD",
        repo_path: repoPath,
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: ["tests/locked/**"],
      }),
    );

    const card = createAmendmentTaskCard({
      id: "t-freeze-case",
      title: "Case-insensitive freeze pattern guard",
      scope: ["src/core/block.mjs"],
    });
    store.createTask(card, "# BRIEF\nTest freeze_patterns case handling.\n");
    const runMeta = makeAdvisorRunMeta("t-freeze-case", "run-adv-fc", 1);
    store.persistRunBeforeDispatch(runMeta, "001-advise");

    let rejected: PendingDecision | null = null;
    const res = executeAdvisorContractAmendment({
      store,
      taskId: "t-freeze-case",
      card,
      runMeta,
      parsed: {
        frontmatter: makeValidAmendmentFrontmatter("run-adv-fc", 1, ["TESTS/Locked/spec.test.ts"]),
        body: "## 技术取舍\nok\n## 授权裁决\nok\n",
      },
      advisorReq: null,
      pipelineStages: ["implement", "review", "deliver"],
      resumeTargetStage: "implement",
      workspaceMutated: false,
      frozenBaselineFilePath: path.join(
        store.paths.taskDir("t-freeze-case"),
        "frozen_baseline.json",
      ),
      activeContractTestsLockFiles: [],
      isRunStillCurrent: () => true,
      clearAdvisorRequest: () => {},
      transitionTaskToWaiting: (p) => {
        rejected = p;
      },
      evictWarmTask: () => {},
      syncCaffeinate: () => {},
      publishTaskUpdated: () => {},
      wake: () => {},
    });

    expect(res).toEqual({ applied: false });
    expect(rejected).not.toBeNull();
    expect((rejected as PendingDecision | null)?.reason).toBe("advisor_invalid_contract_amendment");
    expect(store.readTaskCard("t-freeze-case").contract_version).toBe(1);
  });
});

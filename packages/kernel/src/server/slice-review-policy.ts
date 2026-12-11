import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SLICE_REVIEW_POLICY,
  PendingDecisionSchema,
  RunMetaSchema,
  nextWorkflowStepAfter,
  parseAndValidateReceipt,
  type AdvisorRequest,
  type MidFlightSubtaskSpec,
  type PendingDecision,
  type RunMeta,
  type SliceReviewPolicy,
  type StageId,
  type StateEvent,
  type TaskCard,
  type Track,
  type WorkflowsConfig,
} from "@kiln/protocol";
import { deriveTaskStatus, readYamlOptional, type KilnStore } from "../store/index.js";
import { shouldPreferSequentialAcceptBeforeReview } from "./accept-guidance.js";
import { runGitCommand } from "./orchestrator-git.js";

export interface ParentSliceReviewCoverage {
  hasSpawnedSlices: boolean;
  allChildrenReviewedCleanly: boolean;
  reviewedChildIds: string[];
  unreviewedChildIds: string[];
  summaryLines: string[];
}

export function resolveEffectiveSliceReviewPolicy(
  workflows: WorkflowsConfig | null | undefined,
): SliceReviewPolicy {
  return workflows?.slice_review_policy ?? DEFAULT_SLICE_REVIEW_POLICY;
}

/**
 * Determines whether a sliced child card should run an internal `review` stage under the active
 * `slice_review_policy`:
 * - `final_only` (default): never review inside child slices; parent runs unified final review.
 * - `tiered_dedup`: review foundation slices (depended on by at least one sibling) in-place;
 *   defer leaf slices to parent incremental review.
 * - `every_slice`: preserve per-slice review (`specIncludeReview ?? true`).
 */
export function resolveChildSliceIncludeReview(params: {
  policy: SliceReviewPolicy;
  tempId: string;
  allSubtasks: readonly MidFlightSubtaskSpec[];
  specIncludeReview: boolean | undefined;
  track: Track;
}): boolean {
  if (params.track === "L1") {
    return false;
  }
  switch (params.policy) {
    case "final_only":
      return false;
    case "every_slice":
      return params.specIncludeReview ?? true;
    case "tiered_dedup": {
      if (params.specIncludeReview === false) return false;
      const normalized = params.tempId.trim();
      const hasDownstream = params.allSubtasks.some(
        (other) =>
          other.temp_id.trim() !== normalized &&
          (other.depends_on_temp_ids ?? []).some((dep) => dep.trim() === normalized),
      );
      return hasDownstream;
    }
  }
}

function readOptionalText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function listContractRunMetas(
  store: KilnStore,
  taskId: string,
  contractVersion: number,
): Array<{ dirName: string; meta: RunMeta }> {
  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) return [];
  const out: Array<{ dirName: string; meta: RunMeta }> = [];
  for (const entry of fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const meta = readYamlOptional(store.paths.runYaml(taskId, entry.name), RunMetaSchema);
    if (meta && meta.contract_version === contractVersion) {
      out.push({ dirName: entry.name, meta });
    }
  }
  return out;
}

function findLatestSpawnEvent(
  events: readonly StateEvent[],
  contractVersion: number,
): Extract<StateEvent, { type: "subtasks_spawned" }> | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === "subtasks_spawned" && ev.contract_version === contractVersion) {
      return ev;
    }
  }
  return null;
}

function isChildCleanlyReviewed(
  store: KilnStore,
  childId: string,
): { clean: boolean; deliverRef: string | null; title: string } {
  let card: TaskCard;
  try {
    card = store.readTaskCard(childId);
  } catch {
    return { clean: false, deliverRef: null, title: childId };
  }
  const events = store.readStateEvents(childId);
  const derived = deriveTaskStatus(card, events);
  if (derived.status !== "done") {
    return { clean: false, deliverRef: null, title: card.title };
  }

  let deliverRef: string | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === "done" && typeof ev.deliver_ref === "string" && ev.deliver_ref.trim()) {
      deliverRef = ev.deliver_ref.trim();
      break;
    }
  }
  if (!deliverRef) {
    return { clean: false, deliverRef: null, title: card.title };
  }

  // Any merge conflict waiting event invalidates clean review coverage.
  const hadMergeConflict = events.some(
    (ev) =>
      ev.type === "waiting" &&
      (ev.reason === "merge_conflict" || ev.reason === "refinery_accept_failed"),
  );
  if (hadMergeConflict) {
    return { clean: false, deliverRef, title: card.title };
  }

  const runs = listContractRunMetas(store, childId, card.contract_version);
  // Any non-deterministic deliver run (on_conflict AI agent editing code) invalidates clean review.
  const hadAgentDeliver = runs.some(
    (r) => r.meta.stage === "deliver" && r.meta.backend_id !== "deterministic",
  );
  if (hadAgentDeliver) {
    return { clean: false, deliverRef, title: card.title };
  }

  let latestImplAt = "";
  for (const r of runs) {
    if (r.meta.stage === "implement" && r.meta.started_at > latestImplAt) {
      latestImplAt = r.meta.started_at;
    }
  }

  let latestPassingReviewAt = "";
  for (const r of runs) {
    if (r.meta.stage !== "review") continue;
    const rawReceipt = readOptionalText(store.paths.receiptMd(childId, r.dirName));
    if (!rawReceipt) continue;
    const parsed = parseAndValidateReceipt("reviewer", rawReceipt);
    if (!parsed.ok) continue;
    if (
      parsed.frontmatter.run_id === r.meta.run_id &&
      parsed.frontmatter.contract_version === card.contract_version &&
      parsed.frontmatter.verdict === "pass" &&
      parsed.frontmatter.p0 === 0 &&
      parsed.frontmatter.p1 === 0 &&
      r.meta.started_at > latestPassingReviewAt
    ) {
      latestPassingReviewAt = r.meta.started_at;
    }
  }

  const clean = Boolean(latestPassingReviewAt) && latestPassingReviewAt >= latestImplAt;
  return { clean, deliverRef, title: card.title };
}

/**
 * Fail-closed git-verified coverage check for a parent card after `subtasks_spawned`.
 * Returns `allChildrenReviewedCleanly: true` ONLY when:
 * 1. Parent uses `git_worktree` with a recorded `base_ref_sha` and clean working tree;
 * 2. Parent has not explicitly forced `contract.require_review === true`;
 * 3. No parent `implement` or `advise` run occurred after `subtasks_spawned.at`;
 * 4. Every spawned child passed heterogeneous `review` after its final `implement` run
 *    and merged without AI conflict resolution;
 * 5. `git rev-list --no-merges base_ref_sha..HEAD ^child1_deliver_ref ^child2_deliver_ref ...`
 *    is empty (proving 100% of non-merge commits in `base_ref_sha..HEAD` belong to cleanly-reviewed children).
 */
export async function evaluateParentSliceReviewCoverage(params: {
  store: KilnStore;
  parentCard: TaskCard;
  parentEvents: readonly StateEvent[];
  parentWorktreePath?: string;
}): Promise<ParentSliceReviewCoverage> {
  const { store, parentCard, parentEvents, parentWorktreePath } = params;
  const spawnEv = findLatestSpawnEvent(parentEvents, parentCard.contract_version);
  if (!spawnEv) {
    return {
      hasSpawnedSlices: false,
      allChildrenReviewedCleanly: false,
      reviewedChildIds: [],
      unreviewedChildIds: [],
      summaryLines: [],
    };
  }

  const reviewedChildIds: string[] = [];
  const unreviewedChildIds: string[] = [];
  const reviewedDeliverRefs: string[] = [];
  const summaryLines: string[] = [];

  for (const childId of spawnEv.child_task_ids) {
    const check = isChildCleanlyReviewed(store, childId);
    if (check.clean && check.deliverRef) {
      reviewedChildIds.push(childId);
      reviewedDeliverRefs.push(check.deliverRef);
      summaryLines.push(
        `- [已通过异构审查] \`${childId}\` (${check.title}) → \`${check.deliverRef.slice(0, 8)}\``,
      );
    } else {
      unreviewedChildIds.push(childId);
      summaryLines.push(`- [待父卡审查] \`${childId}\` (${check.title})`);
    }
  }

  // Fast fail-closed gates before shelling out to git
  if (
    parentCard.contract.require_review === true ||
    parentCard.workspace_mode !== "git_worktree" ||
    !parentWorktreePath ||
    !fs.existsSync(parentWorktreePath) ||
    !spawnEv.base_ref_sha ||
    unreviewedChildIds.length > 0 ||
    reviewedDeliverRefs.length === 0
  ) {
    return {
      hasSpawnedSlices: true,
      allChildrenReviewedCleanly: false,
      reviewedChildIds,
      unreviewedChildIds,
      summaryLines,
    };
  }

  // Any post-spawn parent implement/advise run means parent-level commits may exist outside children.
  const parentRuns = listContractRunMetas(store, parentCard.id, parentCard.contract_version);
  const hasPostSpawnParentMutation = parentRuns.some(
    (r) =>
      (r.meta.stage === "implement" || r.meta.stage === "advise") &&
      r.meta.started_at >= spawnEv.at,
  );
  if (hasPostSpawnParentMutation) {
    return {
      hasSpawnedSlices: true,
      allChildrenReviewedCleanly: false,
      reviewedChildIds,
      unreviewedChildIds,
      summaryLines: [...summaryLines, "- [待父卡审查] 子切片合入后存在父卡级修复/返工运行"],
    };
  }

  try {
    const dirty = (await runGitCommand(["-C", parentWorktreePath, "status", "--porcelain"])).trim();
    if (dirty.length > 0) {
      return {
        hasSpawnedSlices: true,
        allChildrenReviewedCleanly: false,
        reviewedChildIds,
        unreviewedChildIds,
        summaryLines,
      };
    }

    // Verify every reviewed child's delivered commit is actually an ancestor of parent HEAD.
    for (const ref of reviewedDeliverRefs) {
      await runGitCommand(["-C", parentWorktreePath, "merge-base", "--is-ancestor", ref, "HEAD"]);
    }

    // Fail closed if any merge commit exists in base..HEAD (Refinery merges are ff-only;
    // manual or evil merge commits must be reviewed by parent).
    const mergeCommits = (
      await runGitCommand([
        "-C",
        parentWorktreePath,
        "rev-list",
        "--merges",
        `${spawnEv.base_ref_sha}..HEAD`,
      ])
    ).trim();
    if (mergeCommits.length > 0) {
      return {
        hasSpawnedSlices: true,
        allChildrenReviewedCleanly: false,
        reviewedChildIds,
        unreviewedChildIds,
        summaryLines,
      };
    }

    const uncovered = (
      await runGitCommand([
        "-C",
        parentWorktreePath,
        "rev-list",
        "--no-merges",
        `${spawnEv.base_ref_sha}..HEAD`,
        ...reviewedDeliverRefs.map((ref) => `^${ref}`),
      ])
    ).trim();
    const allCovered = uncovered.length === 0;
    return {
      hasSpawnedSlices: true,
      allChildrenReviewedCleanly: allCovered,
      reviewedChildIds,
      unreviewedChildIds,
      summaryLines,
    };
  } catch {
    return {
      hasSpawnedSlices: true,
      allChildrenReviewedCleanly: false,
      reviewedChildIds,
      unreviewedChildIds,
      summaryLines,
    };
  }
}

export function formatIncrementalParentReviewGuidance(
  coverage: ParentSliceReviewCoverage,
): string | null {
  if (!coverage.hasSpawnedSlices || coverage.reviewedChildIds.length === 0) {
    return null;
  }
  return [
    `## 子切片审查覆盖与增量复核指引`,
    `本父卡由裂变子切片合流而成。下列已标注「已通过异构审查」的底座切片已完成独立代码审查，**无需逐行重读其内部细节**；请重点审查「待父卡审查」的未审子切片变更、合入后父卡修复提交以及跨切片公开接口接缝：`,
    ...coverage.summaryLines,
  ].join("\n");
}

/**
 * Synchronous Handoff-time summary of child slice review coverage (no git subprocess)
 * used to focus parent `review` on unreviewed leaf slices and cross-slice seams.
 */
export function buildIncrementalParentReviewGuidanceSync(
  store: KilnStore,
  parentCard: TaskCard,
): string | null {
  const parentEvents = store.readStateEvents(parentCard.id);
  const spawnEv = findLatestSpawnEvent(parentEvents, parentCard.contract_version);
  if (!spawnEv) return null;

  const reviewedChildIds: string[] = [];
  const unreviewedChildIds: string[] = [];
  const summaryLines: string[] = [];
  for (const childId of spawnEv.child_task_ids) {
    const check = isChildCleanlyReviewed(store, childId);
    if (check.clean && check.deliverRef) {
      reviewedChildIds.push(childId);
      summaryLines.push(
        `- [已通过异构审查] \`${childId}\` (${check.title}) → \`${check.deliverRef.slice(0, 8)}\``,
      );
    } else {
      unreviewedChildIds.push(childId);
      summaryLines.push(`- [待父卡审查] \`${childId}\` (${check.title})`);
    }
  }
  return formatIncrementalParentReviewGuidance({
    hasSpawnedSlices: true,
    allChildrenReviewedCleanly: false,
    reviewedChildIds,
    unreviewedChildIds,
    summaryLines,
  });
}

export function mergeIncrementalReviewInstructions(
  store: KilnStore,
  card: TaskCard,
  stage: string,
  customInstructions?: string,
): string | undefined {
  if (stage !== "review") return customInstructions;
  const inc = buildIncrementalParentReviewGuidanceSync(store, card);
  if (!inc) return customInstructions;
  return customInstructions?.trim() ? `${customInstructions.trim()}\n\n${inc}` : inc;
}

export async function shouldSkipParallelVerifyDispatch(params: {
  store: KilnStore;
  card: TaskCard;
}): Promise<boolean> {
  const ep =
    params.card.contract.evidence_policy ??
    params.store.readSpace(params.card.space)?.evidence_policy;
  if (
    shouldPreferSequentialAcceptBeforeReview({
      card: params.card,
      ...(ep !== undefined ? { evidencePolicy: ep } : {}),
    })
  ) {
    return true;
  }
  const parentWorktreePath =
    params.card.workspace_mode === "git_worktree"
      ? path.join(params.store.paths.workspaceDir(params.card.id), "worktree")
      : undefined;
  const coverage = await evaluateParentSliceReviewCoverage({
    store: params.store,
    parentCard: params.card,
    parentEvents: params.store.readStateEvents(params.card.id),
    parentWorktreePath,
  });
  return coverage.allChildrenReviewedCleanly;
}

export async function resolveAllSlicesReviewedFastForward(params: {
  store: KilnStore;
  card: TaskCard;
  reviewStep: { stage: StageId; stepIndex: number };
  parentWorktreePath?: string;
}): Promise<{
  skippedStage: StageId;
  skippedStepIndex: number;
  toStage: StageId;
  toStepIndex: number | undefined;
  reviewedChildIds: string[];
} | null> {
  if (params.reviewStep.stage !== "review") return null;
  const coverage = await evaluateParentSliceReviewCoverage({
    store: params.store,
    parentCard: params.card,
    parentEvents: params.store.readStateEvents(params.card.id),
    parentWorktreePath: params.parentWorktreePath,
  });
  if (!coverage.allChildrenReviewedCleanly) return null;
  const nextStep = nextWorkflowStepAfter(
    params.card,
    params.reviewStep.stepIndex,
    "review",
    params.card.track,
  );
  return {
    skippedStage: "review",
    skippedStepIndex: params.reviewStep.stepIndex,
    toStage: nextStep?.stage ?? "deliver",
    toStepIndex: nextStep?.stepIndex,
    reviewedChildIds: coverage.reviewedChildIds,
  };
}

export function buildSubtaskIntegrationAdvisorRequest(params: {
  card: TaskCard;
  runId: string;
  question: string;
}): AdvisorRequest {
  return {
    schema_version: 1,
    contract_version: params.card.contract_version,
    trigger: "stuck_same_failure",
    source_stage: "verify",
    source_run_id: params.runId,
    source_role: "verifier",
    category: "technical_blocker",
    reason: "integration_verify_failed",
    question: params.question,
    options: [],
    created_at: new Date().toISOString(),
  };
}

export function buildSubtaskIntegrationVerifyFailureDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  question: string;
}): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: "integration_verify_failed",
    category: "gate_failure",
    question: params.question,
    options: [
      {
        id: "opt-retry-verify",
        label: "重跑父卡总集成 verify",
        action: "resume",
        target_stage: "verify",
        recommended: true,
      },
      {
        id: "opt-reimplement",
        label: "退回父卡实施阶段手工/单卡收尾修复",
        action: "resume",
        target_stage: "implement",
        recommended: false,
      },
      {
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        recommended: false,
      },
    ],
    created_at: new Date().toISOString(),
  });
}

export type SubtaskIntegrationVerifyFailureAction =
  | "self_heal_implement"
  | "invoke_advisor"
  | "wait_human";

/**
 * Decides recovery action when parent post-subtask integration `verify` fails:
 * - Scope violation, frozen-test mutation, or contract invariant failure stays human (`wait_human`).
 * - Pure technical compile/test failures self-heal via parent `implement` first, then `advisor`,
 *   before falling back to human `integration_verify_failed`.
 */
export function decideSubtaskIntegrationVerifyFailure(params: {
  store: KilnStore;
  parentCard: TaskCard;
  parentEvents: readonly StateEvent[];
  scopeOk: boolean;
  frozenFilesChanged: readonly string[];
  invariantsOk: boolean | undefined;
  advisorAvailable: boolean;
}): SubtaskIntegrationVerifyFailureAction {
  if (!params.scopeOk || params.frozenFilesChanged.length > 0 || params.invariantsOk === false) {
    return "wait_human";
  }

  const spawnEv = findLatestSpawnEvent(params.parentEvents, params.parentCard.contract_version);
  if (!spawnEv) return "wait_human";

  const runs = listContractRunMetas(
    params.store,
    params.parentCard.id,
    params.parentCard.contract_version,
  );
  let postSpawnImplCount = 0;
  let postSpawnAdviseCount = 0;
  let totalAdvisorCalls = 0;
  for (const r of runs) {
    if (r.meta.stage === "advise") totalAdvisorCalls += 1;
    if (r.meta.started_at < spawnEv.at) continue;
    if (r.meta.stage === "implement") postSpawnImplCount += 1;
    if (r.meta.stage === "advise") postSpawnAdviseCount += 1;
  }

  if (postSpawnImplCount === 0) {
    return "self_heal_implement";
  }
  if (
    postSpawnAdviseCount === 0 &&
    params.advisorAvailable &&
    totalAdvisorCalls < params.parentCard.limits.advisor_calls
  ) {
    return "invoke_advisor";
  }
  return "wait_human";
}

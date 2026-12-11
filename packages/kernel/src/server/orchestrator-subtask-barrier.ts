import fs from "node:fs";
import path from "node:path";
import {
  GateReportSchema,
  RunMetaSchema,
  findLoopRestartStepIndex,
  isGateReportPassed,
  nextWorkflowStepAfter,
  type AdvisorRequest,
  type GateReport,
  type PendingDecision,
  type RunMeta,
  type StageId,
  type StateEvent,
  type TaskCard,
  type TaskStatus,
} from "@kiln/protocol";
import {
  checkScope,
  detectFrozenFilesChanged,
  evaluateSubtaskVerifyGate,
  formatVerifyFailureTailSnippet,
  inspectGitWorktreeChanges,
  runIsolatedCommand,
} from "../gate/index.js";
import type { DispatchPlan } from "../scheduler/index.js";
import { assertCanInvokeAdvisor } from "../state/index.js";
import { ensureDir, writeYamlAtomic, type KilnStore } from "../store/index.js";
import { buildIntegrationVerifyFailureQuestion } from "./accept-guidance.js";
import { appendTaskBoardEntryBestEffort } from "./orchestrator-board-log.js";
import { collectRelativeFiles } from "./orchestrator-git.js";
import {
  buildSubtaskIntegrationAdvisorRequest,
  buildSubtaskIntegrationVerifyFailureDecision,
  decideSubtaskIntegrationVerifyFailure,
  resolveAllSlicesReviewedFastForward,
} from "./slice-review-policy.js";

export interface ParentReviewFastForwardHost {
  readonly store: KilnStore;
  readonly stopped: boolean;
  isRunStillCurrent(taskId: string, runId: string, contractVersion: number): boolean;
  getGitWorktreeDir(taskId: string): string;
  collectTaskChangedPathsForFastForward(card: TaskCard): Promise<string[] | null>;
  evictWarmTask(taskId: string): void;
  syncCaffeinate(): void;
  publishTaskUpdated(
    taskId: string,
    patch: { status?: TaskStatus; stage?: StageId; round?: number; contractVersion?: number },
  ): void;
  wake(): void;
}

export async function tryFastForwardReviewedParentStep(params: {
  host: ParentReviewFastForwardHost;
  taskId: string;
  card: TaskCard;
  reviewStep: { stage: StageId; stepIndex: number } | null;
  guard: { runId: string; contractVersion: number };
}): Promise<boolean> {
  const { host, taskId, card, reviewStep, guard } = params;
  if (!reviewStep || reviewStep.stage !== "review") return false;
  if (host.stopped || !host.isRunStillCurrent(taskId, guard.runId, guard.contractVersion)) {
    host.syncCaffeinate();
    return true;
  }
  const worktreePath =
    card.workspace_mode === "git_worktree" ? host.getGitWorktreeDir(taskId) : undefined;
  const ff = await resolveAllSlicesReviewedFastForward({
    store: host.store,
    card,
    reviewStep,
    parentWorktreePath: worktreePath,
  });
  if (!ff) return false;

  const changedPaths = (await host.collectTaskChangedPathsForFastForward(card)) ?? [];
  host.evictWarmTask(taskId);
  const nextState = host.store.appendStateEvent(taskId, {
    type: "stage_fast_forwarded",
    at: new Date().toISOString(),
    contract_version: card.contract_version,
    skipped_stage: ff.skippedStage,
    skipped_step_index: ff.skippedStepIndex,
    to_stage: ff.toStage,
    ...(ff.toStepIndex !== undefined ? { to_step_index: ff.toStepIndex } : {}),
    reason: "all_slices_reviewed",
    changed_paths: changedPaths,
  });
  appendTaskBoardEntryBestEffort(host.store, taskId, {
    stage: "review",
    role: "kernel",
    kind: "gate",
    status: "ok",
    summary: `跳过父卡重复审查 → ${ff.toStage}（全部子切片 ${ff.reviewedChildIds.join(", ")} 已通过异构审查且干净合入）`,
  });
  host.syncCaffeinate();
  host.publishTaskUpdated(taskId, {
    status: nextState.status,
    stage: ff.toStage,
    contractVersion: nextState.contractVersion,
  });
  host.wake();
  return true;
}

export interface SubtaskBarrierVerifyHost extends ParentReviewFastForwardHost {
  allocateRunDirName(taskId: string, stage: StageId): string;
  runTrackedStageOperation(
    taskId: string,
    runId: string,
    fn: (signal: AbortSignal) => Promise<void>,
  ): Promise<void>;
  readSavedFrozenBaseline(
    taskId: string,
    card: TaskCard,
  ): ReturnType<typeof detectFrozenFilesChanged> extends never
    ? never
    : Parameters<typeof detectFrozenFilesChanged>[0]["baselineSnapshot"];
  escalateTrackToL2(taskId: string, reason: string): { contractVersion: number };
  commitVerifiedWorktreeChanges(card: TaskCard, worktreePath: string, round: number): Promise<void>;
  tryApplyDeterministicFastForward(params: {
    taskId: string;
    card: TaskCard;
    fromStage: "verify" | "review";
    candidateStep: { stage: StageId; stepIndex: number; node: { kind: string } };
    gateReport: GateReport;
    guard: { runId: string; contractVersion: number };
  }): Promise<boolean>;
  isAdvisorConfigured(): boolean;
  writeAdvisorRequest(taskId: string, req: AdvisorRequest): void;
  advanceToNextStage(
    taskId: string,
    nextStage: StageId,
    guard: { runId: string; contractVersion: number },
    nextStepIndex?: number | null,
  ): Promise<boolean>;
  transitionTaskToWaiting(
    taskId: string,
    decision: PendingDecision,
    guard: { runId: string; contractVersion: number },
  ): boolean;
}

export async function runSubtaskBarrierVerifyStage(
  host: SubtaskBarrierVerifyHost,
  plan: DispatchPlan,
  activeSubtaskBarrier: Extract<StateEvent, { type: "subtasks_spawned" }>,
): Promise<void> {
  const now = new Date().toISOString();
  const runDirName = host.allocateRunDirName(plan.taskId, "verify");
  const verifyRunId = `run-${plan.taskId}-verify-r${plan.round}-v${plan.contractVersion}`;
  const barrierWorktreePath =
    plan.card.workspace_mode === "git_worktree" ? host.getGitWorktreeDir(plan.taskId) : undefined;
  const barrierRunMeta: RunMeta = {
    schema_version: 1,
    run_id: verifyRunId,
    task_id: plan.taskId,
    stage: "verify",
    ...(plan.stepIndex !== null ? { step_index: plan.stepIndex } : {}),
    round: plan.round,
    role: "verifier",
    contract_version: plan.contractVersion,
    backend_id: "deterministic",
    agent: "kilnd-gate",
    model: "deterministic",
    session_ref: { backendId: "deterministic", sessionId: verifyRunId },
    ...(barrierWorktreePath !== undefined ? { cwd: barrierWorktreePath } : {}),
    ...(activeSubtaskBarrier.base_ref_sha !== undefined
      ? { input_ref: activeSubtaskBarrier.base_ref_sha }
      : {}),
    started_at: now,
  };
  ensureDir(host.store.paths.runDir(plan.taskId, runDirName));
  writeYamlAtomic(host.store.paths.runYaml(plan.taskId, runDirName), barrierRunMeta, RunMetaSchema);
  host.store.appendStateEvent(plan.taskId, {
    type: "running",
    at: now,
    stage: "verify",
    ...(plan.stepIndex !== null ? { step_index: plan.stepIndex } : {}),
    round: plan.round,
    run_id: verifyRunId,
  });
  host.syncCaffeinate();
  host.publishTaskUpdated(plan.taskId, {
    status: "running",
    stage: "verify",
    round: plan.round,
    contractVersion: plan.contractVersion,
  });

  await host.runTrackedStageOperation(plan.taskId, verifyRunId, async (signal) => {
    if (signal.aborted || !host.isRunStillCurrent(plan.taskId, verifyRunId, plan.contractVersion)) {
      host.syncCaffeinate();
      return;
    }

    const card = host.store.readTaskCard(plan.taskId);
    const space = host.store.readSpace(card.space);
    const worktreePath =
      card.workspace_mode === "git_worktree" ? host.getGitWorktreeDir(plan.taskId) : undefined;
    let acceptCwd = host.store.paths.taskDir(plan.taskId);
    let changedPaths: string[] = [];
    let subtaskBaseRef: string | undefined;

    if (card.workspace_mode === "scratch_dir") {
      const parentWsDir = host.store.paths.workspaceDir(plan.taskId);
      ensureDir(parentWsDir);
      for (const childId of activeSubtaskBarrier.child_task_ids) {
        const childWsDir = host.store.paths.workspaceDir(childId);
        if (!fs.existsSync(childWsDir)) continue;
        for (const relPath of collectRelativeFiles(childWsDir)) {
          const src = path.join(childWsDir, relPath);
          const dst = path.join(parentWsDir, relPath);
          ensureDir(path.dirname(dst));
          fs.copyFileSync(src, dst);
        }
      }
      acceptCwd = parentWsDir;
      changedPaths = collectRelativeFiles(parentWsDir);
    } else if (worktreePath && fs.existsSync(worktreePath)) {
      acceptCwd = worktreePath;
      const baseRef = activeSubtaskBarrier.base_ref_sha ?? space?.default_branch ?? "main";
      subtaskBaseRef = baseRef;
      const gitChanges = await inspectGitWorktreeChanges(worktreePath, baseRef);
      changedPaths = gitChanges.changedPaths;
    }

    const scopeCheck = checkScope(changedPaths, card.contract.scope);
    const freezePatterns = space?.freeze_patterns ?? [];
    const baselineSnapshot = host.readSavedFrozenBaseline(plan.taskId, card);
    let frozenFilesChanged: string[] = [];
    if (freezePatterns.length > 0 || baselineSnapshot !== undefined) {
      const frozenCheck = detectFrozenFilesChanged({
        rootDir: acceptCwd,
        freezePatterns,
        acceptCmd: card.contract.accept_cmd,
        baselineHash: card.contract.accept_files_hash,
        changedPaths,
        baselineSnapshot,
      });
      frozenFilesChanged = frozenCheck.frozenFilesChanged;
    }

    const startedMs = Date.now();
    const cmdResult = await runIsolatedCommand(card.contract.accept_cmd, {
      cwd: acceptCwd,
      signal,
    });
    if (
      signal.aborted ||
      !host.isRunStillCurrent(plan.taskId, verifyRunId, card.contract_version)
    ) {
      host.syncCaffeinate();
      return;
    }

    const acceptExitCode = cmdResult.timedOut ? 124 : cmdResult.exitCode;
    const escalatedToL2 = frozenFilesChanged.length > 0 && card.track === "L1";
    const { probesOk, probeResults, gateReport } = await evaluateSubtaskVerifyGate({
      store: host.store,
      taskId: plan.taskId,
      runId: verifyRunId,
      contractVersion: card.contract_version,
      workspaceMode: card.workspace_mode,
      scopeOk: scopeCheck.ok,
      outOfScopePaths: scopeCheck.outOfScopePaths,
      frozenFilesChanged,
      acceptExitCode,
      acceptCwd,
      acceptDurationMs: Date.now() - startedMs,
      escalatedToL2,
      ...(card.contract.invariants && subtaskBaseRef
        ? { invariants: card.contract.invariants, inputRef: subtaskBaseRef, changedPaths }
        : {}),
      signal,
    });
    if (
      signal.aborted ||
      !host.isRunStillCurrent(plan.taskId, verifyRunId, card.contract_version)
    ) {
      host.syncCaffeinate();
      return;
    }
    writeYamlAtomic(
      host.store.paths.gateYaml(plan.taskId, runDirName),
      gateReport,
      GateReportSchema,
    );

    if (escalatedToL2) {
      const escState = host.escalateTrackToL2(plan.taskId, "frozen_files_changed");
      host.publishTaskUpdated(plan.taskId, { contractVersion: escState.contractVersion });
    }

    const latestCard = host.store.readTaskCard(plan.taskId);
    const verifyGuard = { runId: verifyRunId, contractVersion: latestCard.contract_version };
    if (isGateReportPassed(gateReport)) {
      if (worktreePath && fs.existsSync(worktreePath)) {
        await host.commitVerifiedWorktreeChanges(latestCard, worktreePath, plan.round);
      }
      const afterVerify = nextWorkflowStepAfter(
        latestCard,
        plan.stepIndex,
        "verify",
        latestCard.track,
      );
      if (
        afterVerify !== null &&
        (afterVerify.stage === "review" || afterVerify.stage === "accept")
      ) {
        if (
          await host.tryApplyDeterministicFastForward({
            taskId: plan.taskId,
            card: latestCard,
            fromStage: "verify",
            candidateStep: afterVerify,
            gateReport,
            guard: verifyGuard,
          })
        ) {
          return;
        }
      }
      if (
        afterVerify?.stage === "review" &&
        (await tryFastForwardReviewedParentStep({
          host,
          taskId: plan.taskId,
          card: latestCard,
          reviewStep: afterVerify,
          guard: verifyGuard,
        }))
      ) {
        return;
      }
      await host.advanceToNextStage(
        plan.taskId,
        afterVerify?.stage ?? "deliver",
        verifyGuard,
        afterVerify?.stepIndex ?? null,
      );
      return;
    }

    const tailSnippet = formatVerifyFailureTailSnippet({
      stderr: cmdResult.stderr,
      stdout: cmdResult.stdout,
      probesOk,
      probeResults,
    });
    const failQuestion = buildIntegrationVerifyFailureQuestion({
      scopeOk: scopeCheck.ok,
      outOfScopePaths: scopeCheck.outOfScopePaths,
      acceptExitCode,
      probesOk,
      ...(gateReport.invariants_ok !== undefined ? { invariantsOk: gateReport.invariants_ok } : {}),
      tailSnippet,
    });
    const action = decideSubtaskIntegrationVerifyFailure({
      store: host.store,
      parentCard: latestCard,
      parentEvents: host.store.readStateEvents(plan.taskId),
      scopeOk: scopeCheck.ok,
      frozenFilesChanged,
      invariantsOk: gateReport.invariants_ok,
      advisorAvailable: host.isAdvisorConfigured(),
    });
    if (action === "self_heal_implement") {
      appendTaskBoardEntryBestEffort(host.store, plan.taskId, {
        stage: "verify",
        role: "kernel",
        run_id: verifyRunId,
        kind: "gate",
        status: "fail",
        summary: `父卡集成门禁失败 (exit=${acceptExitCode})，自动转入父卡实施自愈修复`,
      });
      const implIdx = findLoopRestartStepIndex(
        latestCard,
        "implement",
        latestCard.track,
        plan.stepIndex,
      );
      await host.advanceToNextStage(plan.taskId, "implement", verifyGuard, implIdx);
      return;
    }
    if (action === "invoke_advisor") {
      assertCanInvokeAdvisor("kernel");
      host.writeAdvisorRequest(
        plan.taskId,
        buildSubtaskIntegrationAdvisorRequest({
          card: latestCard,
          runId: verifyRunId,
          question: failQuestion,
        }),
      );
      await host.advanceToNextStage(plan.taskId, "advise", verifyGuard);
      return;
    }
    host.transitionTaskToWaiting(
      plan.taskId,
      buildSubtaskIntegrationVerifyFailureDecision({
        taskId: plan.taskId,
        runId: verifyRunId,
        contractVersion: latestCard.contract_version,
        question: failQuestion,
      }),
      verifyGuard,
    );
  });
}

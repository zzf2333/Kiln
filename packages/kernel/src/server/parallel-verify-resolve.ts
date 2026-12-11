import fs from "node:fs";
import path from "node:path";
import type { ParallelVerifyPair, RunEvent, RunMeta } from "@kiln/protocol";
import {
  AcceptVerificationReportSchema,
  parseAndValidateReceipt,
  type AcceptVerificationReport,
} from "@kiln/protocol";
import {
  buildAcceptCmdAdvisorRequest,
  buildAcceptCmdErrorDecision,
  buildExhaustedWorkerOrReviewerAdvisorRequest,
  buildParallelStageEscalationDecision,
  isAdHocVerifierCommandErrorAdvisorEligible,
  isStageFailureAdvisorEligible,
} from "./advisor-sovereignty.js";
import { archiveVerifierProbes } from "../gate/index.js";
import type { DispatchPlan } from "../scheduler/index.js";
import {
  assertCanInvokeAdvisor,
  computeReviewerFailureFingerprint,
  computeVerifierFailureFingerprint,
  evaluateReviewerStageOutcome,
  evaluateVerifierFailureOutcome,
  nextTaskStageAfter,
} from "../state/index.js";
import { writeFileAtomic, writeYamlAtomic } from "../store/index.js";
import { validateVerifierEvidenceGate } from "./accept-evidence.js";
import { isConvergenceLimitReason } from "./convergence-guards.js";
import {
  buildStageConvergenceLimitDecision,
  canSalvageRawTokenBreakerRun,
} from "./raw-token-salvage.js";
import type { ParallelVerifyGuard, ParallelVerifyResolveHost } from "./parallel-verify-types.js";
import { readOptionalText } from "./pending-decisions.js";

export type { ParallelVerifyGuard, ParallelVerifyResolveHost };

export async function resolveParallelAcceptAndReviewOutcome(params: {
  host: ParallelVerifyResolveHost;
  plan: DispatchPlan;
  pair: ParallelVerifyPair;
  guard: ParallelVerifyGuard;
  acceptDirName: string;
  reviewDirName: string;
  acceptRunMeta: RunMeta;
  reviewRunMeta: RunMeta;
  acceptMcp: boolean;
  reviewMcp: boolean;
  blackboxCwd: string;
  evidenceDir: string;
  acceptExit: Extract<RunEvent, { kind: "exit" }> | null;
  reviewExit: Extract<RunEvent, { kind: "exit" }> | null;
  acceptRateLimited?: boolean;
  acceptRateLimitDetail?: string;
  reviewRateLimited?: boolean;
  reviewRateLimitDetail?: string;
  reviewStartError?: string;
}): Promise<void> {
  const {
    host,
    plan,
    pair,
    guard,
    acceptDirName,
    reviewDirName,
    acceptRunMeta,
    reviewRunMeta,
    reviewMcp,
    blackboxCwd,
    evidenceDir,
    acceptExit,
    reviewExit,
    acceptRateLimited,
    acceptRateLimitDetail,
    reviewRateLimited,
    reviewRateLimitDetail,
    reviewStartError,
  } = params;
  const taskId = plan.taskId;
  const acceptRunId = acceptRunMeta.run_id;
  const reviewRunId = reviewRunMeta.run_id;
  const latestCard = host.store.readTaskCard(taskId);

  if (acceptExit?.reason === "cancelled") {
    await host.applyStageFailure(
      taskId,
      "accept",
      acceptRunMeta,
      { kind: "runtime_error", message: acceptExit.detail ?? "accept_cancelled" },
      guard,
    );
    return;
  }

  if (
    (acceptExit?.reason === "failed" &&
      !canSalvageRawTokenBreakerRun({
        store: host.store,
        taskId,
        runDirName: acceptDirName,
        runMeta: acceptRunMeta,
        exitEvent: acceptExit,
      })) ||
    (acceptRateLimited && !fs.existsSync(host.store.paths.receiptMd(taskId, acceptDirName)))
  ) {
    await host.handleStageExitFailure(
      taskId,
      acceptDirName,
      acceptRunMeta,
      acceptExit?.detail ?? acceptRateLimitDetail ?? "accept_failed",
      guard,
    );
    return;
  }

  const acceptLoad = await host.readReceiptAndCommitLease(taskId, acceptDirName, acceptRunMeta);
  const leaseExpired = !acceptLoad.ok && acceptLoad.reason === "lease_expired";
  const acceptMutated = await host.detectAdvisorWorkspaceMutation(latestCard, acceptRunId);
  const reviewMutated = await host.detectAdvisorWorkspaceMutation(latestCard, reviewRunId);
  const baselineCheck =
    latestCard.workspace_mode === "git_worktree"
      ? await host.ensureAndCheckAcceptBaseline(latestCard)
      : { mutated: false, baseline: null };
  if ((acceptMutated || reviewMutated || baselineCheck.mutated) && !leaseExpired) {
    await host.blockVerifierWorkspaceMutation({
      taskId,
      card: latestCard,
      runId: acceptRunId,
      runDirName: acceptDirName,
      acceptEntry: { kind: "none" },
      baseline: baselineCheck.baseline,
      guard,
    });
    return;
  }

  if (!acceptLoad.ok) {
    if (acceptLoad.reason === "lease_expired") {
      host.syncCaffeinate();
      return;
    }
    await host.applyStageFailure(
      taskId,
      "accept",
      acceptRunMeta,
      { kind: "schema_invalid", errors: ["Missing verifier RECEIPT.md"] },
      guard,
    );
    return;
  }

  const parsedAccept = parseAndValidateReceipt("verifier", acceptLoad.rawReceipt);
  if (
    !parsedAccept.ok ||
    parsedAccept.frontmatter.run_id !== acceptRunId ||
    parsedAccept.frontmatter.contract_version !== latestCard.contract_version
  ) {
    await host.applyStageFailure(
      taskId,
      "accept",
      acceptRunMeta,
      {
        kind: "schema_invalid",
        errors: parsedAccept.ok
          ? ["Verifier receipt run_id/contract_version mismatch"]
          : parsedAccept.errors,
      },
      guard,
    );
    return;
  }

  const evidencePolicy =
    latestCard.contract.evidence_policy ?? host.store.readSpace(latestCard.space)?.evidence_policy;
  const acceptReport: AcceptVerificationReport = validateVerifierEvidenceGate({
    runId: acceptRunId,
    contractVersion: latestCard.contract_version,
    runStartedAtIso: acceptRunMeta.started_at,
    evidenceDir,
    acceptEntry: { kind: "none" },
    ...(evidencePolicy !== undefined ? { evidencePolicy } : {}),
    receipt: parsedAccept.frontmatter,
    workspaceMutated: false,
    services: [],
    traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
  });
  writeYamlAtomic(
    host.store.paths.runAcceptReportYaml(taskId, acceptDirName),
    acceptReport,
    AcceptVerificationReportSchema,
  );

  let rawReview = host.runRuntime.getAuxiliaryReceipt(reviewRunId)?.rawMarkdown ?? null;
  if (rawReview !== null && !fs.existsSync(host.store.paths.receiptMd(taskId, reviewDirName))) {
    writeFileAtomic(host.store.paths.receiptMd(taskId, reviewDirName), `${rawReview.trim()}\n`);
  }
  if (rawReview === null) {
    rawReview = readOptionalText(host.store.paths.receiptMd(taskId, reviewDirName));
  }
  if (rawReview === null && reviewStartError === undefined) {
    rawReview = host.tryMaterializeReadOnlyReceiptFromMessages(
      taskId,
      reviewDirName,
      reviewRunMeta,
      reviewMcp,
    );
  }

  const parsedReview =
    rawReview !== null && reviewExit?.reason !== "cancelled"
      ? parseAndValidateReceipt("reviewer", rawReview)
      : { ok: false as const, errors: [reviewStartError ?? "Missing reviewer RECEIPT.md"] };

  const reviewFailedDetail =
    reviewStartError ??
    (reviewExit?.reason === "failed"
      ? (reviewExit.detail ?? "review_failed")
      : (reviewRateLimitDetail ?? null));
  const acceptPassed = parsedAccept.frontmatter.verdict === "pass" && acceptReport.gate_ok;
  const hasValidReview =
    parsedReview.ok &&
    parsedReview.frontmatter.run_id === reviewRunId &&
    parsedReview.frontmatter.contract_version === latestCard.contract_version;
  const isReviewRateLimited =
    !hasValidReview &&
    (Boolean(reviewRateLimited) ||
      (reviewFailedDetail !== null &&
        /\b429\b|rate[_ -]?limit|too many requests|quota exceeded/i.test(reviewFailedDetail)));
  if (isReviewRateLimited) {
    writeFileAtomic(
      path.join(host.store.paths.runDir(taskId, reviewDirName), "RATE_LIMITED"),
      `${new Date().toISOString()}\n`,
    );
    host.scheduler.markRateLimited(
      {
        backendId: reviewRunMeta.backend_id,
        agent: reviewRunMeta.agent,
        model: reviewRunMeta.model,
      },
      host.rateLimitCooldownMs,
    );
    if (acceptPassed) {
      await host.advanceToNextStage(taskId, "review", guard, pair.reviewStepIndex);
      return;
    }
  } else if (!hasValidReview && reviewFailedDetail !== null) {
    if (acceptPassed) {
      await host.handleStageExitFailure(
        taskId,
        reviewDirName,
        reviewRunMeta,
        reviewFailedDetail,
        guard,
      );
      return;
    }
    if (/model|auth|api[_ -]?key|unauthorized|forbidden/i.test(reviewFailedDetail)) {
      await host.handleStageExitFailure(
        taskId,
        reviewDirName,
        { ...reviewRunMeta, stage: "accept", step_index: pair.acceptStepIndex },
        reviewFailedDetail,
        guard,
      );
      return;
    }
  }

  if (!acceptPassed && parsedAccept.frontmatter.verdict === "fail") {
    const cmdErr = await host.detectVerifierCommandExecutionError({
      taskId,
      runDirName: acceptDirName,
      card: latestCard,
      runCwd: blackboxCwd,
    });
    if (cmdErr !== null) {
      if (
        isAdHocVerifierCommandErrorAdvisorEligible(
          cmdErr.command,
          latestCard.contract.accept_cmd,
        ) &&
        host.canInvokeAdvisorForTask(taskId, latestCard, "accept", acceptRunId)
      ) {
        assertCanInvokeAdvisor("kernel");
        host.writeAdvisorRequest(
          taskId,
          buildAcceptCmdAdvisorRequest({
            card: latestCard,
            runId: acceptRunId,
            command: cmdErr.command,
            exitCode: cmdErr.exit_code ?? null,
            detail: cmdErr.detail,
          }),
        );
        await host.advanceToNextStage(taskId, "advise", guard);
        return;
      }
      const blockedReport = AcceptVerificationReportSchema.parse({
        ...acceptReport,
        verdict: "blocked",
        gate_ok: false,
        rejection_reasons: Array.from(
          new Set([...acceptReport.rejection_reasons, "accept_command_execution_error"]),
        ),
        command_error: cmdErr,
      });
      writeYamlAtomic(
        host.store.paths.runAcceptReportYaml(taskId, acceptDirName),
        blockedReport,
        AcceptVerificationReportSchema,
      );
      host.transitionTaskToWaiting(
        taskId,
        buildAcceptCmdErrorDecision({
          taskId,
          runId: acceptRunId,
          contractVersion: latestCard.contract_version,
          command: cmdErr.command,
          exitCode: cmdErr.exit_code ?? null,
          detail: cmdErr.detail,
        }),
        guard,
      );
      return;
    }
    if (
      Array.isArray(parsedAccept.frontmatter.probe_files) &&
      parsedAccept.frontmatter.probe_files.length > 0
    ) {
      archiveVerifierProbes({
        store: host.store,
        taskId,
        runDirName: acceptDirName,
        runId: acceptRunId,
        contractVersion: latestCard.contract_version,
        runStartedAtIso: acceptRunMeta.started_at,
        probeFiles: parsedAccept.frontmatter.probe_files,
      });
    }
  }

  const revCounts = host.computeStageCounters(taskId, latestCard, "review", reviewRunId);
  const revConsec =
    parsedReview.ok &&
    parsedReview.frontmatter.run_id === reviewRunId &&
    parsedReview.frontmatter.contract_version === latestCard.contract_version
      ? host.computeConsecutiveSameReviewerFailureCount(
          taskId,
          latestCard,
          reviewRunId,
          parsedReview.frontmatter,
          parsedReview.body,
        )
      : 0;
  const reviewDecision = evaluateReviewerStageOutcome(
    latestCard,
    parsedReview,
    revCounts.counters,
    {
      triageAttempted: revCounts.triageAttempted,
      consecutiveSameFailureCount: revConsec,
      advisorAvailable: host.isAdvisorConfigured(),
    },
  );
  const reviewPassed =
    parsedReview.ok &&
    parsedReview.frontmatter.run_id === reviewRunId &&
    parsedReview.frontmatter.contract_version === latestCard.contract_version &&
    (reviewDecision.action === "advance_stage" ||
      (pair.reviewNode.on_fail === "continue" &&
        reviewDecision.reason !== "max_tokens_exceeded" &&
        reviewDecision.reason !== "max_raw_tokens_exceeded"));

  if (acceptPassed && reviewPassed) {
    const nextStage =
      pair.afterReviewStep?.stage ??
      nextTaskStageAfter(latestCard, "review", latestCard.track) ??
      "deliver";
    await host.advanceToNextStage(
      taskId,
      nextStage,
      guard,
      pair.afterReviewStep?.stepIndex ?? null,
    );
    return;
  }

  if (!acceptPassed) {
    if (parsedAccept.frontmatter.verdict === "pass" && !acceptReport.gate_ok) {
      const missingEvidencePaths = acceptReport.evidence_files
        .filter((ev) => !ev.valid)
        .map((ev) => `${ev.rel_path}${ev.error ? ` (${ev.error})` : ""}`);
      await host.applyStageFailure(
        taskId,
        "accept",
        acceptRunMeta,
        { kind: "schema_invalid", errors: acceptReport.rejection_reasons },
        guard,
        {
          missingEvidencePaths,
          ...(acceptReport.evidence_policy !== undefined
            ? { evidencePolicy: acceptReport.evidence_policy }
            : {}),
          requireEvidenceGuidance:
            missingEvidencePaths.length > 0 ||
            acceptReport.rejection_reasons.includes("missing_visual_evidence") ||
            acceptReport.rejection_reasons.includes("missing_evidence_artifacts"),
        },
      );
      return;
    }
    const accCounts = host.computeStageCounters(taskId, latestCard, "accept", acceptRunId);
    const accConsec = host.computeConsecutiveSameVerifierFailureCount(
      taskId,
      latestCard,
      acceptRunId,
      parsedAccept.frontmatter,
      parsedAccept.body,
    );
    const acceptDecision = evaluateVerifierFailureOutcome(
      latestCard,
      parsedAccept.frontmatter,
      accCounts.counters,
      {
        triageAttempted: accCounts.triageAttempted,
        consecutiveSameFailureCount: accConsec,
        advisorAvailable: host.isAdvisorConfigured(),
      },
    );
    if (acceptDecision.action === "invoke_advisor") {
      assertCanInvokeAdvisor("kernel");
      const fp =
        computeVerifierFailureFingerprint(parsedAccept.frontmatter, parsedAccept.body) ??
        acceptDecision.reason;
      host.writeAdvisorRequest(taskId, {
        schema_version: 1,
        contract_version: latestCard.contract_version,
        trigger: "stuck_same_failure",
        source_stage: "accept",
        source_run_id: acceptRunId,
        source_role: "verifier",
        category:
          acceptDecision.reason === "accept_rounds_exceeded" ? "design_tradeoff" : "stuck_loop",
        reason: acceptDecision.reason,
        question: `任务 "${latestCard.title}" 真实验收未通过且触发升级条件（${acceptDecision.reason}），请裁决收敛方向。`,
        options: [],
        failure_fingerprint: fp,
        consecutive_failures: accConsec,
        created_at: new Date().toISOString(),
      });
      await host.advanceToNextStage(taskId, "advise", guard);
      return;
    }
    if (acceptDecision.action === "invoke_triage" && host.isExplicitRosterRoleEnabled("triage")) {
      await host.advanceToNextStage(taskId, "triage", guard);
      return;
    }
    if (acceptDecision.action === "wait_human" || acceptDecision.action === "invoke_triage") {
      if (isConvergenceLimitReason(acceptDecision.reason)) {
        host.transitionTaskToWaiting(
          taskId,
          buildStageConvergenceLimitDecision({
            store: host.store,
            taskId,
            card: latestCard,
            stage: acceptDecision.reason === "max_raw_tokens_exceeded" ? "implement" : "accept",
            reason: acceptDecision.reason,
            runId: acceptRunId,
            totalRawTokens: accCounts.counters.totalRawTokens,
            lifetimeImplementRounds: accCounts.counters.totalImplementRounds,
          }),
          guard,
        );
        return;
      }
      host.transitionTaskToWaiting(
        taskId,
        buildParallelStageEscalationDecision({
          taskId,
          runId: acceptRunId,
          contractVersion: latestCard.contract_version,
          reason: acceptDecision.reason,
          stage: "accept",
          title: latestCard.title,
          totalTokens: accCounts.counters.totalTokens,
          maxTokens: latestCard.limits.max_tokens,
        }),
        guard,
      );
      return;
    }
  }

  if (acceptPassed && !reviewPassed && reviewDecision.action === "retry_stage") {
    await host.advanceToNextStage(taskId, "review", guard, pair.reviewStepIndex);
    return;
  }

  if (acceptPassed && !reviewPassed && reviewDecision.action === "invoke_advisor") {
    assertCanInvokeAdvisor("kernel");
    const fp = parsedReview.ok
      ? (computeReviewerFailureFingerprint(parsedReview.frontmatter, parsedReview.body) ??
        reviewDecision.reason)
      : reviewDecision.reason;
    host.writeAdvisorRequest(taskId, {
      schema_version: 1,
      contract_version: latestCard.contract_version,
      trigger: "review_deadlock",
      source_stage: "review",
      source_run_id: reviewRunId,
      source_role: "reviewer",
      category:
        reviewDecision.reason === "review_rounds_exceeded" ? "design_tradeoff" : "stuck_loop",
      reason: reviewDecision.reason,
      question: `任务 "${latestCard.title}" 独立审查未能放行（${reviewDecision.reason}），请裁决收敛方向。`,
      options: [],
      failure_fingerprint: fp,
      consecutive_failures: revConsec,
      created_at: new Date().toISOString(),
    });
    await host.advanceToNextStage(taskId, "advise", guard);
    return;
  }

  if (
    !reviewPassed &&
    reviewDecision.action === "invoke_triage" &&
    host.isExplicitRosterRoleEnabled("triage")
  ) {
    await host.advanceToNextStage(taskId, "triage", guard);
    return;
  }

  if (
    acceptPassed &&
    !reviewPassed &&
    !parsedReview.ok &&
    (reviewDecision.action === "wait_human" || reviewDecision.action === "invoke_triage") &&
    isStageFailureAdvisorEligible({
      stage: "review",
      reason: reviewDecision.reason,
      receiptBlocked: /Missing .*RECEIPT\.md/i.test(reviewDecision.reason),
      hasMissingEvidence: false,
    }) &&
    host.canInvokeAdvisorForTask(taskId, latestCard, "review", reviewRunId) &&
    !host.hasPriorReviewerAdviseInCycle(taskId, latestCard, reviewRunId)
  ) {
    assertCanInvokeAdvisor("kernel");
    host.writeAdvisorRequest(
      taskId,
      buildExhaustedWorkerOrReviewerAdvisorRequest({
        card: latestCard,
        stage: "review",
        runId: reviewRunId,
        role: "reviewer",
        reason: reviewDecision.reason,
      }),
    );
    await host.advanceToNextStage(taskId, "advise", guard);
    return;
  }

  if (
    !reviewPassed &&
    (reviewDecision.action === "wait_human" || reviewDecision.action === "invoke_triage")
  ) {
    if (isConvergenceLimitReason(reviewDecision.reason)) {
      host.transitionTaskToWaiting(
        taskId,
        buildStageConvergenceLimitDecision({
          store: host.store,
          taskId,
          card: latestCard,
          stage:
            hasValidReview && reviewDecision.reason === "max_raw_tokens_exceeded"
              ? "implement"
              : "review",
          reason: reviewDecision.reason,
          runId: reviewRunId,
          totalRawTokens: revCounts.counters.totalRawTokens,
          lifetimeImplementRounds: revCounts.counters.totalImplementRounds,
        }),
        guard,
      );
      return;
    }
    host.transitionTaskToWaiting(
      taskId,
      buildParallelStageEscalationDecision({
        taskId,
        runId: reviewRunId,
        contractVersion: latestCard.contract_version,
        reason: reviewDecision.reason,
        stage: "review",
        title: latestCard.title,
        totalTokens: revCounts.counters.totalTokens,
        maxTokens: latestCard.limits.max_tokens,
      }),
      guard,
    );
    return;
  }

  const restartIdx = host.resolveImplementReworkStepIndex(
    taskId,
    latestCard,
    pair.restartImplementStepIndex,
    latestCard.track,
  );
  await host.advanceToNextStage(taskId, "implement", guard, restartIdx);
}

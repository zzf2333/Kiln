import { randomUUID } from "node:crypto";
import {
  RunMetaSchema,
  type BackendCapabilities,
  type BackendIsolationMode,
  type ParallelVerifyPair,
  type RunEvent,
  type RunMeta,
  type SessionRef,
} from "@kiln/protocol";
import {
  FullAccessOnlyProviderError,
  IneligibleRoleAgentError,
  assertRoleAgentEligible,
  isReadOnlyRole,
  type BackendRunSpec,
  type ExecutionBackend,
  type RunAttachmentInput,
} from "../backend/index.js";
import {
  cleanupVerifierBlackboxWorkspace,
  prepareVerifierBlackboxWorkspace,
} from "../gate/index.js";
import type { DispatchPlan, ResolvedRoleAssignment } from "../scheduler/index.js";
import { ensureDir, writeFileAtomic, writeYamlAtomic } from "../store/index.js";

import { resolveRunAttachmentInputs } from "./attachments.js";
import { shouldPreferSequentialAcceptBeforeReview } from "./accept-guidance.js";
import { recordParallelVerifyBoardOutcomes } from "./orchestrator-board-log.js";
import { resolveParallelAcceptAndReviewOutcome } from "./parallel-verify-resolve.js";
import { resolveServerRunIsolation } from "./run-dispatch-policy.js";
import {
  buildParallelMcpMount,
  isParallelRateLimitErrorMessage as isRateLimitErrorMessage,
  resolveReviewPeerAssignment,
  type ParallelVerifyGuard,
  type ParallelVerifyHost,
} from "./parallel-verify-types.js";

export type { ParallelVerifyHost };

export async function dispatchParallelAcceptReviewStageRun(
  host: ParallelVerifyHost,
  plan: DispatchPlan,
  acceptAssign: ResolvedRoleAssignment,
  pair: ParallelVerifyPair,
): Promise<boolean> {
  const ep =
    plan.card.contract.evidence_policy ?? host.store.readSpace(plan.card.space)?.evidence_policy;
  if (
    shouldPreferSequentialAcceptBeforeReview({
      card: plan.card,
      ...(ep !== undefined ? { evidencePolicy: ep } : {}),
    })
  ) {
    return false;
  }

  const reviewAssign = resolveReviewPeerAssignment(host, plan, pair, acceptAssign);
  if (!reviewAssign) return false;

  const acceptBackend = await host.findBackendWithAgent(acceptAssign.backendId, acceptAssign.agent);
  const reviewBackend = await host.findBackendWithAgent(reviewAssign.backendId, reviewAssign.agent);
  if (!acceptBackend || !reviewBackend) return false;

  const acceptCaps = await acceptBackend.capabilities(acceptAssign.agent).catch(() => null);
  const reviewCaps = await reviewBackend.capabilities(reviewAssign.agent).catch(() => null);
  if (!acceptCaps || !reviewCaps) return false;
  try {
    assertRoleAgentEligible("verifier", acceptAssign.agent, acceptCaps);
    assertRoleAgentEligible("reviewer", reviewAssign.agent, reviewCaps);
  } catch {
    return false;
  }

  const workspace = await host.prepareWorkspaceForPlan(plan.card, "accept");
  if (plan.card.workspace_mode === "git_worktree") {
    const baselineCheck = await host.ensureAndCheckAcceptBaseline(plan.card);
    if (baselineCheck.mutated) {
      const priorAccept = host
        .listTaskRunDirs(plan.taskId)
        .filter(
          (r) => r.meta?.stage === "accept" && r.meta.contract_version === plan.contractVersion,
        )
        .at(-1);
      await host.blockVerifierWorkspaceMutation({
        taskId: plan.taskId,
        card: plan.card,
        runId:
          priorAccept?.meta?.run_id ??
          `precheck-${plan.taskId}-accept-r${plan.round}-v${plan.contractVersion}`,
        runDirName: priorAccept?.dirName ?? null,
        acceptEntry: { kind: "none" },
        baseline: baselineCheck.baseline,
      });
      host.syncCaffeinate();
      return true;
    }
  }

  const acceptDirName = host.allocateRunDirName(plan.taskId, "accept");
  const acceptRunId = `run-${plan.taskId}-accept-r${plan.round}-v${plan.contractVersion}-${randomUUID().slice(0, 6)}`;
  const reviewRunId = `run-${plan.taskId}-review-r${plan.round}-v${plan.contractVersion}-${randomUUID().slice(0, 6)}`;
  const now = new Date().toISOString();
  const guard: ParallelVerifyGuard = { runId: acceptRunId, contractVersion: plan.contractVersion };

  const blackbox =
    plan.card.workspace_mode === "git_worktree"
      ? prepareVerifierBlackboxWorkspace({
          worktreePath: workspace.cwd,
          runDirPath: host.store.paths.runDir(plan.taskId, acceptDirName),
          acceptEntryKind: "none",
        })
      : { cwd: workspace.cwd, isolated: false };

  const evidenceDir = host.store.paths.runEvidenceDir(plan.taskId, acceptDirName);
  ensureDir(evidenceDir);

  const acceptHandoff = host.buildHandoffPayload({
    card: plan.card,
    runId: acceptRunId,
    runDirName: acceptDirName,
    stage: "accept",
    round: plan.round,
    role: "verifier",
    cwd: blackbox.cwd,
    inputRef: workspace.inputRef,
    mcpEnabled: acceptCaps.mcpInjection,
    ...(acceptAssign.rosterRoleId !== undefined ? { rosterRoleId: acceptAssign.rosterRoleId } : {}),
    ...(acceptAssign.stepLabel !== undefined ? { stepLabel: acceptAssign.stepLabel } : {}),
    ...(acceptAssign.customInstructions !== undefined
      ? { customInstructions: acceptAssign.customInstructions }
      : {}),
    acceptEnvContext: { entryKind: "none", evidenceDir, blackboxIsolated: blackbox.isolated },
  });

  if (!host.isDispatchPlanStillRunnable(plan)) {
    cleanupVerifierBlackboxWorkspace(host.store.paths.runDir(plan.taskId, acceptDirName));
    return true;
  }

  const acceptIso = resolveServerRunIsolation({
    store: host.store,
    backend: acceptBackend,
    agent: acceptAssign.agent,
    capabilities: acceptCaps,
    defaultMode: "headless_clean",
  });
  const reviewIso = resolveServerRunIsolation({
    store: host.store,
    backend: reviewBackend,
    agent: reviewAssign.agent,
    capabilities: reviewCaps,
    defaultMode: "headless_clean",
  });

  const acceptRunMeta: RunMeta = {
    schema_version: 1,
    run_id: acceptRunId,
    task_id: plan.taskId,
    stage: "accept",
    step_index: pair.acceptStepIndex,
    round: plan.round,
    role: "verifier",
    ...(acceptAssign.rosterRoleId !== undefined ? { roster_role: acceptAssign.rosterRoleId } : {}),
    contract_version: plan.contractVersion,
    backend_id: acceptBackend.backendId,
    agent: acceptAssign.agent,
    model: acceptAssign.model,
    session_ref: { backendId: acceptBackend.backendId, sessionId: `pending-${acceptRunId}` },
    session_continuity: "cold",
    isolation_mode: acceptIso.mode,
    isolation_status: acceptIso.status,
    cwd: blackbox.cwd,
    ...(workspace.inputRef !== undefined ? { input_ref: workspace.inputRef } : {}),
    started_at: now,
  };

  const leaseRes = host.store.persistRunBeforeDispatch(
    acceptRunMeta,
    acceptDirName,
    acceptHandoff.fullMarkdown,
  );
  if (!leaseRes.acquired) {
    cleanupVerifierBlackboxWorkspace(host.store.paths.runDir(plan.taskId, acceptDirName));
    return true;
  }

  const reviewDirName = host.allocateRunDirName(plan.taskId, "review");
  const cumulative = await host.collectCumulativeChangeInfo({
    taskId: plan.taskId,
    card: plan.card,
    cwd: workspace.cwd,
    inputRef: workspace.inputRef,
  });
  const reviewHandoff = host.buildHandoffPayload({
    card: plan.card,
    runId: reviewRunId,
    runDirName: reviewDirName,
    stage: "review",
    round: plan.round,
    role: "reviewer",
    cwd: workspace.cwd,
    inputRef: workspace.inputRef,
    mcpEnabled: reviewCaps.mcpInjection,
    ...(reviewAssign.rosterRoleId !== undefined ? { rosterRoleId: reviewAssign.rosterRoleId } : {}),
    ...(reviewAssign.stepLabel !== undefined ? { stepLabel: reviewAssign.stepLabel } : {}),
    ...(reviewAssign.customInstructions !== undefined
      ? { customInstructions: reviewAssign.customInstructions }
      : {}),
    cumulativeDiffStat: cumulative.diffStat,
  });

  const reviewDirective = reviewCaps.mcpInjection
    ? "如需退回请直接通过 `wb_submit_receipt` 提交 `verdict: changes_requested`，勿调用 `wb_ask_decision`。"
    : "请按 HANDOFF 中的只读无 MCP 约定直接在最终回复正文输出完整回执（如退回请设 `verdict: changes_requested`），勿尝试写盘或调用 `wb_ask_decision`。";
  const reviewPrompt = `${reviewHandoff.fullMarkdown}\n\n- （当前处于并行协同验收与审查模式：${reviewDirective}）\n`;
  const reviewRunMeta: RunMeta = {
    schema_version: 1,
    run_id: reviewRunId,
    task_id: plan.taskId,
    stage: "review",
    step_index: pair.reviewStepIndex,
    round: plan.round,
    role: "reviewer",
    ...(reviewAssign.rosterRoleId !== undefined ? { roster_role: reviewAssign.rosterRoleId } : {}),
    contract_version: plan.contractVersion,
    backend_id: reviewBackend.backendId,
    agent: reviewAssign.agent,
    model: reviewAssign.model,
    session_ref: { backendId: reviewBackend.backendId, sessionId: `pending-${reviewRunId}` },
    session_continuity: "cold",
    isolation_mode: reviewIso.mode,
    isolation_status: reviewIso.status,
    cwd: workspace.cwd,
    ...(workspace.inputRef !== undefined ? { input_ref: workspace.inputRef } : {}),
    started_at: now,
  };
  writeYamlAtomic(
    host.store.paths.runYaml(plan.taskId, reviewDirName),
    reviewRunMeta,
    RunMetaSchema,
  );
  writeFileAtomic(host.store.paths.handoffMd(plan.taskId, reviewDirName), reviewPrompt);

  host.runRuntime.setAuxiliaryReceipt(reviewRunId, {
    taskId: plan.taskId,
    contractVersion: plan.contractVersion,
  });

  if (plan.card.workspace_mode === "git_worktree") {
    const preDirtySig = await host.computeWorktreeDirtySignature(workspace.cwd);
    host.runRuntime.setAdvisorPreRunDirtySig(acceptRunId, preDirtySig);
    host.runRuntime.setAdvisorPreRunDirtySig(reviewRunId, preDirtySig);
  }

  host.syncCaffeinate();
  host.publishTaskUpdated(plan.taskId, {
    status: "running",
    stage: "accept",
    round: plan.round,
    contractVersion: plan.contractVersion,
  });

  const opAbortController = new AbortController();
  const signal = opAbortController.signal;

  const runPromise = (async () => {
    const startedSessions: Array<{ backend: ExecutionBackend; sessionRef: SessionRef }> = [];
    const attachments: RunAttachmentInput[] = resolveRunAttachmentInputs(host.store, {
      kind: "task",
      taskId: plan.taskId,
    });
    const buildSpec = (
      rId: string,
      role: "verifier" | "reviewer",
      assign: ResolvedRoleAssignment,
      caps: BackendCapabilities,
      cwd: string,
      prompt: string,
      isolationMode: BackendIsolationMode,
    ): BackendRunSpec => ({
      runId: rId,
      taskId: plan.taskId,
      role,
      agent: assign.agent,
      model: assign.model,
      ...(assign.reasoningEffort !== undefined ? { reasoningEffort: assign.reasoningEffort } : {}),
      cwd,
      prompt,
      freshContext: true,
      allowFullAccessFallback: assign.allowFullAccessFallback,
      readOnly: isReadOnlyRole(role),
      isolationMode,
      ...(caps.mcpInjection
        ? {
            mcpServers: buildParallelMcpMount(host, {
              taskId: plan.taskId,
              runId: rId,
              role,
              contractVersion: plan.contractVersion,
            }),
          }
        : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });

    const acceptSpec = buildSpec(
      acceptRunId,
      "verifier",
      acceptAssign,
      acceptCaps,
      blackbox.cwd,
      acceptHandoff.fullMarkdown,
      acceptIso.mode,
    );
    const reviewSpec = buildSpec(
      reviewRunId,
      "reviewer",
      reviewAssign,
      reviewCaps,
      workspace.cwd,
      reviewPrompt,
      reviewIso.mode,
    );

    const startOne = async (
      backend: ExecutionBackend,
      spec: BackendRunSpec,
      dirName: string,
      meta: RunMeta,
      assign: ResolvedRoleAssignment,
    ): Promise<{ sessionRef: SessionRef | null; error?: string; rateLimited?: boolean }> => {
      host.incrementStartingBackend(1);
      try {
        const sRef = await backend.start(spec);
        if (
          signal.aborted ||
          host.isStopped() ||
          !host.isRunStillCurrent(plan.taskId, acceptRunId, plan.contractVersion)
        ) {
          await backend.cancel(sRef).catch(() => {});
          return { sessionRef: null, error: "aborted_after_start" };
        }
        startedSessions.push({ backend, sessionRef: sRef });
        host.auxiliaryActiveHandles.set(`${backend.backendId}:${sRef.sessionId}`, {
          taskId: plan.taskId,
          runId: meta.run_id,
          role: meta.role,
          backend,
          sessionRef: sRef,
          lastEventAtMs: host.nowMs(),
        });
        writeYamlAtomic(
          host.store.paths.runYaml(plan.taskId, dirName),
          { ...meta, session_ref: sRef },
          RunMetaSchema,
        );
        return { sessionRef: sRef };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isPolicy =
          err instanceof FullAccessOnlyProviderError || err instanceof IneligibleRoleAgentError;
        const rateLimited = !isPolicy && isRateLimitErrorMessage(msg);
        if (rateLimited) {
          host.scheduler.markRateLimited(
            { backendId: backend.backendId, agent: assign.agent, model: assign.model },
            host.rateLimitCooldownMs,
          );
        }
        return { sessionRef: null, error: msg, ...(rateLimited ? { rateLimited: true } : {}) };
      } finally {
        host.incrementStartingBackend(-1);
        host.flushDeferredApprovals();
      }
    };

    const consumeOne = async (
      backend: ExecutionBackend,
      sessionRef: SessionRef,
      dirName: string,
      meta: RunMeta,
      assign: ResolvedRoleAssignment,
    ): Promise<{
      exit: Extract<RunEvent, { kind: "exit" }> | null;
      rateLimited: boolean;
      rateLimitDetail?: string;
    }> => {
      let exitEv: Extract<RunEvent, { kind: "exit" }> | null = null;
      let rateLimited = false;
      let rateLimitDetail: string | undefined;
      const auxKey = `${backend.backendId}:${sessionRef.sessionId}`;
      try {
        for await (const ev of backend.events(sessionRef)) {
          if (signal.aborted) break;
          const auxEntry = host.auxiliaryActiveHandles.get(auxKey);
          if (auxEntry) auxEntry.lastEventAtMs = host.nowMs();
          if (ev.kind === "message" && ev.delta) {
            host.rateTracker.recordDelta({ taskId: plan.taskId, text: ev.text });
          } else if (ev.kind === "thinking" && ev.chars && ev.chars > 0) {
            host.rateTracker.recordCharDelta({ taskId: plan.taskId, chars: ev.chars });
          }
          if (ev.kind === "rate_limited") {
            const cooldownMs =
              ev.retryAfterSec !== undefined &&
              Number.isFinite(ev.retryAfterSec) &&
              ev.retryAfterSec > 0
                ? Math.round(ev.retryAfterSec * 1_000)
                : host.rateLimitCooldownMs;
            rateLimited = true;
            rateLimitDetail = ev.detail ?? rateLimitDetail ?? "429 rate limited";
            host.scheduler.markRateLimited(
              { backendId: backend.backendId, agent: assign.agent, model: assign.model },
              cooldownMs,
            );
            const untilIso =
              host.providerHealth?.recordRateLimit(ev.provider, {
                ...(ev.retryAfterSec !== undefined ? { retryAfterSec: ev.retryAfterSec } : {}),
                defaultCooldownMs: cooldownMs,
                ...(ev.until !== undefined ? { until: ev.until } : {}),
                ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
              }) ?? ev.until;
            host.sseHub.publish({
              type: "provider.status",
              providerId: ev.provider,
              status: "cooldown",
              ...(untilIso !== undefined ? { cooldownUntil: untilIso } : {}),
              ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
              at: ev.at,
            });
          }
          host.store.recordRunEvent(plan.taskId, dirName, ev);
          host.sseHub.publish({
            type: "run.event",
            taskId: plan.taskId,
            runId: meta.run_id,
            event: ev,
          });
          if (ev.kind === "exit") {
            exitEv = ev;
            if (ev.reason === "failed" && ev.detail && isRateLimitErrorMessage(ev.detail)) {
              rateLimited = true;
              rateLimitDetail ??= ev.detail;
              host.scheduler.markRateLimited(
                { backendId: backend.backendId, agent: assign.agent, model: assign.model },
                host.rateLimitCooldownMs,
              );
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isRateLimitErrorMessage(msg)) {
          rateLimited = true;
          rateLimitDetail ??= msg;
        }
        exitEv = { kind: "exit", at: new Date().toISOString(), reason: "failed", detail: msg };
      }
      return {
        exit: exitEv,
        rateLimited,
        ...(rateLimitDetail !== undefined ? { rateLimitDetail } : {}),
      };
    };

    try {
      const [acceptStart, reviewStart] = await Promise.all([
        startOne(acceptBackend, acceptSpec, acceptDirName, acceptRunMeta, acceptAssign),
        startOne(reviewBackend, reviewSpec, reviewDirName, reviewRunMeta, reviewAssign),
      ]);

      if (
        signal.aborted ||
        host.isStopped() ||
        !host.isRunStillCurrent(plan.taskId, acceptRunId, plan.contractVersion)
      ) {
        return;
      }

      if (!acceptStart.sessionRef) {
        await host.handleStageExitFailure(
          plan.taskId,
          acceptDirName,
          acceptRunMeta,
          acceptStart.error ?? "accept_start_failed",
          guard,
        );
        return;
      }

      const [acceptRes, reviewRes] = await Promise.all([
        consumeOne(
          acceptBackend,
          acceptStart.sessionRef,
          acceptDirName,
          acceptRunMeta,
          acceptAssign,
        ),
        reviewStart.sessionRef
          ? consumeOne(
              reviewBackend,
              reviewStart.sessionRef,
              reviewDirName,
              reviewRunMeta,
              reviewAssign,
            )
          : Promise.resolve({
              exit: null,
              rateLimited: reviewStart.rateLimited === true,
              ...(reviewStart.error !== undefined ? { rateLimitDetail: reviewStart.error } : {}),
            }),
      ]);

      if (
        signal.aborted ||
        host.isStopped() ||
        !host.isRunStillCurrent(plan.taskId, acceptRunId, plan.contractVersion)
      ) {
        return;
      }

      await resolveParallelAcceptAndReviewOutcome({
        host,
        plan,
        pair,
        guard,
        acceptDirName,
        reviewDirName,
        acceptRunMeta,
        reviewRunMeta,
        acceptMcp: acceptCaps.mcpInjection === true,
        reviewMcp: reviewCaps.mcpInjection === true,
        blackboxCwd: blackbox.cwd,
        evidenceDir,
        acceptExit: acceptRes.exit,
        reviewExit: reviewRes.exit,
        acceptRateLimited: acceptRes.rateLimited,
        ...(acceptRes.rateLimitDetail !== undefined
          ? { acceptRateLimitDetail: acceptRes.rateLimitDetail }
          : {}),
        reviewRateLimited: reviewRes.rateLimited,
        ...(reviewRes.rateLimitDetail !== undefined
          ? { reviewRateLimitDetail: reviewRes.rateLimitDetail }
          : {}),
        ...(reviewStart.error !== undefined ? { reviewStartError: reviewStart.error } : {}),
      });
      recordParallelVerifyBoardOutcomes({
        store: host.store,
        taskId: plan.taskId,
        acceptDirName,
        reviewDirName,
        acceptRunMeta,
        reviewRunMeta,
      });
    } finally {
      cleanupVerifierBlackboxWorkspace(host.store.paths.runDir(plan.taskId, acceptDirName));
      host.runRuntime.deleteAuxiliaryReceipt(reviewRunId);
      for (const { backend, sessionRef } of startedSessions) {
        host.auxiliaryActiveHandles.delete(`${backend.backendId}:${sessionRef.sessionId}`);
        await backend.cancel(sessionRef).catch(() => {});
      }
      if (host.inFlightOperations.get(plan.taskId)?.runId === acceptRunId) {
        host.inFlightOperations.delete(plan.taskId);
      }
      if (!signal.aborted) {
        host.runRuntime.deleteAdvisorPreRunDirtySig(acceptRunId);
        host.runRuntime.deleteAdvisorPreRunDirtySig(reviewRunId);
      }
    }
  })();

  host.inFlightOperations.set(plan.taskId, {
    runId: acceptRunId,
    abortController: opAbortController,
    promise: runPromise,
  });
  return true;
}

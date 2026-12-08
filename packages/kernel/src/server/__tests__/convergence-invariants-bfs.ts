import fs from "node:fs";
import path from "node:path";
import {
  GateReportSchema,
  RunMetaSchema,
  parseAndValidateReceipt,
  type GateReport,
} from "@kiln/protocol";
import {
  checkCircuitBreaker,
  evaluateReviewerStageOutcome,
  evaluateVerifierFailureOutcome,
  evaluateWorkerStageOutcome,
  handleExecutionFailure,
  isLifetimeImplementLimitExceeded,
  isRawTokenLimitExceeded,
  type StageCounters,
} from "../../state/index.js";
import type { KilnStore } from "../../store/index.js";
import { buildGateFailureDeltaSummary } from "../accept-guidance.js";
import {
  buildPreDispatchConvergenceGuardDecision,
  evaluateStreamingUsageGuard,
} from "../convergence-guards.js";
import { resolveWorkerDropboxReceiptPath, syncWorkerDropboxReceipt } from "../receipt-dropbox.js";
import {
  makeConvergenceCard,
  makeInvalidWorkerReceipt,
  makeValidWorkerReceipt,
} from "./convergence-invariants-helpers.js";

export interface ConvergenceBfsConfig {
  mutateInv1IgnoreDropbox?: boolean;
  mutateInv2DropSchemaErrors?: boolean;
  mutateInv3ExcludeCacheInStream?: boolean;
  mutateInv4ResetLifetimeOnResume?: boolean;
}

export function runConvergenceInvariantBfs(
  store: KilnStore,
  cfg: ConvergenceBfsConfig,
): { visitedStates: number; violations: string[] } {
  const violations: string[] = [];
  let visited = 0;

  // 1) INV-1 BFS over receipt-repair transitions
  type RState = { canonical: "none" | "invalid" | "valid"; dropbox: "none" | "invalid" | "valid" };
  const rQueue: RState[] = [{ canonical: "none", dropbox: "invalid" }];
  const rSeen = new Set<string>();
  while (rQueue.length > 0) {
    const st = rQueue.shift()!;
    const key = `${st.canonical}:${st.dropbox}`;
    if (rSeen.has(key)) continue;
    rSeen.add(key);
    visited += 1;

    if (st.dropbox !== "none") {
      const runId = `bfs-${st.canonical}-${st.dropbox}`;
      const runDir = `001-${runId}`;
      const card = makeConvergenceCard(`t-bfs-${runId}`);
      if (!store.getTaskIndex(card.id)) store.createTask(card, "# BFS");
      const canonicalPath = store.paths.receiptMd(card.id, runDir);
      const dropboxPath = resolveWorkerDropboxReceiptPath(store, runId);
      fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
      fs.rmSync(canonicalPath, { force: true });
      if (st.canonical === "invalid") {
        fs.writeFileSync(canonicalPath, makeInvalidWorkerReceipt(runId), "utf8");
      } else if (st.canonical === "valid") {
        fs.writeFileSync(
          canonicalPath,
          makeValidWorkerReceipt({ runId, summary: "keep-valid" }),
          "utf8",
        );
      }
      fs.writeFileSync(
        dropboxPath,
        st.dropbox === "valid"
          ? makeValidWorkerReceipt({ runId, summary: "repaired" })
          : makeInvalidWorkerReceipt(runId),
        "utf8",
      );

      if (cfg.mutateInv1IgnoreDropbox) {
        if (fs.existsSync(canonicalPath)) fs.rmSync(dropboxPath, { force: true });
        else fs.renameSync(dropboxPath, canonicalPath);
      } else {
        syncWorkerDropboxReceipt(store, card.id, runDir, runId);
      }

      const finalRaw = fs.existsSync(canonicalPath) ? fs.readFileSync(canonicalPath, "utf8") : "";
      const nextCanonical: RState["canonical"] = parseAndValidateReceipt("worker", finalRaw).ok
        ? "valid"
        : "invalid";
      if (st.canonical === "invalid" && st.dropbox === "valid" && nextCanonical !== "valid") {
        violations.push("INV-1 violated: invalid canonical not repaired by valid dropbox");
      }
      if (st.canonical === "valid" && !finalRaw.includes("keep-valid")) {
        violations.push("INV-1 violated: valid canonical overwritten by stray dropbox");
      }
      rQueue.push({ canonical: nextCanonical, dropbox: "none" });
    } else if (st.canonical !== "valid") {
      rQueue.push({ canonical: st.canonical, dropbox: "valid" });
    } else {
      rQueue.push({ canonical: "valid", dropbox: "invalid" });
    }
  }

  // 2) INV-2 diagnostic fidelity check
  const rawSchemaGate = GateReportSchema.parse({
    schema_version: 1,
    run_id: "bfs-gate",
    contract_version: 1,
    schema_ok: false,
    ...(cfg.mutateInv2DropSchemaErrors
      ? {}
      : { schema_errors: ["Frontmatter validation failed: output_ref: Required"] }),
    scope_ok: false,
    artifacts_ok: false,
    out_of_scope_paths: [],
    frozen_files_changed: [],
    accept_exit_code: -1,
    accept_duration_ms: 0,
    escalated_to_l2: false,
    checked_at: new Date().toISOString(),
  }) as GateReport & { schema_errors?: string[] };
  const deltaText = buildGateFailureDeltaSummary({
    store,
    taskId: "t-bfs-gate",
    runDirName: "001-implement",
    runMeta: RunMetaSchema.parse({
      schema_version: 1,
      run_id: "bfs-gate",
      task_id: "t-bfs-gate",
      stage: "implement",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "mock",
      agent: "pi",
      model: "mock",
      session_ref: { backendId: "mock", sessionId: "s" },
      started_at: new Date().toISOString(),
    }),
    gate: rawSchemaGate,
  });
  visited += 1;
  if (!deltaText.includes("output_ref") || deltaText.includes("/runs/")) {
    violations.push("INV-2 violated: schema_errors missing from gate delta or leaked /runs/");
  }

  // 3) INV-3 & INV-4 bounded BFS over production escalation evaluators
  const maxTotalImpl = 3;
  const maxRaw = 300_000;
  const maxTurns = 3;
  const bfsCard = makeConvergenceCard("t-bfs-sm", {
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 0,
      max_tokens: 5_000_000,
      max_raw_tokens: maxRaw,
      max_turns_per_run: maxTurns,
      max_total_implement_rounds: maxTotalImpl,
    },
  });
  const failedGate = GateReportSchema.parse({
    schema_version: 1,
    run_id: "r",
    contract_version: 1,
    schema_ok: true,
    scope_ok: true,
    artifacts_ok: true,
    out_of_scope_paths: [],
    frozen_files_changed: [],
    accept_exit_code: 1,
    accept_duration_ms: 10,
    escalated_to_l2: false,
    checked_at: new Date().toISOString(),
  });
  const validWorkerFm = {
    run_id: "r",
    contract_version: 1,
    outcome: "completed" as const,
    input_ref: "HEAD",
    output_ref: "HEAD",
    changed_paths: ["src/app.ts"],
    accept_result: "pass" as const,
    is_bugfix: false,
    complexity_escalate: false,
  };
  const rejectReviewFm = {
    run_id: "r",
    contract_version: 1,
    reviewed_ref: "HEAD",
    verdict: "changes_requested" as const,
    p0: 1,
    p1: 0,
    p2: 0,
  };
  const failVerifierFm = {
    run_id: "r",
    contract_version: 1,
    verified_ref: "HEAD",
    verdict: "fail" as const,
    passed_scenarios: 0,
    failed_scenarios: 1,
  };

  type SmState = {
    status: "implement" | "review" | "accept" | "waiting";
    stageRetries: number;
    reviewRounds: number;
    acceptRounds: number;
    lifetimeImpl: number;
    rawTokens: number;
    effTokens: number;
    runTurns: number;
    resumes: number;
  };
  const smQueue: SmState[] = [
    {
      status: "implement",
      stageRetries: 0,
      reviewRounds: 0,
      acceptRounds: 0,
      lifetimeImpl: 1,
      rawTokens: 0,
      effTokens: 0,
      runTurns: 0,
      resumes: 0,
    },
  ];
  const smSeen = new Set<string>();

  while (smQueue.length > 0 && smSeen.size < 400) {
    const s = smQueue.shift()!;
    const k = `${s.status}|${s.stageRetries}|${s.reviewRounds}|${s.acceptRounds}|${s.lifetimeImpl}|${s.rawTokens}|${s.runTurns}|${s.resumes}`;
    if (smSeen.has(k)) continue;
    smSeen.add(k);
    visited += 1;

    if (s.lifetimeImpl > maxTotalImpl) {
      violations.push(`INV-4 violated: lifetimeImpl=${s.lifetimeImpl} > ${maxTotalImpl}`);
      continue;
    }
    if (s.runTurns > maxTurns + 1) {
      violations.push(`INV-3 violated: runTurns=${s.runTurns} > ${maxTurns + 1}`);
      continue;
    }
    if (s.rawTokens > maxRaw + 100_000) {
      violations.push(`INV-3 violated: rawTokens=${s.rawTokens} kept burning past ${maxRaw}`);
      continue;
    }

    const counters: StageCounters = {
      stageRetries: s.stageRetries,
      reviewRounds: s.reviewRounds,
      acceptRounds: s.acceptRounds,
      advisorCalls: 0,
      totalTokens: s.effTokens,
      ...(cfg.mutateInv3ExcludeCacheInStream ? {} : { totalRawTokens: s.rawTokens }),
      ...(cfg.mutateInv4ResetLifetimeOnResume ? {} : { totalImplementRounds: s.lifetimeImpl }),
    };

    if (s.status === "implement") {
      const nextTurns = s.runTurns + 1;
      const nextRaw = s.rawTokens + 100_000;
      const nextEff = s.effTokens + 2_000;
      const streamGuard = evaluateStreamingUsageGuard({
        seenUsageTurns: cfg.mutateInv3ExcludeCacheInStream ? 1 : nextTurns,
        taskRawTokens: cfg.mutateInv3ExcludeCacheInStream ? nextEff : nextRaw,
        limits: bfsCard.limits,
      });
      if (streamGuard.tripped && streamGuard.detail) {
        const failDec = handleExecutionFailure({
          stage: "implement",
          failure: { kind: "runtime_error", message: streamGuard.detail },
          counters: { ...counters, totalTokens: nextEff, totalRawTokens: nextRaw } as StageCounters,
          limits: bfsCard.limits,
          triageAttempted: true,
        });
        if (failDec.action !== "wait_human") {
          violations.push(`INV-3 violated: streaming breaker returned ${failDec.action}`);
        }
        smQueue.push({
          ...s,
          status: "waiting",
          rawTokens: nextRaw,
          effTokens: nextEff,
          runTurns: nextTurns,
        });
      } else {
        smQueue.push({ ...s, rawTokens: nextRaw, effTokens: nextEff, runTurns: nextTurns });
      }

      const wDec = evaluateWorkerStageOutcome(bfsCard, validWorkerFm, failedGate, counters, {
        currentStage: "implement",
        triageAttempted: true,
      });
      if (wDec.action === "retry_stage") {
        smQueue.push({
          ...s,
          status: "implement",
          stageRetries: s.stageRetries + 1,
          lifetimeImpl: s.lifetimeImpl + 1,
          runTurns: 0,
        });
      } else {
        smQueue.push({ ...s, status: "waiting", runTurns: 0 });
      }
      smQueue.push({ ...s, status: "review", runTurns: 0 });
      smQueue.push({ ...s, status: "accept", runTurns: 0 });
    } else if (s.status === "review") {
      const revDec = evaluateReviewerStageOutcome(bfsCard, rejectReviewFm, counters, {
        triageAttempted: true,
      });
      if (revDec.action === "rework_implement") {
        smQueue.push({
          ...s,
          status: "implement",
          reviewRounds: s.reviewRounds + 1,
          stageRetries: 0,
          lifetimeImpl: s.lifetimeImpl + 1,
          runTurns: 0,
        });
      } else {
        smQueue.push({ ...s, status: "waiting" });
      }
    } else if (s.status === "accept") {
      const accDec = evaluateVerifierFailureOutcome(bfsCard, failVerifierFm, counters, {
        triageAttempted: true,
      });
      if (accDec.action === "rework_implement") {
        smQueue.push({
          ...s,
          status: "implement",
          acceptRounds: s.acceptRounds + 1,
          stageRetries: 0,
          lifetimeImpl: s.lifetimeImpl + 1,
          runTurns: 0,
        });
      } else {
        smQueue.push({ ...s, status: "waiting" });
      }
    } else if (s.status === "waiting" && s.resumes < 4) {
      const preDispatchCounters: StageCounters = {
        stageRetries: 0,
        reviewRounds: 0,
        acceptRounds: 0,
        advisorCalls: 0,
        totalTokens: s.effTokens,
        totalRawTokens: cfg.mutateInv3ExcludeCacheInStream ? s.effTokens : s.rawTokens,
        totalImplementRounds: cfg.mutateInv4ResetLifetimeOnResume ? 0 : s.lifetimeImpl,
      };
      const preDispatchBlocked =
        isLifetimeImplementLimitExceeded(preDispatchCounters, bfsCard.limits) ||
        isRawTokenLimitExceeded(preDispatchCounters, bfsCard.limits);
      if (!preDispatchBlocked) {
        smQueue.push({
          ...s,
          status: "implement",
          stageRetries: 0,
          reviewRounds: 0,
          acceptRounds: 0,
          lifetimeImpl: s.lifetimeImpl + 1,
          runTurns: 0,
          resumes: s.resumes + 1,
        });
      }
    }
  }

  // Verify real store-backed buildPreDispatchConvergenceGuardDecision on lifetime & raw ceilings
  const preTaskId = "t-bfs-predispatch";
  if (!store.getTaskIndex(preTaskId)) {
    store.createTask(
      makeConvergenceCard(preTaskId, {
        limits: { max_total_implement_rounds: 1, max_raw_tokens: maxRaw },
      }),
      "# Pre-dispatch BFS check",
    );
    store.persistRunBeforeDispatch(
      RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-bfs-pre-1",
        task_id: preTaskId,
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "mock",
        agent: "pi",
        model: "mock",
        session_ref: { backendId: "mock", sessionId: "s" },
        started_at: new Date().toISOString(),
      }),
      "001-implement",
      "# H\n",
    );
  }
  const preDecision = buildPreDispatchConvergenceGuardDecision({
    store,
    taskId: preTaskId,
    card: store.readTaskCard(preTaskId),
    stage: "implement",
  });
  if (
    !cfg.mutateInv4ResetLifetimeOnResume &&
    preDecision?.reason !== "max_total_implement_rounds_exceeded"
  ) {
    violations.push("INV-4 violated: buildPreDispatchConvergenceGuardDecision missed lifetime cap");
  }

  const breaker = checkCircuitBreaker(
    {
      stageRetries: 0,
      reviewRounds: 0,
      advisorCalls: 0,
      totalTokens: 10_000,
      totalRawTokens: maxRaw,
      totalImplementRounds: maxTotalImpl,
    } as StageCounters,
    bfsCard.limits,
  );
  if (
    !cfg.mutateInv3ExcludeCacheInStream &&
    !breaker.reasons.includes("max_raw_tokens_exceeded" as never)
  ) {
    violations.push("INV-3 violated: checkCircuitBreaker missed max_raw_tokens_exceeded");
  }
  if (
    !cfg.mutateInv4ResetLifetimeOnResume &&
    !breaker.reasons.includes("max_total_implement_rounds_exceeded" as never)
  ) {
    violations.push(
      "INV-4 violated: checkCircuitBreaker missed max_total_implement_rounds_exceeded",
    );
  }

  return { visitedStates: visited, violations };
}

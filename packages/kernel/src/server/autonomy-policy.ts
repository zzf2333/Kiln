import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  GateReportSchema,
  PendingDecisionSchema,
  classifyDecisionSovereignty,
  parseFrontmatterMarkdown,
  type AutonomyMode,
  type PendingDecision,
  type StageId,
  type StateEvent,
  type TaskCard,
  type TaskStatus,
  type WorkflowsConfig,
} from "@kiln/protocol";
import {
  assertSafeSegment,
  readYamlOptional,
  type DerivedTaskState,
  type KilnStore,
} from "../store/index.js";
import type { TaskStateMachine } from "../state/index.js";
import type { PendingDecisionStore } from "./pending-decisions.js";

const HIGH_RISK_REVIEW_PATH_PREFIXES = [
  "packages/kernel/src/state/",
  "packages/kernel/src/store/",
  "packages/kernel/src/gate/",
  "packages/kernel/src/backend/",
  "packages/kernel/src/server/",
  "packages/mcp/",
  "packages/cli/",
  "apps/desktop/",
  "scripts/install.",
  "scripts/build-binary.mjs",
  ".github/workflows/release.yml",
] as const;

/**
 * Returns true if any modified relative path touches a `high` risk path defined in `REVIEW.md` §2.
 */
export function touchesHighRiskReviewPaths(changedPaths: readonly string[]): boolean {
  for (const rawPath of changedPaths) {
    const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!normalized) {
      continue;
    }
    if (
      HIGH_RISK_REVIEW_PATH_PREFIXES.some((prefix) =>
        prefix.endsWith("/") || prefix.endsWith(".")
          ? normalized.startsWith(prefix)
          : normalized === prefix,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed check for static `contract.scope` globs or parent directories that could match
 * any `REVIEW.md` §2 high-risk path prefix (including `**`, `*`, or ancestor directories).
 */
export function scopeMayTouchHighRiskReviewPaths(scopePatterns: readonly string[]): boolean {
  if (scopePatterns.length === 0) {
    return true;
  }
  for (const rawPattern of scopePatterns) {
    const normalized = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (
      !normalized ||
      normalized === "." ||
      normalized === ".." ||
      /(^|\/)\.\.($|\/)/.test(normalized)
    ) {
      return true;
    }
    if (touchesHighRiskReviewPaths([normalized])) {
      return true;
    }
    const stripped = normalized.replace(/\/+$/, "");
    if (
      !stripped ||
      HIGH_RISK_REVIEW_PATH_PREFIXES.some((prefix) => prefix.startsWith(`${stripped}/`))
    ) {
      return true;
    }
    const globIdx = normalized.search(/[*?[\]{}]/);
    if (globIdx !== -1) {
      const lit = normalized.slice(0, globIdx);
      const litNoSlash = lit.replace(/\/+$/, "");
      if (!litNoSlash) {
        return true;
      }
      if (
        touchesHighRiskReviewPaths([lit]) ||
        HIGH_RISK_REVIEW_PATH_PREFIXES.some((p) => p.startsWith(lit))
      ) {
        return true;
      }
    }
  }
  return false;
}

function collectTaskChangedPathsSync(
  store: KilnStore,
  card: TaskCard,
): { paths: string[]; inspectionFailed: boolean } {
  const paths = new Set<string>();
  const runsDir = store.paths.runsDir(card.id);
  if (fs.existsSync(runsDir)) {
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      let safeDir: string;
      try {
        safeDir = assertSafeSegment(entry.name, "runDirName");
      } catch {
        continue;
      }
      const gate = readYamlOptional(store.paths.gateYaml(card.id, safeDir), GateReportSchema);
      if (gate) {
        for (const p of gate.out_of_scope_paths) paths.add(p);
        for (const p of gate.frozen_files_changed) paths.add(p);
      }
      const receiptPath = store.paths.receiptMd(card.id, safeDir);
      if (fs.existsSync(receiptPath)) {
        try {
          const fm = parseFrontmatterMarkdown(fs.readFileSync(receiptPath, "utf8")).frontmatter;
          if (Array.isArray(fm.changed_paths)) {
            for (const p of fm.changed_paths) {
              if (typeof p === "string") paths.add(p);
            }
          }
        } catch {
          // Non-fatal: partial/malformed draft receipt ignored; git status still checked below.
        }
      }
    }
  }

  if (card.workspace_mode === "git_worktree") {
    const worktreeDir = path.join(store.paths.workspaceDir(card.id), "worktree");
    if (fs.existsSync(worktreeDir)) {
      try {
        const statusOut = execFileSync(
          "git",
          ["-C", worktreeDir, "status", "--porcelain=v1", "-z", "-uall"],
          { encoding: "utf8", timeout: 3_000 },
        );
        const entries = statusOut.split("\0");
        for (let i = 0; i < entries.length; i += 1) {
          const rec = entries[i];
          if (!rec || rec.length < 4) continue;
          const code = rec.slice(0, 2);
          paths.add(rec.slice(3));
          if ((code.includes("R") || code.includes("C")) && i + 1 < entries.length) {
            const orig = entries[i + 1];
            if (orig) paths.add(orig);
            i += 1;
          }
        }
      } catch {
        return { paths: [...paths], inspectionFailed: true };
      }

      const space = store.readSpace(card.space);
      const baseBranch = space?.default_branch;
      if (baseBranch) {
        try {
          const diffOut = execFileSync(
            "git",
            ["-C", worktreeDir, "diff", "--name-only", `${baseBranch}..HEAD`],
            { encoding: "utf8", timeout: 3_000 },
          );
          for (const line of diffOut.split(/\r?\n/)) {
            if (line.trim()) paths.add(line.trim());
          }
        } catch {
          // Base branch ref might not exist in bare test fixtures; uncommitted changes were still inspected.
        }
      }
    }
  }

  return { paths: [...paths], inspectionFailed: false };
}

export const DEFAULT_OVERNIGHT_DECISION_TIMEOUT_MS = 900_000;

/**
 * Low-risk technical advisor/architecture decision categories eligible for bounded `overnight` auto-adoption.
 * Anything financial, scope-expanding, destructive, or delivery/security-critical stays Fail-Closed.
 */
const OVERNIGHT_ALLOWLIST_CATEGORIES: ReadonlySet<string> = new Set([
  "plan_decision",
  "research_decision",
  "implementation_choice",
  "architecture_tradeoff",
  "technical_blocker",
]);

const OVERNIGHT_FORBIDDEN_CATEGORIES: ReadonlySet<string> = new Set([
  "budget_exceeded",
  "host_scoped_apply",
  "host_scoped_apply_error",
  "host_scoped_restore",
  "deliver_approval",
  "deliver_overnight_hold",
  "deliver_merge_conflict",
  "deliver_merge_blocked",
  "external_deliver_pr",
  "external_deliver_cmd",
  "read_only_guardrail_escalation",
  "advisor_guardrail_escalation",
  "frozen_test_escalation",
  "gate_failure_escalation",
  "review_escalation",
  "subtask_split",
  "workflow_replan",
  "dispatch_error",
  "upstream_cancelled",
  "plan_review",
  "accept_command_error",
  "accept_env_startup_failed",
]);

export function resolveEffectiveTaskAutonomy(
  card: Pick<TaskCard, "autonomy">,
  workflowsConfig: Pick<WorkflowsConfig, "default_autonomy"> | null | undefined,
): AutonomyMode {
  return card.autonomy ?? workflowsConfig?.default_autonomy ?? "cruise";
}

export function formatDeliverCommandOutputExcerpt(
  result: { stdout: string; stderr: string },
  maxChars = 500,
): string {
  const raw = result.stderr.trim() || result.stdout.trim();
  if (!raw) {
    return "";
  }
  const normalized = raw
    .replace(/[`\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!normalized) {
    return "";
  }
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 1)}…` : normalized;
}

export function hasApprovedDeliverDecision(
  events: readonly StateEvent[],
  waitingReason: string,
): boolean {
  let lastWaitingIdx = -1;
  let lastImplIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (lastWaitingIdx === -1 && ev.type === "waiting" && ev.reason === waitingReason) {
      lastWaitingIdx = i;
    }
    if (lastImplIdx === -1 && ev.type === "running" && ev.stage === "implement") {
      lastImplIdx = i;
    }
    if (lastWaitingIdx !== -1 && lastImplIdx !== -1) {
      break;
    }
  }
  if (lastWaitingIdx === -1 || lastWaitingIdx < lastImplIdx) {
    return false;
  }
  for (let i = lastWaitingIdx + 1; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type === "decided" && ev.action === "resume" && ev.target_stage === "deliver") {
      return true;
    }
  }
  return false;
}

export function hasApprovedPlanReviewDecision(
  events: readonly StateEvent[],
  contractVersion: number,
): boolean {
  let lastPlanWaitIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.type === "waiting" && ev.reason === "copilot_plan_review") {
      lastPlanWaitIdx = i;
      break;
    }
    if (ev.type === "contract_updated" && ev.to_version === contractVersion) {
      break;
    }
  }
  if (lastPlanWaitIdx === -1) {
    return false;
  }
  for (let i = lastPlanWaitIdx + 1; i < events.length; i++) {
    const ev = events[i]!;
    if (
      ev.type === "decided" &&
      ev.action === "resume" &&
      ev.target_stage !== "plan" &&
      ev.target_stage !== "intake" &&
      ev.target_stage !== "research"
    ) {
      const replannedAfter = events
        .slice(i + 1)
        .some((later) => later.type === "running" && later.stage === "plan");
      if (!replannedAfter) {
        return true;
      }
    }
  }
  return false;
}

export function buildCopilotPlanReviewDecision(params: {
  taskId: string;
  runId: string;
  contractVersion: number;
  title: string;
  nextStage: StageId;
  nextStageLabel: string;
}): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: params.taskId,
    run_id: params.runId,
    contract_version: params.contractVersion,
    reason: "copilot_plan_review",
    category: "plan_review",
    question: `副驾模式已在「PLAN.md」就绪后暂停：任务 "${params.title}" 的技术方案已完成，请确认后继续进入「${params.nextStageLabel}」。`,
    options: [
      {
        id: "opt-approve-plan",
        label: `确认方案并进入「${params.nextStageLabel}」`,
        action: "resume",
        target_stage: params.nextStage,
        recommended: true,
      },
      {
        id: "opt-rework-plan",
        label: "补充意见并重规划方案",
        action: "resume",
        target_stage: "plan",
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

export function buildOvernightMergeHoldDecision(card: TaskCard): PendingDecision {
  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: card.id,
    contract_version: card.contract_version,
    reason: "deliver_overnight_hold",
    category: "deliver_overnight_hold",
    question: `挂机过夜模式已完成任务 "${card.title}" 的实施与全部验证（分支 kiln/${card.id}），已按安全护栏暂挂主干合入（merge_main），等你清醒后一键确认并合入主分支。`,
    options: [
      {
        id: "opt-approve-overnight-merge",
        label: "确认无误，合入主干分支 (merge_main)",
        action: "resume",
        target_stage: "deliver",
        recommended: true,
      },
      {
        id: "opt-reimplement",
        label: "退回实施阶段继续调整",
        action: "resume",
        target_stage: "implement",
        recommended: false,
      },
      {
        id: "opt-finish-branch-only",
        label: "暂不合入主干，保留分支直接标记完成",
        action: "finish",
        recommended: false,
      },
    ],
    created_at: new Date().toISOString(),
  });
}

export function canOvernightAutoAdoptDecision(params: {
  card: TaskCard;
  autonomy: AutonomyMode;
  decision: PendingDecision;
  nowMs: number;
  timeoutMs: number;
  changedPaths?: readonly string[];
  workspaceInspectionFailed?: boolean;
}): { eligible: boolean; optionId?: string; reason: string } {
  const { card, autonomy, decision, nowMs, timeoutMs } = params;
  if (autonomy !== "overnight") {
    return { eligible: false, reason: "not_overnight" };
  }
  if (card.workspace_mode === "host_scoped") {
    return { eligible: false, reason: "host_scoped_forbidden" };
  }
  if (
    params.workspaceInspectionFailed ||
    scopeMayTouchHighRiskReviewPaths(card.contract.scope) ||
    (params.changedPaths && touchesHighRiskReviewPaths(params.changedPaths))
  ) {
    return { eligible: false, reason: "high_risk_review_path_forbidden" };
  }
  const cat = decision.category ?? "";
  if (
    OVERNIGHT_FORBIDDEN_CATEGORIES.has(cat) ||
    OVERNIGHT_FORBIDDEN_CATEGORIES.has(decision.reason) ||
    classifyDecisionSovereignty({ category: cat, reason: decision.reason }).owner === "human"
  ) {
    return { eligible: false, reason: "forbidden_category" };
  }
  if (!OVERNIGHT_ALLOWLIST_CATEGORIES.has(cat)) {
    return { eligible: false, reason: "outside_allowlist" };
  }
  const createdMs = Date.parse(decision.created_at);
  if (!Number.isFinite(createdMs) || nowMs - createdMs < Math.max(0, timeoutMs)) {
    return { eligible: false, reason: "timeout_not_elapsed" };
  }
  const rec = decision.options.find((opt) => opt.recommended === true && opt.action === "resume");
  if (!rec) {
    return { eligible: false, reason: "no_recommended_resume_option" };
  }
  return {
    eligible: true,
    optionId: rec.id,
    reason: `low_risk_${cat}_timeout_auto_adopted`,
  };
}

/**
 * Sweeps waiting decisions for expired `overnight` low-risk technical blockers, applying the
 * conservative recommended `resume` option cleanly without touching `ledger/` or bypassing guardrails.
 */
export function sweepOvernightWaitingDecisions(params: {
  store: KilnStore;
  stateMachine: TaskStateMachine;
  pendingDecisions: PendingDecisionStore;
  nowMs: number;
  timeoutMs: number;
  publishTaskUpdated: (
    taskId: string,
    patch: { status?: TaskStatus; stage?: StageId; contractVersion?: number },
  ) => void;
  syncCaffeinate: () => void;
  wake: () => Promise<void>;
  tryRouteToColdAdvisor?: (ctx: {
    card: TaskCard;
    decision: PendingDecision;
    decisionWithoutLedger: PendingDecision;
    optionId: string;
    reason: string;
    nowIso: string;
  }) => { state: DerivedTaskState } | null;
}): string[] {
  const adoptedTaskIds: string[] = [];
  const workflows = params.store.readConfig("workflows");
  const list = params.pendingDecisions.listAll();
  for (const decision of list) {
    let card: TaskCard;
    try {
      card = params.store.readTaskCard(decision.task_id);
    } catch {
      continue;
    }
    const autonomy = resolveEffectiveTaskAutonomy(card, workflows);
    const actualChanges = collectTaskChangedPathsSync(params.store, card);
    const check = canOvernightAutoAdoptDecision({
      card,
      autonomy,
      decision,
      nowMs: params.nowMs,
      timeoutMs: params.timeoutMs,
      changedPaths: actualChanges.paths,
      workspaceInspectionFailed: actualChanges.inspectionFailed,
    });
    if (!check.eligible || !check.optionId) {
      continue;
    }

    // Strip any ledger_rule so overnight auto-adoption NEVER writes long-term ledger constraints.
    const decisionWithoutLedger: PendingDecision = {
      ...decision,
      options: decision.options.map((opt) => {
        const { ledger_rule: _omitted, ...rest } = opt;
        return rest;
      }),
    };

    try {
      const nowIso = new Date(params.nowMs).toISOString();
      const advisorRouted =
        decision.reason !== "plan_need_decision" && params.tryRouteToColdAdvisor
          ? params.tryRouteToColdAdvisor({
              card,
              decision,
              decisionWithoutLedger,
              optionId: check.optionId,
              reason: check.reason,
              nowIso,
            })
          : null;
      if (advisorRouted !== null) {
        params.pendingDecisions.remove(decision.task_id);
        params.publishTaskUpdated(decision.task_id, {
          status: advisorRouted.state.status,
          ...(advisorRouted.state.stage !== null ? { stage: advisorRouted.state.stage } : {}),
          contractVersion: advisorRouted.state.contractVersion,
        });
        adoptedTaskIds.push(decision.task_id);
        continue;
      }
      const result = params.stateMachine.applyDecision({
        taskId: decision.task_id,
        decision: decisionWithoutLedger,
        optionId: check.optionId,
        decider: "kernel",
        rationale: `[overnight_auto_adopted] ${check.reason}`,
        now: nowIso,
      });
      params.pendingDecisions.remove(decision.task_id);
      params.publishTaskUpdated(decision.task_id, {
        status: result.state.status,
        ...(result.state.stage !== null ? { stage: result.state.stage } : {}),
        contractVersion: result.state.contractVersion,
      });
      adoptedTaskIds.push(decision.task_id);
    } catch {
      // Ignore race if user already resolved or contract bumped concurrently.
    }
  }
  if (adoptedTaskIds.length > 0) {
    params.syncCaffeinate();
    void params.wake();
  }
  return adoptedTaskIds;
}

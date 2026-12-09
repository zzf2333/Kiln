import type {
  AcceptEntryConfig,
  AcceptEvidencePolicy,
  AdvisorRequest,
  BackendCapabilities,
  ParallelVerifyPair,
  PendingDecision,
  ReviewerReceiptFrontmatter,
  RoleId,
  RunMeta,
  SessionRef,
  StageId,
  TaskCard,
  VerifierReceiptFrontmatter,
} from "@kiln/protocol";
import type { BackendRegistry, ExecutionBackend, McpStdioMountSpec } from "../backend/index.js";
import type { ProviderHealthTracker } from "../backend/provider-health.js";
import type { AcceptBaselineRecord } from "../gate/index.js";
import {
  KilnScheduler,
  resolveRosterStageAssignment,
  type DispatchPlan,
  type ResolvedRoleAssignment,
} from "../scheduler/index.js";
import type { StageCounters } from "../state/index.js";
import type { KilnStore } from "../store/index.js";
import type { AcceptEnvHandoffContext, HandoffPayload } from "./orchestrator-handoff.js";
import { buildKilnMcpMount } from "./run-dispatch-policy.js";
import type { LiveRateTracker } from "./rate-tracker.js";
import type { RunRuntimeTracker } from "./run-runtime-tracker.js";
import type { SseHub } from "./sse.js";

export interface ParallelVerifyGuard {
  runId: string;
  contractVersion: number;
}

export interface ParallelVerifyResolveHost {
  readonly store: KilnStore;
  readonly runRuntime: RunRuntimeTracker;
  ensureAndCheckAcceptBaseline: (card: TaskCard) => Promise<{
    mutated: boolean;
    baseline: AcceptBaselineRecord | null;
  }>;
  detectAdvisorWorkspaceMutation: (
    card: TaskCard,
    runId: string,
    force?: boolean,
  ) => Promise<boolean>;
  blockVerifierWorkspaceMutation: (input: {
    taskId: string;
    card: TaskCard;
    runId: string;
    runDirName: string | null;
    acceptEntry: AcceptEntryConfig;
    baseline: AcceptBaselineRecord | null;
    envSnapshot?: null;
    guard?: ParallelVerifyGuard;
  }) => Promise<boolean>;
  tryMaterializeReadOnlyReceiptFromMessages: (
    taskId: string,
    runDirName: string,
    runMeta: RunMeta,
    mcpEnabled: boolean,
  ) => string | null;
  readReceiptAndCommitLease: (
    taskId: string,
    runDirName: string,
    runMeta: RunMeta,
  ) => Promise<
    { ok: true; rawReceipt: string } | { ok: false; reason: "missing" | "lease_expired" }
  >;
  syncCaffeinate: () => void;
  detectVerifierCommandExecutionError: (params: {
    taskId: string;
    runDirName: string;
    card: TaskCard;
    runCwd?: string;
  }) => Promise<{ command: string; exit_code: number | null; detail: string } | null>;
  computeStageCounters: (
    taskId: string,
    card: TaskCard,
    stage: StageId,
    currentRunId: string,
  ) => {
    counters: StageCounters;
    triageAttempted: boolean;
  };
  computeConsecutiveSameVerifierFailureCount: (
    taskId: string,
    card: TaskCard,
    currentRunId: string,
    currentFm: VerifierReceiptFrontmatter,
    currentBody: string,
  ) => number;
  computeConsecutiveSameReviewerFailureCount: (
    taskId: string,
    card: TaskCard,
    currentRunId: string,
    currentFm: ReviewerReceiptFrontmatter,
    currentBody: string,
  ) => number;
  isExplicitRosterRoleEnabled: (roleKey: "triage" | "reviewer") => boolean;
  isAdvisorConfigured: () => boolean;
  canInvokeAdvisorForTask: (
    taskId: string,
    card: TaskCard,
    currentStage: StageId,
    currentRunId: string,
  ) => boolean;
  hasPriorReviewerAdviseInCycle: (taskId: string, card: TaskCard, currentRunId: string) => boolean;
  resolveImplementReworkStepIndex: (
    taskId: string,
    card: TaskCard,
    defaultIdx: number | null,
    track?: TaskCard["track"],
  ) => number | null;
  advanceToNextStage: (
    taskId: string,
    stage: StageId,
    expected?: ParallelVerifyGuard,
    stepIndex?: number | null,
  ) => Promise<boolean>;
  transitionTaskToWaiting: (
    taskId: string,
    decision: PendingDecision,
    expected?: ParallelVerifyGuard,
  ) => boolean;
  applyStageFailure: (
    taskId: string,
    stage: StageId,
    runMeta: RunMeta,
    failure:
      | { kind: "runtime_error"; message: string }
      | { kind: "schema_invalid"; errors: readonly string[] },
    expected?: ParallelVerifyGuard,
    acceptOptions?: {
      missingEvidencePaths?: readonly string[];
      evidencePolicy?: AcceptEvidencePolicy;
      requireEvidenceGuidance?: boolean;
    },
  ) => Promise<void>;
  handleStageExitFailure: (
    taskId: string,
    runDirName: string,
    runMeta: RunMeta,
    detail: string,
    guard: ParallelVerifyGuard,
  ) => Promise<void>;
  writeAdvisorRequest: (taskId: string, req: AdvisorRequest) => void;
  readonly scheduler: KilnScheduler;
  readonly rateLimitCooldownMs: number;
}

export interface ParallelVerifyHost extends ParallelVerifyResolveHost {
  readonly backendRegistry: BackendRegistry;
  readonly agentCapabilitiesMap: Map<string, BackendCapabilities>;
  readonly providerHealth: ProviderHealthTracker | undefined;
  readonly rateTracker: LiveRateTracker;
  readonly sseHub: SseHub;
  readonly socketPath: string;
  readonly mcpServerCommand: {
    command: string;
    args: readonly string[];
    env?: Record<string, string>;
  };
  readonly isStopped: () => boolean;
  readonly nowMs: () => number;
  readonly auxiliaryActiveHandles: Map<
    string,
    {
      taskId: string;
      runId: string;
      role: RoleId;
      backend: ExecutionBackend;
      sessionRef: SessionRef;
      lastEventAtMs: number;
    }
  >;
  readonly inFlightOperations: Map<
    string,
    { runId: string; abortController: AbortController; promise: Promise<void> }
  >;
  incrementStartingBackend: (delta: number) => void;
  flushDeferredApprovals: () => void;
  issueRunToken: (input: {
    taskId: string;
    runId: string;
    role: RoleId;
    contractVersion: number;
    ttlSeconds?: number;
  }) => string;
  findBackendWithAgent: (
    backendId: string | undefined,
    agent: string,
  ) => Promise<ExecutionBackend | null>;
  prepareWorkspaceForPlan: (
    card: TaskCard,
    stage: StageId,
  ) => Promise<{ cwd: string; inputRef?: string }>;
  isDispatchPlanStillRunnable: (plan: DispatchPlan, allowRunning?: boolean) => boolean;
  isRunStillCurrent: (
    taskId: string,
    expectedRunId: string,
    expectedContractVersion: number,
  ) => boolean;
  allocateRunDirName: (taskId: string, stage: StageId) => string;
  collectCumulativeChangeInfo: (params: {
    taskId: string;
    card: TaskCard;
    cwd: string;
    inputRef?: string;
  }) => Promise<{ changedPaths: string[]; diffStat: string | null }>;
  listTaskRunDirs: (taskId: string) => Array<{
    dirName: string;
    meta: RunMeta | null;
    hasReceipt: boolean;
    rateLimited: boolean;
  }>;
  computeWorktreeDirtySignature: (cwd: string) => Promise<string>;
  buildHandoffPayload: (params: {
    card: TaskCard;
    runId: string;
    runDirName: string;
    stage: StageId;
    round: number;
    role: RoleId;
    cwd: string;
    inputRef?: string;
    mcpEnabled: boolean;
    rosterRoleId?: string;
    stepLabel?: string;
    customInstructions?: string;
    cumulativeDiffStat?: string | null;
    acceptEnvContext?: AcceptEnvHandoffContext | null;
  }) => HandoffPayload;
  publishTaskUpdated: (
    taskId: string,
    patch: {
      status?: "running" | "queued" | "waiting";
      stage?: StageId;
      round?: number;
      contractVersion?: number;
    },
  ) => void;
}

const RATE_LIMIT_MESSAGE_RE = /\b429\b|rate[_ -]?limit|too many requests|quota exceeded/i;
export function isParallelRateLimitErrorMessage(message: string): boolean {
  return RATE_LIMIT_MESSAGE_RE.test(message);
}

export function buildParallelMcpMount(
  host: ParallelVerifyHost,
  params: { taskId: string; runId: string; role: RoleId; contractVersion: number },
): McpStdioMountSpec[] {
  return [
    buildKilnMcpMount({
      mcpServerCommand: host.mcpServerCommand,
      runToken: host.issueRunToken({
        taskId: params.taskId,
        runId: params.runId,
        role: params.role,
        contractVersion: params.contractVersion,
        ttlSeconds: 7_200,
      }),
      socketPath: host.socketPath,
      kilnHome: host.store.paths.home,
    }),
  ];
}

export function resolveReviewPeerAssignment(
  host: ParallelVerifyHost,
  plan: DispatchPlan,
  pair: ParallelVerifyPair,
  acceptAssign: ResolvedRoleAssignment,
): ResolvedRoleAssignment | null {
  const rosterConfig = host.store.readEffectiveRosterConfig();
  const nowMs = host.nowMs();
  const avoidPeers: Array<{ stage: StageId; agent: string; model: string }> = [
    { stage: "accept", agent: acceptAssign.agent, model: acceptAssign.model },
  ];
  const runs = host.listTaskRunDirs(plan.taskId);
  for (const peerStage of ["implement", "plan"] as const) {
    const latest = [...runs].reverse().find((r) => r.meta?.stage === peerStage)?.meta;
    if (latest) avoidPeers.push({ stage: peerStage, agent: latest.agent, model: latest.model });
  }
  const revNode = pair.reviewNode;
  const nodeOverride =
    revNode.id || revNode.label || revNode.binding || revNode.instructions
      ? {
          ...(revNode.id !== undefined ? { id: revNode.id } : {}),
          ...(revNode.label !== undefined ? { label: revNode.label } : {}),
          ...(revNode.binding !== undefined ? { binding: revNode.binding } : {}),
          ...(revNode.instructions !== undefined ? { instructions: revNode.instructions } : {}),
        }
      : undefined;

  let assigned: ResolvedRoleAssignment | null = null;
  try {
    assigned = resolveRosterStageAssignment(rosterConfig, "review", "reviewer", {
      ...(revNode.roster_role !== undefined ? { rosterRoleId: revNode.roster_role } : {}),
      ...(nodeOverride !== undefined ? { nodeOverride } : {}),
      avoidPeers,
      agentCapabilitiesMap: host.agentCapabilitiesMap,
      isCoolingDown: (key) =>
        host.scheduler.isKeyInCooldown(key, nowMs) ||
        (host.providerHealth?.isInCooldown(key.agent, nowMs) ?? false),
    });
  } catch {
    return null;
  }
  if (!assigned) return null;
  const cooling =
    host.scheduler.isKeyInCooldown(
      {
        ...(assigned.backendId !== undefined ? { backendId: assigned.backendId } : {}),
        agent: assigned.agent,
        model: assigned.model,
      },
      nowMs,
    ) ||
    (host.providerHealth?.isInCooldown(assigned.agent, nowMs) ?? false);
  return cooling ? null : assigned;
}

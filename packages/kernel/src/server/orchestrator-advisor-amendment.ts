import { z } from "zod";
import {
  DecisionRecordSchema,
  serializeFrontmatterMarkdown,
  type AdvisorReceiptFrontmatter,
  type AdvisorRequest,
  type PendingDecision,
  type RunMeta,
  type StageId,
  type TaskCard,
  type TaskStatus,
} from "@kiln/protocol";
import { checkScope } from "../gate/index.js";
import {
  evaluateAdvisorAuthorityGuard,
  evaluateAdvisorContractAmendmentGuard,
} from "../state/index.js";
import { deriveTaskStatus, writeFileAtomic, type KilnStore } from "../store/index.js";
import { buildAdvisorGuardrailDecision } from "./advisor-sovereignty.js";
import { resolveEffectiveTaskAutonomy } from "./autonomy-policy.js";
import { appendTaskBoardEntryBestEffort, compactBoardText } from "./orchestrator-efficiency.js";
import { readOptionalText } from "./pending-decisions.js";

export const FrozenSnapshotFileSchema = z.object({
  hash: z.string(),
  acceptCmd: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      exists: z.boolean(),
      sha256: z.string().nullable(),
    }),
  ),
});

export interface AppendAdvisorDecisionRecordParams {
  store: KilnStore;
  taskId: string;
  id: string;
  contractVersion: number;
  category: string;
  affectedStages: StageId[];
  rationale: string;
  now: string;
  bodyLines: readonly string[];
}

export function appendAdvisorDecisionRecordMd(params: AppendAdvisorDecisionRecordParams): void {
  const record = DecisionRecordSchema.parse({
    schema_version: 1,
    id: params.id,
    task_id: params.taskId,
    contract_version: params.contractVersion,
    category: params.category,
    decider: "advisor",
    action: "resume",
    affected_stages: params.affectedStages,
    rationale: params.rationale,
    decided_at: params.now,
  });
  const decPath = params.store.paths.decisionsMd(params.taskId);
  const existing = readOptionalText(decPath) ?? "";
  const block = serializeFrontmatterMarkdown(
    {
      schema_version: 1,
      id: record.id,
      task_id: record.task_id,
      contract_version: record.contract_version,
      category: record.category,
      decider: record.decider,
      action: record.action,
      affected_stages: record.affected_stages,
      rationale: record.rationale,
      decided_at: record.decided_at,
    },
    params.bodyLines.join("\n"),
  );
  writeFileAtomic(
    decPath,
    existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`,
  );
}

export interface ExecuteAdvisorContractAmendmentParams {
  store: KilnStore;
  taskId: string;
  card: TaskCard;
  runMeta: RunMeta;
  parsed: { frontmatter: AdvisorReceiptFrontmatter; body: string };
  advisorReq: AdvisorRequest | null;
  pipelineStages: readonly StageId[];
  resumeTargetStage: "implement" | "review" | "accept";
  workspaceMutated: boolean;
  frozenBaselineFilePath: string;
  activeContractTestsLockFiles: readonly string[];
  isRunStillCurrent: () => boolean;
  clearAdvisorRequest: () => void;
  transitionTaskToWaiting: (pending: PendingDecision) => void;
  evictWarmTask: () => void;
  syncCaffeinate: () => void;
  publishTaskUpdated: (patch: {
    status?: TaskStatus;
    stage?: StageId;
    contractVersion?: number;
  }) => void;
  wake: () => void;
}

function readFrozenBaselinePathsFailClosed(
  frozenBaselineFilePath: string,
  activeContractTestsLockFiles: readonly string[],
): { paths: string[]; readError: boolean } {
  const frozenPaths = new Set<string>(activeContractTestsLockFiles);
  const rawBaseline = readOptionalText(frozenBaselineFilePath);
  if (rawBaseline !== null) {
    try {
      const parsed = FrozenSnapshotFileSchema.parse(JSON.parse(rawBaseline) as unknown);
      for (const entry of parsed.files) {
        frozenPaths.add(entry.path);
      }
    } catch {
      return { paths: [...frozenPaths], readError: true };
    }
  }
  return { paths: [...frozenPaths], readError: false };
}

/**
 * Evaluates and executes a bounded mid-flight advisor `contract_amendment`.
 * Fails closed to human `waiting` (`advisor_invalid_contract_amendment`) on any guardrail violation.
 */
export function executeAdvisorContractAmendment(params: ExecuteAdvisorContractAmendmentParams): {
  applied: boolean;
  newVersion?: number;
} {
  const {
    store,
    taskId,
    card,
    runMeta,
    parsed,
    advisorReq,
    pipelineStages,
    resumeTargetStage,
    workspaceMutated,
  } = params;
  const amendment = parsed.frontmatter.contract_amendment;
  if (!amendment) {
    return { applied: false };
  }
  if (!params.isRunStillCurrent()) {
    params.syncCaffeinate();
    return { applied: false };
  }

  const escalateRejected = (reason: string, detail: string): { applied: false } => {
    params.clearAdvisorRequest();
    const contextSuffix = advisorReq ? `\n- 原触发问题: ${advisorReq.question}` : "";
    params.transitionTaskToWaiting(
      buildAdvisorGuardrailDecision({
        taskId,
        runId: runMeta.run_id,
        contractVersion: card.contract_version,
        reason,
        question: `技术顾问提交的契约/测试范围修订未通过安全护栏：${detail}。\n- 顾问建议: ${parsed.frontmatter.chosen_approach}${contextSuffix}`,
        optId: "opt-resume-target",
        labels: {
          review: "忽略修订，继续审查",
          accept: "忽略修订，重跑真实验收",
          implement: "忽略修订，继续实施",
        },
        resumeTargetStage,
      }),
    );
    return { applied: false };
  };

  const stateEvents = store.readStateEvents(taskId);
  const priorAdvisorAutoAmendments = stateEvents.filter(
    (ev) => ev.type === "contract_updated" && ev.amended_by === "advisor",
  ).length;
  const frozenBaseline = readFrozenBaselinePathsFailClosed(
    params.frozenBaselineFilePath,
    params.activeContractTestsLockFiles,
  );
  if (frozenBaseline.readError) {
    return escalateRejected(
      "advisor_invalid_contract_amendment",
      "无法读取或校验任务 frozen_baseline.json 冻结基线，已按安全红线拒绝自动契约修订",
    );
  }

  const spaceFreezePatterns = store.readSpace(card.space)?.freeze_patterns ?? [];
  const matchesFreezePattern =
    spaceFreezePatterns.length > 0
      ? (normalizedPath: string): boolean => {
          try {
            if (checkScope([normalizedPath], spaceFreezePatterns).ok) {
              return true;
            }
            return checkScope(
              [normalizedPath.toLowerCase()],
              spaceFreezePatterns.map((p) => p.toLowerCase()),
            ).ok;
          } catch {
            // Fail closed if freeze pattern compilation fails.
            return true;
          }
        }
      : undefined;
  const effectiveAutonomy = resolveEffectiveTaskAutonomy(card, store.readConfig("workflows"));

  const amendGuard = evaluateAdvisorContractAmendmentGuard({
    frontmatter: parsed.frontmatter,
    workspaceMode: card.workspace_mode,
    autonomy: effectiveAutonomy,
    workspaceMutated,
    priorAdvisorAutoAmendments,
    frozenBaselinePaths: frozenBaseline.paths,
    ...(matchesFreezePattern ? { matchesFreezePattern } : {}),
  });
  if (!amendGuard.allowed) {
    return escalateRejected(amendGuard.reason, amendGuard.detail);
  }

  const authGuard = evaluateAdvisorAuthorityGuard(parsed.frontmatter, {
    workspaceMutated,
    contractAmendmentAllowed: true,
  });
  if (!authGuard.allowed) {
    return escalateRejected(authGuard.reason, authGuard.detail);
  }

  if (!params.isRunStillCurrent()) {
    params.syncCaffeinate();
    return { applied: false };
  }
  const freshCard = store.readTaskCard(taskId);
  if (freshCard.contract_version !== card.contract_version) {
    params.syncCaffeinate();
    return { applied: false };
  }

  const existingScopeSet = new Set(
    freshCard.contract.scope.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "").trim()),
  );
  const newlyAddedPaths: string[] = [];
  for (const p of amendGuard.normalizedAddScopePaths) {
    if (!existingScopeSet.has(p)) {
      existingScopeSet.add(p);
      newlyAddedPaths.push(p);
    }
  }
  const mergedScope = [...freshCard.contract.scope, ...newlyAddedPaths];

  const candidateAffectedStages: StageId[] = ["implement", "verify", "accept", "review", "deliver"];
  const affectedStages: StageId[] = candidateAffectedStages.filter((s) =>
    pipelineStages.includes(s),
  );
  if (affectedStages.length === 0) {
    affectedStages.push(resumeTargetStage);
  }

  const now = new Date().toISOString();
  const bumpResult = store.bumpContractVersion({
    taskId,
    contractPatch: { scope: mergedScope },
    affectedStages,
    amendedBy: "advisor",
    rationale: amendment.rationale,
    now,
  });

  const decisionId = `adv-amend-${runMeta.run_id}`;
  const bodyText = parsed.body.trim();
  appendAdvisorDecisionRecordMd({
    store,
    taskId,
    id: decisionId,
    contractVersion: bumpResult.newVersion,
    category: "advisor_contract_amendment",
    affectedStages,
    rationale: amendment.rationale,
    now,
    bodyLines: [
      `## 技术顾问有界契约修订 (${decisionId})`,
      ``,
      `- 契约版本: v${card.contract_version} -> v${bumpResult.newVersion}`,
      `- 选定方案: ${parsed.frontmatter.chosen_approach}`,
      `- 修订依据: ${amendment.rationale}`,
      `- 新增测试范围路径: ${amendGuard.normalizedAddScopePaths.length > 0 ? amendGuard.normalizedAddScopePaths.join(", ") : "(无，仅契约语义澄清)"}`,
      ...(amendment.clarification_note !== undefined
        ? [`- 契约澄清条款: ${amendment.clarification_note}`]
        : []),
      `- 强制断言质量约束: 必须以等价或更强的断言替换与需求矛盾的旧断言，严禁删除、跳过或削弱任何测试断言；下游 review 阶段须遵守本条已生效的绑定澄清，同时严格核查新断言强度。`,
      ...(advisorReq ? [`- 触发原因: ${advisorReq.trigger} (${advisorReq.reason})`] : []),
      ...(bodyText ? [``, bodyText] : []),
      ``,
    ],
  });

  params.clearAdvisorRequest();
  const pathSummary =
    amendGuard.normalizedAddScopePaths.length > 0
      ? `新增测试范围 [${amendGuard.normalizedAddScopePaths.join(", ")}]`
      : "仅契约澄清";
  appendTaskBoardEntryBestEffort(store, taskId, {
    stage: "advise",
    role: "advisor",
    run_id: runMeta.run_id,
    kind: "advise",
    status: "ok",
    summary: `顾问有界契约修订 v${card.contract_version}->v${bumpResult.newVersion} (${pathSummary}): ${compactBoardText(amendment.rationale, 120)}`,
  });
  params.evictWarmTask();

  const nextState = deriveTaskStatus(store.readTaskCard(taskId), store.readStateEvents(taskId));
  params.syncCaffeinate();
  params.publishTaskUpdated({
    status: nextState.status,
    ...(nextState.stage !== null ? { stage: nextState.stage } : {}),
    contractVersion: bumpResult.newVersion,
  });
  params.wake();
  return { applied: true, newVersion: bumpResult.newVersion };
}

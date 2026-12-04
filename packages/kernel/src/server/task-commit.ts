import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  CardContractSchema,
  TaskCardSchema,
  describeTaskAcceptanceMode,
  type PendingDecision,
  type TaskAttachment,
  type TaskCard,
} from "@kiln/protocol";
import { getTaskPipelineStages, type TaskStateMachine } from "../state/index.js";
import { assertSafeSegment, type DerivedTaskState, type KilnStore } from "../store/index.js";
import { copyDraftAttachmentsToTask, validateCommitAttachments } from "./attachments.js";
import type { CaffeinateController } from "./caffeinate.js";
import { ServerHttpError } from "./errors.js";
import {
  countRunningLeafTasks,
  PendingDecisionStore,
  resolveCardLimits,
} from "./pending-decisions.js";
import {
  validateCommitContract,
  validateCommitWorkflow,
  validateCommitWorkspace,
} from "./space-inspect.js";
import type { SseHub } from "./sse.js";

export interface TaskCommitInputItem {
  key?: string;
  id?: string;
  title: string;
  space: string;
  priority?: TaskCard["priority"];
  track?: TaskCard["track"];
  workspace_mode?: TaskCard["workspace_mode"];
  parent?: string | null;
  depends_on?: string[];
  workflow?: TaskCard["workflow"];
  autonomy?: TaskCard["autonomy"];
  attachments?: TaskAttachment[];
  external_ref?: TaskCard["external_ref"];
  contract: Partial<TaskCard["contract"]> & Record<string, unknown>;
  limits?: Parameters<typeof resolveCardLimits>[1];
  brief_markdown: string;
  research_markdown?: string | null;
  source_draft_id?: string;
  source_draft_attachments?: TaskAttachment[];
}

export interface TaskCommitDeps {
  store: KilnStore;
  stateMachine: TaskStateMachine;
  pendingDecisions: PendingDecisionStore;
  sseHub: SseHub;
  caffeinate: CaffeinateController;
  onTaskQueued?: (taskId: string) => void;
}

export interface CommitTaskCardsBatchOptions {
  archiveDraftId?: string;
  publishDraftsCatalogChanged?: boolean;
  /** Keep empty/unset when items omit workflow (defaults to card schema defaults). */
  now?: string;
}

export interface CommittedTaskItem {
  ok: true;
  card: TaskCard;
  state: DerivedTaskState & { effectivePriority: TaskCard["priority"] };
  workflow_summary: {
    accept_mode: ReturnType<typeof describeTaskAcceptanceMode>;
    stages: ReturnType<typeof getTaskPipelineStages>;
  };
}

export interface CommitTaskCardsBatchResult {
  items: CommittedTaskItem[];
  refToTaskId: Record<string, string>;
}

function sortCommitItemsTopologically(
  items: readonly TaskCommitInputItem[],
): TaskCommitInputItem[] {
  const byRef = new Map<string, TaskCommitInputItem>();
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();

  for (const item of items) {
    if (item.key !== undefined) {
      if (seenKeys.has(item.key)) {
        throw new ServerHttpError(400, {
          error: "duplicate_dispatch_key",
          key: item.key,
          message: `Duplicate dispatch key "${item.key}"`,
        });
      }
      if (byRef.has(item.key)) {
        throw new ServerHttpError(400, {
          error: "duplicate_dispatch_ref",
          ref: item.key,
          message: `Dispatch key "${item.key}" collides with an existing task id in batch`,
        });
      }
      seenKeys.add(item.key);
      byRef.set(item.key, item);
    }
    if (item.id !== undefined) {
      if (seenIds.has(item.id)) {
        throw new ServerHttpError(400, {
          error: "duplicate_dispatch_id",
          taskId: item.id,
          message: `Duplicate dispatch task id "${item.id}"`,
        });
      }
      if (byRef.has(item.id) && byRef.get(item.id) !== item) {
        throw new ServerHttpError(400, {
          error: "duplicate_dispatch_ref",
          ref: item.id,
          message: `Dispatch task id "${item.id}" collides with an existing key in batch`,
        });
      }
      seenIds.add(item.id);
      byRef.set(item.id, item);
    }
  }

  const visitState = new Map<TaskCommitInputItem, 0 | 1 | 2>();
  const ordered: TaskCommitInputItem[] = [];

  const visit = (item: TaskCommitInputItem): void => {
    const mark = visitState.get(item) ?? 0;
    if (mark === 1) {
      throw new ServerHttpError(400, {
        error: "dependency_cycle",
        message: "Dependency cycle detected in dispatch batch",
      });
    }
    if (mark === 2) {
      return;
    }
    visitState.set(item, 1);
    for (const dep of item.depends_on ?? []) {
      const target = byRef.get(dep);
      if (target) {
        visit(target);
      }
    }
    visitState.set(item, 2);
    ordered.push(item);
  };

  for (const item of items) {
    visit(item);
  }
  return ordered;
}

/**
 * Shared atomic task-card commit pipeline across `/api/drafts/:id/commit`,
 * `commitSplitCards`, `/api/tasks/express`, and `/api/tasks/dispatch`.
 * Topologically orders intra-batch dependencies, validates every card before writes,
 * rolls back partial creations in reverse order on error, and emits SSE + upstream decisions.
 */
export function commitTaskCardsBatch(
  deps: TaskCommitDeps,
  rawItems: readonly TaskCommitInputItem[],
  options?: CommitTaskCardsBatchOptions,
): CommitTaskCardsBatchResult {
  const { store, stateMachine, pendingDecisions, sseHub, caffeinate, onTaskQueued } = deps;
  const ordered = sortCommitItemsTopologically(rawItems);
  const roster = store.readEffectiveRosterConfig();
  const refToTaskId: Record<string, string> = {};
  const assignedIds = new Set<string>();
  const now = options?.now ?? new Date().toISOString();

  const resolvedSpecs = ordered.map((item) => {
    const taskId = assertSafeSegment(item.id ?? `t-${randomUUID().slice(0, 8)}`, "taskId");
    if (
      assignedIds.has(taskId) ||
      store.getTaskIndex(taskId) !== null ||
      fs.existsSync(store.paths.cardYaml(taskId))
    ) {
      throw new ServerHttpError(409, {
        error: "task_already_exists",
        taskId,
        message: `Task "${taskId}" already exists`,
      });
    }
    assignedIds.add(taskId);
    if (item.key !== undefined) {
      refToTaskId[assertSafeSegment(item.key, "key")] = taskId;
    }
    if (item.id !== undefined) {
      refToTaskId[taskId] = taskId;
    }

    const space = assertSafeSegment(item.space, "space");
    const workspaceMode = item.workspace_mode ?? "git_worktree";
    validateCommitWorkspace(store, space, workspaceMode);
    validateCommitWorkflow(workspaceMode, item.workflow, roster);
    const normalizedContract = CardContractSchema.parse({
      ...item.contract,
      accept_files_hash:
        typeof item.contract.accept_files_hash === "string" &&
        item.contract.accept_files_hash.trim().length > 0
          ? item.contract.accept_files_hash.trim()
          : "pending",
    });
    validateCommitContract(store, normalizedContract);

    return { item, normalizedContract, taskId, space, workspaceMode };
  });

  const createdRecords: Array<{
    card: TaskCard;
    state: DerivedTaskState;
    effectivePriority: TaskCard["priority"];
  }> = [];

  try {
    for (const spec of resolvedSpecs) {
      const { item, normalizedContract, taskId, space, workspaceMode } = spec;
      let resolvedAttachments: TaskAttachment[] | undefined =
        item.attachments && item.attachments.length > 0 ? item.attachments : undefined;
      if (item.source_draft_id !== undefined) {
        const copied = copyDraftAttachmentsToTask(
          store,
          item.source_draft_id,
          taskId,
          item.source_draft_attachments,
        );
        resolvedAttachments = copied.length > 0 ? copied : undefined;
      }
      if (resolvedAttachments) {
        validateCommitAttachments(resolvedAttachments, taskId);
      }

      const dependsOn = (item.depends_on ?? []).map((dep) => refToTaskId[dep] ?? dep);
      const card = TaskCardSchema.parse({
        schema_version: 1,
        id: taskId,
        title: item.title,
        space,
        priority: item.priority ?? "P2",
        track: item.track ?? "L2",
        workspace_mode: workspaceMode,
        parent: item.parent ?? null,
        depends_on: dependsOn,
        ...(item.workflow !== undefined ? { workflow: item.workflow } : {}),
        ...(item.autonomy !== undefined ? { autonomy: item.autonomy } : {}),
        ...(resolvedAttachments !== undefined ? { attachments: resolvedAttachments } : {}),
        ...(item.external_ref !== undefined ? { external_ref: item.external_ref } : {}),
        contract_version: 1,
        contract: normalizedContract,
        limits: resolveCardLimits(store, item.limits),
        created_at: now,
        updated_at: now,
      });

      const created = stateMachine.createTask(card, item.brief_markdown);
      createdRecords.push(created);
      if (item.research_markdown && item.research_markdown.trim().length > 0) {
        store.writeTaskResearch(created.card.id, item.research_markdown);
      }
    }
  } catch (err) {
    if (createdRecords.length > 0) {
      for (let i = createdRecords.length - 1; i >= 0; i -= 1) {
        try {
          store.deleteTaskOnRollback(createdRecords[i]!.card.id);
        } catch {
          // Preserve primary failure if rollback cleanup encounters secondary errors.
        }
      }
      stateMachine.syncAllEffectivePriorities();
    }
    caffeinate.syncRunningCount(countRunningLeafTasks(store));
    throw err;
  }

  if (options?.archiveDraftId !== undefined) {
    store.deleteDraft(options.archiveDraftId);
  }
  caffeinate.syncRunningCount(countRunningLeafTasks(store));

  const committedItems: CommittedTaskItem[] = [];
  for (const created of createdRecords) {
    if (created.state.status === "waiting") {
      const dec: PendingDecision | null = pendingDecisions.ensureUpstreamCancelledDecision(
        created.card.id,
      );
      if (dec) {
        sseHub.publish({
          type: "decision.requested",
          taskId: created.card.id,
          priority: created.card.priority,
          question: dec.question,
        });
      }
    }
    sseHub.publish({
      type: "task.updated",
      taskId: created.card.id,
      patch: {
        status: created.state.status,
        priority: created.card.priority,
        effectivePriority: created.effectivePriority,
        contractVersion: created.card.contract_version,
      },
    });
    if (created.state.status === "queued") {
      onTaskQueued?.(created.card.id);
    }
    committedItems.push({
      ok: true,
      card: created.card,
      state: {
        ...created.state,
        effectivePriority: created.effectivePriority,
      },
      workflow_summary: {
        accept_mode: describeTaskAcceptanceMode({
          track: created.card.track,
          human_accept: created.card.contract.human_accept,
          workflow: created.card.workflow,
        }),
        stages: getTaskPipelineStages(created.card, created.card.track),
      },
    });
  }

  if (options?.publishDraftsCatalogChanged) {
    sseHub.publish({
      type: "catalog.changed",
      scope: "drafts",
      at: new Date().toISOString(),
    });
  }

  return {
    items: committedItems,
    refToTaskId,
  };
}

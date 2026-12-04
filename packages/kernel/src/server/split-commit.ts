import {
  WbSplitCardsPlanInputSchema,
  validateSplitCardsDag,
  type TaskCard,
  type WbSplitCardsPlanInput,
} from "@kiln/protocol";
import type { TaskStateMachine } from "../state/index.js";
import type { DerivedTaskState, KilnStore } from "../store/index.js";
import type { CaffeinateController } from "./caffeinate.js";
import { ServerHttpError } from "./errors.js";
import type { PendingDecisionStore } from "./pending-decisions.js";
import type { SseHub } from "./sse.js";
import { commitTaskCardsBatch, type TaskCommitInputItem } from "./task-commit.js";

export interface CommitSplitCardsDeps {
  store: KilnStore;
  stateMachine: TaskStateMachine;
  pendingDecisions: PendingDecisionStore;
  sseHub: SseHub;
  caffeinate: CaffeinateController;
  onTaskQueued?: (taskId: string) => void;
}

export interface CommitSplitCardsResult {
  ok: true;
  mode: "commit_split_cards";
  tempIdToTaskId: Record<string, string>;
  cards: TaskCard[];
  states: Array<DerivedTaskState & { effectivePriority: TaskCard["priority"] }>;
}

/**
 * Atomically validates and commits 2–12 dependent split task cards in topological order
 * from either `POST /api/drafts/:id/commit-split` or MCP `wb_plan(mode: "commit_split_cards")`.
 * Rolls back any partially created tasks if any item fails mid-commit, keeping the draft intact.
 */
export function commitSplitCards(
  deps: CommitSplitCardsDeps,
  rawInput: WbSplitCardsPlanInput,
): CommitSplitCardsResult {
  const { store } = deps;
  const input = WbSplitCardsPlanInputSchema.parse(rawInput);

  if (input.draft_id !== undefined && !store.readDraft(input.draft_id)) {
    throw new ServerHttpError(404, {
      error: "draft_not_found",
      draftId: input.draft_id,
      message: `Draft "${input.draft_id}" does not exist`,
    });
  }

  const dag = validateSplitCardsDag(input.cards);
  if (!dag.ok) {
    throw new ServerHttpError(400, {
      error: "invalid_split_dag",
      errors: dag.errors,
      message: dag.errors.join("; "),
    });
  }

  const existingTaskIds = new Set(store.listTasks().map((t) => t.id));
  for (const item of input.cards) {
    for (const depId of item.depends_on) {
      if (!existingTaskIds.has(depId)) {
        throw new ServerHttpError(400, {
          error: "unknown_dependency",
          tempId: item.temp_id,
          dependencyId: depId,
          message: `Card "${item.temp_id}" references unknown existing task "${depId}" in depends_on`,
        });
      }
    }
  }

  const byTempId = new Map(input.cards.map((c) => [c.temp_id.trim(), c]));
  const draftResearch =
    input.draft_id !== undefined ? store.readDraftResearch(input.draft_id) : null;

  const items: TaskCommitInputItem[] = dag.order.map((tempId) => {
    const item = byTempId.get(tempId)!;
    const trimmedTempId = item.temp_id.trim();
    return {
      key: trimmedTempId,
      title: item.title,
      space: item.space,
      priority: item.priority,
      track: item.track,
      workspace_mode: item.workspace_mode,
      depends_on: Array.from(
        new Set([...item.depends_on, ...item.depends_on_temp_ids.map((tid) => tid.trim())]),
      ),
      ...(item.workflow !== undefined ? { workflow: item.workflow } : {}),
      ...(input.draft_id !== undefined
        ? {
            source_draft_id: input.draft_id,
            ...(item.attachments !== undefined
              ? { source_draft_attachments: item.attachments }
              : {}),
          }
        : item.attachments !== undefined && item.attachments.length > 0
          ? { attachments: item.attachments }
          : {}),
      contract: item.contract,
      ...(item.limits !== undefined ? { limits: item.limits } : {}),
      brief_markdown: item.brief_markdown,
      ...(draftResearch ? { research_markdown: draftResearch } : {}),
    };
  });

  const batch = commitTaskCardsBatch(
    deps,
    items,
    input.draft_id !== undefined ? { archiveDraftId: input.draft_id } : {},
  );

  return {
    ok: true,
    mode: "commit_split_cards",
    tempIdToTaskId: batch.refToTaskId,
    cards: batch.items.map((i) => i.card),
    states: batch.items.map((i) => i.state),
  };
}

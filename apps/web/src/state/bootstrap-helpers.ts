import type {
  Priority,
  TaskCard,
  Track,
  WorkflowBlueprint,
  WorkspaceMode,
} from "@kiln/protocol/web";
import type { BootstrapTask } from "../api/types";

export function computeRunningLeafCount(tasks: readonly BootstrapTask[]): number {
  const parentIds = new Set<string>();
  for (const t of tasks) {
    if (t.parent_id) parentIds.add(t.parent_id);
  }
  return tasks.filter((t) => t.status === "running" && !parentIds.has(t.id)).length;
}

export function buildOptimisticBootstrapTask(
  rawCard: Partial<TaskCard> | undefined,
  rawState: Record<string, unknown> | undefined,
  fallback: {
    id: string;
    title: string;
    space: string;
    priority: Priority;
    track: Track;
    workspace_mode: WorkspaceMode;
    depends_on: string[];
    workflow?: WorkflowBlueprint;
    summary?: string;
  },
): BootstrapTask {
  const now = new Date().toISOString();
  const status =
    typeof rawState?.status === "string" ? (rawState.status as BootstrapTask["status"]) : "queued";
  const stage =
    typeof rawState?.stage === "string" ? (rawState.stage as BootstrapTask["stage"]) : null;
  const round = typeof rawState?.round === "number" ? rawState.round : null;
  const activeRunId = typeof rawState?.activeRunId === "string" ? rawState.activeRunId : null;
  const effectivePriority =
    typeof rawState?.effectivePriority === "string"
      ? (rawState.effectivePriority as Priority)
      : (rawCard?.priority ?? fallback.priority);
  const contractVersion =
    typeof rawState?.contractVersion === "number"
      ? rawState.contractVersion
      : (rawCard?.contract_version ?? 1);
  const workflow = rawCard?.workflow ?? fallback.workflow;

  return {
    id: rawCard?.id ?? fallback.id,
    space: rawCard?.space ?? fallback.space,
    parent_id: rawCard?.parent ?? null,
    title: rawCard?.title ?? fallback.title,
    priority: rawCard?.priority ?? fallback.priority,
    effective_priority: effectivePriority,
    track: rawCard?.track ?? fallback.track,
    workspace_mode: rawCard?.workspace_mode ?? fallback.workspace_mode,
    ...(workflow !== undefined ? { workflow } : {}),
    status,
    stage,
    round,
    active_run_id: activeRunId,
    contract_version: contractVersion,
    depends_on: rawCard?.depends_on ?? fallback.depends_on,
    created_at: rawCard?.created_at ?? now,
    updated_at: rawCard?.updated_at ?? now,
    tokens: {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
    },
    cost_usd: 0,
    summary: rawCard?.contract?.goal ?? fallback.summary ?? fallback.title,
  };
}

export function mergeOptimisticTasks(
  existing: readonly BootstrapTask[],
  incoming: readonly BootstrapTask[],
): BootstrapTask[] {
  const map = new Map(existing.map((t) => [t.id, t]));
  for (const task of incoming) {
    if (!map.has(task.id)) {
      map.set(task.id, task);
    }
  }
  return Array.from(map.values());
}

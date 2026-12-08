import {
  TaskDiagnoseReportSchema,
  type TaskDiagnoseChildSummary,
  type TaskDiagnoseReport,
} from "@kiln/protocol";
import {
  deriveTaskStatus,
  discoverChildTaskIdsReadOnly,
  readTaskDiagnoseDiskBundle,
  type TaskDiagnoseDiskBundle,
} from "../store/index.js";
import { aggregateTreeSummary, evaluateRun, summarizeTaskRuns } from "./task-diagnose-metrics.js";

export interface DiagnoseTaskOptions {
  kilnHome?: string;
  taskId: string;
  includeChildren?: boolean;
}

/**
 * Computes a complete single-task diagnostic report purely from a read-only disk bundle.
 */
export function diagnoseTaskFromBundle(bundle: TaskDiagnoseDiskBundle): TaskDiagnoseReport {
  const derived = deriveTaskStatus(bundle.card, bundle.stateEvents);
  const seenFailedImplementGateSigs = new Set<string>();
  const evaluations = bundle.runs.map((run) =>
    evaluateRun(bundle, run, seenFailedImplementGateSigs),
  );
  const summary = summarizeTaskRuns(bundle, evaluations, derived.status);
  const runs = evaluations.map((e) => e.entry);

  return TaskDiagnoseReportSchema.parse({
    schema_version: 1,
    task_id: bundle.taskId,
    parent_id: bundle.card.parent,
    title: bundle.card.title,
    space: bundle.card.space,
    track: derived.track,
    status: derived.status,
    contract_version: derived.contractVersion,
    created_at: bundle.card.created_at,
    updated_at: derived.updatedAt,
    runs,
    summary,
    children: [],
    tree_summary: summary,
    warnings: bundle.warnings,
  });
}

/**
 * Runs 100% read-only, offline-capable task diagnostics for `taskId` (and descendant
 * child subtasks unless `includeChildren: false`). Never mutates disk or SQLite WAL/SHM.
 */
export function diagnoseTask(options: DiagnoseTaskOptions): TaskDiagnoseReport {
  const rootBundle = readTaskDiagnoseDiskBundle(options.kilnHome, options.taskId);
  const rootReport = diagnoseTaskFromBundle(rootBundle);

  if (options.includeChildren === false) {
    return rootReport;
  }

  const childIds = discoverChildTaskIdsReadOnly(options.kilnHome, rootBundle.taskId);
  if (childIds.length === 0) {
    return rootReport;
  }

  const children: TaskDiagnoseChildSummary[] = [];
  const allWarnings = [...rootReport.warnings];

  for (const childId of childIds) {
    const childBundle = readTaskDiagnoseDiskBundle(options.kilnHome, childId);
    const childReport = diagnoseTaskFromBundle(childBundle);
    children.push({
      task_id: childReport.task_id,
      parent_id: childReport.parent_id,
      title: childReport.title,
      status: childReport.status,
      summary: childReport.summary,
      runs: childReport.runs,
    });
    for (const w of childReport.warnings) {
      allWarnings.push(`[${childId}] ${w}`);
    }
  }

  const treeSummary = aggregateTreeSummary(rootReport.summary, children);

  return TaskDiagnoseReportSchema.parse({
    ...rootReport,
    children,
    tree_summary: treeSummary,
    warnings: allWarnings,
  });
}

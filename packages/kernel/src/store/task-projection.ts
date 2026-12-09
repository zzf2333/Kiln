import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  PRIORITY_RANK,
  RunEventSchema,
  RunMetaSchema,
  StageIdSchema,
  parseFrontmatterMarkdown,
  type CardContract,
  type Priority,
  type RunEvent,
  type RunMeta,
  type StageId,
  type StateEvent,
  type TaskCard,
  type TaskStatus,
  type Track,
} from "@kiln/protocol";
import {
  readNdjsonValidated,
  readYamlOptional,
  writeFileAtomic,
  ensureDir,
  appendNdjsonLine,
} from "./fs-atomic.js";
import { assertSafeSegment, type KilnPaths } from "./paths.js";
import type { UsageTurnRow } from "./sqlite.js";

export const ChatUsageDiskEntrySchema = z.object({
  run_id: z.string().min(1),
  task_id: z.string().min(1),
  stage: StageIdSchema.nullable().optional(),
  roster_role: z.string().min(1).nullable().optional(),
  session_reused: z.boolean().optional(),
  event: RunEventSchema,
});

export function toUsageTurnRow(
  meta: {
    runId: string;
    taskId: string;
    stage: StageId | null;
    rosterRole: string | null;
    sessionReused: boolean;
  },
  event: Extract<RunEvent, { kind: "usage" }>,
): UsageTurnRow {
  return {
    run_id: meta.runId,
    turn_id: event.turnId,
    task_id: meta.taskId,
    agent: event.agent,
    model: event.model,
    input_tokens: event.inputTokens,
    cached_input_tokens: event.cachedInputTokens ?? 0,
    output_tokens: event.outputTokens,
    cache_write_tokens: event.cacheWriteTokens ?? 0,
    reasoning_tokens: event.reasoningTokens ?? 0,
    provider_cost_usd: event.providerCostUsd ?? null,
    cost_source: event.costSource ?? null,
    stage: meta.stage,
    roster_role: meta.rosterRole,
    session_reused: meta.sessionReused ? 1 : 0,
    recorded_at: event.at,
  };
}

export const STAGE_ORDER: Record<StageId, number> = {
  intake: 0,
  research: 1,
  plan: 2,
  implement: 3,
  verify: 4,
  accept: 5,
  review: 6,
  triage: 7,
  advise: 8,
  deliver: 9,
};

export interface DerivedTaskState {
  status: TaskStatus;
  stage: StageId | null;
  stepIndex: number | null;
  round: number | null;
  activeRunId: string | null;
  priority: Priority;
  track: Track;
  contractVersion: number;
  updatedAt: string;
}

export interface SubmitReceiptInput {
  taskId: string;
  runId: string;
  contractVersion: number;
  runDirName: string;
  markdown: string;
  now?: string;
}

export type SubmitReceiptResult =
  | { accepted: true; receiptPath: string }
  | { accepted: false; archivedPath: string; reason: "lease_mismatch_or_expired" };

export interface BumpContractVersionInput {
  taskId: string;
  contractPatch: Partial<CardContract>;
  affectedStages: StageId[];
  acceptFilesHash?: string;
  amendedBy?: "human" | "advisor";
  rationale?: string;
  now?: string;
}

export interface BumpContractVersionResult {
  newVersion: number;
  archivedReceipts: string[];
}

export function deriveTaskStatus(
  card: TaskCard,
  stateEvents: readonly StateEvent[],
): DerivedTaskState {
  let status: TaskStatus = "queued";
  let stage: StageId | null = null;
  let stepIndex: number | null = null;
  let round: number | null = null;
  let activeRunId: string | null = null;
  let priority: Priority = card.priority;
  let track: Track = card.track;
  let contractVersion = card.contract_version;
  let updatedAt = card.updated_at;

  for (const event of stateEvents) {
    if (event.at > updatedAt) {
      updatedAt = event.at;
    }

    switch (event.type) {
      case "queued":
        status = "queued";
        activeRunId = null;
        break;
      case "running":
        status = "running";
        stage = event.stage;
        if (event.step_index !== undefined) {
          stepIndex = event.step_index;
        }
        round = event.round;
        activeRunId = event.run_id;
        break;
      case "paused":
        status = "paused";
        if (event.stage !== undefined) {
          stage = event.stage;
        }
        if (event.step_index !== undefined) {
          stepIndex = event.step_index;
        }
        activeRunId = null;
        break;
      case "resumed":
        status = "queued";
        stage = event.stage;
        stepIndex = event.step_index ?? null;
        activeRunId = null;
        break;
      case "waiting":
        status = "waiting";
        activeRunId = null;
        break;
      case "decided":
        activeRunId = null;
        if (event.action === "resume") {
          status = "queued";
          if (event.step_index !== undefined) {
            stepIndex = event.step_index;
          }
          if (event.target_stage !== undefined) {
            stage = event.target_stage;
            round = null;
            if (event.step_index === undefined) {
              stepIndex = null;
            }
          }
        } else if (event.action === "return_external") {
          status = "external";
        } else if (event.action === "finish") {
          status = "done";
        } else if (event.action === "cancel") {
          status = "cancelled";
        }
        break;
      case "steered":
        break;
      case "external":
        status = "external";
        activeRunId = null;
        break;
      case "done":
        status = "done";
        activeRunId = null;
        break;
      case "cancelled":
        status = "cancelled";
        activeRunId = null;
        break;
      case "contract_updated":
        if (event.to_version > contractVersion) {
          contractVersion = event.to_version;
        }
        if (event.affected_stages.length > 0) {
          const earliestAffected = [...event.affected_stages].sort(
            (a, b) => STAGE_ORDER[a] - STAGE_ORDER[b],
          )[0];
          if (earliestAffected !== undefined) {
            stage = earliestAffected;
            round = null;
            stepIndex = null;
          }
        }
        if (status === "running") {
          status = "queued";
          activeRunId = null;
        }
        break;
      case "priority_changed":
        priority = event.to;
        break;
      case "track_escalated":
        track = event.to;
        break;
      case "checkpoint_rolled_back":
        break;
      case "workflow_patched":
        status = "queued";
        stage = event.resume_stage;
        stepIndex = event.resume_step_index;
        round = null;
        activeRunId = null;
        break;
      case "subtasks_spawned":
        status = "queued";
        stage = event.resume_stage;
        stepIndex = event.resume_step_index;
        round = null;
        activeRunId = null;
        break;
      case "stage_fast_forwarded":
        status = "queued";
        stage = event.to_stage;
        stepIndex = event.to_step_index ?? null;
        round = null;
        activeRunId = null;
        break;

      case "contract_tests_locked":
        break;
    }
  }

  return {
    status,
    stage,
    stepIndex,
    round,
    activeRunId,
    priority,
    track,
    contractVersion,
    updatedAt,
  };
}

export function uniqueArchivePath(dir: string, baseNameWithoutExt: string): string {
  const safeBase = assertSafeSegment(baseNameWithoutExt, "archiveFile");
  let candidate = path.join(dir, `${safeBase}.md`);
  if (!fs.existsSync(candidate)) {
    return candidate;
  }
  candidate = path.join(dir, `${safeBase}-${randomUUID().slice(0, 8)}.md`);
  return candidate;
}

export function isTerminalStatus(status: TaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

export function propagateEffectivePriorities(
  cards: Map<string, TaskCard>,
  derivedByTask: Map<string, DerivedTaskState>,
): Map<string, Priority> {
  const effective = new Map<string, Priority>();
  for (const [taskId, derived] of derivedByTask) {
    effective.set(taskId, derived.priority);
  }

  const visit = (taskId: string, inheritedPriority: Priority, visited: Set<string>): void => {
    const card = cards.get(taskId);
    const derived = derivedByTask.get(taskId);
    if (!card || !derived || isTerminalStatus(derived.status)) {
      return;
    }

    const current = effective.get(taskId) ?? derived.priority;
    if (PRIORITY_RANK[inheritedPriority] < PRIORITY_RANK[current]) {
      effective.set(taskId, inheritedPriority);
    }

    const nextPriority = effective.get(taskId) ?? current;
    for (const depId of card.depends_on) {
      if (visited.has(depId)) continue;
      visited.add(depId);
      visit(depId, nextPriority, visited);
      visited.delete(depId);
    }
  };

  for (const [taskId, derived] of derivedByTask) {
    if (!isTerminalStatus(derived.status)) {
      visit(taskId, derived.priority, new Set([taskId]));
    }
  }

  return effective;
}

export interface ScannedRun {
  runDirName: string;
  runMeta: RunMeta | null;
  hasReceipt: boolean;
  events: RunEvent[];
}

export function scanTaskRuns(paths: KilnPaths, taskId: string): ScannedRun[] {
  const runsDir = paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return [];
  }

  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  const scanned: ScannedRun[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    const runDirName = assertSafeSegment(entry.name, "runDirName");
    const runYamlPath = paths.runYaml(taskId, runDirName);
    const receiptPath = paths.receiptMd(taskId, runDirName);
    const eventsPath = paths.runEventsNdjson(taskId, runDirName);

    const runMeta = readYamlOptional(runYamlPath, RunMetaSchema);
    const hasReceipt = fs.existsSync(receiptPath);
    const events = readNdjsonValidated(eventsPath, RunEventSchema);

    scanned.push({ runDirName, runMeta, hasReceipt, events });
  }

  return scanned;
}

export function syncChatUsageBeforeTaskDelete(
  paths: KilnPaths,
  safeTaskId: string,
  purgeUsage: boolean,
): void {
  if (purgeUsage) {
    if (!fs.existsSync(paths.chatUsageNdjson)) {
      return;
    }
    const remaining = readNdjsonValidated(paths.chatUsageNdjson, ChatUsageDiskEntrySchema).filter(
      (entry) => entry.task_id !== safeTaskId,
    );
    if (remaining.length === 0) {
      fs.rmSync(paths.chatUsageNdjson, { force: true });
    } else {
      writeFileAtomic(
        paths.chatUsageNdjson,
        remaining.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      );
    }
    return;
  }

  const existingKeys = new Set<string>();
  if (fs.existsSync(paths.chatUsageNdjson)) {
    for (const entry of readNdjsonValidated(paths.chatUsageNdjson, ChatUsageDiskEntrySchema)) {
      if (entry.event.kind === "usage") {
        existingKeys.add(`${entry.run_id}\0${entry.event.turnId}`);
      }
    }
  }
  for (const run of scanTaskRuns(paths, safeTaskId)) {
    if (!run.runMeta) continue;
    for (const ev of run.events) {
      if (ev.kind !== "usage") continue;
      const dedupeKey = `${run.runMeta.run_id}\0${ev.turnId}`;
      if (existingKeys.has(dedupeKey)) continue;
      existingKeys.add(dedupeKey);
      const diskEntry = ChatUsageDiskEntrySchema.parse({
        run_id: run.runMeta.run_id,
        task_id: safeTaskId,
        stage: run.runMeta.stage ?? null,
        roster_role: run.runMeta.roster_role ?? null,
        session_reused: Boolean(run.runMeta.session_reused),
        event: ev,
      });
      ensureDir(paths.usageDir);
      appendNdjsonLine(paths.chatUsageNdjson, diskEntry);
    }
  }
}

export function archiveSupersededReceipts(
  paths: KilnPaths,
  taskId: string,
  newVersion: number,
  affectedStages: readonly StageId[],
): string[] {
  const affectedSet = new Set(affectedStages);
  const minAffectedOrder =
    affectedStages.length > 0 ? Math.min(...affectedStages.map((s) => STAGE_ORDER[s])) : -1;

  const archivedReceipts: string[] = [];
  const runsDir = paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return archivedReceipts;
  }

  for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const runDirName = assertSafeSegment(entry.name, "runDirName");
    const receiptPath = paths.receiptMd(taskId, runDirName);
    if (!fs.existsSync(receiptPath)) continue;

    const meta = readYamlOptional(paths.runYaml(taskId, runDirName), RunMetaSchema);

    let runId: string;
    let runContractVersion: number;
    let stageMatch: boolean;

    if (meta) {
      runId = meta.run_id;
      runContractVersion = meta.contract_version;
      stageMatch =
        affectedStages.length === 0 ||
        affectedSet.has(meta.stage) ||
        STAGE_ORDER[meta.stage] >= minAffectedOrder;
    } else {
      const parsedFm = parseFrontmatterMarkdown(fs.readFileSync(receiptPath, "utf8"));
      const rawRunId = parsedFm.frontmatter.run_id;
      const rawVer = parsedFm.frontmatter.contract_version;
      if (typeof rawRunId !== "string" || typeof rawVer !== "number") {
        continue;
      }
      runId = rawRunId;
      runContractVersion = rawVer;
      stageMatch = true;
    }

    if (runContractVersion < newVersion && stageMatch) {
      const historyDir = paths.runHistoryDir(taskId, runDirName);
      ensureDir(historyDir);
      const destPath = uniqueArchivePath(
        historyDir,
        `${assertSafeSegment(runId, "runId")}-superseded-v${runContractVersion}`,
      );
      fs.renameSync(receiptPath, destPath);
      archivedReceipts.push(destPath);
    }
  }

  return archivedReceipts;
}

export function cleanupTaskDropboxFiles(paths: KilnPaths, safeTaskId: string): void {
  const dropboxDir = path.join(paths.home, "run", "receipt-dropbox");
  if (!fs.existsSync(dropboxDir)) return;
  const prefix = `run-${safeTaskId}-`;
  for (const name of fs.readdirSync(dropboxDir)) {
    if (name.startsWith(prefix)) {
      fs.rmSync(path.join(dropboxDir, name), { force: true });
    }
  }
}

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  AcceptVerificationReportSchema,
  DispatchTasksRequestSchema,
  ExpressTaskRequestSchema,
  GateReportSchema,
  TaskCardSchema,
  buildWorkflowPreset,
  describeTaskAcceptanceMode,
  type AutonomyMode,
  type DeliverConfig,
  type DispatchTaskItem,
  type DoneCardEvidenceDigest,
  type ExpressTaskRequest,
  type SpaceConfig,
  type TaskCard,
} from "@kiln/protocol";
import { getTaskPipelineStages, type TaskStateMachine } from "../state/index.js";
import {
  assertSafeSegment,
  readYamlOptional,
  type DerivedTaskState,
  type KilnStore,
} from "../store/index.js";
import type { CaffeinateController } from "./caffeinate.js";
import { ServerHttpError } from "./errors.js";
import {
  countRunningLeafTasks,
  PendingDecisionStore,
  resolveCardLimits,
} from "./pending-decisions.js";
import {
  inspectGitSpacePath,
  validateCommitContract,
  validateCommitWorkflow,
  validateCommitWorkspace,
} from "./space-inspect.js";
import type { SseHub } from "./sse.js";

export interface ExpressTaskDeps {
  store: KilnStore;
  stateMachine: TaskStateMachine;
  pendingDecisions: PendingDecisionStore;
  sseHub: SseHub;
  caffeinate: CaffeinateController;
  onTaskQueued?: (taskId: string) => void;
}

export interface ExpressTaskCreatedResult {
  ok: true;
  card: TaskCard;
  state: DerivedTaskState & { effectivePriority: TaskCard["priority"] };
  workflow_summary: {
    accept_mode: string;
    stages: ReturnType<typeof getTaskPipelineStages>;
  };
}

function isValidHostExpressScopePattern(raw: string): boolean {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || /(^|\/)\.\.($|\/)/.test(trimmed)) {
    return false;
  }
  if (!/^(?:~\/|\/|[A-Za-z]:\/)/.test(trimmed)) {
    return false;
  }
  const globIdx = trimmed.search(/[*?[\]{}]/);
  const literal = (globIdx === -1 ? trimmed : trimmed.slice(0, globIdx)).replace(/\/+$/, "");
  if (!literal || literal === "~" || /^[A-Za-z]:$/.test(literal)) {
    return false;
  }
  return true;
}

function buildTitleFromPrompt(prompt: string, explicitTitle?: string): string {
  if (explicitTitle && explicitTitle.trim().length > 0) {
    return explicitTitle.trim();
  }
  const firstLine = prompt
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const raw = (firstLine ?? prompt.trim()).replace(/\s+/g, " ");
  return raw.length > 64 ? `${raw.slice(0, 61)}...` : raw;
}

function buildExpressBriefMarkdown(input: {
  title: string;
  prompt: string;
  space: string;
  acceptCmd: string;
  scope: readonly string[];
  autonomy: AutonomyMode;
}): string {
  return [
    `# ${input.title}`,
    "",
    "## 1. 任务目标",
    input.prompt.trim(),
    "",
    "## 2. 执行与验收基线",
    `- space: \`${input.space}\``,
    `- autonomy: \`${input.autonomy}\``,
    `- scope: ${input.scope.map((s) => `\`${s}\``).join(", ")}`,
    `- accept_cmd: \`${input.acceptCmd}\``,
    "",
  ].join("\n");
}

function resolveTargetSpace(
  store: KilnStore,
  input: Pick<ExpressTaskRequest, "space" | "workspace_mode" | "prompt">,
): { spaceId: string; spaceConfig: SpaceConfig | null } {
  if (input.space !== undefined) {
    const safeSpace = assertSafeSegment(input.space, "space");
    const cfg = store.readSpace(safeSpace);
    if (safeSpace !== "local" && !cfg) {
      throw new ServerHttpError(404, {
        error: "space_not_found",
        space: safeSpace,
        message: `Space "${safeSpace}" does not exist`,
      });
    }
    return { spaceId: safeSpace, spaceConfig: cfg };
  }

  if (input.workspace_mode === "scratch_dir" || input.workspace_mode === "host_scoped") {
    return { spaceId: "local", spaceConfig: store.readSpace("local") };
  }

  const projectSpaces = store
    .listSpaces()
    .filter(
      (sp) =>
        sp.id !== "local" && typeof sp.repo_path === "string" && sp.repo_path.trim().length > 0,
    );
  if (projectSpaces.length === 1) {
    return { spaceId: projectSpaces[0]!.id, spaceConfig: projectSpaces[0]! };
  }

  throw new ServerHttpError(409, {
    error: "express_requires_clarification",
    reason: "ambiguous_or_missing_space",
    prompt: input.prompt,
    message:
      projectSpaces.length === 0
        ? "未绑定项目空间，请指定 space、传 workspace_mode=scratch_dir 或转交 PM 澄清。"
        : `存在 ${projectSpaces.length} 个项目空间，请指定目标 space 或转交 PM 确认。`,
  });
}

async function resolveExpressAcceptCmd(
  input: Pick<ExpressTaskRequest, "accept_cmd" | "prompt">,
  workspaceMode: TaskCard["workspace_mode"],
  spaceId: string,
  spaceConfig: SpaceConfig | null,
): Promise<string> {
  if (input.accept_cmd && input.accept_cmd.trim().length > 0) {
    return input.accept_cmd.trim();
  }
  const configured = spaceConfig?.default_accept_cmd?.trim() || spaceConfig?.scripts?.test?.trim();
  if (configured) {
    return configured;
  }
  if (workspaceMode === "git_worktree" && spaceConfig?.repo_path) {
    const inspected = await inspectGitSpacePath(spaceConfig.repo_path).catch(() => null);
    if (inspected?.default_accept_cmd?.trim()) {
      return inspected.default_accept_cmd.trim();
    }
  }
  if (workspaceMode === "scratch_dir") {
    return "test -d .";
  }
  throw new ServerHttpError(409, {
    error: "express_requires_clarification",
    reason: "missing_accept_cmd",
    space: spaceId,
    prompt: input.prompt,
    message: `空间 "${spaceId}" 未配置默认验收命令，请补充 --accept-cmd 或在立项中澄清。`,
  });
}

function finalizeCreatedExpressTask(
  deps: ExpressTaskDeps,
  created: { card: TaskCard; state: DerivedTaskState; effectivePriority: TaskCard["priority"] },
): ExpressTaskCreatedResult {
  const { pendingDecisions, sseHub, onTaskQueued } = deps;
  if (created.state.status === "waiting") {
    const dec = pendingDecisions.ensureUpstreamCancelledDecision(created.card.id);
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
  return {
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
  };
}

async function createExpressTaskRecord(
  deps: ExpressTaskDeps,
  rawInput: unknown,
): Promise<{ card: TaskCard; state: DerivedTaskState; effectivePriority: TaskCard["priority"] }> {
  const { store, stateMachine } = deps;
  const input = ExpressTaskRequestSchema.parse(rawInput);

  const taskId = assertSafeSegment(input.id ?? `t-${randomUUID().slice(0, 8)}`, "taskId");
  if (store.getTaskIndex(taskId) !== null || fs.existsSync(store.paths.cardYaml(taskId))) {
    throw new ServerHttpError(409, {
      error: "task_already_exists",
      taskId,
      message: `Task "${taskId}" already exists`,
    });
  }

  const { spaceId, spaceConfig } = resolveTargetSpace(store, input);
  const workspaceMode =
    input.workspace_mode ?? (spaceId === "local" ? "scratch_dir" : "git_worktree");
  validateCommitWorkspace(store, spaceId, workspaceMode);

  const acceptCmd = await resolveExpressAcceptCmd(input, workspaceMode, spaceId, spaceConfig);
  if (
    workspaceMode === "host_scoped" &&
    (!input.scope || input.scope.length === 0 || !input.scope.every(isValidHostExpressScopePattern))
  ) {
    throw new ServerHttpError(409, {
      error: "express_requires_clarification",
      reason: "missing_host_scope",
      space: spaceId,
      prompt: input.prompt,
      message: "host_scoped 任务必须显式指定宿主机目标白名单路径（--scope），已转入立项澄清。",
    });
  }
  const scope = input.scope && input.scope.length > 0 ? input.scope : ["**"];
  const title = buildTitleFromPrompt(input.prompt, input.title);
  const workflow =
    workspaceMode === "host_scoped"
      ? buildWorkflowPreset("host_op")
      : buildWorkflowPreset(input.preset, { humanAccept: false });
  const roster = store.readEffectiveRosterConfig();
  validateCommitWorkflow(workspaceMode, workflow, roster);

  const deliver: DeliverConfig =
    workspaceMode === "scratch_dir" || workspaceMode === "host_scoped"
      ? { mode: "manual", cmd: null }
      : { mode: "merge_main", cmd: null };

  const effectiveBriefAutonomy: AutonomyMode =
    input.autonomy ?? store.readConfig("workflows")?.default_autonomy ?? "cruise";

  const now = new Date().toISOString();
  const card = TaskCardSchema.parse({
    schema_version: 1,
    id: taskId,
    title,
    space: spaceId,
    priority: input.priority,
    track: input.preset === "quick" && workspaceMode !== "host_scoped" ? "L1" : "L2",
    workspace_mode: workspaceMode,
    parent: null,
    depends_on: input.depends_on ?? [],
    workflow,
    ...(input.autonomy !== undefined ? { autonomy: input.autonomy } : {}),
    contract_version: 1,
    contract: {
      goal: input.prompt.trim(),
      end: `通过 ${acceptCmd} 验证并完成交付`,
      accept_cmd: acceptCmd,
      accept_files_hash: "pending",
      scope,
      deliver,
      human_accept: false,
      external_actions: "ask",
    },
    limits: resolveCardLimits(store),
    created_at: now,
    updated_at: now,
  });

  validateCommitContract(store, card.contract);
  const brief = buildExpressBriefMarkdown({
    title,
    prompt: input.prompt,
    space: spaceId,
    acceptCmd,
    scope,
    autonomy: effectiveBriefAutonomy,
  });

  try {
    return stateMachine.createTask(card, brief);
  } catch (err) {
    store.deleteTaskOnRollback(taskId);
    throw err;
  }
}

export async function createExpressTask(
  deps: ExpressTaskDeps,
  rawInput: unknown,
): Promise<ExpressTaskCreatedResult> {
  const created = await createExpressTaskRecord(deps, rawInput);
  deps.caffeinate.syncRunningCount(countRunningLeafTasks(deps.store));
  return finalizeCreatedExpressTask(deps, created);
}

function sortDispatchBatchTopologically(items: readonly DispatchTaskItem[]): DispatchTaskItem[] {
  const byRef = new Map<string, DispatchTaskItem>();
  const seenKeys = new Set<string>();
  const seenIds = new Set<string>();
  for (const item of items) {
    if (item.key) {
      if (seenKeys.has(item.key)) {
        throw new ServerHttpError(400, {
          error: "duplicate_dispatch_key",
          key: item.key,
          message: `Duplicate dispatch key "${item.key}"`,
        });
      }
      seenKeys.add(item.key);
      byRef.set(item.key, item);
    }
    if (item.id) {
      if (seenIds.has(item.id)) {
        throw new ServerHttpError(400, {
          error: "duplicate_dispatch_id",
          taskId: item.id,
          message: `Duplicate dispatch task id "${item.id}"`,
        });
      }
      seenIds.add(item.id);
      if (!byRef.has(item.id)) {
        byRef.set(item.id, item);
      }
    }
  }

  const state = new Map<DispatchTaskItem, 0 | 1 | 2>();
  const ordered: DispatchTaskItem[] = [];
  const visit = (item: DispatchTaskItem): void => {
    const mark = state.get(item) ?? 0;
    if (mark === 1) {
      throw new ServerHttpError(400, {
        error: "dependency_cycle",
        message: "Dependency cycle detected in dispatch batch",
      });
    }
    if (mark === 2) return;
    state.set(item, 1);
    for (const dep of item.depends_on ?? []) {
      const target = byRef.get(dep);
      if (target) visit(target);
    }
    state.set(item, 2);
    ordered.push(item);
  };

  for (const item of items) {
    visit(item);
  }
  return ordered;
}

export async function dispatchBatchTasks(
  deps: ExpressTaskDeps,
  rawInput: unknown,
): Promise<{
  ok: true;
  tasks: ExpressTaskCreatedResult[];
  key_to_task_id: Record<string, string>;
}> {
  const parsed = DispatchTasksRequestSchema.parse(rawInput);
  if (!("tasks" in parsed)) {
    const single = await createExpressTask(deps, parsed);
    return {
      ok: true,
      tasks: [single],
      key_to_task_id: parsed.key ? { [parsed.key]: single.card.id } : {},
    };
  }

  const ordered = sortDispatchBatchTopologically(parsed.tasks);
  const keyToTaskId: Record<string, string> = {};
  for (const item of ordered) {
    if (item.key) {
      keyToTaskId[item.key] = assertSafeSegment(
        item.id ?? `t-${randomUUID().slice(0, 8)}`,
        "taskId",
      );
    }
  }

  const preparedList: Array<{
    card: TaskCard;
    state: DerivedTaskState;
    effectivePriority: TaskCard["priority"];
  }> = [];
  try {
    for (const item of ordered) {
      const mappedDeps = (item.depends_on ?? []).map((dep) => keyToTaskId[dep] ?? dep);
      const assignedId = item.key ? keyToTaskId[item.key] : item.id;
      const itemAutonomy = item.autonomy ?? parsed.autonomy;
      const itemRes = await createExpressTaskRecord(deps, {
        ...item,
        ...(assignedId !== undefined ? { id: assignedId } : {}),
        ...(item.space === undefined && parsed.space !== undefined ? { space: parsed.space } : {}),
        ...(itemAutonomy !== undefined ? { autonomy: itemAutonomy } : {}),
        preset: item.preset ?? parsed.preset ?? "quick",
        depends_on: mappedDeps,
      });
      preparedList.push(itemRes);
    }
  } catch (err) {
    if (preparedList.length > 0) {
      for (let i = preparedList.length - 1; i >= 0; i -= 1) {
        deps.store.deleteTaskOnRollback(preparedList[i]!.card.id);
      }
      deps.stateMachine.syncAllEffectivePriorities();
    }
    deps.caffeinate.syncRunningCount(countRunningLeafTasks(deps.store));
    throw err;
  }

  deps.caffeinate.syncRunningCount(countRunningLeafTasks(deps.store));
  const createdList = preparedList.map((item) => finalizeCreatedExpressTask(deps, item));

  return {
    ok: true,
    tasks: createdList,
    key_to_task_id: keyToTaskId,
  };
}

export function computeDoneCardDigest(
  store: KilnStore,
  taskId: string,
  taskUsage: { inputTokens: number; cachedInputTokens: number },
): DoneCardEvidenceDigest | undefined {
  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return undefined;
  }
  const dirNames = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => assertSafeSegment(e.name, "runDirName"))
    .sort((a, b) => a.localeCompare(b));

  let gatePassed = true;
  let hasGate = false;
  let evidenceCount = 0;

  for (let i = dirNames.length - 1; i >= 0; i -= 1) {
    const dir = dirNames[i]!;
    if (!hasGate) {
      const gate = readYamlOptional(store.paths.gateYaml(taskId, dir), GateReportSchema);
      if (gate) {
        hasGate = true;
        gatePassed =
          gate.schema_ok && gate.scope_ok && gate.artifacts_ok && gate.accept_exit_code === 0;
      }
    }
    if (evidenceCount === 0) {
      const acceptReport = readYamlOptional(
        store.paths.runAcceptReportYaml(taskId, dir),
        AcceptVerificationReportSchema,
      );
      if (acceptReport) {
        evidenceCount = acceptReport.evidence_files.filter((f) => f.valid).length;
      }
    }
    if (hasGate && evidenceCount > 0) {
      break;
    }
  }

  if (!hasGate && evidenceCount === 0 && taskUsage.cachedInputTokens <= 0) {
    return undefined;
  }

  const cacheSavedPct =
    taskUsage.inputTokens > 0 && taskUsage.cachedInputTokens > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((taskUsage.cachedInputTokens / taskUsage.inputTokens) * 100)),
        )
      : undefined;

  return {
    gate_passed: gatePassed,
    evidence_count: evidenceCount,
    ...(cacheSavedPct !== undefined ? { cache_saved_pct: cacheSavedPct } : {}),
  };
}

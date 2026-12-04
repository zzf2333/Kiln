import {
  DispatchTasksRequestSchema,
  ExpressTaskRequestSchema,
  buildWorkflowPreset,
  type AutonomyMode,
  type DeliverConfig,
  type ExpressTaskRequest,
  type SpaceConfig,
  type TaskCard,
} from "@kiln/protocol";
import { getTaskPipelineStages, type TaskStateMachine } from "../state/index.js";
import { assertSafeSegment, type DerivedTaskState, type KilnStore } from "../store/index.js";
import type { CaffeinateController } from "./caffeinate.js";
import { ServerHttpError } from "./errors.js";
import type { PendingDecisionStore } from "./pending-decisions.js";
import { inspectGitSpacePath } from "./space-inspect.js";
import type { SseHub } from "./sse.js";
import { commitTaskCardsBatch, type TaskCommitInputItem } from "./task-commit.js";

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

async function buildExpressCommitItem(
  store: KilnStore,
  rawInput: unknown,
  key?: string,
): Promise<TaskCommitInputItem> {
  const input = ExpressTaskRequestSchema.parse(rawInput);
  const { spaceId, spaceConfig } = resolveTargetSpace(store, input);
  const workspaceMode =
    input.workspace_mode ?? (spaceId === "local" ? "scratch_dir" : "git_worktree");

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

  const deliver: DeliverConfig =
    workspaceMode === "scratch_dir" || workspaceMode === "host_scoped"
      ? { mode: "manual", cmd: null }
      : { mode: "merge_main", cmd: null };

  const effectiveBriefAutonomy: AutonomyMode =
    input.autonomy ?? store.readConfig("workflows")?.default_autonomy ?? "cruise";

  return {
    ...(key !== undefined ? { key } : {}),
    ...(input.id !== undefined ? { id: input.id } : {}),
    title,
    space: spaceId,
    priority: input.priority,
    track: input.preset === "quick" && workspaceMode !== "host_scoped" ? "L1" : "L2",
    workspace_mode: workspaceMode,
    depends_on: input.depends_on ?? [],
    workflow,
    ...(input.autonomy !== undefined ? { autonomy: input.autonomy } : {}),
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
    brief_markdown: buildExpressBriefMarkdown({
      title,
      prompt: input.prompt,
      space: spaceId,
      acceptCmd,
      scope,
      autonomy: effectiveBriefAutonomy,
    }),
  };
}

export async function createExpressTask(
  deps: ExpressTaskDeps,
  rawInput: unknown,
): Promise<ExpressTaskCreatedResult> {
  const item = await buildExpressCommitItem(deps.store, rawInput);
  return commitTaskCardsBatch(deps, [item]).items[0]!;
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

  const batchItems: TaskCommitInputItem[] = [];
  for (const item of parsed.tasks) {
    const itemAutonomy = item.autonomy ?? parsed.autonomy;
    batchItems.push(
      await buildExpressCommitItem(
        deps.store,
        {
          ...item,
          ...(item.space === undefined && parsed.space !== undefined
            ? { space: parsed.space }
            : {}),
          ...(itemAutonomy !== undefined ? { autonomy: itemAutonomy } : {}),
          preset: item.preset ?? parsed.preset ?? "quick",
        },
        item.key,
      ),
    );
  }

  const res = commitTaskCardsBatch(deps, batchItems);
  const keyToTaskId: Record<string, string> = {};
  for (const item of batchItems) {
    if (item.key !== undefined && res.refToTaskId[item.key] !== undefined) {
      keyToTaskId[item.key] = res.refToTaskId[item.key]!;
    }
  }

  return {
    ok: true,
    tasks: res.items,
    key_to_task_id: keyToTaskId,
  };
}

export { computeDoneCardDigest } from "../store/index.js";

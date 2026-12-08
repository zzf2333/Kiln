import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  RosterConfigSchema,
  TaskCardSchema,
  buildCustomWorkflow,
  createDefaultBuiltinRosterMetadata,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
  type TaskCard,
} from "@kiln/protocol";
import {
  BackendRegistry,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { KilndServer } from "../index.js";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";

export {
  runConvergenceInvariantBfs,
  type ConvergenceBfsConfig,
} from "./convergence-invariants-bfs.js";

export function initGitRepo(dir: string, files: Record<string, string>): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  execFileSync("git", ["init", "-b", "main", dir], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "config", "user.email", "test@kiln.local"], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", dir, "commit", "-m", "base"], { stdio: "pipe" });
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

export function makeValidWorkerReceipt(params: {
  runId: string;
  contractVersion?: number;
  inputRef?: string;
  outputRef?: string;
  changedPaths?: string[];
  summary?: string;
}): string {
  const paths = (params.changedPaths ?? ["src/app.ts"]).map((p) => `  - ${p}`).join("\n");
  return [
    "---",
    `run_id: "${params.runId}"`,
    `contract_version: ${params.contractVersion ?? 1}`,
    "outcome: completed",
    `input_ref: "${params.inputRef ?? "HEAD"}"`,
    `output_ref: "${params.outputRef ?? "HEAD"}"`,
    "changed_paths:",
    paths,
    "accept_result: pass",
    "is_bugfix: false",
    "complexity_escalate: false",
    "---",
    "## 改动说明",
    params.summary ?? "Updated implementation",
    "## 验证命令与真实输出",
    "node -e 'process.exit(0)' -> exit 0",
    "## 未完成或待决问题",
    "无",
    "",
  ].join("\n");
}

export function makeInvalidWorkerReceipt(runId: string, contractVersion = 1): string {
  return [
    "---",
    `run_id: "${runId}"`,
    `contract_version: ${contractVersion}`,
    "outcome: completed",
    'input_ref: "HEAD"',
    "changed_paths:",
    "  - src/app.ts",
    "accept_result: pass",
    "---",
    "## 验证命令与真实输出",
    "ok",
    "",
  ].join("\n");
}

export function makeQuickLoopWorkflow(maxRounds: number): TaskCard["workflow"] {
  const wf = buildCustomWorkflow({
    preset: "quick",
    includePlan: false,
    includeReview: false,
    includeAccept: false,
    deliverApproval: false,
    hostTwoPhase: false,
    hasDeliverCmd: false,
  });
  return {
    ...wf,
    steps: wf.steps.map((s) =>
      s.kind === "loop" ? { ...s, max_rounds: maxRounds, stuck_threshold: maxRounds } : s,
    ),
  };
}

export function makeConvergenceCard(
  id: string,
  overrides?: {
    limits?: Record<string, unknown>;
    acceptCmd?: string;
    workflow?: TaskCard["workflow"];
    workspaceMode?: TaskCard["workspace_mode"];
    deliver?: TaskCard["contract"]["deliver"];
  },
): TaskCard {
  const now = new Date().toISOString();
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: `Convergence ${id}`,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: overrides?.workspaceMode ?? "git_worktree",
    ...(overrides?.workflow ? { workflow: overrides.workflow } : {}),
    contract_version: 1,
    contract: {
      goal: "Verify convergence state-machine invariants",
      end: "Passes deterministically",
      accept_cmd: overrides?.acceptCmd ?? "node -e 'process.exit(0)'",
      accept_files_hash: "sha256:00000000000000000000000000000000",
      scope: ["src/**"],
      require_review: false,
      deliver: overrides?.deliver ?? { mode: "merge_main", cmd: null },
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 0,
      max_tokens: 5_000_000,
      ...(overrides?.limits ?? {}),
    },
    created_at: now,
    updated_at: now,
  });
}

export async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

export function makeMockPiBackend(params: {
  backendId: string;
  warmSessionReuse?: boolean;
  onStart?: (spec: BackendRunSpec) => void;
  onSend?: (ref: SessionRef, prompt: string) => void;
  onCancel?: (ref: SessionRef) => void;
  events: (ref: SessionRef) => AsyncIterable<RunEvent>;
}): ExecutionBackend {
  const caps: BackendCapabilities = {
    interactiveChat: true,
    approvals: false,
    mcpInjection: false,
    usageCacheBreakdown: true,
    interrupt: true,
    warmSessionReuse: params.warmSessionReuse ?? false,
  };
  return {
    backendId: params.backendId,
    async listAgents() {
      return [{ id: "pi", label: "Pi", capabilities: caps, modes: [], defaultModeId: null }];
    },
    async listModels() {
      return [{ id: "mock-model", label: "Mock", thinkingOptions: [] }];
    },
    async capabilities() {
      return caps;
    },
    async start(spec: BackendRunSpec): Promise<SessionRef> {
      params.onStart?.(spec);
      return {
        backendId: params.backendId,
        sessionId: `${spec.runId}-s`,
        meta: { taskId: spec.taskId, runId: spec.runId, cwd: spec.cwd },
      };
    },
    async send(ref, prompt) {
      params.onSend?.(ref, prompt);
    },
    events: params.events,
    async cancel(ref) {
      params.onCancel?.(ref);
    },
    async probe() {
      return { alive: false, status: "running" as const };
    },
    async liveViewUrl() {
      return null;
    },
    onApproval() {
      return () => {};
    },
    async answer() {},
    async dispose() {},
  };
}

export function createDemoConvergenceServer(params: {
  root: string;
  repoPath: string;
  backend: ExecutionBackend;
  tokenSecret: string;
  v2Roster?: boolean;
}): KilndServer {
  const registry = new BackendRegistry();
  registry.register(params.backend);
  const server = new KilndServer({
    kilnHome: path.join(params.root, "kiln-home"),
    host: "127.0.0.1",
    port: 0,
    publicDir: null,
    tokenSecret: params.tokenSecret,
    backendRegistry: registry,
    enableOrchestrator: true,
  });
  server.store.writeSpace({
    schema_version: 1,
    id: "demo",
    name: "Demo",
    repo_path: params.repoPath,
    default_branch: "main",
    copy_untracked: [],
    clone_deps: [],
    freeze_patterns: [],
  });
  if (params.v2Roster) {
    const seed = createDefaultBuiltinRosterMetadata();
    server.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        heterogeneous_review: false,
        roster: {
          ...seed,
          main_dev: {
            ...seed.main_dev!,
            enabled: true,
            primary: { provider: "pi", model: "mock-model", backend_id: params.backend.backendId },
            fallbacks: [],
          },
          deliverer: { ...seed.deliverer!, enabled: true, mode: "kernel" },
        },
      }),
    );
  } else {
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: false,
        roles: {
          worker: { backend_id: params.backend.backendId, agent: "pi", model: "mock-model" },
        },
      }),
    );
  }
  return server;
}

export async function postTaskDecide(
  server: KilndServer,
  taskId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return server.app.request(
    new Request(`http://127.0.0.1/api/tasks/${taskId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

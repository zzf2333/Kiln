import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  SpaceConfigSchema,
  TaskCardSchema,
  WorkflowsConfigSchema,
  buildWorkflowPreset,
  createDefaultWorkflowTemplates,
  projectWorkflowsConfigToRoster,
  type AutonomyMode,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
  type WorkspaceMode,
} from "@kiln/protocol";
import { type BackendRunSpec, type ExecutionBackend } from "../../backend/index.js";
import type { KilndServer } from "../index.js";

export function initBlockRendererRepo(repoPath: string): void {
  fs.mkdirSync(path.join(repoPath, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(repoPath, "test", "core"), { recursive: true });
  fs.writeFileSync(
    path.join(repoPath, "src", "core", "block.mjs"),
    `export function renderBlock() { return { glyph: "▄", bg: "black" }; }\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoPath, "test", "core", "block.test.mjs"),
    [
      `import assert from "node:assert/strict";`,
      `import { renderBlock } from "../../src/core/block.mjs";`,
      `const out = renderBlock();`,
      `assert.equal(out.glyph, "▄");`,
      `assert.equal(out.bg, "black");`,
      ``,
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoPath, "test", "core", "frozen.test.mjs"),
    `import assert from "node:assert/strict"; assert.equal(1 + 1, 2);\n`,
    "utf8",
  );
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
}

export async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

export function findRunDir(server: KilndServer, taskId: string, runId: string): string {
  for (const d of fs.readdirSync(server.store.paths.runsDir(taskId))) {
    const ry = path.join(server.store.paths.runsDir(taskId), d, "RUN.yaml");
    if (fs.existsSync(ry) && fs.readFileSync(ry, "utf8").includes(runId)) return d;
  }
  throw new Error(`Missing RUN.yaml for ${runId}`);
}

export function setupSpaceAndWorkflows(
  server: KilndServer,
  repoPath: string,
  autonomy: AutonomyMode,
): void {
  server.store.writeSpace(
    SpaceConfigSchema.parse({
      schema_version: 1,
      id: "hud",
      name: "HUD",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    }),
  );
  const wf = WorkflowsConfigSchema.parse({
    schema_version: 1,
    default_template_id: "standard_dev",
    default_autonomy: autonomy,
    heterogeneous_review: false,
    stage_bindings: {
      implement: { provider: "pi", model: "pi-work", backend_id: "mock-amend" },
      review: { provider: "claude", model: "claude-opus", backend_id: "mock-amend" },
      advisor: { provider: "claude", model: "claude-opus", backend_id: "mock-amend" },
    },
    templates: createDefaultWorkflowTemplates(),
  });
  server.store.writeConfig("workflows", wf);
  server.store.writeConfig("roster", projectWorkflowsConfigToRoster(wf, null));
}

export function createAmendmentTaskCard(params: {
  id: string;
  title: string;
  workspaceMode?: WorkspaceMode;
  autonomy?: AutonomyMode;
  scope: string[];
  acceptFilesHash?: string;
}) {
  const wsMode = params.workspaceMode ?? "git_worktree";
  const preset = buildWorkflowPreset("standard_dev");
  const workflow = {
    ...preset,
    steps: preset.steps.filter((s) => !(s.kind === "agent" && s.stage === "plan")),
  };
  const now = "2026-12-09T00:00:00.000Z";
  return TaskCardSchema.parse({
    schema_version: 1,
    id: params.id,
    title: params.title,
    space: "hud",
    priority: "P1",
    track: "L2",
    workspace_mode: wsMode,
    autonomy: params.autonomy ?? "cruise",
    workflow,
    contract_version: 1,
    contract: {
      goal: params.title,
      end: "Passes unit tests",
      accept_cmd: "node test/core/block.test.mjs",
      accept_files_hash: params.acceptFilesHash ?? "pending",
      scope: params.scope,
      deliver: { mode: wsMode === "host_scoped" ? "manual" : "merge_main", cmd: null },
    },
    limits: { retries_per_stage: 0, review_rounds: 2, advisor_calls: 3, max_tokens: 500_000 },
    created_at: now,
    updated_at: now,
  });
}

export function makeMockAmendmentBackend(
  handler: (ctx: {
    taskId: string;
    role: string;
    runId: string;
    cwd: string;
    prompt: string;
  }) => Promise<void> | void,
): ExecutionBackend {
  return {
    backendId: "mock-amend",
    async listAgents() {
      return ["pi", "claude"].map((id) => ({
        id,
        label: id,
        capabilities: {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
        },
        modes: [],
        defaultModeId: null,
      }));
    },
    async listModels() {
      return [
        { id: "pi-work", label: "Pi Work", thinkingOptions: [] },
        { id: "claude-opus", label: "Opus", thinkingOptions: [] },
      ];
    },
    async capabilities(): Promise<BackendCapabilities> {
      return {
        interactiveChat: true,
        approvals: false,
        mcpInjection: false,
        usageCacheBreakdown: true,
        interrupt: true,
        readOnlySandbox: true,
        warmSessionReuse: false,
      };
    },
    async start(spec: BackendRunSpec): Promise<SessionRef> {
      return {
        backendId: "mock-amend",
        sessionId: `${spec.runId}-s`,
        meta: {
          taskId: spec.taskId,
          role: spec.role,
          runId: spec.runId,
          cwd: spec.cwd,
          prompt: spec.prompt,
        },
      };
    },
    async send() {},
    async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
      const m = (sessionRef.meta ?? {}) as Record<string, string>;
      await handler({
        taskId: m.taskId!,
        role: m.role!,
        runId: m.runId!,
        cwd: m.cwd!,
        prompt: m.prompt!,
      });
      yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
    },
    async cancel() {},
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

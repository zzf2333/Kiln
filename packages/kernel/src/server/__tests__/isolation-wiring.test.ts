import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DraftCardSchema,
  ProvidersConfigSchema,
  RosterConfigSchema,
  RunMetaSchema,
  TaskCardSchema,
  createDefaultBuiltinRosterMetadata,
  createDefaultProvidersConfig,
  type BackendCapabilities,
  type RunEvent,
  type RunMeta,
  type SessionRef,
  type WorkflowBlueprint,
} from "@kiln/protocol";
import {
  BackendRegistry,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { readYamlOptional } from "../../store/index.js";
import { KilndServer } from "../index.js";
import { WarmSessionPool } from "../orchestrator-warm-pool.js";

function createFakeGitRepo(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "README.md"), "# Isolation Wiring Repo\n", "utf8");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function findRunMetaByRunId(server: KilndServer, taskId: string, runId: string): RunMeta | null {
  const runsDir = server.store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) return null;
  for (const dirName of fs.readdirSync(runsDir)) {
    const meta = readYamlOptional(server.store.paths.runYaml(taskId, dirName), RunMetaSchema);
    if (meta?.run_id === runId) return meta;
  }
  return null;
}

function makeTaskCard(opts: {
  id: string;
  title: string;
  track?: "L1" | "L2";
  workflow?: WorkflowBlueprint;
}) {
  const now = new Date().toISOString();
  return TaskCardSchema.parse({
    schema_version: 1,
    id: opts.id,
    title: opts.title,
    space: "demo",
    priority: "P2",
    track: opts.track ?? "L1",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: opts.title,
      end: "Done",
      accept_cmd: "true",
      accept_files_hash: "sha256:0000",
      scope: ["README.md"],
      deliver: { mode: "manual" },
    },
    ...(opts.workflow ? { workflow: opts.workflow } : {}),
    limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 3, max_tokens: 1_000_000 },
    created_at: now,
    updated_at: now,
  });
}

class RecordingBackend implements ExecutionBackend {
  readonly backendId: string;
  readonly startedSpecs: BackendRunSpec[] = [];
  readonly preDispatchRunMetas = new Map<string, RunMeta | null>();
  private seq = 0;

  constructor(
    private readonly opts: {
      backendId?: string;
      agents: Array<{ id: string; headlessIsolation?: boolean; mcpInjection?: boolean }>;
      getServer: () => KilndServer;
      onStart?: (spec: BackendRunSpec, sessionRef: SessionRef) => void;
      replyForSpec?: (spec: BackendRunSpec) => string;
    },
  ) {
    this.backendId = opts.backendId ?? "recording";
  }

  async listAgents() {
    return this.opts.agents.map((a) => ({
      id: a.id,
      label: a.id,
      capabilities: {
        interactiveChat: true,
        approvals: false,
        mcpInjection: a.mcpInjection ?? false,
        usageCacheBreakdown: true,
        interrupt: true,
        readOnlySandbox: true,
        ...(a.headlessIsolation !== undefined ? { headlessIsolation: a.headlessIsolation } : {}),
      },
      modes: [{ id: "auto", label: "Auto" }],
      defaultModeId: "auto",
    }));
  }

  async listModels() {
    return [{ id: "default", label: "default", thinkingOptions: [] }];
  }

  async capabilities(agent: string): Promise<BackendCapabilities> {
    const found = this.opts.agents.find((a) => a.id === agent);
    return {
      interactiveChat: true,
      approvals: false,
      mcpInjection: found?.mcpInjection ?? false,
      usageCacheBreakdown: true,
      interrupt: true,
      readOnlySandbox: true,
      ...(found?.headlessIsolation !== undefined
        ? { headlessIsolation: found.headlessIsolation }
        : {}),
    };
  }

  async start(runSpec: BackendRunSpec): Promise<SessionRef> {
    this.seq += 1;
    this.startedSpecs.push({ ...runSpec });
    if (runSpec.role !== "intake" && runSpec.role !== "resolver") {
      const server = this.opts.getServer();
      const preMeta = findRunMetaByRunId(server, runSpec.taskId, runSpec.runId);
      this.preDispatchRunMetas.set(runSpec.runId, preMeta);
    }
    const ref: SessionRef = {
      backendId: this.backendId,
      sessionId: `${this.backendId}-s-${this.seq}`,
      meta: {
        specIdx: String(this.startedSpecs.length - 1),
      },
    };
    this.opts.onStart?.(runSpec, ref);
    return ref;
  }

  async send(): Promise<void> {}

  async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
    const idx = Number(sessionRef.meta?.specIdx ?? "-1");
    const spec = this.startedSpecs[idx];
    const now = new Date().toISOString();
    if (spec) {
      const reply = this.opts.replyForSpec?.(spec) ?? "ok";
      yield { kind: "message", at: now, text: reply, delta: false };
      yield {
        kind: "usage",
        at: now,
        turnId: `${spec.runId}-t1`,
        agent: spec.agent,
        model: spec.model,
        inputTokens: 1500,
        cachedInputTokens: 200,
        outputTokens: 120,
      };
    }
    yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
  }

  onApproval() {
    return () => {};
  }
  async answer() {}
  async cancel() {}
  async probe() {
    return { alive: false, status: "closed" as const, activeTurnId: null };
  }
  async liveViewUrl() {
    return null;
  }
}

describe("Orchestrator & Chat cross-backend isolation wiring", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function setupServer(params: {
    prefix: string;
    agents: Array<{ id: string; headlessIsolation?: boolean }>;
    workerProvider: string;
    advisorProvider?: string;
    advisorPeerProvider?: string;
    reviewerProvider?: string;
    intakeProvider?: string;
    resolverProvider?: string;
    providerOverrides?: Record<
      string,
      {
        adapter?: "pi_rpc" | "codex_app_server" | "claude_direct" | "acp";
        isolation_mode?: "headless_clean" | "inherit_host";
      }
    >;
    onStart?: (spec: BackendRunSpec, sessionRef: SessionRef) => void;
    replyForSpec?: (spec: BackendRunSpec) => string;
  }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), params.prefix));
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let server!: KilndServer;
    const backend = new RecordingBackend({
      agents: params.agents,
      getServer: () => server,
      onStart: params.onStart,
      replyForSpec: params.replyForSpec,
    });
    const registry = new BackendRegistry();
    registry.register(backend);

    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
    });
    servers.push(server);

    const baseProviders = createDefaultProvidersConfig();
    const updatedProviders = baseProviders.providers.map((p) => {
      const ov = params.providerOverrides?.[p.id];
      return {
        ...p,
        enabled: true,
        ...(ov?.adapter ? { adapter: ov.adapter } : {}),
        ...(ov?.isolation_mode ? { isolation_mode: ov.isolation_mode } : {}),
      };
    });
    for (const [id, ov] of Object.entries(params.providerOverrides ?? {})) {
      if (!updatedProviders.some((p) => p.id === id)) {
        updatedProviders.push({
          id,
          label: id,
          adapter: ov.adapter ?? "acp",
          enabled: true,
          args: [],
          env: {},
          custom_models: [],
          ...(ov.isolation_mode ? { isolation_mode: ov.isolation_mode } : {}),
        });
      }
    }
    server.store.writeConfig(
      "providers",
      ProvidersConfigSchema.parse({ schema_version: 1, providers: updatedProviders }),
    );

    const defaults = createDefaultBuiltinRosterMetadata();
    server.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        heterogeneous_review: false,
        pm_orchestration: { intake_auto_recon: false },
        roster: {
          ...defaults,
          pm: {
            ...defaults.pm,
            enabled: true,
            primary: {
              provider: params.intakeProvider ?? params.workerProvider,
              model: "default",
              backend_id: backend.backendId,
            },
          },
          advisor: {
            ...defaults.advisor,
            enabled: true,
            primary: {
              provider: params.advisorProvider ?? params.workerProvider,
              model: "default",
              backend_id: backend.backendId,
            },
            ...(params.advisorPeerProvider
              ? {
                  fallbacks: [
                    {
                      provider: params.advisorPeerProvider,
                      model: "default",
                      backend_id: backend.backendId,
                    },
                  ],
                }
              : {}),
          },
          main_dev: {
            ...defaults.main_dev,
            enabled: true,
            primary: {
              provider: params.workerProvider,
              model: "default",
              backend_id: backend.backendId,
            },
          },
          reviewer: {
            ...defaults.reviewer,
            enabled: true,
            primary: {
              provider: params.reviewerProvider ?? params.workerProvider,
              model: "default",
              backend_id: backend.backendId,
            },
          },
          resolver: {
            ...defaults.resolver,
            enabled: true,
            primary: {
              provider: params.resolverProvider ?? params.workerProvider,
              model: "default",
              backend_id: backend.backendId,
            },
          },
          deliverer: { ...defaults.deliverer, enabled: true, mode: "kernel" },
        },
      }),
    );

    server.store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });

    await server.start();
    return { server, backend, repoPath };
  }

  it("defaults orchestrator tasks to headless_clean, persists isolation telemetry pre-dispatch, honors inherit_host override, and reports unsupported ACP honestly", async () => {
    // 1. Default pi task -> headless_clean + enforced written pre-dispatch
    const piCase = await setupServer({
      prefix: "kiln-iso-pi-",
      agents: [{ id: "pi", headlessIsolation: true }],
      workerProvider: "pi",
    });
    piCase.server.stateMachine.createTask(
      makeTaskCard({ id: "t-iso-pi", title: "Pi default isolation" }),
      "# Brief\n",
    );
    await piCase.server.orchestrator.wake();
    await waitUntil(() => piCase.backend.startedSpecs.length >= 1);

    const piSpec = piCase.backend.startedSpecs[0]!;
    expect(piSpec.isolationMode).toBe("headless_clean");
    const piPreMeta = piCase.backend.preDispatchRunMetas.get(piSpec.runId);
    expect(piPreMeta?.isolation_mode).toBe("headless_clean");
    expect(piPreMeta?.isolation_status).toBe("enforced");

    // 2. Explicit provider.isolation_mode: "inherit_host" overrides task default
    const inheritCase = await setupServer({
      prefix: "kiln-iso-inherit-",
      agents: [{ id: "codex", headlessIsolation: true }],
      workerProvider: "codex",
      providerOverrides: { codex: { isolation_mode: "inherit_host" } },
    });
    inheritCase.server.stateMachine.createTask(
      makeTaskCard({ id: "t-iso-inherit", title: "Codex inherit_host override" }),
      "# Brief\n",
    );
    await inheritCase.server.orchestrator.wake();
    await waitUntil(() => inheritCase.backend.startedSpecs.length >= 1);

    const inheritSpec = inheritCase.backend.startedSpecs[0]!;
    expect(inheritSpec.isolationMode).toBe("inherit_host");
    const inheritPreMeta = inheritCase.backend.preDispatchRunMetas.get(inheritSpec.runId);
    expect(inheritPreMeta?.isolation_mode).toBe("inherit_host");
    expect(inheritPreMeta?.isolation_status).toBe("inherited");

    // 3. Unsupported ACP backend honestly persists isolation_status: "unsupported"
    const acpCase = await setupServer({
      prefix: "kiln-iso-acp-",
      agents: [{ id: "gemini", headlessIsolation: false }],
      workerProvider: "gemini",
      providerOverrides: { gemini: { adapter: "acp" } },
    });
    acpCase.server.stateMachine.createTask(
      makeTaskCard({ id: "t-iso-acp", title: "ACP unsupported isolation" }),
      "# Brief\n",
    );
    await acpCase.server.orchestrator.wake();
    await waitUntil(() => acpCase.backend.startedSpecs.length >= 1);

    const acpSpec = acpCase.backend.startedSpecs[0]!;
    expect(acpSpec.isolationMode).toBe("headless_clean");
    const acpPreMeta = acpCase.backend.preDispatchRunMetas.get(acpSpec.runId);
    expect(acpPreMeta?.isolation_mode).toBe("headless_clean");
    expect(acpPreMeta?.isolation_status).toBe("unsupported");
  });

  it("wires isolationMode and RUN.yaml telemetry into dual-synthesis plan runs", async () => {
    const dualCase = await setupServer({
      prefix: "kiln-iso-dual-",
      agents: [
        { id: "codex", headlessIsolation: true },
        { id: "gemini", headlessIsolation: false },
      ],
      workerProvider: "codex",
      advisorProvider: "codex",
      advisorPeerProvider: "gemini",
      providerOverrides: {
        codex: { adapter: "codex_app_server" },
        gemini: { adapter: "acp" },
      },
    });

    const dualWorkflow: WorkflowBlueprint = {
      schema_version: 1,
      preset: "custom",
      steps: [
        {
          id: "plan-dual",
          kind: "agent",
          stage: "plan",
          role: "advisor",
          roster_role: "advisor",
          fresh_context: true,
          plan_mode: "dual_synthesis",
        },
        {
          id: "impl-1",
          kind: "agent",
          stage: "implement",
          role: "worker",
          roster_role: "main_dev",
          fresh_context: false,
        },
        {
          kind: "gate",
          stage: "verify",
          check: "full",
        },
      ],
    };

    dualCase.server.stateMachine.createTask(
      makeTaskCard({
        id: "t-iso-dual",
        title: "Dual synthesis isolation",
        track: "L2",
        workflow: dualWorkflow,
      }),
      "# Brief\n",
    );

    await dualCase.server.orchestrator.wake();
    await waitUntil(() => dualCase.backend.startedSpecs.length >= 2);

    const candA = dualCase.backend.startedSpecs.find((s) => s.runId.endsWith("-cand-a"));
    const candB = dualCase.backend.startedSpecs.find((s) => s.runId.endsWith("-cand-b"));
    expect(candA?.isolationMode).toBe("headless_clean");
    expect(candB?.isolationMode).toBe("headless_clean");

    const runsDir = dualCase.server.store.paths.runsDir("t-iso-dual");
    const planDir = fs.readdirSync(runsDir).find((d) => d.includes("plan"))!;
    const planMeta = readYamlOptional(
      dualCase.server.store.paths.runYaml("t-iso-dual", planDir),
      RunMetaSchema,
    );
    expect(planMeta?.isolation_mode).toBe("headless_clean");
    expect(planMeta?.isolation_status).toBe("enforced");
  });

  it("defaults interactive intake and resolver chat to inherit_host while honoring explicit provider headless_clean", async () => {
    const chatCase = await setupServer({
      prefix: "kiln-iso-chat-",
      agents: [
        { id: "codex", headlessIsolation: true },
        { id: "pi", headlessIsolation: true },
      ],
      workerProvider: "codex",
      intakeProvider: "codex",
      resolverProvider: "pi",
      providerOverrides: {
        pi: { adapter: "pi_rpc", isolation_mode: "headless_clean" },
      },
      replyForSpec: () => "Interactive chat response.",
    });

    const now = new Date().toISOString();
    const draft = DraftCardSchema.parse({
      schema_version: 1,
      id: "d-iso-chat",
      title: "Chat isolation test",
      space: "demo",
      priority: "P2",
      track: "L1",
      workspace_mode: "git_worktree",
      created_at: now,
      updated_at: now,
    });
    chatCase.server.store.writeDraft(draft);
    await chatCase.server.chatEngine.sendDraftChat(draft.id, "帮我梳理这个项目的需求");

    const intakeSpec = chatCase.backend.startedSpecs.find((s) => s.role === "intake");
    expect(intakeSpec).toBeDefined();
    expect(intakeSpec?.isolationMode).toBe("inherit_host");

    const task = chatCase.server.stateMachine.createTask(
      makeTaskCard({ id: "t-iso-chat", title: "Resolver chat isolation" }),
      "# Brief\n",
    );
    await chatCase.server.chatEngine.sendTaskChat(task.card.id, "分析一下当前方案");

    const resolverSpec = chatCase.backend.startedSpecs.find((s) => s.role === "resolver");
    expect(resolverSpec).toBeDefined();
    expect(resolverSpec?.isolationMode).toBe("headless_clean");
  });

  it("evicts parked warm session when provider isolationMode changes", () => {
    let cancelled = 0;
    const pool = new WarmSessionPool({ now: () => 1_000 });
    const fakeBackend = {
      backendId: "composite",
      cancel: async () => {
        cancelled += 1;
      },
    } as unknown as ExecutionBackend;
    pool.park({
      taskId: "t-warm-iso",
      stageSlot: "implement:default",
      sessionRef: { backendId: "composite", sessionId: "pi:1" },
      sessionKey: "sk-1",
      backend: fakeBackend,
      backendId: "composite",
      agent: "pi",
      model: "default",
      cwd: "/tmp",
      rosterRoleId: "main_dev",
      contractVersion: 1,
      isolationMode: "headless_clean",
      lastRunId: "run-1",
      reuseCount: 0,
      lastContextPercent: 10,
      lastUsedAtMs: 1_000,
    });
    const mismatched = pool.takeMatching(
      {
        taskId: "t-warm-iso",
        stageSlot: "implement:default",
        backendId: "composite",
        agent: "pi",
        model: "default",
        cwd: "/tmp",
        rosterRoleId: "main_dev",
        contractVersion: 1,
        isolationMode: "inherit_host",
      },
      1_100,
    );
    expect(mismatched).toBeNull();
    expect(cancelled).toBe(1);
  });
});

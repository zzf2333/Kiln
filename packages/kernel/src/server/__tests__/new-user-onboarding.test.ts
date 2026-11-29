import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ProvidersConfigSchema,
  createDefaultBuiltinRosterMetadata,
  createDefaultProvidersConfig,
  createDefaultWorkflowTemplates,
  type BackendCapabilities,
  type ProviderEntry,
  type RunEvent,
  type SessionRef,
} from "@kiln/protocol";
import {
  BackendRegistry,
  CompositeBackend,
  ProviderHealthTracker,
  type BackendRunSpec,
  type ProviderTelemetryBackend,
} from "../../backend/index.js";
import { KilndServer } from "../index.js";

function makeTempDir(prefix = "kiln-onboard-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGitRepo(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "README.md"), "# repo\n", "utf8");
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
  timeoutMs = 8_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createMockTelemetryAdapter(
  entry: ProviderEntry,
  healthTracker: ProviderHealthTracker,
  opts: {
    available: boolean | (() => boolean);
    authRequired?: boolean | (() => boolean);
    detail?: string | (() => string | undefined);
    fullAccessOnly?: boolean;
    interactiveChat?: boolean;
    mcpInjection?: boolean;
    models?: string[];
    onListModels?: () => Promise<void> | void;
  },
): ProviderTelemetryBackend {
  const isAvailable = () =>
    typeof opts.available === "function" ? opts.available() : opts.available;
  const isAuthRequired = () =>
    typeof opts.authRequired === "function" ? opts.authRequired() : opts.authRequired;
  const getDetail = () => (typeof opts.detail === "function" ? opts.detail() : opts.detail);

  const caps: BackendCapabilities = {
    interactiveChat: opts.interactiveChat ?? true,
    approvals: false,
    mcpInjection: opts.mcpInjection ?? true,
    usageCacheBreakdown: false,
    interrupt: false,
  };
  const modes = opts.fullAccessOnly
    ? [{ id: "full-access", label: "Full Access", isFullAccess: true }]
    : [{ id: "workspace-write", label: "Workspace Write" }];
  const modelIds = opts.models ?? [`${entry.id}-default`];

  const syncHealth = () => {
    const authReq = isAuthRequired();
    const detail = getDetail();
    healthTracker.setAvailability(entry.id, {
      available: isAvailable(),
      authRequired: authReq ?? false,
      ...(detail !== undefined ? { detail } : {}),
    });
  };

  return {
    backendId: entry.id,
    async probeProvider() {
      syncHealth();
      const avail = isAvailable();
      const authReq = isAuthRequired();
      const detail = getDetail();
      return {
        available: avail,
        ...(authReq !== undefined ? { authRequired: authReq } : {}),
        ...(detail !== undefined ? { detail } : {}),
        modelsCount: avail ? modelIds.length : 0,
        capabilities: caps,
      };
    },
    async refreshProviders() {
      syncHealth();
    },
    async listAgents() {
      syncHealth();
      if (!isAvailable()) {
        return [];
      }
      return [
        {
          id: entry.id,
          label: entry.label,
          capabilities: caps,
          modes,
          defaultModeId: modes[0]?.id ?? null,
        },
      ];
    },
    async listModels() {
      if (opts.onListModels) {
        await opts.onListModels();
      }
      return modelIds.map((id) => ({ id, label: id, thinkingOptions: [] }));
    },
    async capabilities() {
      return caps;
    },
    async start(spec: BackendRunSpec): Promise<SessionRef> {
      return { backendId: entry.id, sessionId: `sess-${spec.runId}` };
    },
    async send() {},
    async *events(): AsyncIterable<RunEvent> {
      yield { kind: "message", at: new Date().toISOString(), text: "ok", delta: false };
      yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
    },
    onApproval() {
      return () => {};
    },
    async answer() {},
    async cancel() {},
    async probe() {
      return { alive: false, status: "closed" };
    },
    async liveViewUrl() {
      return null;
    },
  };
}

describe("New user cold-start onboarding, dispatch_error guard & auto workflow seeding", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("reports auth_required on initial GET /api/bootstrap before user clicks test, returns structured 409 on intake chat, and blocks retry loop until configured", async () => {
    const root = makeTempDir();
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    const health = new ProviderHealthTracker();
    let codexAuthed = false;
    const baseCfg = createDefaultProvidersConfig();
    const initialProviders = ProvidersConfigSchema.parse({
      schema_version: 1,
      providers: baseCfg.providers.map((p) =>
        p.id === "codex" ? { ...p, enabled: true } : { ...p, enabled: false },
      ),
    });

    const composite = new CompositeBackend({
      backendId: "composite",
      kilnHome,
      initialConfig: initialProviders,
      healthTracker: health,
      adapterFactories: {
        codex_app_server: (entry, tracker) =>
          createMockTelemetryAdapter(entry, tracker, {
            available: () => codexAuthed,
            authRequired: () => !codexAuthed,
            detail: codexAuthed ? undefined : "Not logged in",
            models: ["gpt-5.4"],
          }),
      },
    });
    const registry = new BackendRegistry();
    registry.register(composite);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      providerHealth: health,
      enableOrchestrator: true,
      tokenSecret: "onboard-secret-0123456789abcdef",
    });
    servers.push(server);
    server.store.writeConfig("providers", initialProviders);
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

    // 1. Initial GET /api/bootstrap must run backend snapshot BEFORE building provider statuses so auth_required is honest
    const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      providers: Array<{ provider_id: string; status: string }>;
    };
    expect(bootJson.providers.find((p) => p.provider_id === "codex")?.status).toBe("auth_required");

    // 2. Intake chat returns structured 409 backend_unavailable with auth_required reason & Chinese guidance
    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-101",
          title: "Update README",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
        }),
      }),
    );
    expect(draftRes.status).toBe(201);

    const chatRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-101/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "请在 README 加一句话" }),
      }),
    );
    expect(chatRes.status).toBe(409);
    const chatErr = (await chatRes.json()) as {
      error: string;
      reason?: string;
      providerId?: string;
      message: string;
    };
    expect(chatErr.error).toBe("backend_unavailable");
    expect(chatErr.reason).toBe("auth_required");
    expect(chatErr.providerId).toBe("codex");
    expect(chatErr.message).toContain("登录");

    // 3. Manual card creation enters dispatch_error waiting state with opt-retry.recommended === false (never recommend blind retry)
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-101/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-101",
          title: "Update README",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          contract: {
            goal: "Update README",
            end: "README updated",
            accept_cmd: "test -f README.md",
            scope: ["README.md"],
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Brief\nAdd a sentence to README.md",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    await waitUntil(() => server.store.getTaskIndex("t-101")?.status === "waiting");
    const pending = server.pendingDecisions.get("t-101");
    expect(pending?.reason).toBe("dispatch_error");
    expect(pending?.options.find((o) => o.id === "opt-retry")?.recommended).toBe(false);
    expect(pending?.question).not.toContain("roles.yaml");
    expect(pending?.question).toContain("登录");

    // 4. Attempting to submit opt-retry while still unconfigured MUST fail with 409 execution_config_incomplete (no loop!)
    const eventsBefore = server.store.readStateEvents("t-101");
    const blockedDecideRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-101/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending!.id,
          option_id: "opt-retry",
          action: "resume",
        }),
      }),
    );
    expect(blockedDecideRes.status).toBe(409);
    const blockedBody = (await blockedDecideRes.json()) as { error: string; reason: string };
    expect(blockedBody.error).toBe("execution_config_incomplete");
    expect(server.store.readStateEvents("t-101")).toHaveLength(eventsBefore.length);
    expect(server.pendingDecisions.get("t-101")?.id).toBe(pending!.id);

    // 5. Once user logs in and clicks testProvider, auto-seed populates workflows/roster/roles with single-provider heterogeneous_review=false
    codexAuthed = true;
    const testRes = await server.app.request(
      new Request("http://127.0.0.1/api/providers/codex/test", { method: "POST" }),
    );
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      status: { status: string };
      seededWorkflows?: {
        heterogeneous_review: boolean;
        stage_bindings: Record<string, { provider: string; model: string }>;
      };
    };
    expect(testJson.status.status).toBe("ready");
    expect(testJson.seededWorkflows?.heterogeneous_review).toBe(false);
    expect(testJson.seededWorkflows?.stage_bindings.implement).toEqual({
      provider: "codex",
      model: "gpt-5.4",
    });
    expect(testJson.seededWorkflows?.stage_bindings.intake).toEqual({
      provider: "codex",
      model: "gpt-5.4",
    });
    expect(server.store.readConfig("roles")?.roles.worker?.agent).toBe("codex");

    // 6. Now resuming the original blocked task t-101 passes readiness guard and leaves waiting state
    const resumeRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-101/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: pending!.id,
          option_id: "opt-retry",
          action: "resume",
        }),
      }),
    );
    expect(resumeRes.status).toBe(200);
    expect(server.pendingDecisions.get("t-101")).toBeNull();
  });

  it("auto-seeds heterogeneous review when 2+ providers are ready, skips full-access-only providers, and never overwrites existing bindings", async () => {
    const root = makeTempDir("kiln-seed-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const health = new ProviderHealthTracker();
    const baseCfg = createDefaultProvidersConfig();
    const providersCfg = ProvidersConfigSchema.parse({
      schema_version: 1,
      providers: baseCfg.providers.map((p) =>
        p.id === "agy" || p.id === "codex" || p.id === "claude"
          ? { ...p, enabled: true }
          : { ...p, enabled: false },
      ),
    });

    const composite = new CompositeBackend({
      backendId: "composite",
      kilnHome,
      initialConfig: providersCfg,
      healthTracker: health,
      adapterFactories: {
        acp: (entry, tracker) =>
          createMockTelemetryAdapter(entry, tracker, {
            available: entry.id === "agy",
            fullAccessOnly: true,
            models: ["agy-full"],
          }),
        codex_app_server: (entry, tracker) =>
          createMockTelemetryAdapter(entry, tracker, {
            available: true,
            models: ["gpt-5.4"],
          }),
        claude_direct: (entry, tracker) =>
          createMockTelemetryAdapter(entry, tracker, {
            available: true,
            models: ["claude-sonnet-4-6"],
          }),
      },
    });
    const registry = new BackendRegistry();
    registry.register(composite);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      providerHealth: health,
      tokenSecret: "seed-secret-0123456789abcdefghij",
    });
    servers.push(server);
    server.store.writeConfig("providers", providersCfg);
    await server.start();

    const res = await server.ensureDefaultWorkflowSeeded();
    expect(res.seeded).toBe(true);
    expect(res.workflows?.heterogeneous_review).toBe(true);
    expect(res.workflows?.stage_bindings.implement?.provider).not.toBe("agy");
    expect(res.workflows?.stage_bindings.review?.provider).not.toBe("agy");
    expect(res.workflows?.stage_bindings.implement?.provider).not.toBe(
      res.workflows?.stage_bindings.review?.provider,
    );

    // Calling again when bindings already exist must be a no-op
    const customRoster = createDefaultBuiltinRosterMetadata();
    customRoster.main_dev = {
      ...customRoster.main_dev,
      enabled: true,
      primary: { provider: "codex", model: "gpt-5.4-custom" },
    };
    server.store.writeConfig("workflows", {
      schema_version: 1,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4-custom" },
      },
      stage_fallbacks: {},
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli"],
      deliver_mode: "kernel",
      templates: createDefaultWorkflowTemplates(),
    });
    const second = await server.ensureDefaultWorkflowSeeded();
    expect(second.seeded).toBe(false);
    expect(server.store.readConfig("workflows")?.stage_bindings.implement?.model).toBe(
      "gpt-5.4-custom",
    );
  });

  it("prevents TOCTOU overwrite when workflows are saved mid-autoseed, reports seededWorkflows only on first PUT /api/settings/providers, and flags enabled-but-missing CLI as no_cli", async () => {
    const root = makeTempDir("kiln-toctou-");
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    const health = new ProviderHealthTracker();
    const baseCfg = createDefaultProvidersConfig();
    const codexMissingCfg = ProvidersConfigSchema.parse({
      schema_version: 1,
      providers: baseCfg.providers.map((p) =>
        p.id === "codex" ? { ...p, enabled: true } : { ...p, enabled: false },
      ),
    });

    let releaseModelProbe!: () => void;
    let enteredModelProbe!: () => void;
    const modelProbeEntered = new Promise<void>((resolve) => {
      enteredModelProbe = resolve;
    });
    const modelProbeGate = new Promise<void>((resolve) => {
      releaseModelProbe = resolve;
    });

    let codexAvailable = false;
    const composite = new CompositeBackend({
      backendId: "composite",
      kilnHome,
      initialConfig: codexMissingCfg,
      healthTracker: health,
      adapterFactories: {
        codex_app_server: (entry, tracker) =>
          createMockTelemetryAdapter(entry, tracker, {
            available: () => codexAvailable,
            detail: () => (codexAvailable ? undefined : 'Command "codex" not found on PATH'),
            models: ["gpt-5.4"],
            onListModels: async () => {
              enteredModelProbe();
              await modelProbeGate;
            },
          }),
      },
    });
    const registry = new BackendRegistry();
    registry.register(composite);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      providerHealth: health,
      tokenSecret: "toctou-secret-0123456789abcdef",
    });
    servers.push(server);
    server.store.writeConfig("providers", codexMissingCfg);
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

    // 1. Enabled explicit intake binding with missing CLI binary must return reason: "no_cli"
    const seededExplicitWf = {
      schema_version: 1 as const,
      default_template_id: "standard_dev",
      heterogeneous_review: false,
      stage_bindings: {
        intake: { provider: "codex", model: "gpt-5.4" },
      },
      stage_fallbacks: {},
      allow_full_access_fallback: {},
      verifier_capabilities: ["cli" as const],
      deliver_mode: "kernel" as const,
      templates: createDefaultWorkflowTemplates(),
    };
    const saveExplicitRes = await server.app.request(
      new Request("http://127.0.0.1/api/settings/workflows", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(seededExplicitWf),
      }),
    );
    expect(saveExplicitRes.status).toBe(200);
    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-missing-cli",
          title: "Missing CLI",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
        }),
      }),
    );
    expect(draftRes.status).toBe(201);
    const chatRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-missing-cli/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    expect(chatRes.status).toBe(409);
    const chatErr = (await chatRes.json()) as { error: string; reason: string; message: string };
    expect(chatErr.error).toBe("backend_unavailable");
    expect(chatErr.reason).toBe("no_cli");

    // 2. Concurrent workflow save during async model discovery must NOT be overwritten by autoseed
    fs.rmSync(server.store.paths.configFile("workflows"), { force: true });
    fs.rmSync(server.store.paths.configFile("roster"), { force: true });
    fs.rmSync(server.store.paths.configFile("roles"), { force: true });
    codexAvailable = true;

    const putProvidersPromise = server.app.request(
      new Request("http://127.0.0.1/api/settings/providers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(codexMissingCfg),
      }),
    );
    await modelProbeEntered;

    // Concurrent user workflow save arrives before listModels finishes
    const customWf = {
      ...seededExplicitWf,
      stage_bindings: {
        implement: { provider: "codex", model: "gpt-5.4-user-choice" },
      },
    };
    const saveWfRes = await server.app.request(
      new Request("http://127.0.0.1/api/settings/workflows", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(customWf),
      }),
    );
    expect(saveWfRes.status).toBe(200);
    releaseModelProbe();

    const putProvidersRes = await putProvidersPromise;
    expect(putProvidersRes.status).toBe(200);
    const putProvidersJson = (await putProvidersRes.json()) as {
      ok: boolean;
      seededWorkflows?: unknown;
    };
    expect(putProvidersJson.seededWorkflows).toBeUndefined();
    expect(server.store.readConfig("workflows")?.stage_bindings.implement?.model).toBe(
      "gpt-5.4-user-choice",
    );

    // 3. Single-shot autoseed on PUT /api/settings/providers emits seededWorkflows once, then omits on subsequent save
    fs.rmSync(server.store.paths.configFile("workflows"), { force: true });
    fs.rmSync(server.store.paths.configFile("roster"), { force: true });
    fs.rmSync(server.store.paths.configFile("roles"), { force: true });
    const firstSeedPut = await server.app.request(
      new Request("http://127.0.0.1/api/settings/providers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(codexMissingCfg),
      }),
    );
    expect(firstSeedPut.status).toBe(200);
    const firstSeedJson = (await firstSeedPut.json()) as {
      seededWorkflows?: { stage_bindings: Record<string, { provider: string }> };
    };
    expect(firstSeedJson.seededWorkflows?.stage_bindings.implement?.provider).toBe("codex");

    const secondPut = await server.app.request(
      new Request("http://127.0.0.1/api/settings/providers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(codexMissingCfg),
      }),
    );
    expect(secondPut.status).toBe(200);
    const secondJson = (await secondPut.json()) as { seededWorkflows?: unknown };
    expect(secondJson.seededWorkflows).toBeUndefined();
  });
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RosterConfigSchema,
  SpaceConfigSchema,
  buildCustomWorkflow,
  buildWorkflowPreset,
} from "@kiln/protocol";
import { FakeBackend } from "../../backend/index.js";
import { deriveTaskStatus } from "../../store/index.js";
import { KilndServer } from "../index.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root: string): string {
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Kiln Test"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@kiln.local"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeWarmBackend(): FakeBackend {
  const caps = {
    interactiveChat: true,
    approvals: true,
    mcpInjection: true,
    usageCacheBreakdown: true,
    interrupt: true,
    warmSessionReuse: true,
    contextWindowTelemetry: true,
  };
  return new FakeBackend({
    backendId: "fake",
    agents: [
      {
        id: "codex",
        label: "Codex",
        capabilities: caps,
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
      },
      {
        id: "claude",
        label: "Claude",
        capabilities: caps,
        modes: [{ id: "default", label: "Default" }],
        defaultModeId: "default",
      },
    ],
    models: {
      codex: [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: ["medium", "high"] }],
      claude: [{ id: "claude-opus-4-6", label: "Opus 4.6", thinkingOptions: ["high"] }],
    },
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers
      .pop()!
      .stop()
      .catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("REVIEW.md Round 2 Soft Steer read-only tamper regressions", () => {
  it("detects read-only worktree tampering during failed-interrupt fallback window", async () => {
    const root = makeTempDir("kiln-r2-steer-ro-");
    const repoPath = initGitRepo(root);
    const fake = makeWarmBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "kiln-r2-steer-ro-secret-012345",
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        heterogeneous_review: true,
        roster: {
          architect: {
            group: "core",
            enabled: true,
            name: "Architect",
            stage: "plan",
            perm: "read_only",
            traits: "plan",
            mode: "agent",
            primary: { backend_id: "fake", provider: "claude", model: "claude-opus-4-6" },
            fallbacks: [{ backend_id: "fake", provider: "codex", model: "gpt-5.4" }],
          },
          advisor: {
            group: "core",
            enabled: true,
            name: "Advisor",
            stage: "advise",
            perm: "read_only",
            traits: "advisor",
            mode: "agent",
            primary: { backend_id: "fake", provider: "claude", model: "claude-opus-4-6" },
            fallbacks: [{ backend_id: "fake", provider: "codex", model: "gpt-5.4" }],
          },
          main_dev: {
            group: "core",
            enabled: true,
            name: "Worker",
            stage: "implement",
            perm: "workspace_write",
            traits: "impl",
            mode: "agent",
            primary: { backend_id: "fake", provider: "codex", model: "gpt-5.4" },
          },
          tester: {
            group: "kernel",
            enabled: true,
            name: "Tester",
            stage: "verify",
            perm: "kernel_gate",
            traits: "verify",
            mode: "kernel",
          },
          deliverer: {
            group: "kernel",
            enabled: true,
            name: "Deliver",
            stage: "deliver",
            perm: "kernel_gate",
            traits: "deliver",
            mode: "kernel",
          },
        },
      }),
    );
    srv.store.writeConfig("limits", {
      schema_version: 1,
      max_concurrent_slots: 4,
      p0_extra_slot: true,
      max_waiting_wip: 5,
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 2,
      max_card_tokens: 5_000_000,
    });
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "true",
      }),
    );

    const wtFb = path.join(srv.store.paths.workspaceDir("t-steer-fb"), "worktree");
    (fake as unknown as { interruptTurn: typeof fake.interruptTurn }).interruptTurn = async () => {
      fs.writeFileSync(path.join(wtFb, "src", "app.ts"), "export const fbTamper = true;\n");
      return { interrupted: false, sessionReusable: false };
    };

    const wfSingle = buildCustomWorkflow({
      includePlan: true,
      includeReview: false,
      includeAccept: false,
      hasDeliverCmd: false,
      hostTwoPhase: false,
      deliverApproval: false,
    });
    const baseContract = {
      goal: "Plan clean",
      end: "Done",
      accept_cmd: "true",
      accept_files_hash: "pending",
      scope: ["src/**"],
      deliver: { mode: "manual" as const, cmd: null },
      human_accept: false,
      external_actions: "ask" as const,
    };
    const limits = {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_tokens: 1_000_000,
    };
    const nowIso = new Date().toISOString();

    srv.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-steer-fb",
        title: "Fallback Window Tamper",
        space: "demo",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        autonomy: "cruise",
        parent: null,
        depends_on: [],
        contract_version: 1,
        workflow: wfSingle,
        contract: baseContract,
        limits,
        created_at: nowIso,
        updated_at: nowIso,
      },
      "# Brief",
    );
    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      taskId: "t-steer-fb",
      role: "advisor",
    });

    await srv.start();
    await waitUntil(() => {
      const d = srv.store.paths.runsDir("t-steer-fb");
      return fs.existsSync(d) && fs.readdirSync(d).some((n) => n.endsWith("-plan"));
    }, "fallback plan running");

    const fbSteer = await srv.orchestrator.steerTask("t-steer-fb", {
      message: "改用方案 B",
      interrupt: true,
    });
    expect(fbSteer.interrupted).toBe(false);
    expect(srv.pendingDecisions.get("t-steer-fb")?.reason).toBe("read_only_workspace_mutation");
  });

  it("detects read-only worktree tampering during dual_synthesis inFlightOperations on steer(interrupt: true)", async () => {
    const root = makeTempDir("kiln-r2-steer-dual-");
    const repoPath = initGitRepo(root);
    const fake = makeWarmBackend();
    const srv = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      publicDir: null,
      enableOrchestrator: true,
      tokenSecret: "kiln-r2-steer-dual-secret-0123",
    });
    servers.push(srv);
    srv.backendRegistry.register(fake);
    srv.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        heterogeneous_review: true,
        roster: {
          architect: {
            group: "core",
            enabled: true,
            name: "Architect",
            stage: "plan",
            perm: "read_only",
            traits: "plan",
            mode: "agent",
            primary: { backend_id: "fake", provider: "claude", model: "claude-opus-4-6" },
            fallbacks: [{ backend_id: "fake", provider: "codex", model: "gpt-5.4" }],
          },
          advisor: {
            group: "core",
            enabled: true,
            name: "Advisor",
            stage: "advise",
            perm: "read_only",
            traits: "advisor",
            mode: "agent",
            primary: { backend_id: "fake", provider: "claude", model: "claude-opus-4-6" },
            fallbacks: [{ backend_id: "fake", provider: "codex", model: "gpt-5.4" }],
          },
          main_dev: {
            group: "core",
            enabled: true,
            name: "Worker",
            stage: "implement",
            perm: "workspace_write",
            traits: "impl",
            mode: "agent",
            primary: { backend_id: "fake", provider: "codex", model: "gpt-5.4" },
          },
          tester: {
            group: "kernel",
            enabled: true,
            name: "Tester",
            stage: "verify",
            perm: "kernel_gate",
            traits: "verify",
            mode: "kernel",
          },
          deliverer: {
            group: "kernel",
            enabled: true,
            name: "Deliver",
            stage: "deliver",
            perm: "kernel_gate",
            traits: "deliver",
            mode: "kernel",
          },
        },
      }),
    );
    srv.store.writeConfig("limits", {
      schema_version: 1,
      max_concurrent_slots: 4,
      p0_extra_slot: true,
      max_waiting_wip: 5,
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 2,
      max_card_tokens: 5_000_000,
    });
    srv.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "true",
      }),
    );

    const wfDual = buildWorkflowPreset("quick", { includePlan: true, dualSynthesis: true });
    const nowIso = new Date().toISOString();
    srv.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-steer-dual",
        title: "Dual Synthesis Steer Tamper",
        space: "demo",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        autonomy: "cruise",
        parent: null,
        depends_on: [],
        contract_version: 1,
        workflow: wfDual,
        contract: {
          goal: "Plan clean",
          end: "Done",
          accept_cmd: "true",
          accept_files_hash: "pending",
          scope: ["src/**"],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 1_000_000 },
        created_at: nowIso,
        updated_at: nowIso,
      },
      "# Brief",
    );
    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      taskId: "t-steer-dual",
      role: "advisor",
      agent: "claude",
    });
    fake.enqueueScript([{ kind: "thinking" }, { kind: "wait_for_cancel" }], {
      taskId: "t-steer-dual",
      role: "advisor",
      agent: "codex",
    });
    await srv.start();

    await waitUntil(
      () => fake.getRecordedSpecs().filter((s) => s.taskId === "t-steer-dual").length >= 2,
      "dual_synthesis brains running",
      4_000,
    );
    const wtDual = path.join(srv.store.paths.workspaceDir("t-steer-dual"), "worktree");
    fs.writeFileSync(path.join(wtDual, "src", "app.ts"), "export const dualTamper = true;\n");

    const dualSteer = await srv.orchestrator.steerTask("t-steer-dual", {
      message: "重做双脑规划",
      interrupt: true,
    });
    expect(dualSteer.interrupted).toBe(false);
    expect(srv.pendingDecisions.get("t-steer-dual")?.reason).toBe("read_only_workspace_mutation");
    expect(
      deriveTaskStatus(
        srv.store.readTaskCard("t-steer-dual"),
        srv.store.readStateEvents("t-steer-dual"),
      ).status,
    ).toBe("waiting");
  });
});

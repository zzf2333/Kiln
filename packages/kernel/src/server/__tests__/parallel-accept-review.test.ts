import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RosterConfigSchema,
  buildWorkflowPreset,
  createDefaultBuiltinRosterMetadata,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
} from "@kiln/protocol";
import {
  BackendRegistry,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { resolveWorkerDropboxReceiptPath } from "../receipt-dropbox.js";
import { KilndServer } from "../index.js";

function createFakeGitRepo(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function findRunDirByRunId(server: KilndServer, taskId: string, runId: string): string {
  const dirs = fs.readdirSync(server.store.paths.runsDir(taskId));
  for (const dirName of dirs) {
    const runYaml = path.join(server.store.paths.runsDir(taskId), dirName, "RUN.yaml");
    if (fs.existsSync(runYaml) && fs.readFileSync(runYaml, "utf8").includes(runId)) {
      return dirName;
    }
  }
  throw new Error(`RUN.yaml not found for runId=${runId}`);
}

describe("B2 full_delivery parallel accept || review fan-out and merged rework", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function runScenario(opts: {
    prefix: string;
    rejectRound1?: boolean;
    malformedReviewRound1?: boolean;
  }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix));
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let server!: KilndServer;
    let acceptActive = false;
    let reviewActive = false;
    let observedOverlap = false;
    let releaseAcceptGate!: () => void;
    let acceptStartedPromise = new Promise<void>((resolve) => {
      releaseAcceptGate = resolve;
    });
    const observedVerifierCwds: string[] = [];
    const observedReviewerCwds: string[] = [];
    let workerRound = 0;
    let verifierRound = 0;
    let reviewerRound = 0;
    let capturedRound2WorkerHandoff = "";
    const agentNames = ["codex", "claude"] as const;

    const mockBackend: ExecutionBackend = {
      backendId: "mock-multi",
      async listAgents() {
        return agentNames.map((id) => ({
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
          { id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] },
          { id: "claude-sonnet", label: "Sonnet", thinkingOptions: [] },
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
          backendId: "mock-multi",
          sessionId: `${spec.runId}-s`,
          meta: {
            taskId: spec.taskId,
            role: spec.role,
            runId: spec.runId,
            agent: spec.agent,
            model: spec.model,
            cwd: spec.cwd,
          },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as {
          taskId: string;
          role: string;
          runId: string;
          agent: string;
          model: string;
          cwd: string;
        };
        const now = new Date().toISOString();
        const runDirName = findRunDirByRunId(server, meta.taskId, meta.runId);
        const receiptPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        const card = server.store.readTaskCard(meta.taskId)!;

        if (meta.role === "advisor") {
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\noutcome: resolved\nchosen_approach: "Build dist/index.js"\n---\n## 技术取舍\nBuild package artifacts into dist/index.js\n\n## 授权裁决\nProceed to implementation\n`,
            "utf8",
          );
        } else if (meta.role === "worker") {
          workerRound += 1;
          if (workerRound === 2) {
            capturedRound2WorkerHandoff = fs.readFileSync(
              server.store.paths.handoffMd(meta.taskId, runDirName),
              "utf8",
            );
          }
          fs.mkdirSync(path.join(meta.cwd, "src"), { recursive: true });
          fs.mkdirSync(path.join(meta.cwd, "dist"), { recursive: true });
          fs.writeFileSync(
            path.join(meta.cwd, "package.json"),
            '{"name":"app","version":"1.0.0"}\n',
          );
          fs.writeFileSync(path.join(meta.cwd, "src", "secret.ts"), "export const k = 1;\n");
          fs.writeFileSync(
            path.join(meta.cwd, "dist", "index.js"),
            `console.log("ok-r${workerRound}");\n`,
          );
          execFileSync("git", ["add", "."], { cwd: meta.cwd });
          execFileSync("git", ["commit", "-m", `w-${workerRound}`], { cwd: meta.cwd });
          const dropbox = resolveWorkerDropboxReceiptPath(server.store, meta.runId);
          fs.mkdirSync(path.dirname(dropbox), { recursive: true });
          fs.writeFileSync(
            dropbox,
            `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - package.json\n  - src/secret.ts\n  - dist/index.js\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nr${workerRound}\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
        } else if (meta.role === "verifier") {
          verifierRound += 1;
          observedVerifierCwds.push(meta.cwd);
          acceptActive = true;
          if (reviewActive) observedOverlap = true;
          await Promise.race([acceptStartedPromise, new Promise((r) => setTimeout(r, 1500))]);
          if (reviewActive) observedOverlap = true;
          const failNow = Boolean(opts.rejectRound1 && verifierRound === 1);
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\nverified_ref: HEAD\nverdict: ${failNow ? "fail" : "pass"}\nentry_mode: "cli"\npassed_scenarios: ${failNow ? 0 : 1}\nfailed_scenarios: ${failNow ? 1 : 0}\nconsole_errors_count: 0\nevidence_files: []\nscenarios:\n  - name: "blackbox-cli"\n    status: ${failNow ? "fail" : "pass"}\n${failNow ? '    note: "CLI printed wrong banner"\n' : ""}    evidence_files: []\n---\n## 验收场景明细\n- blackbox-cli: ${failNow ? "fail (ACCEPT_DEFECT_MARKER)" : "pass"}\n`,
            "utf8",
          );
          yield {
            kind: "usage",
            at: now,
            turnId: `t-acc-${verifierRound}`,
            agent: meta.agent,
            model: meta.model,
            inputTokens: 120,
            cachedInputTokens: 0,
            outputTokens: 30,
          };
          acceptActive = false;
          acceptStartedPromise = new Promise<void>((resolve) => {
            releaseAcceptGate = resolve;
          });
        } else if (meta.role === "reviewer") {
          reviewerRound += 1;
          observedReviewerCwds.push(meta.cwd);
          reviewActive = true;
          if (acceptActive) {
            observedOverlap = true;
            releaseAcceptGate();
          }
          await new Promise((r) => setTimeout(r, 20));
          const malformed = Boolean(opts.malformedReviewRound1 && reviewerRound === 1);
          const failNow = Boolean(opts.rejectRound1 && reviewerRound === 1);
          fs.writeFileSync(
            receiptPath,
            malformed
              ? `---\nrun_id: "${meta.runId}"\n---\nbad\n`
              : `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\nreviewed_ref: HEAD\nverdict: ${failNow ? "changes_requested" : "pass"}\np0: 0\np1: ${failNow ? 1 : 0}\np2: 0\n---\n## 结论\n${failNow ? "changes_requested" : "pass"}\n## 缺陷清单\n- ${failNow ? "[P1] REVIEW_DEFECT_MARKER missing guard" : "无"}\n## 测试真实性与复现核查\n已核查\n`,
            "utf8",
          );
          yield {
            kind: "usage",
            at: now,
            turnId: `t-rev-${reviewerRound}`,
            agent: meta.agent,
            model: meta.model,
            inputTokens: 150,
            cachedInputTokens: 0,
            outputTokens: 40,
          };
          reviewActive = false;
        }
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

    const registry = new BackendRegistry();
    registry.register(mockBackend);
    server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "parallel-verify-secret-0123456789abc",
    });
    servers.push(server);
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
    const rosterSeed = createDefaultBuiltinRosterMetadata();
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            heterogeneous_review: true,
            roster: {
              ...rosterSeed,
              architect: {
                ...rosterSeed.architect,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-multi" },
              },
              main_dev: {
                ...rosterSeed.main_dev,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-multi" },
              },
              verifier: {
                ...rosterSeed.verifier,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-multi" },
                verifier_capabilities: ["cli"],
              },
              reviewer: {
                ...rosterSeed.reviewer,
                enabled: true,
                primary: { provider: "claude", model: "claude-sonnet", backend_id: "mock-multi" },
              },
              advisor: {
                ...rosterSeed.advisor,
                enabled: true,
                primary: { provider: "claude", model: "claude-sonnet", backend_id: "mock-multi" },
              },
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    const taskId = `t-${opts.prefix}`;
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: `d-${taskId}`, title: taskId, space: "demo" }),
      }),
    );
    const res = await server.app.request(
      new Request(`http://127.0.0.1/api/drafts/d-${taskId}/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: taskId,
          title: taskId,
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("full_delivery"),
          contract: {
            goal: "Parallel accept + review",
            end: "node dist/index.js runs",
            accept_cmd: "node dist/index.js",
            scope: ["package.json", "src/**", "dist/**"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          limits: { retries_per_stage: 2, review_rounds: 3, advisor_calls: 2, max_tokens: 100_000 },
          brief_markdown: "# Brief",
        }),
      }),
    );
    expect(res.status).toBe(201);

    await waitUntil(() => {
      const st = server.store.getTaskIndex(taskId)?.status;
      return st === "done" || st === "waiting";
    }, 15_000);
    const pending = server.pendingDecisions.get(taskId);
    if (pending) {
      const approveOpt = pending.options.find((o) => o.action === "resume") ?? pending.options[0]!;
      const decideRes = await server.app.request(
        new Request(`http://127.0.0.1/api/tasks/${taskId}/decide`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            decision_id: pending.id,
            option_id: approveOpt.id,
            action: approveOpt.action,
            apply_ledger_rule: false,
          }),
        }),
      );
      expect(decideRes.status).toBe(200);
    }
    await waitUntil(() => server.store.getTaskIndex(taskId)?.status === "done");
    return {
      server,
      taskId,
      observedOverlap,
      observedVerifierCwds,
      observedReviewerCwds,
      workerRound,
      verifierRound,
      reviewerRound,
      capturedRound2WorkerHandoff,
    };
  }

  it("runs verifier (in physical blackbox_cwd) concurrently with reviewer (in worktree) and advances straight to deliver on dual pass", async () => {
    const r = await runScenario({ prefix: "kiln-b2-pass" });
    expect(r.observedOverlap).toBe(true);
    expect(r.workerRound).toBe(1);
    expect(r.verifierRound).toBe(1);
    expect(r.reviewerRound).toBe(1);
    expect(r.observedVerifierCwds[0]).toMatch(/blackbox_cwd$/);
    expect(r.observedReviewerCwds[0]).not.toMatch(/blackbox_cwd$/);
    expect(fs.existsSync(r.observedVerifierCwds[0]!)).toBe(false);
  });

  it("collapses simultaneous accept+review failures into a single rework bounce with both deltas and preserves runs across SQLite rebuild", async () => {
    const r = await runScenario({ prefix: "kiln-b2-merge", rejectRound1: true });
    expect(r.observedOverlap).toBe(true);
    expect(r.workerRound).toBe(2);
    expect(r.verifierRound).toBe(2);
    expect(r.reviewerRound).toBe(2);
    expect(r.capturedRound2WorkerHandoff).toContain("ACCEPT_DEFECT_MARKER");
    expect(r.capturedRound2WorkerHandoff).toContain("REVIEW_DEFECT_MARKER");

    r.server.store.rebuildIndexFromDisk();
    expect(r.server.store.getTaskIndex(r.taskId)?.status).toBe("done");
    const turns = r.server.store.listUsageTurns({ taskId: r.taskId });
    expect(turns.some((t) => t.stage === "accept")).toBe(true);
    expect(turns.some((t) => t.stage === "review")).toBe(true);
  });

  it("retries only review (not worker/verifier) when accept passes and reviewer receipt triggers retry_stage", async () => {
    const r = await runScenario({ prefix: "kiln-b2-rretry", malformedReviewRound1: true });
    expect(r.workerRound).toBe(1);
    expect(r.verifierRound).toBe(1);
    expect(r.reviewerRound).toBe(2);
  });
});

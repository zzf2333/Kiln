import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RosterConfigSchema,
  TaskCardSchema,
  buildCustomWorkflow,
  buildWorkflowPreset,
  createDefaultBuiltinRosterMetadata,
  type BackendCapabilities,
  type RunEvent,
  type RunMeta,
  type SessionRef,
} from "@kiln/protocol";
import { type BackendRunSpec, type ExecutionBackend } from "../../backend/index.js";
import { KilndServer } from "../index.js";
import { writeFileAtomic } from "../../store/index.js";
import {
  cleanupWorkerDropboxReceipt,
  resolveWorkerDropboxReceiptPath,
  syncWorkerDropboxReceipt,
} from "../receipt-dropbox.js";

function initGitRepo(repoPath: string): string {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "app.ts"), "export const x = 1;\n", "utf8");
  execFileSync("git", ["init", "-b", "main", repoPath], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Kiln Test"], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "config", "user.email", "test@kiln.local"], {
    stdio: "pipe",
  });
  execFileSync("git", ["-C", repoPath, "add", "."], { stdio: "pipe" });
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"], { stdio: "pipe" });
  return execFileSync("git", ["-C", repoPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

describe("Slice B P1/P2 review regressions", () => {
  const roots: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
  });

  it("hides research and plan from verifier in wb_get_context (P1-1) & keeps dropbox safe on cleanup/symlink (P2-3)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-sb-p11-"));
    roots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    initGitRepo(repoPath);

    const server = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "slice-b-p11-secret-0123456789abcd",
    });
    servers.push(server);
    await server.start();

    const now = new Date().toISOString();
    const card = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-p11",
      title: "Verifier context",
      space: "local",
      priority: "P2",
      track: "L2",
      workspace_mode: "git_worktree",
      contract_version: 1,
      contract: {
        goal: "Test wb_get_context",
        end: "done",
        accept_cmd: "node -e 'process.exit(0)'",
        accept_files_hash: "sha256:0",
        scope: ["app.ts"],
        require_review: true,
        deliver: { mode: "merge_main", cmd: null },
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
      created_at: now,
      updated_at: now,
    });
    server.store.createTask(card, "# Brief");
    writeFileAtomic(server.store.paths.planMd(card.id), "# TOP SECRET PLAN");
    writeFileAtomic(server.store.paths.researchMd(card.id), "# TOP SECRET RESEARCH");

    const verToken = server.issueRunToken({
      taskId: card.id,
      runId: "run-p11-acc",
      role: "verifier",
      contractVersion: 1,
    });
    const revToken = server.issueRunToken({
      taskId: card.id,
      runId: "run-p11-rev",
      role: "reviewer",
      contractVersion: 1,
    });

    const verRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_get_context",
      headers: { Authorization: `Bearer ${verToken}` },
      rawBody: "{}",
    });
    expect(verRes.status).toBe(200);
    const verJson = verRes.body as { research: string; plan: string; brief: string };
    expect(verJson.brief).toContain("Brief");
    expect(verJson.research).toBe("");
    expect(verJson.plan).toBe("");

    const revRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_get_context",
      headers: { Authorization: `Bearer ${revToken}` },
      rawBody: "{}",
    });
    expect(revRes.status).toBe(200);
    const revJson = revRes.body as { research: string; plan: string };
    expect(revJson.plan).toContain("TOP SECRET PLAN");
    expect(revJson.research).toContain("TOP SECRET RESEARCH");

    // cleanupWorkerDropboxReceipt must NOT create directory when dropbox doesn't exist
    const dropboxDir = path.join(kilnHome, "run", "receipt-dropbox");
    expect(fs.existsSync(dropboxDir)).toBe(false);
    cleanupWorkerDropboxReceipt(server.store, "run-nonexistent");
    expect(fs.existsSync(dropboxDir)).toBe(false);

    // syncWorkerDropboxReceipt rejects symlinked dropbox file
    const realTarget = path.join(root, "secret.txt");
    fs.writeFileSync(realTarget, "leaked", "utf8");
    const symlinkDrop = resolveWorkerDropboxReceiptPath(server.store, "run-sym-1");
    fs.symlinkSync(realTarget, symlinkDrop);
    server.store.persistRunBeforeDispatch(
      {
        schema_version: 1,
        run_id: "run-sym-1",
        task_id: card.id,
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "mock",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: { backendId: "mock", sessionId: "s" },
        started_at: now,
      },
      "001-implement",
      "# H",
    );
    expect(syncWorkerDropboxReceipt(server.store, card.id, "001-implement", "run-sym-1")).toBe(
      false,
    );
  });

  it("syncs worker receipt-dropbox during reconcileStartupTasks after restart (P1-3) and marks 429 review exit as RATE_LIMITED (P1-2)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-sb-p12-"));
    roots.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    const baseSha = initGitRepo(repoPath);

    // Part A: P1-3 startup reconcile picks up worker receipt sitting in dropbox
    const s1 = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: false,
      tokenSecret: "slice-b-p12-secret-0123456789abcd",
    });
    servers.push(s1);
    s1.store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo",
      repo_path: repoPath,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    const now = new Date().toISOString();
    const card = TaskCardSchema.parse({
      schema_version: 1,
      id: "t-p13",
      title: "Reconcile dropbox",
      space: "demo",
      priority: "P2",
      track: "L1",
      workspace_mode: "git_worktree",
      workflow: buildCustomWorkflow({
        preset: "quick",
        includePlan: false,
        includeReview: false,
        includeAccept: false,
        deliverApproval: false,
        hostTwoPhase: false,
        hasDeliverCmd: false,
      }),
      contract_version: 1,
      contract: {
        goal: "Recover dropbox receipt",
        end: "done",
        accept_cmd: "node -e 'process.exit(0)'",
        accept_files_hash: "sha256:0",
        scope: ["app.ts"],
        deliver: { mode: "merge_main", cmd: null },
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
      created_at: now,
      updated_at: now,
    });
    s1.store.createTask(card, "# B");
    const wtPath = path.join(s1.store.paths.workspaceDir(card.id), "worktree");
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    execFileSync(
      "git",
      ["-C", repoPath, "worktree", "add", "-b", `kiln/${card.id}`, wtPath, "main"],
      {
        stdio: "pipe",
      },
    );
    const seed0 = createDefaultBuiltinRosterMetadata();
    s1.store.writeConfig(
      "roster",
      RosterConfigSchema.parse({
        schema_version: 2,
        roster: {
          ...seed0,
          main_dev: {
            ...seed0.main_dev,
            enabled: true,
            primary: { provider: "codex", model: "gpt-5.4" },
          },
          tester: { ...seed0.tester, enabled: true, mode: "kernel" },
          deliverer: { ...seed0.deliverer, enabled: true, mode: "kernel" },
        },
      }),
    );
    const runMeta: RunMeta = {
      schema_version: 1,
      run_id: "run-t-p13-impl-1",
      task_id: card.id,
      stage: "implement",
      step_index: 0,
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "mock",
      agent: "codex",
      model: "gpt-5.4",
      session_ref: { backendId: "mock", sessionId: "s-1" },
      cwd: wtPath,
      input_ref: baseSha,
      started_at: now,
    };
    s1.store.persistRunBeforeDispatch(runMeta, "001-implement", "# H");
    const dbx = resolveWorkerDropboxReceiptPath(s1.store, runMeta.run_id);
    fs.writeFileSync(
      dbx,
      `---\nrun_id: "${runMeta.run_id}"\ncontract_version: 1\noutcome: completed\ninput_ref: ${baseSha}\noutput_ref: ${baseSha}\nchanged_paths: []\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nok\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
    );
    await s1.stop();
    servers.pop();

    const s2 = new KilndServer({
      kilnHome,
      port: 0,
      enableOrchestrator: true,
      rateLimitCooldownMs: 50,
      tokenSecret: "slice-b-p12-secret-0123456789abcd",
    });
    servers.push(s2);
    await s2.start();
    const startMs = Date.now();
    while (s2.store.getTaskIndex(card.id)?.status !== "done") {
      if (Date.now() - startMs > 8_000) {
        throw new Error(
          `Expected t-p13 done after dropbox reconcile, got ${s2.store.getTaskIndex(card.id)?.status}`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(fs.existsSync(dbx)).toBe(false);
    expect(fs.existsSync(s2.store.paths.receiptMd(card.id, "001-implement"))).toBe(true);

    // Part B: P1-2 parallel review 429 rate-limit exit writes RATE_LIMITED, preserves accept pass, and resumes review after cooldown
    let verifierRuns = 0;
    let reviewerTries = 0;
    const backend: ExecutionBackend = {
      backendId: "mock-p12",
      async listAgents() {
        return ["codex", "claude"].map((id) => ({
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
          backendId: "mock-p12",
          sessionId: `${spec.runId}-s`,
          meta: { taskId: spec.taskId, role: spec.role, runId: spec.runId, cwd: spec.cwd },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as {
          taskId: string;
          role: string;
          runId: string;
          cwd: string;
        };
        const dirName = fs
          .readdirSync(s2.store.paths.runsDir(meta.taskId))
          .find((d) =>
            fs
              .readFileSync(path.join(s2.store.paths.runsDir(meta.taskId), d, "RUN.yaml"), "utf8")
              .includes(meta.runId),
          )!;
        const rPath = s2.store.paths.receiptMd(meta.taskId, dirName);
        if (meta.role === "advisor") {
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\noutcome: resolved\nchosen_approach: "go"\n---\n## 技术取舍\nok\n## 授权裁决\nok\n`,
          );
        } else if (meta.role === "worker") {
          fs.writeFileSync(
            resolveWorkerDropboxReceiptPath(s2.store, meta.runId),
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\noutcome: completed\ninput_ref: ${baseSha}\noutput_ref: HEAD\nchanged_paths: []\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nok\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
          );
        } else if (meta.role === "verifier") {
          verifierRuns += 1;
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\nverified_ref: HEAD\nverdict: pass\nentry_mode: "cli"\npassed_scenarios: 1\nfailed_scenarios: 0\nconsole_errors_count: 0\nevidence_files: []\nscenarios:\n  - name: "ok"\n    status: pass\n    evidence_files: []\n---\n## 验收场景明细\n- ok\n`,
          );
        } else if (meta.role === "reviewer") {
          reviewerTries += 1;
          if (reviewerTries === 1) {
            yield {
              kind: "rate_limited",
              at: new Date().toISOString(),
              provider: "claude",
              retryAfterSec: 0,
              detail: "HTTP 429 Too Many Requests",
            };
            yield {
              kind: "exit",
              at: new Date().toISOString(),
              reason: "failed",
              detail: "RATE_LIMITED: HTTP 429 Too Many Requests",
            };
            return;
          }
          fs.writeFileSync(
            rPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: 1\nreviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\npass\n## 缺陷清单\n- 无\n## 测试真实性与复现核查\nok\n`,
          );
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
    s2.backendRegistry.register(backend);
    const seed = createDefaultBuiltinRosterMetadata();
    await s2.app.request(
      new Request("http://127.0.0.1/api/settings/roster", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          RosterConfigSchema.parse({
            schema_version: 2,
            roster: {
              ...seed,
              architect: {
                ...seed.architect,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-p12" },
              },
              main_dev: {
                ...seed.main_dev,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-p12" },
              },
              verifier: {
                ...seed.verifier,
                enabled: true,
                primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-p12" },
                verifier_capabilities: ["cli"],
              },
              reviewer: {
                ...seed.reviewer,
                enabled: true,
                primary: { provider: "claude", model: "claude-sonnet", backend_id: "mock-p12" },
              },
              advisor: {
                ...seed.advisor,
                enabled: true,
                primary: { provider: "claude", model: "claude-sonnet", backend_id: "mock-p12" },
              },
              deliverer: { ...seed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );
    await s2.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-p12", title: "p12", space: "demo" }),
      }),
    );
    await s2.app.request(
      new Request("http://127.0.0.1/api/drafts/d-p12/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-p12",
          title: "p12",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow: buildWorkflowPreset("full_delivery"),
          contract: {
            goal: "g",
            end: "e",
            accept_cmd: "node -e 'process.exit(0)'",
            scope: ["app.ts"],
            require_review: true,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# B",
        }),
      }),
    );
    const t0 = Date.now();
    let rateLimitedDir: string | undefined;
    while (!rateLimitedDir) {
      if (fs.existsSync(s2.store.paths.runsDir("t-p12"))) {
        const dirs = fs.readdirSync(s2.store.paths.runsDir("t-p12"));
        rateLimitedDir = dirs.find((d) =>
          fs.existsSync(path.join(s2.store.paths.runsDir("t-p12"), d, "RATE_LIMITED")),
        );
      }
      if (rateLimitedDir) break;
      if (Date.now() - t0 > 6_000) {
        throw new Error(
          `t-p12 missing RATE_LIMITED; status=${s2.store.getTaskIndex("t-p12")?.status}`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(rateLimitedDir).toMatch(/-review$/);
    const t1 = Date.now();
    while (true) {
      const idx = s2.store.getTaskIndex("t-p12");
      if (idx?.status === "done") break;
      if (idx?.status === "waiting") {
        const pending = s2.pendingDecisions.get("t-p12");
        if (pending) {
          const approveOpt =
            pending.options.find((o) => o.action === "resume") ?? pending.options[0];
          if (approveOpt) {
            await s2.app.request(
              new Request("http://127.0.0.1/api/tasks/t-p12/decide", {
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
          }
        }
      }
      if (Date.now() - t1 > 8_000) {
        throw new Error(
          `Expected t-p12 done after review cooldown retry, got ${s2.store.getTaskIndex("t-p12")?.status}`,
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(verifierRuns).toBe(1);
    expect(reviewerTries).toBe(2);
    expect(s2.store.getTaskIndex("t-p12")?.status).toBe("done");
  });
});

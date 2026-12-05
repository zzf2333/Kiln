import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GateReportSchema,
  RosterConfigSchema,
  TaskCardSchema,
  buildCustomWorkflow,
  createDefaultBuiltinRosterMetadata,
  isGateReportPassed,
  parseAndValidateReceipt,
  type BackendCapabilities,
  type RunEvent,
  type RunMeta,
  type SessionRef,
  type TaskCard,
} from "@kiln/protocol";
import {
  BackendRegistry,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { KilndServer } from "../../server/index.js";
import { buildGateFailureDeltaSummary } from "../../server/accept-guidance.js";
import { buildHandoffPayload } from "../../server/orchestrator-handoff.js";
import {
  resolveWorkerDropboxReceiptPath,
  syncWorkerDropboxReceipt,
} from "../../server/receipt-dropbox.js";
import { KilnStore, writeYamlAtomic } from "../../store/index.js";
import { computeGateFailureFingerprint, evaluateWorkerStageOutcome } from "../../state/index.js";
import { evaluateContractInvariants, runVerificationGate } from "../index.js";

function initGitWorktree(dir: string, files: Record<string, string>): string {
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

function makeCard(id: string, invariants?: TaskCard["contract"]["invariants"]): TaskCard {
  const now = new Date().toISOString();
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: `Invariants ${id}`,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    contract_version: 1,
    contract: {
      goal: "Enforce 0-token invariants",
      end: "Tests pass cleanly",
      accept_cmd: "node -e 'process.exit(0)'",
      accept_files_hash: "sha256:00000000000000000000000000000000",
      scope: ["src/**", "package.json"],
      ...(invariants ? { invariants } : {}),
      require_review: false,
      deliver: { mode: "merge_main", cmd: null },
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 3,
      advisor_calls: 1,
      max_tokens: 100_000,
    },
    created_at: now,
    updated_at: now,
  });
}

describe("B3 contract.invariants gate and non-MCP worker receipt dropbox isolation", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  it("evaluates max_src_net_loc_delta (ignoring test files), forbid_new_dependencies, and forbid_vacuous_tests", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b3-inv-"));
    tempRoots.push(root);
    const worktreePath = path.join(root, "wt");
    const baseSha = initGitWorktree(worktreePath, {
      "package.json": '{"name":"demo","dependencies":{"zod":"^3.0.0"}}\n',
      "src/core.ts": "export const a = 1;\n",
    });

    fs.mkdirSync(path.join(worktreePath, "src", "__tests__"), { recursive: true });
    fs.writeFileSync(
      path.join(worktreePath, "src", "core.ts"),
      "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
    );
    fs.writeFileSync(
      path.join(worktreePath, "src", "extra.ts"),
      "export const x = 1;\nexport const y = 2;\n",
    );
    fs.writeFileSync(
      path.join(worktreePath, "src", "__tests__", "core.test.ts"),
      [
        'import { it, test, expect } from "vitest";',
        'it("real assertion", () => { /* don\'t { break */ expect(1 + 2).toBe(3); });',
        'test("opts obj", { timeout: 5000 }, () => { expect(2).toBe(2); });',
        "runner.test({ mode: 'strict' });",
        'it.each([1, 2])("vac each", () => {});',
        'it("empty test", () => {});',
        'it("tautology test", () => { expect(true).toBe(true); });',
      ].join("\n"),
    );
    fs.writeFileSync(path.join(worktreePath, "legacy.ts"), "a\nb\nc\nd\n");
    execFileSync("git", ["-C", worktreePath, "add", "legacy.ts"], { stdio: "pipe" });
    execFileSync("git", ["-C", worktreePath, "commit", "-m", "legacy"], { stdio: "pipe" });
    execFileSync("git", ["-C", worktreePath, "mv", "legacy.ts", "src/moved.ts"], { stdio: "pipe" });
    fs.writeFileSync(
      path.join(worktreePath, "package.json"),
      '{"name":"demo","dependencies":{"zod":"^3.0.0","lodash":"^4.17.21"}}\n',
    );

    const bad = await evaluateContractInvariants({
      worktreePath,
      inputRef: baseSha,
      changedPaths: ["src/core.ts", "src/extra.ts", "src/__tests__/core.test.ts", "package.json"],
      invariants: {
        max_src_net_loc_delta: 3,
        forbid_new_dependencies: true,
        forbid_vacuous_tests: true,
      },
    });

    expect(bad.invariantsOk).toBe(false);
    expect(bad.failures.some((f) => f.includes("src 净增行数 (+8)"))).toBe(true);
    expect(bad.failures.some((f) => f.includes("lodash"))).toBe(true);
    expect(bad.failures.some((f) => f.includes("vac each"))).toBe(true);

    // Relax delta & fix test + deps -> invariants pass even with comments & options objects
    fs.writeFileSync(
      path.join(worktreePath, "package.json"),
      '{"name":"demo","dependencies":{"zod":"^3.0.0"}}\n',
    );
    fs.writeFileSync(
      path.join(worktreePath, "src", "__tests__", "core.test.ts"),
      [
        'import { it, test, expect } from "vitest";',
        'import { a } from "../core.js";',
        "// don't fail on { inside comment",
        'it("checks value", () => { expect(a).toBe(1); });',
        'test("with opts", { timeout: 1000 }, () => { expect(a).toBe(1); });',
        'const runner = { test: (_o: unknown) => {} }; runner.test({ mode: "strict" });',
      ].join("\n"),
    );
    const good = await evaluateContractInvariants({
      worktreePath,
      inputRef: baseSha,
      changedPaths: ["src/core.ts", "src/extra.ts", "src/__tests__/core.test.ts", "package.json"],
      invariants: {
        max_src_net_loc_delta: 10,
        forbid_new_dependencies: true,
        forbid_vacuous_tests: true,
      },
    });
    expect(good).toEqual({ invariantsOk: true, failures: [] });
  });

  it("blocks runVerificationGate and marks isGateReportPassed=false when contract.invariants fails", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b3-gate-"));
    tempRoots.push(root);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    const worktreePath = path.join(root, "wt");
    const baseSha = initGitWorktree(worktreePath, {
      "package.json": '{"name":"demo","dependencies":{}}\n',
      "src/app.ts": "export const v = 1;\n",
    });

    const card = makeCard("t-b3-gate", {
      max_src_net_loc_delta: 1,
      forbid_new_dependencies: true,
      forbid_vacuous_tests: false,
    });
    store.createTask(card, "Spec");
    const runMeta: RunMeta = {
      schema_version: 1,
      run_id: "run-b3-impl-1",
      task_id: card.id,
      stage: "implement",
      round: 1,
      role: "worker",
      contract_version: 1,
      backend_id: "mock",
      agent: "codex",
      model: "gpt-5.4",
      session_ref: { backendId: "mock", sessionId: "s-1" },
      cwd: worktreePath,
      input_ref: baseSha,
      started_at: new Date().toISOString(),
    };
    const receiptMd = `---\nrun_id: "${runMeta.run_id}"\ncontract_version: 1\noutcome: completed\ninput_ref: ${baseSha}\noutput_ref: HEAD\nchanged_paths:\n  - src/app.ts\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nUpdated src/app.ts\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`;
    store.persistRunBeforeDispatch(runMeta, "001-implement", "# H\n");
    fs.writeFileSync(store.paths.receiptMd(card.id, "001-implement"), receiptMd, "utf8");

    // Mutate worktree beyond max_src_net_loc_delta=1 (+4 net LOC) and commit
    fs.writeFileSync(
      path.join(worktreePath, "src", "app.ts"),
      "export const v = 1;\nexport const w = 2;\nexport const x = 3;\nexport const y = 4;\nexport const z = 5;\n",
    );
    execFileSync("git", ["-C", worktreePath, "add", "src/app.ts"], { stdio: "pipe" });
    execFileSync("git", ["-C", worktreePath, "commit", "-m", "grow"], { stdio: "pipe" });

    const res = await runVerificationGate(store, {
      taskId: card.id,
      runDirName: "001-implement",
      worktreePath,
      inputRef: baseSha,
    });
    expect(res.passed).toBe(false);
    expect(res.report.invariants_ok).toBe(false);
    expect(res.report.invariant_failures?.length).toBeGreaterThan(0);
    expect(isGateReportPassed(res.report)).toBe(false);

    const parsedReceipt = parseAndValidateReceipt("worker", receiptMd);
    expect(parsedReceipt.ok).toBe(true);
    if (parsedReceipt.ok) {
      const outcome = evaluateWorkerStageOutcome(card, parsedReceipt, res.report, {
        stageRetries: 0,
        reviewRounds: 0,
        acceptRounds: 0,
        advisorCalls: 0,
        totalTokens: 100,
      });
      expect(outcome.gatePassed).toBe(false);
      expect(outcome.action).toBe("retry_stage");
    }
    expect(computeGateFailureFingerprint(res.report)).toContain("gate:invariants:");

    writeYamlAtomic(store.paths.gateYaml(card.id, "001-implement"), res.report, GateReportSchema);
    const delta = buildGateFailureDeltaSummary({
      store,
      taskId: card.id,
      runDirName: "001-implement",
      runMeta,
      gate: res.report,
    });
    expect(delta).not.toContain("/runs/");
    expect(delta).toContain("契约不变量");
  });

  it("routes non-MCP worker receipt through isolated dropbox without leaking tasks/runs paths in HANDOFF.md", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b3-dropbox-"));
    tempRoots.push(root);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    const card = makeCard("t-b3-dropbox");
    store.createTask(card, "Spec");

    const runId = "run-dropbox-1";
    const dropboxPath = resolveWorkerDropboxReceiptPath(store, runId);
    expect(dropboxPath).not.toContain("/tasks/");
    expect(dropboxPath).not.toContain("/runs/");

    const handoff = buildHandoffPayload({
      store,
      card,
      runId,
      runDirName: "001-implement",
      stage: "implement",
      round: 1,
      role: "worker",
      cwd: path.join(root, "wt"),
      mcpEnabled: false,
      receiptPathOverride: dropboxPath,
    });

    expect(handoff.fullMarkdown).toContain(dropboxPath);
    expect(handoff.fullMarkdown).not.toContain(`/tasks/${card.id}/runs/`);
    expect(handoff.fullMarkdown).toContain("严禁访问工作区外 `tasks/.../runs/` 目录");

    fs.mkdirSync(path.dirname(dropboxPath), { recursive: true });
    fs.writeFileSync(dropboxPath, '---\nrun_id: "run-dropbox-1"\n---\nbody\n', "utf8");
    const synced = syncWorkerDropboxReceipt(store, card.id, "001-implement", runId);
    expect(synced).toBe(true);
    expect(fs.existsSync(dropboxPath)).toBe(false);
    expect(fs.existsSync(store.paths.receiptMd(card.id, "001-implement"))).toBe(true);
  });

  it("reworks worker through KilnOrchestrator when accept_cmd exits 0 but contract.invariants fails", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-b3-e2e-"));
    tempRoots.push(root);
    const repoPath = path.join(root, "repo");
    const baseSha = initGitWorktree(repoPath, {
      "package.json": '{"name":"demo","dependencies":{}}\n',
      "src/app.ts": "export const v = 1;\n",
    });

    let server!: KilndServer;
    let workerRound = 0;
    let round2Handoff = "";
    const backend: ExecutionBackend = {
      backendId: "mock-b3",
      async listAgents() {
        return [
          {
            id: "codex",
            label: "Codex",
            capabilities: {
              interactiveChat: true,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: true,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
        ];
      },
      async listModels() {
        return [{ id: "gpt-5.4", label: "GPT-5.4", thinkingOptions: [] }];
      },
      async capabilities(): Promise<BackendCapabilities> {
        return {
          interactiveChat: true,
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: true,
          interrupt: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-b3",
          sessionId: `${spec.runId}-s`,
          meta: { taskId: spec.taskId, runId: spec.runId, cwd: spec.cwd },
        };
      },
      async send() {},
      async *events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
        const meta = (sessionRef.meta ?? {}) as { taskId: string; runId: string; cwd: string };
        const runDirName = fs
          .readdirSync(server.store.paths.runsDir(meta.taskId))
          .find((d) =>
            fs
              .readFileSync(
                path.join(server.store.paths.runsDir(meta.taskId), d, "RUN.yaml"),
                "utf8",
              )
              .includes(meta.runId),
          )!;
        workerRound += 1;
        if (workerRound === 2) {
          round2Handoff = fs.readFileSync(
            server.store.paths.handoffMd(meta.taskId, runDirName),
            "utf8",
          );
        }
        const card = server.store.readTaskCard(meta.taskId);
        // Round 1 violates max_src_net_loc_delta=1 (+4 LOC); Round 2 complies (+1 LOC)
        fs.writeFileSync(
          path.join(meta.cwd, "src", "app.ts"),
          workerRound === 1
            ? "export const v = 1;\nexport const a = 2;\nexport const b = 3;\nexport const c = 4;\nexport const d = 5;\n"
            : "export const v = 2;\nexport const ok = true;\n",
          "utf8",
        );
        const dropbox = resolveWorkerDropboxReceiptPath(server.store, meta.runId);
        fs.writeFileSync(
          dropbox,
          `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\noutcome: completed\ninput_ref: ${baseSha}\noutput_ref: HEAD\nchanged_paths:\n  - src/app.ts\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nr${workerRound}\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
          "utf8",
        );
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
    registry.register(backend);
    server = new KilndServer({
      kilnHome: path.join(root, "kiln-home"),
      port: 0,
      backendRegistry: registry,
      enableOrchestrator: true,
      tokenSecret: "b3-e2e-invariant-secret-01234567",
    });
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
    try {
      await server.start();
      const seed = createDefaultBuiltinRosterMetadata();
      await server.app.request(
        new Request("http://127.0.0.1/api/settings/roster", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            RosterConfigSchema.parse({
              schema_version: 2,
              roster: {
                ...seed,
                main_dev: {
                  ...seed.main_dev,
                  enabled: true,
                  primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-b3" },
                },
                deliverer: { ...seed.deliverer, enabled: true, mode: "kernel" },
              },
            }),
          ),
        }),
      );
      await server.app.request(
        new Request("http://127.0.0.1/api/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: "d-b3-e2e", title: "b3-e2e", space: "demo" }),
        }),
      );
      const cRes = await server.app.request(
        new Request("http://127.0.0.1/api/drafts/d-b3-e2e/commit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "t-b3-e2e",
            title: "b3-e2e",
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
            contract: {
              goal: "Enforce invariant rework",
              end: "Done cleanly",
              accept_cmd: "node -e 'process.exit(0)'",
              scope: ["src/app.ts"],
              invariants: {
                max_src_net_loc_delta: 1,
                forbid_new_dependencies: true,
                forbid_vacuous_tests: false,
              },
              require_review: false,
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# Brief",
          }),
        }),
      );
      expect(cRes.status).toBe(201);

      const startMs = Date.now();
      while (server.store.getTaskIndex("t-b3-e2e")?.status !== "done") {
        if (Date.now() - startMs > 10_000) {
          throw new Error(
            `Timed out waiting for t-b3-e2e done; status=${server.store.getTaskIndex("t-b3-e2e")?.status}`,
          );
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(workerRound).toBe(2);
      expect(round2Handoff).toContain("契约不变量未通过");
    } finally {
      await server.stop();
    }
  });
});

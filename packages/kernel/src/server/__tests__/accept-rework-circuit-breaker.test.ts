import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RosterConfigSchema,
  buildCustomWorkflow,
  createDefaultBuiltinRosterMetadata,
  type BackendCapabilities,
  type RunEvent,
  type SessionRef,
  type WorkflowBlueprint,
} from "@kiln/protocol";
import {
  BackendRegistry,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { KilndServer } from "../index.js";

function makeTempDir(prefix = "kiln-accept-cb-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function commitWorkerRound(
  cwd: string,
  receiptPath: string,
  runId: string,
  contractVersion: number,
  tag: string,
) {
  fs.writeFileSync(path.join(cwd, "app.mjs"), `console.log("${tag}");\n`, "utf8");
  execFileSync("git", ["add", "app.mjs"], { cwd });
  execFileSync("git", ["commit", "-m", `worker-${tag}`], { cwd });
  fs.writeFileSync(
    receiptPath,
    `---\nrun_id: "${runId}"\ncontract_version: ${contractVersion}\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - app.mjs\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\n${tag}\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
    "utf8",
  );
}

function writeVerifierReceipt(
  receiptPath: string,
  runId: string,
  contractVersion: number,
  verdict: "pass" | "fail",
  scenarioName: string,
  note?: string,
) {
  fs.writeFileSync(
    receiptPath,
    `---\nrun_id: "${runId}"\ncontract_version: ${contractVersion}\nverified_ref: HEAD\nverdict: ${verdict}\nentry_mode: "cli"\npassed_scenarios: ${verdict === "pass" ? 1 : 0}\nfailed_scenarios: ${verdict === "pass" ? 0 : 1}\nconsole_errors_count: 0\nevidence_files: []\nscenarios:\n  - name: "${scenarioName}"\n    status: ${verdict}\n${note ? `    note: "${note}"\n` : ""}    evidence_files: []\n---\n## 验收场景明细\n- ${scenarioName}: ${verdict}\n`,
    "utf8",
  );
}

function makeAcceptLoopWorkflow(acceptIds?: string[]): WorkflowBlueprint {
  const acceptNodes = (acceptIds ?? [undefined]).map((id) => ({
    kind: "agent" as const,
    ...(id ? { id } : {}),
    stage: "accept" as const,
    role: "verifier" as const,
    fresh_context: true,
  }));
  return {
    schema_version: 1,
    preset: "custom",
    steps: [
      {
        kind: "loop",
        max_rounds: 2,
        stuck_threshold: 2,
        steps: [
          { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
          { kind: "gate", stage: "verify", check: "full" },
          ...acceptNodes,
        ],
      },
      {
        kind: "command",
        stage: "deliver",
        apply_staged: false,
        run_deliver_cmd: false,
        verify_sha256: false,
        final_accept_gate: false,
      },
    ],
  };
}

describe("accept(verifier) rework circuit breaker and stuck detection", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function createHarness(opts: {
    prefix: string;
    enableAdvisor?: boolean;
    enableTriage?: boolean;
    workflowOverride?: WorkflowBlueprint;
    onRoleRun: (params: {
      role: string;
      runId: string;
      cwd: string;
      receiptPath: string;
      contractVersion: number;
    }) => void;
  }) {
    const root = makeTempDir(opts.prefix);
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let server!: KilndServer;
    const mockBackend: ExecutionBackend = {
      backendId: "mock-codex",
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
          readOnlySandbox: true,
          warmSessionReuse: false,
        };
      },
      async start(spec: BackendRunSpec): Promise<SessionRef> {
        return {
          backendId: "mock-codex",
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
        const now = new Date().toISOString();
        const runDirs = fs.readdirSync(server.store.paths.runsDir(meta.taskId));
        const stageHint =
          meta.role === "verifier"
            ? "accept"
            : meta.role === "reviewer"
              ? "review"
              : meta.role === "advisor"
                ? "advise"
                : meta.role === "triage"
                  ? "triage"
                  : "implement";
        const runDirName = [...runDirs].reverse().find((d) => d.includes(stageHint))!;
        const receiptPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        const card = server.store.readTaskCard(meta.taskId)!;
        opts.onRoleRun({
          role: meta.role,
          runId: meta.runId,
          cwd: meta.cwd,
          receiptPath,
          contractVersion: card.contract_version,
        });
        yield { kind: "exit", at: now, reason: "completed" };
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
      tokenSecret: "accept-cb-test-secret-0123456789abcd",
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

    async function initAndCommitTask(taskId: string) {
      await server.start();
      const rosterSeed = createDefaultBuiltinRosterMetadata();
      await server.app.request(
        new Request("http://127.0.0.1/api/settings/roster", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            RosterConfigSchema.parse({
              schema_version: 2,
              heterogeneous_review: false,
              roster: {
                ...rosterSeed,
                main_dev: {
                  ...rosterSeed.main_dev,
                  enabled: true,
                  primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                },
                verifier: {
                  ...rosterSeed.verifier,
                  enabled: true,
                  primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                  verifier_capabilities: ["cli"],
                },
                reviewer: {
                  ...rosterSeed.reviewer,
                  enabled: true,
                  primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                },
                advisor: {
                  ...rosterSeed.advisor,
                  enabled: Boolean(opts.enableAdvisor),
                  primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" },
                },
                triage: {
                  ...rosterSeed.triage,
                  enabled: Boolean(opts.enableTriage),
                  ...(opts.enableTriage
                    ? { primary: { provider: "codex", model: "gpt-5.4", backend_id: "mock-codex" } }
                    : {}),
                },
                deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
              },
            }),
          ),
        }),
      );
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
            workflow:
              opts.workflowOverride ??
              buildCustomWorkflow({
                preset: "standard_dev",
                includePlan: false,
                includeReview: true,
                includeAccept: true,
                acceptMode: "verifier",
                deliverApproval: false,
                hostTwoPhase: false,
                hasDeliverCmd: false,
                maxRounds: 3,
                stuckThreshold: 2,
              }),
            contract: {
              goal: "Keep accept/review loop bounded",
              end: "node app.mjs prints ok",
              accept_cmd: "node -e 'process.exit(0)'",
              scope: ["app.mjs"],
              require_review: true,
              deliver: { mode: "merge_main", cmd: null },
            },
            brief_markdown: "# Brief",
          }),
        }),
      );
      expect(res.status).toBe(201);
    }

    return { server, initAndCommitTask };
  }

  it("halts accept rework at loop.max_rounds (3 accept attempts max) with accept_rounds_exceeded", async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    let reviewerCalls = 0;

    const { server, initAndCommitTask } = createHarness({
      prefix: "kiln-accept-rounds-",
      onRoleRun({ role, runId, cwd, receiptPath, contractVersion }) {
        if (role === "worker") {
          workerCalls += 1;
          commitWorkerRound(cwd, receiptPath, runId, contractVersion, `r${workerCalls}`);
        } else if (role === "verifier") {
          verifierCalls += 1;
          const verdict = verifierCalls >= 5 ? "pass" : "fail";
          writeVerifierReceipt(
            receiptPath,
            runId,
            contractVersion,
            verdict,
            `scenario-round-${verifierCalls}`,
            `distinct failure round ${verifierCalls}`,
          );
        } else if (role === "reviewer") {
          reviewerCalls += 1;
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${runId}"\ncontract_version: ${contractVersion}\nreviewed_ref: HEAD\nverdict: pass\np0: 0\np1: 0\np2: 0\n---\n## 结论\npass\n## 缺陷清单\n无\n## 测试真实性与复现核查\n已核对\n`,
            "utf8",
          );
        }
      },
    });

    await initAndCommitTask("t-accept-rounds");
    await waitUntil(() => {
      const s = server.store.getTaskIndex("t-accept-rounds")?.status;
      return s === "waiting" || s === "done";
    });

    const idx = server.store.getTaskIndex("t-accept-rounds");
    const pending = server.pendingDecisions.get("t-accept-rounds");
    expect(idx?.status).toBe("waiting");
    expect(pending?.reason).toBe("accept_rounds_exceeded");
    expect(verifierCalls).toBe(3);
    expect(workerCalls).toBe(3);
    expect(reviewerCalls).toBe(0);
  });

  it("escalates to advisor on consecutive identical accept failures (stuck_threshold=2)", async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    let advisorCalls = 0;

    const { server, initAndCommitTask } = createHarness({
      prefix: "kiln-accept-stuck-",
      enableAdvisor: true,
      onRoleRun({ role, runId, cwd, receiptPath, contractVersion }) {
        if (role === "worker") {
          workerCalls += 1;
          commitWorkerRound(cwd, receiptPath, runId, contractVersion, `stuck-${workerCalls}`);
        } else if (role === "verifier") {
          verifierCalls += 1;
          writeVerifierReceipt(
            receiptPath,
            runId,
            contractVersion,
            verifierCalls >= 5 ? "pass" : "fail",
            "login flow",
            "still returns 401",
          );
        } else if (role === "advisor") {
          advisorCalls += 1;
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${runId}"\ncontract_version: ${contractVersion}\noutcome: need_decision\nchosen_approach: "Confirm login credential fixture"\ndecision_kind: stuck_recovery\nrequires_contract_change: false\nrequires_scope_expansion: false\nrequires_human_approval: false\n---\n## 技术取舍\n连续同场景登录失败需确认测试凭据\n## 授权裁决\n请人工确认测试凭据后继续\n`,
            "utf8",
          );
        }
      },
    });

    await initAndCommitTask("t-accept-stuck");
    await waitUntil(() => {
      const s = server.store.getTaskIndex("t-accept-stuck")?.status;
      return s === "waiting" || s === "done";
    });

    expect(verifierCalls).toBe(2);
    expect(advisorCalls).toBe(1);
    const runDirs = fs.readdirSync(server.store.paths.runsDir("t-accept-stuck"));
    expect(runDirs.some((d) => d.includes("advise"))).toBe(true);
    const pending = server.pendingDecisions.get("t-accept-stuck");
    expect(pending?.reason).toBe("advisor_need_decision");
    expect(pending?.category).toBe("advisor_escalation");
    expect(pending?.question).toContain("stuck_same_accept_feedback");
  });

  it("triggers stuck_same_review_feedback across intermediate verify+accept(pass) runs", async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    let reviewerCalls = 0;

    const { server, initAndCommitTask } = createHarness({
      prefix: "kiln-rev-acc-",
      onRoleRun({ role, runId, cwd, receiptPath, contractVersion }) {
        if (role === "worker") {
          workerCalls += 1;
          commitWorkerRound(cwd, receiptPath, runId, contractVersion, `rev-${workerCalls}`);
        } else if (role === "verifier") {
          verifierCalls += 1;
          writeVerifierReceipt(receiptPath, runId, contractVersion, "pass", "smoke");
        } else if (role === "reviewer") {
          reviewerCalls += 1;
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${runId}"\ncontract_version: ${contractVersion}\nreviewed_ref: HEAD\nverdict: changes_requested\np0: 0\np1: 1\np2: 0\nfindings:\n  - severity: P1\n    title: "Missing null guard"\n    location: "app.mjs:1"\n---\n## 结论\n存在 P1 缺陷\n## 缺陷清单\n- [P1] \`app.mjs:1\` 缺少空值校验\n## 测试真实性与复现核查\n已核对\n`,
            "utf8",
          );
        }
      },
    });

    await initAndCommitTask("t-review-stuck");
    await waitUntil(() => {
      const s = server.store.getTaskIndex("t-review-stuck")?.status;
      return s === "waiting" || s === "done";
    });

    const idx = server.store.getTaskIndex("t-review-stuck");
    const pending = server.pendingDecisions.get("t-review-stuck");
    expect(reviewerCalls).toBe(2);
    expect(verifierCalls).toBe(2);
    expect(idx?.status).toBe("waiting");
    expect(pending?.reason).toContain("stuck_same_review_feedback");
  });

  it("P1 #1 regression: executes triage at most once when triage recommends retry across loop rework", async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    let triageCalls = 0;

    const { server, initAndCommitTask } = createHarness({
      prefix: "kiln-triage-loop-",
      enableTriage: true,
      onRoleRun({ role, runId, cwd, receiptPath, contractVersion }) {
        if (role === "worker") {
          workerCalls += 1;
          commitWorkerRound(cwd, receiptPath, runId, contractVersion, `tr-${workerCalls}`);
        } else if (role === "verifier") {
          verifierCalls += 1;
          writeVerifierReceipt(
            receiptPath,
            runId,
            contractVersion,
            verifierCalls >= 6 ? "pass" : "fail",
            `scenario-triage-${verifierCalls}`,
          );
        } else if (role === "triage") {
          triageCalls += 1;
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${runId}"\ncontract_version: ${contractVersion}\nrecommendation: retry\nsummary: "Retry implement once"\n---\n## 异常事实\n验收未通过\n## 研判结论\n建议回炉重试一次\n`,
            "utf8",
          );
        }
      },
    });

    await initAndCommitTask("t-triage-once");
    await waitUntil(() => {
      const s = server.store.getTaskIndex("t-triage-once")?.status;
      return s === "waiting" || s === "done";
    });

    const idx = server.store.getTaskIndex("t-triage-once");
    const pending = server.pendingDecisions.get("t-triage-once");
    expect(triageCalls).toBe(1);
    expect(verifierCalls).toBe(4);
    expect(idx?.status).toBe("waiting");
    expect(pending?.reason).toBe("accept_rounds_exceeded");
  });

  it("P1 #4 & P2 #5 regression: sibling accept nodes in the same round do not inflate acceptRounds or cross-trigger stuck", async () => {
    let workerCalls = 0;
    let verifierCalls = 0;

    const { server, initAndCommitTask } = createHarness({
      prefix: "kiln-sib-acc-",
      workflowOverride: makeAcceptLoopWorkflow(["accept-a", "accept-b"]),
      onRoleRun({ role, runId, cwd, receiptPath, contractVersion }) {
        if (role === "worker") {
          workerCalls += 1;
          commitWorkerRound(cwd, receiptPath, runId, contractVersion, `sib-${workerCalls}`);
        } else if (role === "verifier") {
          verifierCalls += 1;
          writeVerifierReceipt(
            receiptPath,
            runId,
            contractVersion,
            verifierCalls === 2 ? "fail" : "pass",
            "sibling-check",
          );
        }
      },
    });

    await initAndCommitTask("t-sibling-accept");
    await waitUntil(() => {
      const s = server.store.getTaskIndex("t-sibling-accept")?.status;
      return s === "waiting" || s === "done";
    });

    expect(server.store.getTaskIndex("t-sibling-accept")?.status).toBe("done");
    expect(workerCalls).toBe(2);
    expect(verifierCalls).toBe(4);
  });

  it("Round 2 P1/P2 regression: L0 mismatched receipt retry does not steal acceptRounds or abort Round 1 under max_rounds=2", async () => {
    let workerCalls = 0;
    let verifierCalls = 0;

    const { server, initAndCommitTask } = createHarness({
      prefix: "kiln-l0-acc-",
      workflowOverride: makeAcceptLoopWorkflow(),
      onRoleRun({ role, runId, cwd, receiptPath, contractVersion }) {
        if (role === "worker") {
          workerCalls += 1;
          commitWorkerRound(cwd, receiptPath, runId, contractVersion, `l0-${workerCalls}`);
        } else if (role === "verifier") {
          verifierCalls += 1;
          const effectiveRunId = verifierCalls === 1 ? "stale-run-id" : runId;
          const verdict = verifierCalls === 3 ? "pass" : "fail";
          writeVerifierReceipt(receiptPath, effectiveRunId, contractVersion, verdict, "l0-check");
        }
      },
    });

    await initAndCommitTask("t-l0-accept");
    await waitUntil(() => {
      const s = server.store.getTaskIndex("t-l0-accept")?.status;
      return s === "waiting" || s === "done";
    });

    expect(server.store.getTaskIndex("t-l0-accept")?.status).toBe("done");
    expect(workerCalls).toBe(2);
    expect(verifierCalls).toBe(3);
  });
});

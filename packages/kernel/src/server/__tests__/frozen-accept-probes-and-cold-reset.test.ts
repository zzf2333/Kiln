import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcceptVerificationReportSchema,
  GateReportSchema,
  RosterConfigSchema,
  RunMetaSchema,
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
import { KilnStore, readYamlOptional, writeYamlAtomic } from "../../store/index.js";
import {
  buildAcceptMissingEvidenceEscalation,
  buildGateFailureDeltaSummary,
  countConsecutiveAcceptFailures,
  shouldForceColdImplementSession,
} from "../accept-guidance.js";
import { KilndServer } from "../index.js";

function makeTempDir(prefix = "kiln-probe-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGitRepo(repoPath: string): void {
  fs.mkdirSync(repoPath, { recursive: true });
  fs.writeFileSync(path.join(repoPath, "README.md"), "# Probe Demo\n", "utf8");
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

describe("frozen accept probes E2E, cold implement reset, and evidence guidance", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("archives verifier repro probe on accept failure and fails GATE.yaml fast before re-running accept", async () => {
    const root = makeTempDir();
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const repoPath = path.join(root, "repo");
    createFakeGitRepo(repoPath);

    let workerCalls = 0;
    let verifierCalls = 0;
    let workerR3Handoff = "";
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
        const stageHint = meta.role === "verifier" ? "accept" : "implement";
        const runDirName = [...runDirs].reverse().find((d) => d.includes(stageHint))!;
        const receiptPath = server.store.paths.receiptMd(meta.taskId, runDirName);
        const card = server.store.readTaskCard(meta.taskId)!;

        if (meta.role === "worker") {
          workerCalls += 1;
          if (workerCalls === 3) {
            workerR3Handoff = fs.readFileSync(
              server.store.paths.handoffMd(meta.taskId, runDirName),
              "utf8",
            );
          }
          const body =
            workerCalls <= 2
              ? `console.log("buggy-${workerCalls}");\n`
              : `console.log("ok-fixed");\n`;
          fs.writeFileSync(path.join(meta.cwd, "app.mjs"), body, "utf8");
          execFileSync("git", ["add", "app.mjs"], { cwd: meta.cwd });
          execFileSync("git", ["commit", "-m", `worker-r${workerCalls}`], { cwd: meta.cwd });
          fs.writeFileSync(
            receiptPath,
            `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\noutcome: completed\ninput_ref: HEAD\noutput_ref: HEAD\nchanged_paths:\n  - app.mjs\naccept_result: pass\nis_bugfix: false\ncomplexity_escalate: false\n---\n## 改动说明\nr${workerCalls}\n## 验证命令与真实输出\nok\n## 未完成或待决问题\n无\n`,
            "utf8",
          );
        } else if (meta.role === "verifier") {
          verifierCalls += 1;
          if (verifierCalls === 1) {
            const evDir = server.store.paths.runEvidenceDir(meta.taskId, runDirName);
            fs.mkdirSync(evDir, { recursive: true });
            const probeScript = [
              'import fs from "node:fs";',
              'const text = fs.readFileSync("app.mjs", "utf8");',
              'if (!text.includes("ok-fixed")) {',
              '  console.error("repro probe failed: missing ok-fixed");',
              "  process.exit(1);",
              "}",
            ].join("\n");
            fs.writeFileSync(path.join(evDir, "repro.mjs"), probeScript, "utf8");
            fs.writeFileSync(
              receiptPath,
              `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\nverified_ref: HEAD\nverdict: fail\nentry_mode: "cli"\npassed_scenarios: 0\nfailed_scenarios: 1\nconsole_errors_count: 0\nevidence_files: []\nprobe_files:\n  - "evidence/repro.mjs"\nscenarios:\n  - name: "ok-fixed check"\n    status: fail\n    note: "missing ok-fixed in app.mjs"\n    evidence_files: []\n---\n## 验收场景明细\n- ok-fixed check: fail\n`,
              "utf8",
            );
          } else {
            fs.writeFileSync(
              receiptPath,
              `---\nrun_id: "${meta.runId}"\ncontract_version: ${card.contract_version}\nverified_ref: HEAD\nverdict: pass\nentry_mode: "cli"\npassed_scenarios: 1\nfailed_scenarios: 0\nconsole_errors_count: 0\nevidence_files: []\nscenarios:\n  - name: "ok-fixed check"\n    status: pass\n    evidence_files: []\n---\n## 验收场景明细\n- ok-fixed check: pass\n`,
              "utf8",
            );
          }
        }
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
      tokenSecret: "frozen-probe-e2e-secret-0123456789abc",
    });
    servers.push(server);
    server.store.writeConfig("providers", { schema_version: 1, providers: [] });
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
              deliverer: { ...rosterSeed.deliverer, enabled: true, mode: "kernel" },
            },
          }),
        ),
      }),
    );

    const workflow: WorkflowBlueprint = {
      schema_version: 1,
      preset: "custom",
      steps: [
        {
          kind: "loop",
          max_rounds: 4,
          stuck_threshold: 3,
          steps: [
            { kind: "agent", stage: "implement", role: "worker", fresh_context: false },
            { kind: "gate", stage: "verify", check: "full" },
            { kind: "agent", stage: "accept", role: "verifier", fresh_context: true },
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

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-probe-e2e", title: "Frozen Probe E2E", space: "demo" }),
      }),
    );
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-probe-e2e/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-probe-e2e",
          title: "Frozen Probe E2E",
          space: "demo",
          priority: "P2",
          track: "L2",
          workspace_mode: "git_worktree",
          workflow,
          contract: {
            goal: "Keep regression reproducer in gate",
            end: "app.mjs contains ok-fixed",
            accept_cmd: "node -e 'process.exit(0)'",
            scope: ["app.mjs"],
            require_review: false,
            deliver: { mode: "merge_main", cmd: null },
          },
          brief_markdown: "# Probe Brief",
        }),
      }),
    );
    expect(commitRes.status).toBe(201);
    await waitUntil(() => server.store.getTaskIndex("t-probe-e2e")?.status === "done");

    expect(workerCalls).toBe(3);
    expect(verifierCalls).toBe(2);
    expect(workerR3Handoff).toContain("冻结验收探针未通过");
    expect(workerR3Handoff).toContain("missing ok-fixed");

    const runDirs = fs.readdirSync(server.store.paths.runsDir("t-probe-e2e")).sort();
    const implGates = runDirs
      .map((dirName) => ({
        dirName,
        meta: readYamlOptional(server.store.paths.runYaml("t-probe-e2e", dirName), RunMetaSchema),
      }))
      .filter((r) => r.meta?.stage === "implement")
      .map((r) =>
        readYamlOptional(server.store.paths.gateYaml("t-probe-e2e", r.dirName), GateReportSchema),
      );
    expect(implGates[1]?.accept_exit_code).toBe(0);
    expect(implGates[1]?.probes_ok).toBe(false);
    expect(implGates[1]?.probe_results?.[0]?.exit_code).toBe(1);
    expect(implGates[2]?.probes_ok).toBe(true);
  }, 15_000);

  it("forces cold implement session on >=2 consecutive accept failures, high context (>=75%), or fallback round >= 8 while preserving healthy warm rounds", () => {
    const root = makeTempDir("kiln-cold-");
    tempDirs.push(root);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    const taskId = "t-cold-1";
    fs.mkdirSync(store.paths.runsDir(taskId), { recursive: true });

    const writeAccept = (dirName: string, verdict: "pass" | "fail") => {
      fs.mkdirSync(store.paths.runDir(taskId, dirName), { recursive: true });
      writeYamlAtomic(
        store.paths.runAcceptReportYaml(taskId, dirName),
        AcceptVerificationReportSchema.parse({
          schema_version: 1,
          run_id: `run-${dirName}`,
          contract_version: 1,
          checked_at: "2026-12-05T10:00:00Z",
          entry_kind: "none",
          entry_mode: "cli",
          verdict,
          gate_ok: verdict === "pass",
          rejection_reasons: verdict === "pass" ? [] : ["scenario_failed"],
          services: [],
          traffic: { observed: false, total_requests: 0, unique_paths: [], error_responses: [] },
          evidence_files: [],
          scenarios: [{ name: "s1", status: verdict }],
        }),
        AcceptVerificationReportSchema,
      );
    };

    writeAccept("001-accept-r1", "pass");
    writeAccept("002-accept-r2", "fail");
    writeAccept("003-accept-r3", "fail");

    const runs = [
      { dirName: "001-accept-r1", meta: { stage: "accept" as const } },
      { dirName: "002-implement-r2", meta: { stage: "implement" as const } },
      { dirName: "002-accept-r2", meta: { stage: "accept" as const } },
      { dirName: "003-implement-r3", meta: { stage: "implement" as const } },
      { dirName: "003-accept-r3", meta: { stage: "accept" as const } },
    ];
    expect(countConsecutiveAcceptFailures(store, taskId, runs)).toBe(2);
    expect(
      countConsecutiveAcceptFailures(store, taskId, [
        ...runs.slice(0, 3),
        { dirName: "0025-advise", meta: { stage: "advise" } },
        ...runs.slice(3),
      ]),
    ).toBe(1);

    expect(
      shouldForceColdImplementSession({
        round: 3,
        hasConsecutiveGateFailure: false,
        consecutiveAcceptFailures: 1,
      }),
    ).toBe(false);
    expect(
      shouldForceColdImplementSession({
        round: 3,
        hasConsecutiveGateFailure: false,
        consecutiveAcceptFailures: 2,
      }),
    ).toBe(true);
    expect(
      shouldForceColdImplementSession({
        round: 4,
        hasConsecutiveGateFailure: false,
        consecutiveAcceptFailures: 0,
      }),
    ).toBe(false);
    expect(
      shouldForceColdImplementSession({
        round: 4,
        hasConsecutiveGateFailure: false,
        consecutiveAcceptFailures: 0,
        contextPercent: 75,
      }),
    ).toBe(true);
    expect(
      shouldForceColdImplementSession({
        round: 8,
        hasConsecutiveGateFailure: false,
        consecutiveAcceptFailures: 0,
      }),
    ).toBe(true);
    expect(
      shouldForceColdImplementSession({
        round: 2,
        hasConsecutiveGateFailure: true,
        consecutiveAcceptFailures: 0,
      }),
    ).toBe(true);
  });

  it("formats visual evidence escalation cleanly when missingPaths is empty and summarizes probe delta", () => {
    const esc = buildAcceptMissingEvidenceEscalation({
      title: "Quant TUI",
      reason: "missing_visual_evidence",
      missingPaths: [],
      evidencePolicy: { kind: "visual", min_images: 1, source: "tui_or_render" },
    });
    expect(esc.question).not.toContain("问题路径：");
    expect(esc.question).toContain("要求至少 1 张有效截图");
    expect(esc.costNote.startsWith("（当前策略要求至少 1 张有效 PNG/JPEG/WebP）")).toBe(true);

    const root = makeTempDir("kiln-sum-");
    tempDirs.push(root);
    const store = new KilnStore({ kilnHome: path.join(root, "kiln-home") });
    const summary = buildGateFailureDeltaSummary({
      store,
      taskId: "t-sum",
      runDirName: "002-implement-r2",
      runMeta: RunMetaSchema.parse({
        schema_version: 1,
        run_id: "run-2",
        task_id: "t-sum",
        stage: "implement",
        round: 2,
        role: "worker",
        contract_version: 1,
        backend_id: "mock",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: { backendId: "mock", sessionId: "s-2" },
        started_at: "2026-12-05T10:00:00Z",
      }),
      gate: GateReportSchema.parse({
        schema_version: 1,
        run_id: "run-2",
        contract_version: 1,
        schema_ok: true,
        scope_ok: true,
        artifacts_ok: true,
        out_of_scope_paths: [],
        frozen_files_changed: [],
        accept_exit_code: 0,
        accept_duration_ms: 100,
        accept_cmd: "pnpm test",
        probes_ok: false,
        probe_results: [
          {
            name: "repro-1234abcd.mjs",
            exit_code: 1,
            duration_ms: 25,
            timed_out: false,
            output: "repro boom",
          },
        ],
        escalated_to_l2: false,
        checked_at: "2026-12-05T10:00:10Z",
      }),
    });
    expect(summary).toContain("probes_ok=false");
    expect(summary).toContain("冻结验收探针未通过");
    expect(summary).toContain("repro boom");
  });
});

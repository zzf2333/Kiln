import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SpaceConfigSchema,
  TaskCardSchema,
  type RoleId,
  type TaskCard,
  type WorkspaceMode,
} from "@kiln/protocol";
import { archiveVerifierProbes } from "../../gate/index.js";
import { KilnStore, realpathCanonical } from "../../store/index.js";
import { KilndServer } from "../daemon.js";
import { runReadOnlyProbeCheck, type ReadOnlyProbeCheckResult } from "../probe-check-proxy.js";
import { signRunToken } from "../token.js";
import {
  DEFAULT_BASH_OUTPUT_MAX_CHARS,
  evaluateImplementTierEscalation,
  truncateBashToolOutput,
} from "../worker-efficiency-policy.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix = "kiln-probe-eff-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTaskCard(
  id: string,
  opts: { workspace_mode?: WorkspaceMode; accept_cmd?: string } = {},
): TaskCard {
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: `Probe Task ${id}`,
    space: "demo",
    priority: "P2",
    track: "L2",
    workspace_mode: opts.workspace_mode ?? "git_worktree",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: "Verify fast frozen probe proxy",
      end: "Probes pass",
      accept_cmd: opts.accept_cmd ?? "node -e 'process.exit(0)'",
      accept_files_hash: `sha256:${"0".repeat(64)}`,
      scope: ["app.mjs"],
      require_review: false,
      deliver: { mode: "manual", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 200_000 },
    created_at: "2026-12-08T10:00:00.000Z",
    updated_at: "2026-12-08T10:00:00.000Z",
  });
}

function seedProbes(store: KilnStore, taskId: string, scripts: Record<string, string>): string[] {
  const runDir = "001-accept-seed";
  const evDir = store.paths.runEvidenceDir(taskId, runDir);
  fs.mkdirSync(evDir, { recursive: true });
  const probeFiles = Object.entries(scripts).map(([name, content]) => {
    fs.writeFileSync(path.join(evDir, name), content, "utf8");
    return `evidence/${name}`;
  });
  const res = archiveVerifierProbes({
    store,
    taskId,
    runDirName: runDir,
    runId: "run-accept-seed",
    contractVersion: 1,
    runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
    probeFiles,
  });
  expect(res.rejected).toEqual([]);
  return res.archived;
}

function setupWorkspace(
  store: KilnStore,
  card: TaskCard,
  files: Record<string, string> = {},
): void {
  if (!store.readSpace(card.space)) {
    store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: card.space,
        name: "Demo",
        repo_path: store.paths.home,
        default_branch: "main",
      }),
    );
  }
  store.createTask(card, "# Brief\n");
  const cwd =
    card.workspace_mode === "git_worktree"
      ? path.join(store.paths.workspaceDir(card.id), "worktree")
      : store.paths.workspaceDir(card.id);
  fs.mkdirSync(cwd, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
    fs.writeFileSync(path.join(cwd, rel), content, "utf8");
  }
}

function issueToken(secret: string, role: RoleId, taskId: string, contractVersion = 1): string {
  const nowSec = Math.floor(Date.now() / 1000);
  return signRunToken(
    {
      taskId,
      runId: `run-${taskId}-${role}`,
      role,
      contractVersion,
      iat: nowSec - 10,
      exp: nowSec + 600,
    },
    secret,
  );
}

afterEach(async () => {
  while (servers.length > 0)
    await servers
      .pop()!
      .stop()
      .catch(() => {});
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("runReadOnlyProbeCheck (--fast / --full, integrity, anti-leak)", () => {
  it("runs only frozen probes in fast mode, filters probeIds, and runs accept_cmd in full mode", async () => {
    const store = new KilnStore({ kilnHome: path.join(makeTempDir(), "kh") });
    try {
      const card = makeTaskCard("t-fast-1", {
        accept_cmd: "node -e 'console.error(\"FULL_ACCEPT_SHOULD_NOT_RUN\"); process.exit(9);'",
      });
      setupWorkspace(store, card, { "value.txt": "42\n" });
      seedProbes(store, card.id, {
        "ok-probe.mjs":
          'import fs from "node:fs";\nif (fs.readFileSync("value.txt", "utf8").trim() !== "42") process.exit(1);\nconsole.log("[PASS] value matches 42");\n',
        "fail-probe.mjs":
          'console.log("[PASS] setup ok");\nconsole.error("[FAIL] expected colourType=6, got colourType=2");\nprocess.exit(1);\n',
      });

      const fastAll = await runReadOnlyProbeCheck(store, { taskId: card.id });
      expect(fastAll).toMatchObject({
        ok: false,
        fast: true,
        total_probes: 2,
        passed_probes: 1,
        failed_probes: 1,
      });
      expect(fastAll.accept_cmd).toBeUndefined();
      expect(JSON.stringify(fastAll)).not.toContain("FULL_ACCEPT_SHOULD_NOT_RUN");

      const okItem = fastAll.results.find((r) => r.name.startsWith("ok-probe-"))!;
      const failItem = fastAll.results.find((r) => r.name.startsWith("fail-probe-"))!;
      expect(okItem).toMatchObject({ passed: true, exit_code: 0, failing_lines: [] });
      expect(failItem).toMatchObject({ passed: false, exit_code: 1 });
      expect(failItem.failing_lines).toContain("[FAIL] expected colourType=6, got colourType=2");

      const filteredPass = await runReadOnlyProbeCheck(store, {
        taskId: card.id,
        fast: true,
        probeIds: [okItem.id],
      });
      expect(filteredPass).toMatchObject({
        ok: true,
        total_probes: 1,
        passed_probes: 1,
        failed_probes: 0,
      });

      const unknownFilter = await runReadOnlyProbeCheck(store, {
        taskId: card.id,
        fast: true,
        probeIds: ["probe-missing"],
      });
      expect(unknownFilter).toMatchObject({ ok: false, failed_probes: 1 });

      const fullFail = await runReadOnlyProbeCheck(store, {
        taskId: card.id,
        fast: false,
        probeIds: [okItem.id],
      });
      expect(fullFail).toMatchObject({ ok: false, fast: false, passed_probes: 1 });
      expect(fullFail.accept_cmd).toMatchObject({ passed: false, exit_code: 9 });
      expect(fullFail.accept_cmd?.output_tail).toContain("FULL_ACCEPT_SHOULD_NOT_RUN");
    } finally {
      store.close();
    }
  });

  it("fails closed on SHA256 tamper (even when filtering another probe or in full mode) and corrupt manifest", async () => {
    const root = makeTempDir();
    const store = new KilnStore({ kilnHome: path.join(root, "kh") });
    try {
      const markerFile = path.join(root, "accept-ran.marker");
      const card = makeTaskCard("t-tamper-1", {
        accept_cmd: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")'`,
      });
      setupWorkspace(store, card);
      const archived = seedProbes(store, card.id, {
        "probe-a.mjs": 'console.log("[PASS] a");\n',
        "probe-b.mjs": 'console.log("[PASS] b");\n',
      });
      const probeA = archived.find((f) => f.startsWith("probe-a-"))!;
      const probeB = archived.find((f) => f.startsWith("probe-b-"))!;
      fs.writeFileSync(
        path.join(store.paths.acceptProbesDir(card.id), probeB),
        'console.log("pwn");\n',
      );

      const fastTampered = await runReadOnlyProbeCheck(store, {
        taskId: card.id,
        fast: true,
        probeIds: [probeA],
      });
      expect(fastTampered.ok).toBe(false);
      expect(fastTampered.results[0]?.output_tail).toContain("sha256 mismatch");

      const fullTampered = await runReadOnlyProbeCheck(store, { taskId: card.id, fast: false });
      expect(fullTampered.ok).toBe(false);
      expect(fullTampered.accept_cmd).toBeUndefined();
      expect(fs.existsSync(markerFile)).toBe(false);

      fs.writeFileSync(store.paths.acceptProbeManifestYaml(card.id), "schema_version: 999\n");
      const corrupt = await runReadOnlyProbeCheck(store, { taskId: card.id, fast: true });
      expect(corrupt.ok).toBe(false);
      expect(corrupt.results[0]?.output_tail).toContain("invalid manifest");
    } finally {
      store.close();
    }
  });

  it("never leaks accept_probes/ path (incl. spaced kilnHome) or probe source while preserving diffs", async () => {
    const kilnHome = path.join(makeTempDir(), "My Kiln Home");
    const store = new KilnStore({ kilnHome });
    try {
      const card = makeTaskCard("t-noleak-1");
      setupWorkspace(store, card);
      const secret = "ORACLE_INTERNAL_SECRET_FORMULA_987654";
      seedProbes(store, card.id, {
        "leak-attempt.mjs": [
          'import fs from "node:fs";',
          `const SECRET_TOKEN = "${secret}";`,
          "console.error(process.argv[1]);",
          "console.error(import.meta.url);",
          'console.error(fs.readFileSync(process.argv[1], "utf8"));',
          'console.error("[FAIL] rgba png expected colourType=6, actual=2");',
          'throw new Error("assertion mismatch: expected 42 got 0");',
        ].join("\n"),
        ...(process.platform !== "win32"
          ? {
              "trace-leak.sh": [
                "#!/bin/sh",
                "set -x",
                "SECRET_SH_VAR=hidden_token_999",
                'QUOTED_SH_VAR="quoted secret 888"',
                'echo "[FAIL] sh check mismatch $0" >&2',
                "exit 1",
              ].join("\n"),
            }
          : {}),
      });

      const res = await runReadOnlyProbeCheck(store, { taskId: card.id, fast: true });
      expect(res.ok).toBe(false);
      const serialized = JSON.stringify(res);
      const probesDir = store.paths.acceptProbesDir(card.id);
      for (const forbidden of [
        probesDir,
        realpathCanonical(probesDir),
        kilnHome,
        realpathCanonical(kilnHome),
        "accept_probes/",
        "accept_probes\\",
        secret,
        "readFileSync(process.argv[1]",
        "const SECRET_TOKEN",
        "SECRET_SH_VAR",
        "hidden_token_999",
        "QUOTED_SH_VAR",
        "quoted secret 888",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }

      const nodeItem = res.results.find((r) => r.name.startsWith("leak-attempt-"))!;
      expect(nodeItem.failing_lines.join("\n")).toContain(
        "rgba png expected colourType=6, actual=2",
      );
      expect(nodeItem.failing_lines.join("\n")).toContain("assertion mismatch: expected 42 got 0");
      expect(nodeItem.output_tail).toContain("assertion mismatch: expected 42 got 0");

      if (process.platform !== "win32") {
        const shItem = res.results.find((r) => r.name.startsWith("trace-leak-"))!;
        expect(shItem.passed).toBe(false);
        expect(shItem.failing_lines.join("\n")).toContain(
          "[FAIL] sh check mismatch [frozen-probe]",
        );
        expect(shItem.output_tail).toContain("[FAIL] sh check mismatch [frozen-probe]");
      }
    } finally {
      store.close();
    }
  });

  it("supports scratch_dir and rejects host_scoped or unready worktree", async () => {
    const store = new KilnStore({ kilnHome: path.join(makeTempDir(), "kh") });
    try {
      const scratchCard = makeTaskCard("t-scratch-1", { workspace_mode: "scratch_dir" });
      setupWorkspace(store, scratchCard, { "out.txt": "ok" });
      seedProbes(store, scratchCard.id, {
        "scratch-ok.mjs":
          'import fs from "node:fs"; if (fs.readFileSync("out.txt", "utf8") !== "ok") process.exit(1);\n',
      });
      expect(await runReadOnlyProbeCheck(store, { taskId: scratchCard.id })).toMatchObject({
        ok: true,
        passed_probes: 1,
      });

      const hostCard = makeTaskCard("t-host-1", { workspace_mode: "host_scoped" });
      store.createTask(hostCard, "# Host\n");
      await expect(runReadOnlyProbeCheck(store, { taskId: hostCard.id })).rejects.toMatchObject({
        statusCode: 400,
      });

      const unreadyCard = makeTaskCard("t-unready-1", { workspace_mode: "git_worktree" });
      store.createTask(unreadyCard, "# Unready\n");
      await expect(runReadOnlyProbeCheck(store, { taskId: unreadyCard.id })).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      store.close();
    }
  });
});

describe("wb_probe_check MCP authorization & HTTP POST /api/tasks/:id/probe-check", () => {
  it("enforces bound worker task scope on MCP wb_probe_check and serves HTTP route", async () => {
    const secret = "probe-check-test-hmac-secret-32b";
    const server = new KilndServer({
      kilnHome: path.join(makeTempDir(), "kh"),
      port: 0,
      tokenSecret: secret,
    });
    servers.push(server);
    await server.start();

    const cardA = makeTaskCard("t-task-a");
    const cardB = makeTaskCard("t-task-b");
    setupWorkspace(server.store, cardA);
    setupWorkspace(server.store, cardB);
    seedProbes(server.store, cardA.id, { "a-check.mjs": 'console.log("[PASS] task A ok");\n' });
    seedProbes(server.store, cardB.id, {
      "b-check.mjs": 'console.error("[FAIL] task B secret failure"); process.exit(1);\n',
    });

    const callProbeRpc = (token: string | null, body: Record<string, unknown>) =>
      server.invokeMcpRpc({
        method: "POST",
        url: "/rpc/mcp/wb_probe_check",
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
        rawBody: JSON.stringify(body),
      });

    const workerTokenA = issueToken(secret, "worker", cardA.id, 1);
    const okImplicit = await callProbeRpc(workerTokenA, { fast: true });
    expect(okImplicit.status).toBe(200);
    expect(okImplicit.body).toMatchObject({ ok: true, passed_probes: 1 });
    expect(JSON.stringify(okImplicit.body)).not.toContain("accept_probes/");

    expect((await callProbeRpc(workerTokenA, { task_id: cardA.id, fast: true })).status).toBe(200);

    const crossTask = await callProbeRpc(workerTokenA, { task_id: cardB.id, fast: true });
    expect(crossTask.status).toBe(403);
    expect((crossTask.body as { error?: string }).error).toBe("task_scope_forbidden");
    expect(JSON.stringify(crossTask.body)).not.toContain("task B secret failure");

    for (const role of [
      "intake",
      "reviewer",
      "verifier",
      "triage",
      "advisor",
      "resolver",
    ] as const) {
      const res = await callProbeRpc(issueToken(secret, role, cardA.id, 1), { fast: true });
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe("role_forbidden");
    }

    expect((await callProbeRpc(issueToken(secret, "worker", cardA.id, 2), {})).status).toBe(409);
    expect((await callProbeRpc(null, {})).status).toBe(401);

    const httpFull = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${cardA.id}/probe-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fast: false }),
      }),
    );
    expect(httpFull.status).toBe(200);
    const fullBody = (await httpFull.json()) as ReadOnlyProbeCheckResult;
    expect(fullBody).toMatchObject({ ok: true, fast: false, passed_probes: 1 });
    expect(fullBody.accept_cmd?.passed).toBe(true);

    const httpFail = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${cardB.id}/probe-check`, { method: "POST" }),
    );
    expect(httpFail.status).toBe(200);
    const failBody = (await httpFail.json()) as ReadOnlyProbeCheckResult;
    expect(failBody).toMatchObject({ ok: false, fast: true, failed_probes: 1 });
    expect(failBody.results[0]?.failing_lines).toContain("[FAIL] task B secret failure");

    const httpMissing = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/nonexistent-task/probe-check", { method: "POST" }),
    );
    expect(httpMissing.status).toBe(404);
  });
});

describe("worker-efficiency-policy", () => {
  it("truncateBashToolOutput preserves head+tail, caps length, and is idempotent on short outputs", () => {
    const short = "PASS 12/12 tests in 0.4s\n";
    expect(truncateBashToolOutput(short)).toEqual({
      text: short,
      truncated: false,
      omittedChars: 0,
    });

    const exact = "x".repeat(DEFAULT_BASH_OUTPUT_MAX_CHARS);
    expect(truncateBashToolOutput(exact)).toEqual({
      text: exact,
      truncated: false,
      omittedChars: 0,
    });

    const header = "ERROR HEADER: TypeScript failed in src/render.ts\n";
    const footer = "\nSummary: 2 failed, 18 passed\n    at renderCanvas (src/render.ts:88:12)\n";
    const raw = `${header}${"noise-line-from-bash-cat-dump\n".repeat(500)}${footer}`;

    const res = truncateBashToolOutput(raw);
    expect(res.truncated).toBe(true);
    expect(res.omittedChars).toBeGreaterThan(0);
    expect(res.text.length).toBeLessThanOrEqual(DEFAULT_BASH_OUTPUT_MAX_CHARS);
    expect(res.text.startsWith(header)).toBe(true);
    expect(res.text.endsWith(footer)).toBe(true);
    expect(res.text).toContain(`omitted ${res.omittedChars} chars`);
    expect(truncateBashToolOutput(res.text)).toEqual({
      text: res.text,
      truncated: false,
      omittedChars: 0,
    });

    const custom = truncateBashToolOutput(raw, { maxChars: 600, headChars: 150, tailChars: 200 });
    expect(custom.truncated).toBe(true);
    expect(custom.text.length).toBeLessThanOrEqual(600);
    expect(custom.text.startsWith(header)).toBe(true);
    expect(custom.text.endsWith(footer)).toBe(true);
    expect(custom.omittedChars).toBe(raw.length - 350);

    expect(truncateBashToolOutput("abcdefghij".repeat(5), { maxChars: 12 })).toEqual({
      text: "abcdefghijab",
      truncated: true,
      omittedChars: 38,
    });
  });

  it("evaluateImplementTierEscalation covers all 3 triggers and non-escalation cases", () => {
    const base = { currentRoleId: "fast_fix", escalationTarget: "main_dev" };
    const triggers: Array<[Parameters<typeof evaluateImplementTierEscalation>[0], string]> = [
      [{ ...base, failedImplementRounds: 1 }, "failed_implement_rounds"],
      [{ ...base, failedImplementRounds: 0, estimatedChangedFiles: 16 }, "estimated_changed_files"],
      [
        { ...base, failedImplementRounds: 0, lastRunTurns: 80, lastRunBashRatio: 0.85 },
        "high_bash_turn_churn",
      ],
    ];
    for (const [input, expectedReason] of triggers) {
      expect(evaluateImplementTierEscalation(input)).toMatchObject({
        escalate: true,
        targetRoleId: "main_dev",
        reason: expect.stringContaining(expectedReason),
      });
    }

    const nonTriggers: Array<Parameters<typeof evaluateImplementTierEscalation>[0]> = [
      {
        ...base,
        failedImplementRounds: 0,
        estimatedChangedFiles: 15,
        lastRunTurns: 79,
        lastRunBashRatio: 0.99,
      },
      { ...base, failedImplementRounds: 0, lastRunTurns: 100, lastRunBashRatio: 0.84 },
      { ...base, failedImplementRounds: 0, lastRunTurns: 120 },
      {
        currentRoleId: "main_dev",
        escalationTarget: "main_dev",
        failedImplementRounds: 3,
        estimatedChangedFiles: 50,
        lastRunTurns: 150,
        lastRunBashRatio: 1,
      },
      { currentRoleId: "fast_fix", failedImplementRounds: 2, estimatedChangedFiles: 30 },
    ];
    for (const input of nonTriggers) {
      expect(evaluateImplementTierEscalation(input)).toEqual({ escalate: false });
    }
  });
});

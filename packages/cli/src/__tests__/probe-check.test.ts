import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KilndServer, archiveVerifierProbes } from "@kiln/kernel";
import { SpaceConfigSchema, TaskCardSchema, type TaskCard } from "@kiln/protocol";
import { runCli } from "../commands.js";

const tempDirs: string[] = [];
const servers: KilndServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createInProcessFetch(server: KilndServer): typeof fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const localReq = new Request(`http://127.0.0.1${parsed.pathname}${parsed.search}`, init);
    return await server.app.request(localReq);
  };
}

function makeCard(id: string, acceptCmd: string): TaskCard {
  return TaskCardSchema.parse({
    schema_version: 1,
    id,
    title: `CLI Probe Check ${id}`,
    space: "proj",
    priority: "P2",
    track: "L2",
    workspace_mode: "git_worktree",
    parent: null,
    depends_on: [],
    contract_version: 1,
    contract: {
      goal: "CLI probe-check verification",
      end: "Probes pass",
      accept_cmd: acceptCmd,
      accept_files_hash: `sha256:${"0".repeat(64)}`,
      scope: ["app.mjs"],
      require_review: false,
      deliver: { mode: "manual", cmd: null },
      human_accept: false,
      external_actions: "ask",
    },
    limits: {
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_tokens: 200_000,
    },
    created_at: "2026-12-08T10:00:00.000Z",
    updated_at: "2026-12-08T10:00:00.000Z",
  });
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});

describe("CLI `kiln probe-check` command", () => {
  it("returns exit 0 on passing --fast probes, exit 1 on failing probes, and supports --full and --json", async () => {
    const root = makeTempDir("kiln-cli-probe-");
    const kilnHome = path.join(root, "kh");
    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "cli-probe-check-secret-0123456789",
    });
    servers.push(server);
    await server.start();

    server.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "proj",
        name: "Proj",
        repo_path: root,
        default_branch: "main",
      }),
    );

    // Task 1: accept_cmd fails, frozen probe passes -> --fast exits 0, --full exits 1
    const passCard = makeCard(
      "t-cli-pass",
      "node -e 'console.error(\"accept failed\"); process.exit(2);'",
    );
    server.store.createTask(passCard, "# Pass\n");
    fs.mkdirSync(path.join(server.store.paths.workspaceDir(passCard.id), "worktree"), {
      recursive: true,
    });
    const evPass = server.store.paths.runEvidenceDir(passCard.id, "001-accept-r1");
    fs.mkdirSync(evPass, { recursive: true });
    fs.writeFileSync(path.join(evPass, "smoke.mjs"), 'console.log("[PASS] smoke ok");\n', "utf8");
    archiveVerifierProbes({
      store: server.store,
      taskId: passCard.id,
      runDirName: "001-accept-r1",
      runId: "run-acc-1",
      contractVersion: 1,
      runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
      probeFiles: ["evidence/smoke.mjs"],
    });

    // Task 2: frozen probe fails -> --fast exits 1 with [FAIL] summary and zero path leakage
    const failCard = makeCard("t-cli-fail", "node -e 'process.exit(0)'");
    server.store.createTask(failCard, "# Fail\n");
    fs.mkdirSync(path.join(server.store.paths.workspaceDir(failCard.id), "worktree"), {
      recursive: true,
    });
    const evFail = server.store.paths.runEvidenceDir(failCard.id, "001-accept-r1");
    fs.mkdirSync(evFail, { recursive: true });
    fs.writeFileSync(
      path.join(evFail, "broken.mjs"),
      [
        'const PRIVATE_CLI_ORACLE = "HIDDEN_SOURCE_LINE";',
        "console.error(process.argv[1]);",
        'console.error("[FAIL] expected exit 0, got mismatch");',
        "process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    archiveVerifierProbes({
      store: server.store,
      taskId: failCard.id,
      runDirName: "001-accept-r1",
      runId: "run-acc-2",
      contractVersion: 1,
      runStartedAtIso: new Date(Date.now() - 1_000).toISOString(),
      probeFiles: ["evidence/broken.mjs"],
    });

    const fetchImpl = createInProcessFetch(server);

    const fastPass = await runCli(["probe-check", "t-cli-pass", "--fast"], {
      kilnHome,
      fetchImpl,
    });
    expect(fastPass.exitCode).toBe(0);
    expect(fastPass.stdout).toContain("[PASS]");
    expect(fastPass.stdout).toContain("Summary: [PASS] 1/1 probes passed (mode=fast)");

    const fullFail = await runCli(["probe-check", "t-cli-pass", "--full", "--json"], {
      kilnHome,
      fetchImpl,
    });
    expect(fullFail.exitCode).toBe(1);
    const fullPayload = JSON.parse(fullFail.stdout) as {
      ok: boolean;
      fast: boolean;
      accept_cmd?: { passed: boolean; exit_code: number };
    };
    expect(fullPayload.ok).toBe(false);
    expect(fullPayload.fast).toBe(false);
    expect(fullPayload.accept_cmd?.passed).toBe(false);
    expect(fullPayload.accept_cmd?.exit_code).toBe(2);

    const fastFail = await runCli(["probe-check", "--fast", "t-cli-fail"], {
      kilnHome,
      fetchImpl,
    });
    expect(fastFail.exitCode).toBe(1);
    expect(fastFail.stdout).toContain("[FAIL]");
    expect(fastFail.stdout).toContain("expected exit 0, got mismatch");
    expect(fastFail.stdout).toContain("Summary: [FAIL] 0/1 probes passed (mode=fast)");
    expect(fastFail.stdout).not.toContain("accept_probes/");
    expect(fastFail.stdout).not.toContain("HIDDEN_SOURCE_LINE");

    const usageMissing = await runCli(["probe-check"], { kilnHome, fetchImpl });
    expect(usageMissing.exitCode).toBe(2);

    const usageConflict = await runCli(["probe-check", "t-cli-pass", "--fast", "--full"], {
      kilnHome,
      fetchImpl,
    });
    expect(usageConflict.exitCode).toBe(2);

    const notFound = await runCli(["probe-check", "t-missing", "--fast"], {
      kilnHome,
      fetchImpl,
    });
    expect(notFound.exitCode).toBe(1);
    expect(notFound.stderr).toContain("t-missing");
  });
});

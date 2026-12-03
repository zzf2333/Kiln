import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KilndServer } from "@kiln/kernel";
import { SpaceConfigSchema } from "@kiln/protocol";
import { runCli } from "../commands.js";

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
  execFileSync("git", ["config", "user.email", "cli@kiln.local"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Kiln CLI Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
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

describe("v0.0.10 CLI orchestration: kiln run / dispatch / watch", () => {
  it("supports `kiln run` and `kiln dispatch --json` against live local server", async () => {
    const root = makeTempDir("kiln-v010-cli-");
    const kilnHome = path.join(root, "kh");
    const repoPath = initGitRepo(root);
    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "v010-cli-secret-0123456789abcdef",
    });
    servers.push(server);
    await server.start();

    server.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "proj",
        name: "Proj",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "echo ok",
      }),
    );

    const fetchImpl = createInProcessFetch(server);

    const runRes = await runCli(
      [
        "run",
        "优化错误提示文案",
        "--space",
        "proj",
        "--autonomy",
        "copilot",
        "--id",
        "t-cli-run-1",
        "--json",
      ],
      { kilnHome, fetchImpl },
    );
    expect(runRes.exitCode).toBe(0);
    const runData = JSON.parse(runRes.stdout) as { card: { id: string; autonomy: string } };
    expect(runData.card.id).toBe("t-cli-run-1");
    expect(runData.card.autonomy).toBe("copilot");

    const dispatchStdin = JSON.stringify({
      space: "proj",
      tasks: [
        { key: "backend", id: "t-cli-dag-1", prompt: "接口字段补全" },
        { key: "frontend", id: "t-cli-dag-2", prompt: "前端展示接入", depends_on: ["backend"] },
      ],
    });
    const dispatchRes = await runCli(["dispatch", "--json"], {
      kilnHome,
      fetchImpl,
      stdin: dispatchStdin,
    });
    expect(dispatchRes.exitCode).toBe(0);
    const dispatchData = JSON.parse(dispatchRes.stdout) as {
      tasks: Array<{ card: { id: string; depends_on: string[] } }>;
    };
    expect(dispatchData.tasks).toHaveLength(2);
    expect(dispatchData.tasks.find((t) => t.card.id === "t-cli-dag-2")?.card.depends_on).toEqual([
      "t-cli-dag-1",
    ]);
  });

  it("`kiln watch` returns exit 0 on done and exit 2 on waiting decision", async () => {
    const root = makeTempDir("kiln-v010-watch-");
    const kilnHome = path.join(root, "kh");
    const repoPath = initGitRepo(root);
    const server = new KilndServer({
      kilnHome,
      port: 0,
      tokenSecret: "v010-watch-secret-0123456789abcd",
    });
    servers.push(server);
    await server.start();

    server.store.writeSpace(
      SpaceConfigSchema.parse({
        schema_version: 1,
        id: "proj",
        name: "Proj",
        repo_path: repoPath,
        default_branch: "main",
        default_accept_cmd: "echo ok",
      }),
    );
    const fetchImpl = createInProcessFetch(server);

    // 1. Waiting state exits with code 2 and prints decision payload
    const run1 = await runCli(
      ["run", "待决策任务", "--space", "proj", "--id", "t-watch-wait", "--json"],
      { kilnHome, fetchImpl },
    );
    expect(run1.exitCode).toBe(0);
    server.store.appendStateEvent("t-watch-wait", {
      type: "waiting",
      at: new Date().toISOString(),
      reason: "copilot_plan_review",
    });

    const watchWait = await runCli(["watch", "t-watch-wait", "--poll-ms", "20", "--json"], {
      kilnHome,
      fetchImpl,
    });
    expect(watchWait.exitCode).toBe(2);
    const waitPayload = JSON.parse(watchWait.stdout) as { outcome: string; task: { id: string } };
    expect(waitPayload.outcome).toBe("waiting");
    expect(waitPayload.task.id).toBe("t-watch-wait");

    // 2. Done state exits with code 0
    server.store.appendStateEvent("t-watch-wait", {
      type: "done",
      at: new Date().toISOString(),
      deliver_ref: "abc999",
    });
    const watchDone = await runCli(["watch", "t-watch-wait", "--poll-ms", "20", "--json"], {
      kilnHome,
      fetchImpl,
    });
    expect(watchDone.exitCode).toBe(0);
    const donePayload = JSON.parse(watchDone.stdout) as {
      outcome: string;
      tasks: Array<{ id: string; delivered_ref?: string }>;
    };
    expect(donePayload.outcome).toBe("done");
    expect(donePayload.tasks[0]?.delivered_ref).toBe("abc999");
  });
});

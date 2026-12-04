import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SseEventSchema, buildWorkflowPreset, type SseEvent, type TaskCard } from "@kiln/protocol";
import { FakeBackend, type ExecutionBackend } from "../../backend/index.js";
import { stageHostScopedChanges } from "../../gate/index.js";
import { writeFileAtomic } from "../../store/index.js";
import {
  KilndServer,
  LiveRateTracker,
  approximateCharsTokens,
  approximateDeltaTokens,
  extractChatOptionsFromReply,
  type RateTickPayload,
} from "../index.js";
import { makeRosterFromLegacyRoles } from "../../__tests__/helpers/test-roster.js";

describe("M2 server modules: LiveRateTracker, static-files, chat & extended endpoints", () => {
  const tempDirs: string[] = [];
  const servers: KilndServer[] = [];

  function makeTempDir(prefix = "kiln-srv-m2-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("LiveRateTracker computes sliding-window tok/s, emits zeroed tick on clearTask, and leaves zero idle timers", async () => {
    let fakeNow = 10_000;
    const ticks: RateTickPayload[] = [];

    const tracker = new LiveRateTracker({
      windowMs: 4_000,
      tickIntervalMs: 25,
      now: () => fakeNow,
      getCostUsd: () => 1.25,
      onTick: (payload) => {
        ticks.push(payload);
      },
    });

    expect(approximateDeltaTokens("")).toBe(0);
    expect(approximateDeltaTokens("a")).toBe(1);
    expect(approximateDeltaTokens("12345678")).toBe(2);
    expect(tracker.activeTimerCount).toBe(0);

    // 40 chars -> 10 tokens; 20 chars -> 5 tokens => 15 / 4s = 3.8 tok/s
    tracker.recordDelta({ taskId: "t-1", text: "x".repeat(40), timestampMs: fakeNow });
    tracker.recordDelta({ taskId: "t-1", text: "y".repeat(20), timestampMs: fakeNow + 500 });
    tracker.recordDelta({ taskId: "t-2", text: "z".repeat(16), timestampMs: fakeNow + 500 });

    expect(tracker.activeTimerCount).toBe(1);

    const snap1 = tracker.snapshot(fakeNow + 1_000);
    expect(snap1.rates["t-1"]).toBe(3.8);
    expect(snap1.rates["t-2"]).toBe(1);
    expect(snap1.tokPerSec).toBe(4.8);

    // Wait for throttled tick broadcast & schema validation
    await new Promise((r) => setTimeout(r, 50));
    expect(ticks.length).toBeGreaterThanOrEqual(1);
    const parsedTick = SseEventSchema.parse({ seq: 1, type: "rate.tick", ...ticks.at(-1)! });
    expect(parsedTick.type).toBe("rate.tick");

    // Advance past 4_000ms window -> samples expire & timer stops
    fakeNow = 20_000;
    const snapExpired = tracker.snapshot(fakeNow);
    expect(snapExpired).toEqual({ tokPerSec: 0, rates: {} });

    await new Promise((r) => setTimeout(r, 60));
    expect(tracker.activeTimerCount).toBe(0);

    // Clear active task immediately emits zeroed tick and leaves no idle timer
    fakeNow = 30_000;
    tracker.recordDelta({ taskId: "t-3", text: "abcd".repeat(4), timestampMs: fakeNow });
    expect(tracker.clearTask("t-3")).toBe(true);
    expect(ticks.at(-1)).toEqual({ rates: {}, totals: { costUsd: 1.25, tokPerSec: 0 } });
    expect(tracker.activeTimerCount).toBe(0);

    tracker.stop();
    expect(tracker.activeTimerCount).toBe(0);
  });

  it("static-files serves SPA assets, sets cache headers, isolates /api/* 404, and blocks traversal/NUL/symlink escapes", async () => {
    const kilnHome = makeTempDir("kiln-static-home-");
    const publicDir = makeTempDir("kiln-static-pub-");
    const outsideDir = makeTempDir("kiln-static-outside-");
    const outsideSecret = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_DATA\n");

    fs.mkdirSync(path.join(publicDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(publicDir, "index.html"), "<html><body>Kiln UI</body></html>");
    fs.writeFileSync(path.join(publicDir, "assets", "app-abcdef12.js"), "console.log('kiln');");
    fs.writeFileSync(path.join(publicDir, "assets", "style-abcdef12.css"), "body{}");
    fs.symlinkSync(outsideSecret, path.join(publicDir, "escaped.txt"));

    const server = new KilndServer({
      kilnHome,
      publicDir,
      port: 0,
      tokenSecret: "static-test-secret-0123456789abc",
    });
    servers.push(server);

    // 1. Root & index.html -> no-cache + text/html
    const rootRes = await server.app.request(new Request("http://127.0.0.1/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    expect(rootRes.headers.get("cache-control")).toBe("no-cache");
    expect(await rootRes.text()).toContain("Kiln UI");

    // 2. Hashed assets -> immutable + proper MIME
    const jsRes = await server.app.request(new Request("http://127.0.0.1/assets/app-abcdef12.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("text/javascript");
    expect(jsRes.headers.get("cache-control")).toContain("immutable");

    const cssRes = await server.app.request(
      new Request("http://127.0.0.1/assets/style-abcdef12.css"),
    );
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");

    // 3. SPA route fallback works, missing static asset extension returns 404
    const spaRes = await server.app.request(new Request("http://127.0.0.1/settings/roles"));
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Kiln UI");

    const missingAssetRes = await server.app.request(
      new Request("http://127.0.0.1/assets/missing.js"),
    );
    expect(missingAssetRes.status).toBe(404);

    // 4. /api/* NEVER falls back to index.html
    const missingApiRes = await server.app.request(
      new Request("http://127.0.0.1/api/does-not-exist"),
    );
    expect(missingApiRes.status).toBe(404);
    expect(missingApiRes.headers.get("content-type")).toContain("application/json");
    const apiErr = (await missingApiRes.json()) as { error: string };
    expect(apiErr.error).toBe("not_found");

    // 5. Traversal, encoded traversal, backslash, NUL byte, symlink escape -> 403/404 and zero secret leak
    const strictlyForbiddenPaths = ["/%2e%2e%5csecret.txt", "/index.html%00.png", "/escaped.txt"];
    for (const attackPath of strictlyForbiddenPaths) {
      const res = await server.app.request(new Request(`http://127.0.0.1${attackPath}`));
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(body).not.toContain("TOP_SECRET_DATA");
    }

    for (const normalizedByFetch of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
    ]) {
      const res = await server.app.request(new Request(`http://127.0.0.1${normalizedByFetch}`));
      expect([403, 404]).toContain(res.status);
      expect(await res.text()).not.toContain("TOP_SECRET_DATA");
    }

    // Verify raw handler directly returns 403 for un-collapsed "/../" and "/%2e%2e/" paths
    const { createStaticFilesHandler } = await import("../static-files.js");
    const rawHandler = createStaticFilesHandler({ publicDir });
    for (const rawPath of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
    ]) {
      const rawRes = rawHandler({
        req: {
          path: "/",
          method: "GET",
          raw: { url: rawPath },
        },
        json(payload: unknown, status = 200) {
          return new Response(JSON.stringify(payload), { status });
        },
      } as any);
      expect(rawRes.status).toBe(403);
    }

    // 6. Missing publicDir degrades cleanly to 404 without crashing
    const missingPubServer = new KilndServer({
      kilnHome: makeTempDir("kiln-missing-pub-home-"),
      publicDir: path.join(outsideDir, "nonexistent-public"),
      port: 0,
      tokenSecret: "missing-pub-secret-0123456789abc",
    });
    servers.push(missingPubServer);
    const noPubRes = await missingPubServer.app.request(new Request("http://127.0.0.1/"));
    expect(noPubRes.status).toBe(404);
  });

  it("degrades /api/agents and /api/bootstrap safely when backend fails/times out and enforces role eligibility in chat", async () => {
    const kilnHome = makeTempDir("kiln-chat-home-");
    const server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      backendQueryTimeoutMs: 50,
      tokenSecret: "chat-test-secret-0123456789abcde",
    });
    servers.push(server);

    // Offline/slow backend that fails listAgents() -> /api/agents & /api/bootstrap still return 200
    const brokenBackend: ExecutionBackend = {
      backendId: "paseo-offline",
      async listAgents() {
        await new Promise((r) => setTimeout(r, 200));
        return [];
      },
      async listModels() {
        return [];
      },
      async capabilities() {
        throw new Error("offline");
      },
      async start() {
        throw new Error("offline");
      },
      async send() {},
      async *events() {},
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
    const fakeBackend = new FakeBackend({ liveViewBaseUrl: "paseo://h/local/agent" });
    server.backendRegistry.register(brokenBackend);
    server.backendRegistry.register(fakeBackend);

    // Seed space + ledger
    server.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    server.store.writeLedger({
      schema_version: 1,
      space: "kiln",
      entries: [
        {
          id: "led-1",
          space: "kiln",
          rule: "Always enforce strict Zod schema validation",
          source_task_id: "t-001",
          created_at: "2026-11-19T10:00:00.000Z",
        },
      ],
    });

    const agentsRes = await server.app.request(new Request("http://127.0.0.1/api/agents"));
    expect(agentsRes.status).toBe(200);
    const agentsBody = (await agentsRes.json()) as {
      ok: boolean;
      agents: Array<{ id: string }>;
      backends: Array<{ backendId: string; connected: boolean }>;
    };
    expect(agentsBody.ok).toBe(true);
    expect(agentsBody.agents.map((a) => a.id)).toContain("codex");
    expect(agentsBody.backends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ backendId: "paseo-offline", connected: false }),
        expect.objectContaining({ backendId: "fake", connected: true }),
      ]),
    );

    const backendsRes = await server.app.request(new Request("http://127.0.0.1/api/backends"));
    expect(backendsRes.status).toBe(200);
    const backendsBody = (await backendsRes.json()) as {
      ok: boolean;
      backends: Array<{ backendId: string; connected: boolean }>;
      agents: Array<{ id: string }>;
    };
    expect(backendsBody.ok).toBe(true);
    expect(backendsBody.backends).toEqual(agentsBody.backends);
    expect(backendsBody.agents.map((a) => a.id)).toContain("codex");

    const ledgersRes = await server.app.request(new Request("http://127.0.0.1/api/ledgers"));
    expect(ledgersRes.status).toBe(200);
    const ledgersBody = (await ledgersRes.json()) as {
      ledgers: Record<string, { entries: Array<{ rule: string }> }>;
    };
    expect(ledgersBody.ledgers.kiln?.entries[0]?.rule).toContain("Zod schema");

    // Bootstrap still succeeds with extended fields even with slow/offline backend
    const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    expect(bootRes.status).toBe(200);
    const bootJson = (await bootRes.json()) as {
      ledgers: Record<string, unknown>;
      agents: unknown[];
      backends: Array<{ backendId: string; connected: boolean }>;
      providerUsage: unknown[];
      liveRates: { rates: Record<string, number>; totals: { costUsd: number; tokPerSec: number } };
    };
    expect(bootJson.ledgers).toHaveProperty("kiln");
    expect(bootJson.agents.length).toBeGreaterThan(0);
    expect(bootJson.backends).toHaveLength(2);
    expect(bootJson.providerUsage).toEqual([]);
    expect(bootJson.liveRates.totals.tokPerSec).toBe(0);

    // Configure intake -> antigravity-full-only without allow_full_access_fallback => rejected with 409 full_access_only_provider
    const badRoles = makeRosterFromLegacyRoles({
      schema_version: 1,
      heterogeneous_review: true,
      roles: {
        intake: {
          agent: "antigravity-full-only",
          model: "gemini-3-pro",
          allow_full_access_fallback: false,
        },
        resolver: {
          agent: "antigravity-full-only",
          model: "gemini-3-pro",
          allow_full_access_fallback: false,
        },
      },
    });
    server.store.writeConfig("roster", badRoles);

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-chat-1", title: "Chat Draft", space: "kiln" }),
      }),
    );

    const blockedRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-chat-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "帮我立项" }),
      }),
    );
    expect(blockedRes.status).toBe(409);
    const blockedErr = (await blockedRes.json()) as { error: string; agent: string };
    expect(blockedErr.error).toBe("full_access_only_provider");
    expect(blockedErr.agent).toBe("antigravity-full-only");
    expect(fakeBackend.getRecordedSpecs()).toHaveLength(0);

    // Switch intake/resolver -> codex => multi-turn chat works & persists to drafts/<id>-chat.ndjson
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
          resolver: { agent: "codex", model: "gpt-5.4", allow_full_access_fallback: false },
        },
      }),
    );

    fakeBackend.enqueueScript(
      [
        { kind: "tool", name: "wb_read_ledger", target: "kiln" },
        { kind: "message", text: "已查阅空间账本，请问验收命令是什么？", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake", turnNumber: 1 },
    );
    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "已补全验收命令并更新草稿。", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake", turnNumber: 2 },
    );

    const turn1Res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-chat-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "新增导出功能" }),
      }),
    );
    expect(turn1Res.status).toBe(200);
    const turn1Json = (await turn1Res.json()) as {
      reply: { text: string };
      draft: { session_ref: { sessionId: string } | null };
      messages: Array<{ who: string; text: string }>;
    };
    expect(turn1Json.reply.text).toContain("验收命令");
    expect(turn1Json.draft.session_ref).not.toBeNull();

    const turn2Res = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-chat-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "验收命令 pnpm test" }),
      }),
    );
    expect(turn2Res.status).toBe(200);
    // Reused the same session via send() rather than starting a second session
    expect(fakeBackend.getRecordedSpecs()).toHaveLength(1);

    const getDraftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-chat-1"),
    );
    expect(getDraftRes.status).toBe(200);
    const getDraftJson = (await getDraftRes.json()) as {
      messages: Array<{ who: string; text: string }>;
    };
    expect(getDraftJson.messages.filter((m) => m.who === "me")).toHaveLength(2);
    expect(getDraftJson.messages.filter((m) => m.who === "agent")).toHaveLength(2);

    // Task detail includes liveViewUrl, hostBackup, stateEvents, chatMessages
    const card: TaskCard = {
      schema_version: 1,
      id: "t-detail-1",
      title: "Detail checks",
      space: "kiln",
      priority: "P2",
      track: "L2",
      workspace_mode: "scratch_dir",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "Check detail fields",
        end: "All fields returned",
        accept_cmd: "echo ok",
        accept_files_hash: "sha256:test",
        scope: ["**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
      created_at: "2026-11-19T10:00:00.000Z",
      updated_at: "2026-11-19T10:00:00.000Z",
    };
    server.stateMachine.createTask(card, "# Brief");
    const sessRef = await fakeBackend.start({
      runId: "run-detail-1",
      taskId: card.id,
      role: "worker",
      agent: "codex",
      model: "gpt-5.4",
      cwd: makeTempDir("kiln-detail-cwd-"),
      prompt: "run",
      freshContext: false,
    });
    server.persistRunForDispatch(
      {
        schema_version: 1,
        run_id: "run-detail-1",
        task_id: card.id,
        stage: "implement",
        round: 1,
        role: "worker",
        contract_version: 1,
        backend_id: "fake",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: sessRef,
        started_at: "2026-11-19T10:01:00.000Z",
      },
      "001-implement",
    );
    writeFileAtomic(
      path.join(server.store.paths.taskDir(card.id), "resolver_chat.ndjson"),
      `${JSON.stringify({ who: "agent", name: "resolver", text: "你好" })}\n`,
    );

    const taskRes = await server.app.request(new Request(`http://127.0.0.1/api/tasks/${card.id}`));
    expect(taskRes.status).toBe(200);
    const taskJson = (await taskRes.json()) as {
      liveViewUrl: string | null;
      hostBackup: unknown;
      hostStagedDiffs: unknown[];
      stateEvents: unknown[];
      chatMessages: Array<{ text: string }>;
    };
    expect(taskJson.liveViewUrl).toBe(`paseo://h/local/agent/${sessRef.sessionId}`);
    expect(taskJson.hostBackup).toBeNull();
    expect(taskJson.hostStagedDiffs).toEqual([]);
    expect(taskJson.stateEvents.length).toBeGreaterThanOrEqual(2);
    expect(taskJson.chatMessages[0]?.text).toBe("你好");
  });

  it("includes hostStagedDiffs in GET /api/tasks/:id for staged_awaiting_approval host_scoped tasks", async () => {
    const kilnHome = makeTempDir("kiln-m2-host-diff-home-");
    const hostRoot = makeTempDir("kiln-m2-host-diff-root-");
    const server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      tokenSecret: "m2-host-diff-secret-0123456789abcd",
    });
    servers.push(server);

    const existingFile = path.join(hostRoot, "service.conf");
    const createdFile = path.join(hostRoot, "added.conf");
    const binaryFile = path.join(hostRoot, "blob.bin");
    const largeFile = path.join(hostRoot, "large.log");
    fs.writeFileSync(existingFile, "port=4310\nmode=before\n");
    fs.writeFileSync(binaryFile, Buffer.from([0x00, 0x01, 0x02]));
    fs.writeFileSync(largeFile, "X".repeat(70 * 1024));

    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-host-detail-diff",
        title: "Host staged diff detail check",
        space: "kiln",
        priority: "P1",
        track: "L1",
        workspace_mode: "host_scoped",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "Expose staged host diffs before approval",
          end: "Diffs rendered in task detail",
          accept_cmd: "echo ok",
          accept_files_hash: "sha256:host-detail",
          scope: [`${hostRoot}/**`],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
        created_at: "2026-11-19T10:00:00.000Z",
        updated_at: "2026-11-19T10:00:00.000Z",
      },
      "# Host staged diff brief",
    );

    const stagedDir = server.store.paths.stagedDir("t-host-detail-diff");
    writeFileAtomic(path.join(stagedDir, "service.conf"), "port=4311\nmode=after\n");
    writeFileAtomic(path.join(stagedDir, "added.conf"), "enabled=true\n");
    writeFileAtomic(path.join(stagedDir, "blob.bin"), Buffer.from([0x00, 0x02, 0x03]));
    writeFileAtomic(path.join(stagedDir, "large.log"), "Y".repeat(70 * 1024));

    const staged = stageHostScopedChanges(server.store, {
      taskId: "t-host-detail-diff",
      contractScope: [`${hostRoot}/**`],
      stagedFiles: [
        { stagedRelativePath: "service.conf", targetPath: existingFile },
        { stagedRelativePath: "added.conf", targetPath: createdFile },
        { stagedRelativePath: "blob.bin", targetPath: binaryFile },
        { stagedRelativePath: "large.log", targetPath: largeFile },
      ],
    });
    expect(staged.ok).toBe(true);

    const detailRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-host-detail-diff"),
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      hostStagedDiffs: Array<{
        targetPath: string;
        existedBefore: boolean;
        preSha256: string | null;
        diff: string;
        truncated: boolean;
      }>;
    };
    expect(detailJson.hostStagedDiffs).toHaveLength(4);

    const modifiedDiff = detailJson.hostStagedDiffs.find((d) =>
      d.targetPath.replace(/\\/g, "/").endsWith("/service.conf"),
    )!;
    expect(modifiedDiff.existedBefore).toBe(true);
    expect(modifiedDiff.preSha256).toMatch(/^sha256:/);
    expect(modifiedDiff.diff).toContain("-mode=before");
    expect(modifiedDiff.diff).toContain("+mode=after");
    expect(modifiedDiff.truncated).toBe(false);

    const addedDiff = detailJson.hostStagedDiffs.find((d) =>
      d.targetPath.replace(/\\/g, "/").endsWith("/added.conf"),
    )!;
    expect(addedDiff.existedBefore).toBe(false);
    expect(addedDiff.preSha256).toBeNull();
    expect(addedDiff.diff).toContain("+enabled=true");

    const binDiff = detailJson.hostStagedDiffs.find((d) =>
      d.targetPath.replace(/\\/g, "/").endsWith("/blob.bin"),
    )!;
    expect(binDiff.diff).toBe("[binary file diff omitted]");

    const largeDiff = detailJson.hostStagedDiffs.find((d) =>
      d.targetPath.replace(/\\/g, "/").endsWith("/large.log"),
    )!;
    expect(largeDiff.truncated).toBe(true);
  });

  it("closes SSE streams before draining HTTP server in stop() and only invokes closeAllConnections after grace timeout", async () => {
    try {
      // 1. Natural close: sseHub.closeAll() -> server.close() completes cleanly without calling closeAllConnections
      const server1 = new KilndServer({
        kilnHome: makeTempDir("kiln-stop-grace-1-"),
        port: 0,
        publicDir: null,
        tokenSecret: "m2-stop-grace-secret-1-0123456789",
      });
      servers.push(server1);
      await server1.start();

      const sseRes = await server1.app.request(new Request("http://127.0.0.1/api/events"));
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      server1.sseHub.publish({
        type: "task.updated",
        taskId: "t-sse-stop",
        patch: { status: "running" },
      });
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain("t-sse-stop");

      const tcpHttpServer1 = (server1 as unknown as { httpServer: http.Server }).httpServer;
      expect(tcpHttpServer1).toBeInstanceOf(http.Server);

      const callOrder: string[] = [];
      const origCloseAll = server1.sseHub.closeAll.bind(server1.sseHub);
      vi.spyOn(server1.sseHub, "closeAll").mockImplementation(() => {
        callOrder.push("sseHub.closeAll");
        origCloseAll();
      });

      const origServerClose1 = tcpHttpServer1.close.bind(tcpHttpServer1);
      vi.spyOn(tcpHttpServer1, "close").mockImplementation(((cb?: (err?: Error) => void) => {
        callOrder.push("httpServer.close");
        return origServerClose1(cb);
      }) as typeof tcpHttpServer1.close);
      const closeIdleSpy = vi.spyOn(tcpHttpServer1, "closeIdleConnections");
      const closeAllSpy = vi.spyOn(tcpHttpServer1, "closeAllConnections");

      await server1.stop();
      servers.pop();

      expect(callOrder.indexOf("sseHub.closeAll")).toBeGreaterThanOrEqual(0);
      expect(callOrder.indexOf("httpServer.close")).toBeGreaterThan(
        callOrder.indexOf("sseHub.closeAll"),
      );
      expect(closeIdleSpy).toHaveBeenCalled();
      expect(closeAllSpy).not.toHaveBeenCalled();

      const eof = await reader.read();
      expect(eof.done).toBe(true);

      // 2. Stuck connection fallback: closeAllConnections is invoked only after grace timeout (~350ms)
      const server2 = new KilndServer({
        kilnHome: makeTempDir("kiln-stop-grace-2-"),
        port: 0,
        publicDir: null,
        tokenSecret: "m2-stop-grace-secret-2-0123456789",
      });
      servers.push(server2);
      await server2.start();

      const tcpHttpServer2 = (server2 as unknown as { httpServer: http.Server }).httpServer;
      let heldCloseCb: ((err?: Error) => void) | undefined;
      const origServerClose2 = tcpHttpServer2.close.bind(tcpHttpServer2);
      vi.spyOn(tcpHttpServer2, "close").mockImplementation(((cb?: (err?: Error) => void) => {
        heldCloseCb = cb;
        return origServerClose2();
      }) as typeof tcpHttpServer2.close);
      const fallbackCloseAllSpy = vi
        .spyOn(tcpHttpServer2, "closeAllConnections")
        .mockImplementation(() => {
          heldCloseCb?.();
          heldCloseCb = undefined;
        });

      const stopPromise = server2.stop();
      await Promise.resolve();
      expect(fallbackCloseAllSpy).not.toHaveBeenCalled();

      await stopPromise;
      servers.pop();
      expect(fallbackCloseAllSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("handles unknown backend_id with 409, invalidates chat sessions on role hot-swap, and restricts resolver update_contract to bound task", async () => {
    const kilnHome = makeTempDir("kiln-m2-chat-sec-");
    const fakeBackend = new FakeBackend();
    const server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      tokenSecret: "m2-chat-sec-secret-0123456789abcdef",
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-swap-1", title: "Model Swap", space: "local" }),
      }),
    );

    // 1. Unknown backend_id in roles config returns 409 backend_unavailable (never 500)
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "nonexistent-backend",
            agent: "codex",
            model: "gpt-5.4",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    const missingBackendRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-swap-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    expect(missingBackendRes.status).toBe(409);

    // 2. Chat with gpt-5.4, then hot-swap intake model to gpt-6-luna -> creates NEW session instead of reusing old
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "turn1", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "turn2", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const chat1 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-swap-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "first" }),
      }),
    );
    expect(chat1.status).toBe(200);
    const draftAfter1 = server.store.readDraft("d-swap-1")!;
    const firstSessionId = draftAfter1.session_ref?.sessionId;
    expect(draftAfter1.session_ref?.meta?.kiln_chat_model).toBe("gpt-5.4");

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "codex",
            model: "gpt-6-luna",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    const chat2 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-swap-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "second" }),
      }),
    );
    expect(chat2.status).toBe(200);
    const draftAfter2 = server.store.readDraft("d-swap-1")!;
    expect(draftAfter2.session_ref?.sessionId).not.toBe(firstSessionId);
    expect(draftAfter2.session_ref?.meta?.kiln_chat_model).toBe("gpt-6-luna");
    expect(fakeBackend.getRecordedSpecs().map((s) => s.model)).toEqual(["gpt-5.4", "gpt-6-luna"]);

    // 3. Resolver role bound to task A cannot call wb_plan(update_contract) against task B
    const resolverToken = server.issueRunToken({
      taskId: "t-bound-a",
      runId: "run-res-a",
      role: "resolver",
      contractVersion: 1,
    });
    const forbiddenRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { Authorization: `Bearer ${resolverToken}` },
      rawBody: JSON.stringify({
        mode: "update_contract",
        task_id: "t-other-b",
        contract: { goal: "hijack" },
        affected_stages: ["implement"],
        rationale: "attempt unauthorized update",
      }),
    });
    expect(forbiddenRes.status).toBe(403);
    expect((forbiddenRes.body as { error: string }).error).toBe("task_scope_forbidden");
  });

  it("mounts intake chat cwd onto space.repo_path, injects read-only constraints & registered spaces, and resets session with prior summary when space changes", async () => {
    const kilnHome = makeTempDir("kiln-m2-intake-space-");
    const repoAlpha = makeTempDir("kiln-repo-alpha-");
    const repoBeta = makeTempDir("kiln-repo-beta-");
    const fakeBackend = new FakeBackend();
    const server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      tokenSecret: "m2-intake-space-secret-0123456789",
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    server.store.writeSpace({
      schema_version: 1,
      id: "alpha",
      name: "Alpha Project",
      repo_path: repoAlpha,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      default_accept_cmd: "pnpm --filter alpha test",
      freeze_patterns: [],
    });
    server.store.writeSpace({
      schema_version: 1,
      id: "beta",
      name: "Beta Service",
      repo_path: repoBeta,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      default_accept_cmd: "cargo test",
      freeze_patterns: [],
    });

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-space-ctx",
          title: "Alpha feature",
          space: "alpha",
          workspace_mode: "git_worktree",
        }),
      }),
    );

    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "已在 Alpha 仓库检查结构", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "已切换到 Beta 仓库继续聊", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const turn1 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-space-ctx/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "帮我看看测试怎么跑" }),
      }),
    );
    expect(turn1.status).toBe(200);

    // Switch draft space -> beta; next turn must NOT reuse alpha session and must carry prior summary
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-space-ctx",
          space: "beta",
          workspace_mode: "git_worktree",
        }),
      }),
    );

    const turn2 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-space-ctx/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "改做 Beta 仓库吧" }),
      }),
    );
    expect(turn2.status).toBe(200);

    const specs = fakeBackend.getRecordedSpecs();
    expect(specs).toHaveLength(2);
    expect(specs[0]!.cwd).toBe(repoAlpha);
    expect(specs[0]!.systemPrompt).toContain(repoAlpha);
    expect(specs[0]!.systemPrompt).toContain("只读探索约束");
    expect(specs[0]!.systemPrompt).toContain("beta (Beta Service)");
    expect(specs[1]!.cwd).toBe(repoBeta);
    expect(specs[1]!.systemPrompt).toContain("帮我看看测试怎么跑");
    expect(specs[1]!.systemPrompt).toContain("已在 Alpha 仓库检查结构");
  });

  it("allows non-MCP interactive agents (pi) on intake & resolver via structured patches, blocks batch interactiveChat=false, supports Antigravity fallback opt-in, and handles /api/agents?refresh=1 & cached timeout", async () => {
    const kilnHome = makeTempDir("kiln-m2-nonmcp-chat-");
    const repoDir = makeTempDir("kiln-m2-nonmcp-repo-");
    const fakeBackend = new FakeBackend();

    let modelListVersion = 1;
    let refreshCalls = 0;
    let shouldTimeOut = false;
    const customBackend: ExecutionBackend = {
      backendId: "custom-probe",
      async listAgents() {
        if (shouldTimeOut) {
          await new Promise((r) => setTimeout(r, 200));
        }
        return [
          {
            id: "batch-only",
            label: "Batch Runner",
            capabilities: {
              interactiveChat: false,
              approvals: false,
              mcpInjection: false,
              usageCacheBreakdown: false,
              interrupt: true,
            },
            modes: [],
            defaultModeId: null,
          },
          {
            id: "dyn-pi",
            label: "Dynamic Pi",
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
      async listModels(agent) {
        if (agent === "dyn-pi") {
          return modelListVersion >= 2
            ? [
                { id: "magpie/group/fast", label: "Fast", thinkingOptions: ["low"] },
                { id: "magpie/group/strong", label: "Strong", thinkingOptions: ["high"] },
              ]
            : [{ id: "magpie/group/fast", label: "Fast", thinkingOptions: ["low"] }];
        }
        return [{ id: "batch-v1", label: "Batch", thinkingOptions: [] }];
      },
      async refreshProviders() {
        refreshCalls += 1;
        modelListVersion = 2;
      },
      async capabilities(agent) {
        return {
          interactiveChat: agent === "dyn-pi",
          approvals: false,
          mcpInjection: false,
          usageCacheBreakdown: false,
          interrupt: true,
        };
      },
      async start(spec) {
        return await fakeBackend.start({
          ...spec,
          agent: "pi",
          model: "magpie/group/fast",
        });
      },
      async send(ref, msg) {
        await fakeBackend.send({ ...ref, backendId: fakeBackend.backendId }, msg);
      },
      events(ref) {
        return fakeBackend.events({ ...ref, backendId: fakeBackend.backendId });
      },
      onApproval(h) {
        return fakeBackend.onApproval(h);
      },
      async answer(id, allow, msg) {
        await fakeBackend.answer(id, allow, msg);
      },
      async cancel(ref) {
        await fakeBackend.cancel({ ...ref, backendId: fakeBackend.backendId });
      },
      async probe(ref) {
        return await fakeBackend.probe({ ...ref, backendId: fakeBackend.backendId });
      },
      async liveViewUrl() {
        return null;
      },
    };

    const server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      backendQueryTimeoutMs: 50,
      tokenSecret: "m2-nonmcp-chat-secret-0123456789abcd",
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    server.backendRegistry.register(customBackend);
    await server.start();

    server.store.writeSpace({
      schema_version: 1,
      id: "proj",
      name: "Proj",
      repo_path: repoDir,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });

    // 1. Non-refresh populates cache, cached fallback returns last snapshot on transient timeout, and ?refresh=1 calls refreshProviders()
    const firstAgentsRes = await server.app.request(new Request("http://127.0.0.1/api/agents"));
    expect(firstAgentsRes.status).toBe(200);
    const firstAgentsJson = (await firstAgentsRes.json()) as {
      agents: Array<{ id: string; models: Array<{ id: string }> }>;
    };
    expect(firstAgentsJson.agents.find((a) => a.id === "dyn-pi")?.models.map((m) => m.id)).toEqual([
      "magpie/group/fast",
    ]);

    shouldTimeOut = true;
    const cachedAgentsRes = await server.app.request(new Request("http://127.0.0.1/api/agents"));
    expect(cachedAgentsRes.status).toBe(200);
    const cachedAgentsJson = (await cachedAgentsRes.json()) as {
      agents: Array<{ id: string }>;
      backends: Array<{ backendId: string; connected: boolean; detail: string }>;
    };
    expect(cachedAgentsJson.agents.some((a) => a.id === "dyn-pi")).toBe(true);
    expect(cachedAgentsJson.backends.find((b) => b.backendId === "custom-probe")?.detail).toContain(
      "cached",
    );

    shouldTimeOut = false;
    const refreshedRes = await server.app.request(
      new Request("http://127.0.0.1/api/agents?refresh=1"),
    );
    expect(refreshedRes.status).toBe(200);
    expect(refreshCalls).toBe(1);
    const refreshedJson = (await refreshedRes.json()) as {
      agents: Array<{ id: string; models: Array<{ id: string }> }>;
    };
    expect(refreshedJson.agents.find((a) => a.id === "dyn-pi")?.models.map((m) => m.id)).toEqual([
      "magpie/group/fast",
      "magpie/group/strong",
    ]);

    // 2. interactiveChat: false is rejected with 409 role_agent_ineligible (missingCapabilities: ["interactiveChat"])
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-nonmcp-1",
          title: "Local Non-MCP",
          space: "local",
          workspace_mode: "scratch_dir",
        }),
      }),
    );
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "custom-probe",
            agent: "batch-only",
            model: "batch-v1",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    const batchRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-nonmcp-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      }),
    );
    expect(batchRes.status).toBe(409);
    expect((await batchRes.json()) as Record<string, unknown>).toMatchObject({
      error: "role_agent_ineligible",
      missingCapabilities: ["interactiveChat"],
    });

    // 3. Antigravity full-access-only allowed on intake ONLY when allow_full_access_fallback is true
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "antigravity-full-only",
            model: "gemini-3-pro",
            allow_full_access_fallback: true,
          },
        },
      }),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "Antigravity opt-in reply", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    const agyOkRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-nonmcp-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "用 Antigravity 试试" }),
      }),
    );
    expect(agyOkRes.status).toBe(200);

    // 4. Pi non-MCP intake applies kiln-draft-patch, strips JSON block from visible reply, preserves local mode invariant, and degrades safely on malformed JSON
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
          resolver: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "好的，我已经帮你整理好本机任务立项单。",
            "```kiln-draft-patch",
            JSON.stringify({
              title: "整理本地配置文件",
              priority: "P1",
              track: "L1",
              workspace_mode: "git_worktree",
              contract: {
                end: "完成配置模板整理",
                accept_cmd: "echo ok",
                scope: ["notes.md"],
              },
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: "这是正文提示。\n```kiln-draft-patch\n{ broken json }\n```",
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const piTurn1 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-nonmcp-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "帮我立一个本机配置任务" }),
      }),
    );
    expect(piTurn1.status).toBe(200);
    const piTurn1Json = (await piTurn1.json()) as {
      reply: { text: string };
      draft: {
        title: string;
        priority: string;
        track: string;
        space: string;
        workspace_mode: string;
        contract: { end?: string; accept_cmd?: string; scope?: string[] };
      };
      messages: Array<{ who: string; text: string }>;
    };
    expect(piTurn1Json.reply.text).toBe("好的，我已经帮你整理好本机任务立项单。");
    expect(piTurn1Json.reply.text).not.toContain("kiln-draft-patch");
    expect(piTurn1Json.draft.title).toBe("整理本地配置文件");
    expect(piTurn1Json.draft.priority).toBe("P1");
    expect(piTurn1Json.draft.track).toBe("L1");
    expect(piTurn1Json.draft.space).toBe("local");
    // local invariant rejects git_worktree patch
    expect(piTurn1Json.draft.workspace_mode).toBe("scratch_dir");
    expect(piTurn1Json.draft.contract.end).toBe("完成配置模板整理");
    expect(piTurn1Json.draft.contract.accept_cmd).toBe("echo ok");
    expect(piTurn1Json.draft.contract.scope).toEqual(["notes.md"]);

    const piTurn2 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-nonmcp-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "再调整一下" }),
      }),
    );
    expect(piTurn2.status).toBe(200);
    const piTurn2Json = (await piTurn2.json()) as {
      reply: { text: string };
      messages: Array<{ who: string; text: string }>;
    };
    expect(piTurn2Json.reply.text).toBe("这是正文提示。");
    expect(
      piTurn2Json.messages.some((m) => m.who === "tool" && m.text.includes("格式校验失败")),
    ).toBe(true);

    const piIntakeSpecs = fakeBackend
      .getRecordedSpecs()
      .filter((s) => s.agent === "pi" && s.role === "intake");
    expect(piIntakeSpecs).toHaveLength(1);
    expect(piIntakeSpecs[0]!.mcpServers).toBeUndefined();
    expect(piIntakeSpecs[0]!.systemPrompt).toContain("无 MCP 模式");

    // 4b. Non-MCP intake normalizes string scope, blank strings, and preserves embedded code fences inside brief_markdown
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "这是实机产物样式的产品方案。",
            "```kiln-draft-patch",
            JSON.stringify({
              title: "轻量命令行清理工具",
              open_questions: ["默认移入废纸篓还是永久删除？"],
              contract: {
                goal: "",
                end: "完成只读扫描与受控清理",
                accept_cmd: "python3 -m unittest discover -s tests -v",
                scope: "独立沙盒内的轻量 CLI 工具（scan/clean）及端到端测试",
              },
              brief_markdown: "## 1. 目标\n```sh\npython3 -m unittest\n```\n- 只读扫描\n",
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const piTurn3 = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-nonmcp-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "输出结构化方案与字符串范围" }),
      }),
    );
    expect(piTurn3.status).toBe(200);
    const piTurn3Json = (await piTurn3.json()) as {
      reply: { text: string };
      draft: {
        title: string;
        open_questions?: string[];
        contract: { goal?: string; end?: string; accept_cmd?: string; scope?: string[] };
      };
    };
    expect(piTurn3Json.reply.text).toBe("这是实机产物样式的产品方案。");
    expect(piTurn3Json.reply.text).not.toContain("kiln-draft-patch");
    expect(piTurn3Json.draft.title).toBe("轻量命令行清理工具");
    expect(piTurn3Json.draft.open_questions).toEqual(["默认移入废纸篓还是永久删除？"]);
    expect(piTurn3Json.draft.contract.goal).toBeUndefined();
    expect(piTurn3Json.draft.contract.scope).toEqual([
      "独立沙盒内的轻量 CLI 工具（scan/clean）及端到端测试",
    ]);
    expect(server.store.readDraftBrief("d-nonmcp-1")).toContain("```sh\npython3 -m unittest\n```");

    // Non-MCP draft patch strips host_op when targeting a project space (git_worktree)
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-nonmcp-proj",
          title: "项目空间归一化测试",
          space: "proj",
          workspace_mode: "git_worktree",
        }),
      }),
    );
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "已更新方案：",
            "```kiln-draft-patch",
            JSON.stringify({
              workflow_preset: "host_op",
              contract: {
                end: "项目构建通过",
                accept_cmd: "echo ok",
                scope: ["src/**"],
              },
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    const nonMcpProjRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-nonmcp-proj/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "设置为标准流程" }),
      }),
    );
    expect(nonMcpProjRes.status).toBe(200);
    const nonMcpProjJson = (await nonMcpProjRes.json()) as {
      draft: {
        workspace_mode: string;
        workflow?: { preset: string; steps: Array<{ check?: string; apply_staged?: boolean }> };
      };
    };
    expect(nonMcpProjJson.draft.workspace_mode).toBe("git_worktree");
    expect(nonMcpProjJson.draft.workflow?.preset).not.toBe("host_op");
    expect(
      nonMcpProjJson.draft.workflow?.steps.some(
        (s) => s.check === "staged_only" || s.apply_staged === true,
      ),
    ).toBe(false);

    // 5. Pi non-MCP resolver applies kiln-contract-patch, bumps contract_version & rebinds PendingDecision
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-nonmcp-res",
        title: "Non-MCP Resolver Task",
        space: "proj",
        priority: "P1",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "Old goal",
          end: "Old end",
          accept_cmd: "pnpm test",
          accept_files_hash: "sha256:old",
          scope: ["src/a.ts"],
          deliver: { mode: "merge_main", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
        created_at: "2026-11-20T00:00:00.000Z",
        updated_at: "2026-11-20T00:00:00.000Z",
      },
      "# Non-MCP Resolver",
    );
    const nonMcpDecision = {
      id: "dec-nonmcp-1",
      task_id: "t-nonmcp-res",
      contract_version: 1,
      reason: "needs_scope",
      category: "scope" as const,
      question: "是否需要扩大可改范围？",
      options: [{ id: "resume", label: "继续推进", action: "resume" as const, recommended: true }],
      created_at: "2026-11-20T00:02:00.000Z",
    };
    server.pendingDecisions.set(nonMcpDecision);
    server.stateMachine.requestDecision("t-nonmcp-res", nonMcpDecision, "2026-11-20T00:02:00.000Z");

    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "已扩展可改范围到 src/** 并更新终点。",
            "```kiln-contract-patch",
            JSON.stringify({
              contract: {
                end: "New end",
                scope: ["src/**"],
              },
              affected_stages: ["implement"],
              rationale: "Need wider scope",
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "resolver" },
    );

    const piResolverRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-nonmcp-res/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "请把可改范围放宽到 src/**" }),
      }),
    );
    expect(piResolverRes.status).toBe(200);
    const piResolverJson = (await piResolverRes.json()) as {
      reply: { text: string };
      card: { contract_version: number; contract: { end: string; scope: string[] } };
      pendingDecision: { contract_version: number } | null;
    };
    expect(piResolverJson.reply.text).toBe("已扩展可改范围到 src/** 并更新终点。");
    expect(piResolverJson.card.contract_version).toBe(2);
    expect(piResolverJson.card.contract.end).toBe("New end");
    expect(piResolverJson.card.contract.scope).toEqual(["src/**"]);
    expect(piResolverJson.pendingDecision?.contract_version).toBe(2);

    const piResolverSpecs = fakeBackend
      .getRecordedSpecs()
      .filter((s) => s.agent === "pi" && s.role === "resolver");
    expect(piResolverSpecs).toHaveLength(1);
    expect(piResolverSpecs[0]!.mcpServers).toBeUndefined();
  });

  it("serves embedded static assets with MIME types & SPA fallback when disk publicDir is absent, and detects compiled Bun binary MCP invocation", async () => {
    const encoder = new TextEncoder();
    const embeddedPublicAssets = new Map([
      [
        "index.html",
        {
          readBytes: () => encoder.encode("<!doctype html><html><body>Embedded Kiln</body></html>"),
        },
      ],
      [
        "manifest.webmanifest",
        { readBytes: () => encoder.encode('{"name":"Kiln","display":"standalone"}') },
      ],
      ["assets/app-abc12345.js", { readBytes: () => encoder.encode("console.log('embedded');") }],
      ["assets/style-abc12345.css", { readBytes: () => encoder.encode("body { color: #222; }") }],
      ["icon.svg", { readBytes: () => encoder.encode("<svg/>") }],
    ]);

    const outsideDir = makeTempDir("kiln-embedded-static-");
    // 1. When publicDir is NOT explicitly provided and embeddedPublicAssets is populated,
    //    serve embedded assets directly without probing disk (prevents reading host `/public` in compiled binaries).
    const defaultEmbeddedServer = new KilndServer({
      kilnHome: makeTempDir("kiln-embedded-default-home-"),
      embeddedPublicAssets,
      port: 0,
      tokenSecret: "embedded-default-secret-01234567",
    });
    servers.push(defaultEmbeddedServer);
    const defaultRootRes = await defaultEmbeddedServer.app.request(
      new Request("http://127.0.0.1/"),
    );
    expect(defaultRootRes.status).toBe(200);
    expect(await defaultRootRes.text()).toContain("Embedded Kiln");

    // 2. When explicit publicDir exists on disk, disk overrides embedded assets.
    const explicitDiskDir = makeTempDir("kiln-explicit-disk-pub-");
    fs.writeFileSync(
      path.join(explicitDiskDir, "index.html"),
      "<!doctype html><html><body>Disk Override Kiln</body></html>",
      "utf8",
    );
    const diskOverrideServer = new KilndServer({
      kilnHome: makeTempDir("kiln-disk-override-home-"),
      publicDir: explicitDiskDir,
      embeddedPublicAssets,
      port: 0,
      tokenSecret: "disk-override-secret-01234567890",
    });
    servers.push(diskOverrideServer);
    const overrideRes = await diskOverrideServer.app.request(new Request("http://127.0.0.1/"));
    expect(overrideRes.status).toBe(200);
    expect(await overrideRes.text()).toContain("Disk Override Kiln");

    // 3. When explicit publicDir is absent on disk, fall back to embedded assets.
    const server = new KilndServer({
      kilnHome: makeTempDir("kiln-embedded-home-"),
      publicDir: path.join(outsideDir, "nonexistent-public"),
      embeddedPublicAssets,
      port: 0,
      tokenSecret: "embedded-static-secret-012345678",
    });
    servers.push(server);

    const rootRes = await server.app.request(new Request("http://127.0.0.1/"));
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    expect(rootRes.headers.get("cache-control")).toBe("no-cache");
    expect(await rootRes.text()).toContain("Embedded Kiln");

    const headRes = await server.app.request(new Request("http://127.0.0.1/", { method: "HEAD" }));
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const manifestRes = await server.app.request(
      new Request("http://127.0.0.1/manifest.webmanifest"),
    );
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("content-type")).toBe(
      "application/manifest+json; charset=utf-8",
    );

    const jsRes = await server.app.request(new Request("http://127.0.0.1/assets/app-abc12345.js"));
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("text/javascript");
    expect(jsRes.headers.get("cache-control")).toContain("immutable");

    const spaRes = await server.app.request(new Request("http://127.0.0.1/tasks/t-123"));
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Embedded Kiln");

    const missingAssetRes = await server.app.request(
      new Request("http://127.0.0.1/assets/missing.js"),
    );
    expect(missingAssetRes.status).toBe(404);

    const apiMissingRes = await server.app.request(new Request("http://127.0.0.1/api/nope"));
    expect(apiMissingRes.status).toBe(404);

    const { createStaticFilesHandler, isCompiledKilnBinary, resolveMcpServerCommand } =
      await import("../index.js");

    const rawHandler = createStaticFilesHandler({
      publicDir: path.join(outsideDir, "nonexistent-public"),
      embeddedAssets: embeddedPublicAssets,
    });
    const traversalRes = rawHandler({
      req: { path: "/", method: "GET", raw: { url: "/%2e%2e/etc/passwd" } },
      json(payload: unknown, status = 200) {
        return new Response(JSON.stringify(payload), { status });
      },
    } as any);
    expect(traversalRes.status).toBe(403);

    // Compiled binary detection & MCP command resolution
    expect(isCompiledKilnBinary({ isBun: false, argv1: "/$bunfs/root/kiln" })).toBe(false);
    expect(
      isCompiledKilnBinary({
        isBun: true,
        argv1: "/repo/packages/cli/src/bin.ts",
        moduleUrl: "file:///repo/packages/kernel/src/server/chat.ts",
        bunMain: "/repo/packages/cli/src/bin.ts",
      }),
    ).toBe(false);
    expect(
      isCompiledKilnBinary({
        isBun: true,
        argv1: "/$bunfs/root/kiln",
        moduleUrl: "file:///$bunfs/root/kiln",
        bunMain: "/$bunfs/root/kiln",
      }),
    ).toBe(true);
    expect(
      isCompiledKilnBinary({
        isBun: true,
        argv1: "B:/~BUN/root/kiln.exe",
        moduleUrl: "file:///B:/~BUN/root/kiln.exe",
        bunMain: "B:/~BUN/root/kiln.exe",
      }),
    ).toBe(true);

    expect(
      resolveMcpServerCommand(undefined, {
        compiledBinary: true,
        execPath: "/Applications/Kiln.app/Contents/MacOS/kiln",
      }),
    ).toEqual({
      command: "/Applications/Kiln.app/Contents/MacOS/kiln",
      args: ["__mcp"],
    });

    const electronRuntimeDir = makeTempDir("kiln-electron-runtime-");
    const electronMcpFile = path.join(electronRuntimeDir, "kiln-mcp.mjs");
    fs.writeFileSync(electronMcpFile, "// probe\n", "utf8");
    expect(
      resolveMcpServerCommand(undefined, {
        compiledBinary: false,
        execPath: "/Applications/Kiln.app/Contents/MacOS/Kiln",
        electronRuntime: true,
        searchStartDir: electronRuntimeDir,
      }),
    ).toEqual({
      command: "/Applications/Kiln.app/Contents/MacOS/Kiln",
      args: [electronMcpFile],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
  });

  it("upgrades PM (intake) agent with L1/L2 four-step prompt, non-MCP BRIEF.md/open_questions patches, SSE intake.progress, and lossless handoff to downstream worker", async () => {
    const kilnHome = makeTempDir("kiln-m2-pm-upgrade-");
    const fakeBackend = new FakeBackend();
    const server = new KilndServer({
      kilnHome,
      port: 0,
      publicDir: null,
      tokenSecret: "m2-pm-upgrade-secret-0123456789abcd",
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
          worker: {
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            allow_full_access_fallback: false,
          },
        },
      }),
    );

    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-pm-l2",
          title: "重构设置架构",
          space: "local",
          track: "L2",
          workspace_mode: "scratch_dir",
        }),
      }),
    );

    const sseLog: Array<{ type: string; kind?: string; toolName?: string; draftId?: string }> = [];
    const unsubscribe = server.sseHub.subscribe((ev) => {
      if (ev.type === "intake.progress") {
        sseLog.push({
          type: ev.type,
          kind: ev.kind,
          toolName: ev.toolName,
          draftId: ev.draftId,
        });
      }
    });

    const designDoc = [
      "## 1. 目标与用户场景",
      "为本地用户提供可回滚的配置向导。",
      "",
      "## 2. 已确认规则与关键流程 / 边界",
      "- 非法字段回绝并返回 400。",
      "",
      "## 3. 选定落地方案与关键取舍",
      "- 方案 A（推荐）：复用 Zod 契约校验；放弃手写 parser。",
      "",
      "## 4. 范围边界（做什么 / 明确不做什么）",
      "- 只改 CLI 与 store；不做云端同步。",
      "",
      "## 5. 可观察验收场景",
      "- 写入合法 YAML 返回 0，非法字段报错。",
    ].join("\n");

    fakeBackend.enqueueScript(
      [
        { kind: "thinking" },
        { kind: "tool", name: "read_file", target: "packages/cli/src/commands.ts" },
        {
          kind: "message",
          delta: false,
          text: [
            "已先检查现有配置路径并整理出《产品方案》草案（L2 五段式）。",
            "```kiln-draft-patch",
            JSON.stringify({
              title: "本地配置向导与契约校验",
              open_questions: ["是否需要保留旧 YAML 迁移提示？"],
              brief_markdown: designDoc,
              contract: {
                end: "支持向导写入与 Zod 校验",
                accept_cmd: "echo wizard-ok",
                scope: ["workspaces/<新任务>/**"],
              },
            }),
            "```",
          ].join("\n"),
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const chatRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-pm-l2/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "帮我设计一个配置向导方案" }),
      }),
    );
    unsubscribe();

    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      brief_markdown: string;
      draft: { open_questions: string[]; title: string };
    };
    expect(chatJson.draft.title).toBe("本地配置向导与契约校验");
    expect(chatJson.draft.open_questions).toEqual(["是否需要保留旧 YAML 迁移提示？"]);
    expect(chatJson.brief_markdown).toContain("## 5. 可观察验收场景");

    // Verify SSE emitted thinking -> tool -> draft_updated progression
    expect(sseLog.map((s) => s.kind)).toEqual(["thinking", "tool", "draft_updated"]);
    expect(sseLog[1]?.toolName).toBe("read_file");
    expect(sseLog[2]?.toolName).toBe("draft_patch");

    // Verify L2 system prompt enforces 4-step PM workflow & 5-section BRIEF template
    const l2Spec = fakeBackend
      .getRecordedSpecs()
      .find((s) => s.role === "intake" && s.taskId === "d-pm-l2");
    expect(l2Spec?.systemPrompt).toContain("L2 标准交付");
    expect(l2Spec?.systemPrompt).toContain("## 3. 选定落地方案与关键取舍");
    expect(l2Spec?.systemPrompt).toContain("严禁私自调用 commit_card");

    // L1 track draft gets concise L1 guidance & injects persisted BRIEF.md when created fresh
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-pm-l1",
          title: "快速修复文案",
          space: "local",
          track: "L1",
          workspace_mode: "scratch_dir",
          brief_markdown: "## 1. 目标\n调整文案并补单测",
        }),
      }),
    );
    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "L1 方案已精简补全。", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-pm-l1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "补一下契约" }),
      }),
    );
    const l1Spec = fakeBackend
      .getRecordedSpecs()
      .find((s) => s.role === "intake" && s.taskId === "d-pm-l1");
    expect(l1Spec?.systemPrompt).toContain("L1 快车道");
    expect(l1Spec?.systemPrompt).toContain("调整文案并补单测");

    // Commit d-pm-l2 -> orchestrator tick injects full BRIEF.md into worker HANDOFF.md!
    const commitRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-pm-l2/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "t-pm-handoff",
          contract: {
            goal: "本地配置向导与契约校验",
            end: "支持向导写入与 Zod 校验",
            accept_cmd: "echo wizard-ok",
            accept_files_hash: "pending",
            scope: ["workspaces/t-pm-handoff/**"],
            deliver: { mode: "manual", cmd: null },
            human_accept: false,
            external_actions: "ask",
          },
        }),
      }),
    );
    expect(commitRes.status).toBe(201);

    fakeBackend.enqueueScript(
      [
        { kind: "message", text: "done", delta: false },
        { kind: "exit", reason: "completed" },
      ],
      { role: "worker" },
    );
    await server.orchestrator.start();
    await server.orchestrator.wake();
    const handoffPath = server.store.paths.handoffMd("t-pm-handoff", "001-implement");
    await vi.waitFor(() => {
      expect(fs.existsSync(handoffPath)).toBe(true);
    });
    const handoffText = fs.readFileSync(handoffPath, "utf8");
    expect(handoffText).toContain("## 3. 选定落地方案与关键取舍");
    expect(handoffText).toContain("方案 A（推荐）：复用 Zod 契约校验");
  });

  it("exposes Skills/MCP in GET /api/chat/commands, current dir & repo listings in GET /api/spaces/:id/files, injects skill/MCP/task/ledger context, and preserves leading slash", async () => {
    const kilnHome = makeTempDir("kiln-home-cmd-");
    const homeDir = makeTempDir("kiln-ext-home-");
    const repoDir = makeTempDir("kiln-repo-cmd-");
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "kiln@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Kiln"], { cwd: repoDir, stdio: "ignore" });
    fs.mkdirSync(path.join(repoDir, "apps", "web", "src", "components"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "ignored_dir"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "ignored_dir/\n*.log\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "apps", "web", "src", "components", "ChatComposer.tsx"),
      "// tracked\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repoDir, "apps", "web", "package.json"), "{}\n", "utf8");

    // Project skill (overrides any user skill with same name) + project .mcp.json (with secret env that must never leak)
    fs.mkdirSync(path.join(repoDir, ".agents", "skills", "forge-dialogue"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".agents", "skills", "forge-dialogue", "SKILL.md"),
      "---\nname: forge-dialogue\ndescription: 整理并对齐产品设计模型\n---\n\n# 流程\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repoDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          context7: {
            command: "npx",
            args: ["-y", "@upstash/context7-mcp"],
            env: { SECRET_API_KEY: "secret-should-not-leak" },
          },
          kiln: { command: "ignored-kiln" },
        },
      }),
      "utf8",
    );

    execFileSync(
      "git",
      ["add", ".gitignore", "apps/web/package.json", "apps/web/src/components/ChatComposer.tsx"],
      { cwd: repoDir, stdio: "ignore" },
    );
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(
      path.join(repoDir, "apps", "web", "src", "UntrackedGuide.md"),
      "# guide\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repoDir, "ignored_dir", "secret.ts"), "secret\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "debug.log"), "noise\n", "utf8");

    // User open standard & agent skills + agent MCP config + local home dirs (including sensitive dirs to block)
    fs.mkdirSync(path.join(homeDir, ".agents", "skills", "frontend-design"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".agents", "skills", "frontend-design", "SKILL.md"),
      "---\nname: frontend-design\ndescription: 高质感界面设计规范\n---\n\nBody\n",
      "utf8",
    );
    fs.mkdirSync(path.join(homeDir, ".agents", "skills", "forge-dialogue"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".agents", "skills", "forge-dialogue", "SKILL.md"),
      "---\nname: forge-dialogue\ndescription: 用户目录被项目同名技能覆盖\n---\n",
      "utf8",
    );
    fs.mkdirSync(path.join(homeDir, ".pi", "agent", "skills", "pi-only-skill"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "skills", "pi-only-skill", "SKILL.md"),
      "---\nname: pi-only-skill\ndescription: Pi 专属技能\n---\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          linear: { command: "npx", env: { LINEAR_TOKEN: "secret-should-not-leak" } },
          disabled_srv: { command: "noop", disabled: true },
          kiln: { command: "self-kiln" },
        },
      }),
      "utf8",
    );
    fs.mkdirSync(path.join(homeDir, "AI", "Kiln"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, "AI", "Kiln", "README.md"), "# Kiln\n", "utf8");
    fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".ssh", "id_rsa"), "private\n", "utf8");
    fs.mkdirSync(path.join(homeDir, ".jianhe"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".jianhe", "private.md"), "private\n", "utf8");
    fs.mkdirSync(path.join(homeDir, ".hidden_dir"), { recursive: true });

    const receivedMessages: string[] = [];
    const fakeBackend = new FakeBackend();

    const server = new KilndServer({
      kilnHome,
      extensionsHomeDir: homeDir,
      port: 0,
      publicDir: null,
      tokenSecret: "m2-slash-mention-secret-0123456789ab",
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
          resolver: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    server.store.writeSpace({
      schema_version: 1,
      id: "kiln",
      name: "Kiln",
      repo_path: repoDir,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });
    server.store.writeLedger({
      schema_version: 1,
      space: "kiln",
      entries: [
        {
          id: "l-slash-1",
          space: "kiln",
          rule: "禁止新增 UI 组件库依赖",
          source_task_id: "t-base",
          created_at: new Date().toISOString(),
        },
      ],
    });
    const refCreatedAt = new Date().toISOString();
    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-ref-1",
        space: "kiln",
        priority: "P1",
        title: "修复输入框快捷指令",
        track: "L2",
        workspace_mode: "git_worktree",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "支持 / 与 @ 触发",
          end: "单测全绿",
          accept_cmd: "pnpm test",
          accept_files_hash: "pending",
          scope: ["apps/web/**"],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 200000 },
        created_at: refCreatedAt,
        updated_at: refCreatedAt,
      },
      "# Brief",
    );

    // 1. GET /api/chat/commands exposes ONLY Kiln commands + Skills (no agent CLI clutter, no secrets, no skillMdPath) + MCP servers
    const cmdRes = await server.app.request(
      new Request("http://127.0.0.1/api/chat/commands?role=intake&space=kiln"),
    );
    expect(cmdRes.status).toBe(200);
    const cmdText = await cmdRes.text();
    expect(cmdText).not.toContain("SKILL.md");
    expect(cmdText).not.toContain("secret-should-not-leak");
    const cmdJson = JSON.parse(cmdText) as {
      ok: boolean;
      agent: string | null;
      commands: Array<{
        name: string;
        source: string;
        kind: string;
        scope?: string;
        description: string;
      }>;
      mcpServers: Array<{ name: string; scope: string; origin: string }>;
    };
    expect(cmdJson.ok).toBe(true);
    expect(cmdJson.agent).toBe("pi");
    expect(cmdJson.commands.map((c) => c.name)).toEqual([
      "brief",
      "fill",
      "split",
      "new",
      "forge-dialogue",
      "frontend-design",
      "pi-only-skill",
    ]);
    const forgeSkill = cmdJson.commands.find((c) => c.name === "forge-dialogue");
    expect(forgeSkill).toMatchObject({
      source: "skill",
      kind: "skill",
      scope: "project",
      description: "整理并对齐产品设计模型",
    });
    expect(cmdJson.mcpServers).toEqual([
      { name: "context7", scope: "project", origin: ".mcp.json" },
      { name: "linear", scope: "agent", origin: "pi" },
    ]);

    // 2. GET /api/spaces/:id/files lists repo children (with dir drill-down) AND home directory in local mode while guarding secrets
    const filesRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/kiln/files?q=composer"),
    );
    expect(filesRes.status).toBe(200);
    const filesJson = (await filesRes.json()) as {
      rootLabel?: string;
      files: Array<{ path: string; kind: string }>;
    };
    expect(filesJson.rootLabel).toBe("Kiln");
    expect(filesJson.files[0]).toEqual({
      path: "apps/web/src/components/ChatComposer.tsx",
      kind: "file",
    });

    const drillRepoRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/kiln/files?q=apps/web/"),
    );
    const drillRepoJson = (await drillRepoRes.json()) as {
      files: Array<{ path: string; kind: string }>;
    };
    expect(drillRepoJson.files.slice(0, 2)).toEqual([
      { path: "apps/web/src/", kind: "dir" },
      { path: "apps/web/package.json", kind: "file" },
    ]);

    const allFilesRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/kiln/files?limit=50"),
    );
    const allFilesJson = (await allFilesRes.json()) as {
      files: Array<{ path: string; kind: string }>;
    };
    const allPaths = allFilesJson.files.map((f) => f.path);
    expect(allPaths).toContain("apps/web/src/");
    expect(allPaths).toContain("apps/web/src/UntrackedGuide.md");
    expect(allPaths.some((x) => x.includes("secret.ts") || x.includes("debug.log"))).toBe(false);

    const localRootRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/local/files?limit=30"),
    );
    expect(localRootRes.status).toBe(200);
    const localRootJson = (await localRootRes.json()) as {
      rootLabel?: string;
      files: Array<{ path: string; kind: string }>;
    };
    expect(localRootJson.rootLabel).toBe("~");
    expect(localRootJson.files).toEqual([{ path: "~/AI/", kind: "dir" }]);

    const localDrillRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/local/files?q=AI/Kiln/"),
    );
    const localDrillJson = (await localDrillRes.json()) as {
      rootLabel?: string;
      files: Array<{ path: string; kind: string }>;
    };
    expect(localDrillJson.rootLabel).toBe("~/AI/Kiln");
    expect(localDrillJson.files).toEqual([{ path: "~/AI/Kiln/README.md", kind: "file" }]);

    const localHiddenRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/local/files?q=.hidden"),
    );
    expect(((await localHiddenRes.json()) as { files: Array<{ path: string }> }).files).toEqual([
      { path: "~/.hidden_dir/", kind: "dir" },
    ]);

    const localBlockedRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/local/files?q=.ssh/"),
    );
    expect(((await localBlockedRes.json()) as { files: unknown[] }).files).toEqual([]);

    const localEscapeRes = await server.app.request(
      new Request("http://127.0.0.1/api/spaces/local/files?q=../"),
    );
    expect(((await localEscapeRes.json()) as { files: unknown[] }).files).toEqual([]);

    // 3. Create draft and verify Skill SKILL.md injection + @task:/@ledger:/@mcp: expansion
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-slash-1",
          title: "测试技能与 MCP 引用",
          space: "kiln",
          workspace_mode: "git_worktree",
        }),
      }),
    );

    const captureScript = [
      { kind: "message" as const, text: "收到并已处理。", delta: false },
      { kind: "exit" as const, reason: "completed" as const },
    ];
    for (let i = 0; i < 4; i += 1) {
      fakeBackend.enqueueScript(captureScript, (ctx) => {
        if (ctx.runSpec.role !== "intake") return false;
        receivedMessages.push(ctx.message);
        return true;
      });
    }

    // Turn 1 (session start): @task: + @ledger: + @mcp: injects context cleanly
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-slash-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message:
            "结合 @task:t-ref-1 与 @ledger:kiln 与 @mcp:context7 帮我看 @apps/web/src/components/ChatComposer.tsx",
        }),
      }),
    );

    // Turn 2: /compact stays bare
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-slash-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "/compact" }),
      }),
    );

    // Turn 3: skill /forge-dialogue keeps "/" at index 0 while attaching SKILL.md guidance + draft snapshot
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-slash-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "/forge-dialogue 梳理输入交互" }),
      }),
    );

    // Turn 4: Kiln built-in /brief expands to structured PM instruction
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-slash-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "/brief 重点写清键盘交互" }),
      }),
    );

    expect(receivedMessages).toHaveLength(4);
    expect(receivedMessages[0]).toContain("[用户引用上下文:");
    expect(receivedMessages[0]).toContain("修复输入框快捷指令");
    expect(receivedMessages[0]).toContain("禁止新增 UI 组件库依赖");
    expect(receivedMessages[0]).toContain("指定外部 MCP 服务 context7");
    expect(receivedMessages[1]).toBe("/compact");
    expect(receivedMessages[2]?.startsWith("/forge-dialogue 梳理输入交互")).toBe(true);
    expect(receivedMessages[2]).toContain("[调用技能 forge-dialogue：请先只读读取技能说明文件");
    expect(receivedMessages[2]).toContain("SKILL.md");
    expect(receivedMessages[2]).toContain("[当前右侧草稿最新字段:");
    expect(receivedMessages[3]).toContain("生成或更新完整的《产品方案 (BRIEF.md)》");
    expect(receivedMessages[3]).toContain("重点写清键盘交互");
  });

  it("tracks thinking chars and delta message rate.tick for intake PM chat and persists chat usage into todayUsage", async () => {
    expect(approximateCharsTokens(400)).toBe(100);
    expect(approximateCharsTokens(0)).toBe(0);

    const ticks: RateTickPayload[] = [];
    const tracker = new LiveRateTracker({
      windowMs: 2_000,
      tickIntervalMs: 10,
      onTick: (p) => ticks.push(p),
    });
    expect(
      tracker.recordCharDelta({ taskId: "intake:d-unit", chars: 200, timestampMs: 1_000 }),
    ).toBe(50);
    expect(tracker.snapshot(1_200).rates["intake:d-unit"]).toBe(25);
    tracker.stop();

    const kilnHome = makeTempDir("kiln-pm-rate-");
    const fakeBackend = new FakeBackend({ defaultTurnScript: [] });
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      rateWindowMs: 2_000,
      rateTickIntervalMs: 20,
      enableOrchestrator: false,
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          intake: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
        },
      }),
    );
    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-rate-pm",
          title: "PM 实时速度测试",
          space: "local",
        }),
      }),
    );
    expect(draftRes.status).toBe(201);

    fakeBackend.enqueueScript(
      [
        { kind: "thinking", chars: 800, delayMs: 20 },
        { kind: "message", text: "正在分析你的需求…", delta: true, delayMs: 60 },
        {
          kind: "usage",
          turnId: "pm-turn-1",
          inputTokens: 1500,
          cachedInputTokens: 500,
          outputTokens: 320,
        },
        { kind: "exit", reason: "completed" },
      ],
      (ctx) => ctx.runSpec.role === "intake",
    );

    const sseFrames: SseEvent[] = [];
    const unsubscribe = server.sseHub.subscribe((ev) => sseFrames.push(ev));

    try {
      const chatRes = await server.app.request(
        new Request("http://127.0.0.1/api/drafts/d-rate-pm/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "帮我拆解方案" }),
        }),
      );
      if (chatRes.status !== 200) {
        throw new Error(`Unexpected chat status ${chatRes.status}: ${await chatRes.text()}`);
      }
    } finally {
      unsubscribe();
    }

    const rateTicks = sseFrames.filter(
      (ev): ev is Extract<SseEvent, { type: "rate.tick" }> => ev.type === "rate.tick",
    );
    expect(rateTicks.some((t) => (t.rates["intake:d-rate-pm"] ?? 0) > 0)).toBe(true);
    expect(rateTicks.at(-1)?.totals.tokPerSec).toBe(0);
    expect(server.rateTracker.snapshot().tokPerSec).toBe(0);

    const bootRes = await server.app.request(new Request("http://127.0.0.1/api/bootstrap"));
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as {
      todayUsage: {
        totalTokens: number;
        byAgentModel?: Record<string, Record<string, { totalTokens: number }>>;
      };
    };
    expect(boot.todayUsage.totalTokens).toBe(1820);
    expect(boot.todayUsage.byAgentModel?.pi?.["magpie/group/fast"]?.totalTokens).toBe(1820);
  });

  it("supports resolver decision synchronization (wb_plan update_decision & kiln-decision-patch), streams resolve.progress, excludes cache reads from max_tokens_exceeded, and auto-bumps max_tokens on resume", async () => {
    const kilnHome = makeTempDir("kiln-resolve-sync-");
    const fakeBackend = new FakeBackend({ defaultTurnScript: [] });
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      tokenSecret: "m2-resolve-sync-secret-0123456789",
      enableOrchestrator: false,
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: true,
        roles: {
          resolver: {
            backend_id: "fake",
            agent: "pi",
            model: "magpie/group/fast",
            allow_full_access_fallback: false,
          },
        },
      }),
    );

    server.stateMachine.createTask(
      {
        schema_version: 1,
        id: "t-resolve-sync",
        title: "Resolver Sync Task",
        space: "local",
        priority: "P1",
        track: "L2",
        workspace_mode: "host_scoped",
        parent: null,
        depends_on: [],
        contract_version: 1,
        contract: {
          goal: "生成清理清单并执行",
          end: "清单非空",
          accept_cmd: "echo ok",
          accept_files_hash: "sha256:init",
          scope: ["workspaces/t-resolve-sync/**"],
          deliver: { mode: "manual", cmd: null },
          human_accept: false,
          external_actions: "ask",
        },
        limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 250_000 },
        created_at: "2026-11-25T00:00:00.000Z",
        updated_at: "2026-11-25T00:00:00.000Z",
      },
      "# Resolver Sync",
    );

    const initialDecision = {
      id: "dec-max-1",
      task_id: "t-resolve-sync",
      contract_version: 1,
      reason: "max_tokens_exceeded" as const,
      category: "budget" as const,
      question: "任务触发 max_tokens_exceeded，请选择后续处理方式。",
      options: [
        {
          id: "retry_implement",
          label: "退回实施阶段修复",
          action: "resume" as const,
          recommended: true,
        },
        { id: "cancel_task", label: "取消任务", action: "cancel" as const, recommended: false },
      ],
      created_at: "2026-11-25T00:01:00.000Z",
    };
    server.pendingDecisions.set(initialDecision);
    server.stateMachine.requestDecision(
      "t-resolve-sync",
      initialDecision,
      "2026-11-25T00:01:00.000Z",
    );

    // 1. Prompt cache reads (2.8M cached of 2.9M total) are excluded from effective tokens (130k < 250k)
    server.store.recordChatUsage(
      { runId: "run-cache-test", taskId: "t-resolve-sync", stage: "implement" },
      {
        kind: "usage",
        at: "2026-11-25T00:01:30.000Z",
        turnId: "turn-cache-1",
        agent: "codex",
        model: "gpt-5.4",
        inputTokens: 2_900_000,
        cachedInputTokens: 2_800_000,
        outputTokens: 30_000,
        reasoningTokens: 0,
      },
    );
    const countersBefore = (
      server.orchestrator as unknown as {
        computeStageCounters: (
          taskId: string,
          card: TaskCard,
          stage: "implement",
          runId?: string,
        ) => { counters: { totalTokens: number } };
      }
    ).computeStageCounters(
      "t-resolve-sync",
      server.store.readTaskCard("t-resolve-sync")!,
      "implement",
    );
    expect(countersBefore.counters.totalTokens).toBe(130_000);

    // 2. wb_plan(mode: "update_decision") enforces role & task scope, updates pending decision + max_tokens
    const workerToken = server.issueRunToken({
      taskId: "t-resolve-sync",
      runId: "run-w-1",
      role: "worker",
      contractVersion: 1,
    });
    const roleForbidden = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { Authorization: `Bearer ${workerToken}` },
      rawBody: JSON.stringify({
        mode: "update_decision",
        task_id: "t-resolve-sync",
        question: "越权更新",
        options: [{ id: "resume", label: "继续", action: "resume", recommended: true }],
      }),
    });
    expect(roleForbidden.status).toBe(403);
    expect((roleForbidden.body as { code: string }).code).toBe("role_forbidden");

    const intakeToken = server.issueRunToken({
      taskId: "t-resolve-sync",
      runId: "run-in-1",
      role: "intake",
      contractVersion: 1,
    });
    const intakeForbidden = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { Authorization: `Bearer ${intakeToken}` },
      rawBody: JSON.stringify({
        mode: "update_decision",
        task_id: "t-resolve-sync",
        question: "越权更新",
        options: [{ id: "resume", label: "继续", action: "resume", recommended: true }],
      }),
    });
    expect(intakeForbidden.status).toBe(403);
    expect((intakeForbidden.body as { error: string }).error).toBe("role_forbidden");

    const resolverToken = server.issueRunToken({
      taskId: "t-resolve-sync",
      runId: "run-res-1",
      role: "resolver",
      contractVersion: 1,
    });
    const crossTaskForbidden = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { Authorization: `Bearer ${resolverToken}` },
      rawBody: JSON.stringify({
        mode: "update_decision",
        task_id: "t-other-task",
        question: "跨任务更新",
        options: [{ id: "resume", label: "继续", action: "resume", recommended: true }],
      }),
    });
    expect(crossTaskForbidden.status).toBe(403);
    expect((crossTaskForbidden.body as { error: string }).error).toBe("task_scope_forbidden");

    const capturedEvents: SseEvent[] = [];
    const unsubscribe = server.sseHub.subscribe((ev) => {
      capturedEvents.push(ev);
    });
    try {
      const mcpUpdateRes = await server.invokeMcpRpc({
        method: "POST",
        url: "/rpc/mcp/wb_plan",
        headers: { Authorization: `Bearer ${resolverToken}` },
        rawBody: JSON.stringify({
          mode: "update_decision",
          task_id: "t-resolve-sync",
          question: "请确认已商定的恢复方案：",
          options: [
            { id: "opt-a", label: "放宽预算并补全 manifest", action: "resume", recommended: true },
            { id: "opt-b", label: "取消任务", action: "cancel" },
          ],
          resolution_summary: "1. 放宽 max_tokens 到 600000\n2. 退回 implement 补写 manifest",
          max_tokens: 600_000,
        }),
      });
      expect(mcpUpdateRes.status).toBe(200);
      expect(server.store.readTaskCard("t-resolve-sync")?.limits.max_tokens).toBe(600_000);
      expect(server.pendingDecisions.get("t-resolve-sync")?.resolution_summary).toContain(
        "放宽 max_tokens 到 600000",
      );
      expect(server.pendingDecisions.get("t-resolve-sync")?.updated_at).toBeTruthy();

      // 3. sendTaskChat streams resolve.progress (thinking + tool) and applies kiln-decision-patch
      fakeBackend.enqueueScript(
        [
          { kind: "thinking", chars: 200 },
          {
            kind: "tool",
            name: "read_file",
            target: "staged/manifest.json",
          },
          {
            kind: "message",
            text: [
              "已确定最终方案：",
              "1. 恢复方案",
              "方案 A（推荐）：补全 manifest 并重启实施",
              "方案 B：终止任务",
              "```kiln-decision-patch",
              JSON.stringify({
                question: "最终拍板：按方案 A 补全 manifest？",
                options: [
                  {
                    id: "apply-a",
                    label: "按方案 A 补全 manifest",
                    action: "resume",
                    recommended: true,
                  },
                  { id: "cancel", label: "终止任务", action: "cancel" },
                ],
                resolution_summary: "按已讨论方案 A 补全 manifest.json",
                max_tokens: 800_000,
              }),
              "```",
            ].join("\n"),
            delta: false,
          },
          { kind: "exit", reason: "completed" },
        ],
        { role: "resolver" },
      );

      const chatRes = await server.app.request(
        new Request("http://127.0.0.1/api/tasks/t-resolve-sync/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "为什么 manifest 为空？请给出方案并同步右侧拍板" }),
        }),
      );
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        reply: { text: string };
        pendingDecision: { question: string; resolution_summary?: string; updated_at?: string };
        card: { limits: { max_tokens: number } };
      };
      expect(chatJson.card.limits.max_tokens).toBe(800_000);
      expect(chatJson.pendingDecision.question).toBe("最终拍板：按方案 A 补全 manifest？");
      expect(chatJson.pendingDecision.resolution_summary).toBe("按已讨论方案 A 补全 manifest.json");
      expect(chatJson.pendingDecision.updated_at).toBeTruthy();

      const resolveProgressEvents = capturedEvents.filter(
        (ev): ev is Extract<SseEvent, { type: "resolve.progress" }> =>
          ev.type === "resolve.progress",
      );
      expect(resolveProgressEvents.some((e) => e.kind === "thinking")).toBe(true);
      expect(
        resolveProgressEvents.some((e) => e.kind === "tool" && e.toolName === "read_file"),
      ).toBe(true);
      expect(resolveProgressEvents.some((e) => e.kind === "decision_updated")).toBe(true);
    } finally {
      unsubscribe();
    }

    // 4. Resuming a max_tokens_exceeded decision when effectiveTokens >= limits.max_tokens auto-bumps max_tokens
    server.store.recordChatUsage(
      { runId: "run-eff-high", taskId: "t-resolve-sync", stage: "implement" },
      {
        kind: "usage",
        at: "2026-11-25T00:02:00.000Z",
        turnId: "turn-eff-high",
        agent: "codex",
        model: "gpt-5.4",
        inputTokens: 820_000,
        cachedInputTokens: 0,
        outputTokens: 10_000,
        reasoningTokens: 0,
      },
    );
    const decideRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-resolve-sync/decide", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision_id: "dec-max-1",
          option_id: "apply-a",
          note: "按讨论推进",
        }),
      }),
    );
    expect(decideRes.status).toBe(200);
    // effectiveTokens = 130_000 + 830_000 = 960_000 (>= 800_000) -> auto-bumped >= 960_000 + 250_000
    expect(server.store.readTaskCard("t-resolve-sync")!.limits.max_tokens).toBeGreaterThanOrEqual(
      1_210_000,
    );
  });

  it("extracts and persists structured kiln-options for both intake and resolver chats and degrades safely on malformed JSON", async () => {
    const unit = extractChatOptionsFromReply(
      [
        "请确认方案：",
        "```kiln-options",
        JSON.stringify([
          {
            question: "确认继续吗？",
            multiSelect: true,
            options: [
              { key: "a", label: "同意并继续（推荐）", description: "立即执行 v2" },
              { key: "b", label: "我有补充应用名称" },
            ],
          },
        ]),
        "```",
      ].join("\n"),
    );
    expect(unit.displayText).toBe("请确认方案：");
    expect(unit.questions).toEqual([
      {
        number: "1",
        title: "确认继续吗？",
        multi_select: true,
        options: [
          { key: "A", label: "同意并继续", detail: "立即执行 v2", recommended: true },
          { key: "B", label: "我有补充应用名称", needs_input: true },
        ],
      },
    ]);

    const broken = extractChatOptionsFromReply("正文保留\n```kiln-options\n{ bad json }\n```");
    expect(broken.displayText).toBe("正文保留");
    expect(broken.questions).toBeUndefined();

    const kilnHome = makeTempDir("kiln-options-home-");
    const fakeBackend = new FakeBackend({ defaultTurnScript: [] });
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      tokenSecret: "m2-options-sync-secret-0123456789",
      enableOrchestrator: false,
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    await server.start();

    const card: TaskCard = {
      schema_version: 1,
      id: "t-opt-sync",
      title: "结构化选项同步",
      space: "local",
      priority: "P2",
      track: "L2",
      workspace_mode: "scratch_dir",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "验证 resolver kiln-options",
        end: "持久化 questions",
        accept_cmd: "echo ok",
        accept_files_hash: "sha256:init",
        scope: ["staged/**"],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: {
        retries_per_stage: 2,
        review_rounds: 2,
        advisor_calls: 1,
        max_tokens: 250_000,
      },
      created_at: "2026-11-25T10:00:00.000Z",
      updated_at: "2026-11-25T10:00:00.000Z",
    };
    server.stateMachine.createTask(card, "# 结构化选项同步");
    const optDecision = {
      id: "dec-opt-1",
      task_id: "t-opt-sync",
      contract_version: 1,
      reason: "ambiguous_spec" as const,
      category: "decision" as const,
      question: "如何处理？",
      options: [{ id: "opt-1", label: "继续", action: "resume" as const, recommended: true }],
      created_at: "2026-11-25T10:00:01.000Z",
    };
    server.pendingDecisions.set(optDecision);
    server.stateMachine.requestDecision("t-opt-sync", optDecision, "2026-11-25T10:00:01.000Z");

    const rolesCfg = makeRosterFromLegacyRoles({
      schema_version: 1,
      heterogeneous_review: true,
      roles: {
        intake: {
          backend_id: "fake",
          agent: "pi",
          model: "magpie/group/fast",
          allow_full_access_fallback: false,
        },
        resolver: {
          backend_id: "fake",
          agent: "pi",
          model: "magpie/group/fast",
          allow_full_access_fallback: false,
        },
      },
    });
    server.store.writeConfig("roster", rolesCfg);

    // 1. Intake chat strips kiln-options and persists reply.questions
    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ space: "local", workspace_mode: "scratch_dir" }),
      }),
    );
    const { draft } = (await draftRes.json()) as { draft: { id: string } };
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "请确认两个需求细节：",
            "```kiln-options",
            JSON.stringify({
              questions: [
                {
                  number: "1",
                  title: "支持范围",
                  options: [
                    { key: "A", label: "全部范围", recommended: true },
                    { key: "B", label: "仅核心模块" },
                  ],
                },
              ],
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "intake" },
    );

    const intakeRes = await server.app.request(
      new Request(`http://127.0.0.1/api/drafts/${draft.id}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "帮我做个脚本" }),
      }),
    );
    expect(intakeRes.status).toBe(200);
    const intakeJson = (await intakeRes.json()) as {
      reply: { text: string; questions?: unknown[] };
      messages: Array<{ text: string; questions?: unknown[] }>;
    };
    expect(intakeJson.reply.text).toBe("请确认两个需求细节：");
    expect(intakeJson.reply.questions).toHaveLength(1);
    expect(intakeJson.messages.at(-1)?.questions).toHaveLength(1);

    // 2. Resolver chat strips kiln-options and persists reply.questions
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "请审阅契约修订：",
            "```kiln-options",
            JSON.stringify({
              questions: [
                {
                  number: "1",
                  title: "是否确认按契约 v2 继续？",
                  options: [
                    { key: "A", label: "同意并继续", recommended: true },
                    { key: "B", label: "补充例外应用", needs_input: true },
                  ],
                },
              ],
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "resolver" },
    );

    const resolveRes = await server.app.request(
      new Request("http://127.0.0.1/api/tasks/t-opt-sync/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "给出可选方案" }),
      }),
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = (await resolveRes.json()) as {
      reply: { text: string; questions?: unknown[] };
    };
    expect(resolveJson.reply.text).toBe("请审阅契约修订：");
    expect(resolveJson.reply.questions).toHaveLength(1);

    const persistedChat = server.chatEngine.getTaskChatMessages("t-opt-sync");
    expect(persistedChat.at(-1)?.questions).toHaveLength(1);
  });

  it("isolates resolver from wb_plan card creation, guards auto_resume away from deliver, and supersedes waiting approval on contract/decision rework", async () => {
    const kilnHome = makeTempDir("kiln-resolver-supersede-");
    const targetDir = makeTempDir("kiln-host-target-");
    const targetFile = path.join(targetDir, "note.txt");
    fs.writeFileSync(targetFile, "before\n", "utf8");

    const fakeBackend = new FakeBackend({
      backendId: "fake",
      agents: [
        {
          id: "codex",
          label: "Codex",
          capabilities: {
            interactiveChat: true,
            approvals: true,
            mcpInjection: false,
            usageCacheBreakdown: true,
            interrupt: true,
            warmSessionReuse: true,
            contextWindowTelemetry: false,
          },
          modes: [{ id: "auto", label: "Auto" }],
          defaultModeId: "auto",
        },
      ],
    });
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: false,
      tokenSecret: "resolver-supersede-secret-012345",
    });
    servers.push(server);
    server.backendRegistry.register(fakeBackend);
    server.store.writeConfig(
      "roster",
      makeRosterFromLegacyRoles({
        schema_version: 1,
        heterogeneous_review: false,
        roles: {
          resolver: {
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            allow_full_access_fallback: false,
          },
          intake: {
            backend_id: "fake",
            agent: "codex",
            model: "gpt-5.4",
            allow_full_access_fallback: false,
          },
        },
      }),
    );

    const card: TaskCard = {
      schema_version: 1,
      id: "t-host-wait",
      title: "清理本机文件",
      space: "local",
      priority: "P2",
      track: "L2",
      workspace_mode: "host_scoped",
      parent: null,
      depends_on: [],
      contract_version: 1,
      contract: {
        goal: "只做只读盘点，不要删文件",
        end: "审批落盘",
        accept_cmd: "echo ok",
        accept_files_hash: "sha256:host",
        scope: [targetFile],
        deliver: { mode: "manual", cmd: null },
        human_accept: false,
        external_actions: "ask",
      },
      limits: { retries_per_stage: 2, review_rounds: 2, advisor_calls: 1, max_tokens: 100_000 },
      created_at: "2026-11-28T01:00:00.000Z",
      updated_at: "2026-11-28T01:00:00.000Z",
    };
    server.stateMachine.createTask(card, "# Host cleanup");

    // 1. Resolver token cannot invoke wb_plan upsert_draft/commit_card/commit_split_cards
    const resolverToken = server.issueRunToken({
      taskId: card.id,
      runId: "run-resolver-check",
      role: "resolver",
      contractVersion: 1,
    });
    for (const body of [
      { mode: "upsert_draft", draft_id: "d-forbid", title: "Forbidden" },
      {
        mode: "commit_card",
        title: "Forbidden card",
        space: "local",
        priority: "P2",
        track: "L1",
        workspace_mode: "scratch_dir",
        parent: null,
        depends_on: [],
        contract: card.contract,
        brief_markdown: "# Nope",
      },
      {
        mode: "commit_split_cards",
        cards: [
          {
            temp_id: "c1",
            title: "Forbidden split 1",
            space: "local",
            workspace_mode: "scratch_dir",
            contract: card.contract,
            brief_markdown: "# Nope 1",
          },
          {
            temp_id: "c2",
            title: "Forbidden split 2",
            space: "local",
            workspace_mode: "scratch_dir",
            depends_on_temp_ids: ["c1"],
            contract: card.contract,
            brief_markdown: "# Nope 2",
          },
        ],
      },
    ]) {
      const forbidRes = await server.invokeMcpRpc({
        method: "POST",
        url: "/rpc/mcp/wb_plan",
        headers: { Authorization: `Bearer ${resolverToken}` },
        rawBody: JSON.stringify(body),
      });
      expect(forbidRes.status).toBe(403);
      expect((forbidRes.body as { code?: string }).code).toBe("role_forbidden");
    }

    // 2. Put task in host_scoped_approval waiting state with staged files + active host_path_locks
    const stagedDir = server.store.paths.stagedDir(card.id);
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.writeFileSync(path.join(stagedDir, "note.txt"), "after\n", "utf8");
    const stageRes = stageHostScopedChanges(server.store, {
      taskId: card.id,
      contractScope: card.contract.scope,
      stagedFiles: [{ targetPath: targetFile, stagedRelativePath: "note.txt" }],
    });
    expect(stageRes.ok).toBe(true);
    expect(server.store.listHostPathLocks()).toHaveLength(1);

    server.persistRunForDispatch(
      {
        schema_version: 1,
        run_id: "run-host-1",
        task_id: card.id,
        stage: "deliver",
        round: 1,
        role: "worker",
        backend_id: "fake",
        agent: "codex",
        model: "gpt-5.4",
        session_ref: { backendId: "fake", sessionId: "sess-host-1" },
        session_reused: false,
        contract_version: 1,
        started_at: "2026-11-28T01:01:00.000Z",
        input_ref: "host_scoped",
      },
      "001-deliver",
    );
    const workerToken = server.issueRunToken({
      taskId: card.id,
      runId: "run-host-1",
      role: "worker",
      contractVersion: 1,
    });
    const askRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_ask_decision",
      headers: { Authorization: `Bearer ${workerToken}` },
      rawBody: JSON.stringify({
        category: "host_scoped_approval",
        reason: "Awaiting host write approval",
        question: "批准写入宿主机吗？",
        options: [
          { id: "opt-approve", label: "批准", action: "resume", recommended: true },
          { id: "opt-cancel", label: "取消", action: "cancel" },
        ],
      }),
    });
    expect(askRes.status).toBe(200);
    const decId = (askRes.body as { decision: { id: string } }).decision.id;
    expect(decId).toBeTruthy();
    expect(server.store.getTaskIndex(card.id)?.status).toBe("waiting");

    // 3. Guard: auto_resume targeting "deliver" MUST NOT auto-resume or release waiting decision
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "收到，但我尝试直接跳过到 deliver：",
            "```kiln-decision-patch",
            JSON.stringify({
              question: "继续交付？",
              options: [
                {
                  id: "opt-deliver",
                  label: "直接交付",
                  action: "resume",
                  target_stage: "deliver",
                  recommended: true,
                },
              ],
              resolution_summary: "attempt unsafe auto-deliver",
              auto_resume: true,
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "resolver" },
    );

    const guardRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "先别交付" }),
      }),
    );
    expect(guardRes.status).toBe(200);
    const guardJson = (await guardRes.json()) as {
      decisionResolved?: boolean;
      state?: { status?: string; stage?: string };
      pendingDecision?: unknown;
    };
    expect(guardJson.decisionResolved).toBe(false);
    expect(guardJson.state?.status).toBe("waiting");
    expect(guardJson.pendingDecision).toBeTruthy();

    // 4. Updating contract during resolver discussion supersedes pending decision, releases host locks, and queues implement
    fakeBackend.enqueueScript(
      [
        {
          kind: "message",
          text: [
            "已按你的要求改回只读盘点，正在重跑原任务：",
            "```kiln-contract-patch",
            JSON.stringify({
              contract: { goal: "仅生成只读盘点报告，不落盘删除" },
              affected_stages: ["implement"],
              rationale: "用户要求仅只读盘点",
            }),
            "```",
          ].join("\n"),
          delta: false,
        },
        { kind: "exit", reason: "completed" },
      ],
      { role: "resolver" },
    );

    const resolveChatRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "改成只读盘点重跑" }),
      }),
    );
    expect(resolveChatRes.status).toBe(200);
    const resolveChatJson = (await resolveChatRes.json()) as {
      decisionResolved?: boolean;
      state?: { status?: string; stage?: string };
      pendingDecision?: unknown;
      card?: { contract_version: number; contract: { goal: string } };
    };
    expect(resolveChatJson.decisionResolved).toBe(true);
    expect(resolveChatJson.state?.status).toBe("queued");
    expect(resolveChatJson.state?.stage).toBe("implement");
    expect(resolveChatJson.pendingDecision).toBeNull();
    expect(resolveChatJson.card?.contract_version).toBe(2);
    expect(resolveChatJson.card?.contract.goal).toContain("只读盘点");

    server.pendingDecisions.hydrateFromDisk();
    expect(server.pendingDecisions.get(card.id)).toBeNull();
    expect(server.store.listHostPathLocks()).toEqual([]);

    // Survives full SQLite rebuild from disk
    server.store.rebuildIndexFromDisk();
    const rebuilt = server.store.getTaskIndex(card.id);
    expect(rebuilt?.status).toBe("queued");
    expect(rebuilt?.contract_version).toBe(2);
    const rebuiltDetailRes = await server.app.request(
      new Request(`http://127.0.0.1/api/tasks/${card.id}`),
    );
    expect(rebuiltDetailRes.status).toBe(200);
    const rebuiltDetailJson = (await rebuiltDetailRes.json()) as {
      state: { status: string; stage: string; contractVersion: number };
    };
    expect(rebuiltDetailJson.state.stage).toBe("implement");
    expect(rebuiltDetailJson.state.status).toBe("queued");
  });

  it("keeps project draft locked to git_worktree and strips hostTwoPhase fields during wb_plan(upsert_draft)", async () => {
    const kilnHome = makeTempDir("kiln-wbplan-project-");
    const repoDir = makeTempDir("kiln-wbplan-repo-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    const server = new KilndServer({
      kilnHome,
      host: "127.0.0.1",
      port: 0,
      publicDir: null,
      enableOrchestrator: false,
      tokenSecret: "wbplan-project-lock-secret-0123456",
    });
    servers.push(server);
    server.store.writeSpace({
      schema_version: 1,
      id: "demo",
      name: "Demo Repo",
      repo_path: repoDir,
      default_branch: "main",
      copy_untracked: [],
      clone_deps: [],
      freeze_patterns: [],
    });

    const upsertHttpRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-proj-lock",
          space: "demo",
          workspace_mode: "git_worktree",
          intake_open: true,
        }),
      }),
    );
    expect(upsertHttpRes.status).toBe(201);

    const intakeToken = server.issueRunToken({
      taskId: "d-proj-lock",
      runId: "chat-intake-lock",
      role: "intake",
      contractVersion: 1,
    });
    const hostPoisonedWf = {
      schema_version: 1 as const,
      preset: "standard_dev" as const,
      pm_rationale: "Keep standard_dev for demo",
      steps: [
        {
          kind: "loop" as const,
          max_rounds: 3,
          stuck_threshold: 2,
          steps: [
            {
              kind: "agent" as const,
              stage: "implement" as const,
              role: "worker" as const,
              fresh_context: false,
              roster_role: "main_dev",
              rationale: "main_dev implements git_worktree changes",
            },
            { kind: "gate" as const, stage: "verify" as const, check: "full" as const },
            {
              kind: "agent" as const,
              stage: "review" as const,
              role: "reviewer" as const,
              fresh_context: true,
              roster_role: "reviewer",
            },
          ],
        },
        {
          kind: "agent" as const,
          stage: "accept" as const,
          role: "verifier" as const,
          fresh_context: true,
        },
        {
          kind: "command" as const,
          stage: "deliver" as const,
          apply_staged: false,
          run_deliver_cmd: false,
          verify_sha256: false,
          final_accept_gate: true,
        },
      ],
    };

    const rpcRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: {
        Authorization: `Bearer ${intakeToken}`,
        "Content-Type": "application/json",
      },
      rawBody: JSON.stringify({
        mode: "upsert_draft",
        draft_id: "d-proj-lock",
        title: "Add /api/stats",
        space: "local",
        workspace_mode: "host_scoped",
        workflow: hostPoisonedWf,
        contract: {
          goal: "Add stats endpoint",
          end: "npm test passes",
          accept_cmd: "npm test",
          scope: ["src/server.mjs"],
        },
      }),
    });
    expect(rpcRes.status).toBe(200);
    const rpcBody = rpcRes.body as {
      ok: boolean;
      draft: {
        space: string;
        workspace_mode: string;
        workflow: { preset: string; pm_rationale?: string; steps: unknown[] };
      };
    };
    expect(rpcBody.draft.space).toBe("demo");
    expect(rpcBody.draft.workspace_mode).toBe("git_worktree");
    expect(rpcBody.draft.workflow.preset).toBe("standard_dev");
    expect(rpcBody.draft.workflow.pm_rationale).toBe("Keep standard_dev for demo");
    const serializedWf = JSON.stringify(rpcBody.draft.workflow);
    expect(serializedWf).toContain('"check":"full"');
    expect(serializedWf).toContain('"roster_role":"main_dev"');
    expect(serializedWf).toContain('"apply_staged":false');
    expect(serializedWf).toContain('"final_accept_gate":false');
    expect(serializedWf).not.toContain("staged_only");
    expect(serializedWf).not.toContain("dry_run_only");

    // Host preset upsert also degrades safely without host_staged roles
    const hostPresetRpc = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: {
        Authorization: `Bearer ${intakeToken}`,
        "Content-Type": "application/json",
      },
      rawBody: JSON.stringify({
        mode: "upsert_draft",
        draft_id: "d-proj-lock",
        workflow: buildWorkflowPreset("host_op"),
      }),
    });
    expect(hostPresetRpc.status).toBe(200);
    const storedAfter = server.store.readDraft("d-proj-lock")!;
    expect(storedAfter.space).toBe("demo");
    expect(storedAfter.workspace_mode).toBe("git_worktree");
    expect(storedAfter.workflow?.preset).toBe("quick");
  });
});

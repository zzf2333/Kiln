import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendCapabilities, RoleId, RunEvent, SessionRef } from "@kiln/protocol";
import {
  BackendRegistry,
  type BackendRunSpec,
  type ExecutionBackend,
} from "../../backend/index.js";
import { KilndServer } from "../index.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

class FakeChatBackend implements ExecutionBackend {
  readonly backendId = "pi_rpc";
  readonly specs: BackendRunSpec[] = [];

  async listAgents() {
    const caps = await this.capabilities();
    return [
      {
        id: "fake-agent",
        label: "Fake Agent",
        capabilities: caps,
        modes: [],
      },
    ];
  }

  async listModels() {
    return [{ id: "fake-model", label: "Fake Model", thinkingOptions: [] }];
  }

  async capabilities(): Promise<BackendCapabilities> {
    return {
      interactiveChat: true,
      approvals: false,
      mcpInjection: false,
      usageCacheBreakdown: false,
      interrupt: false,
      imageInput: false,
      readOnlySandbox: false,
    };
  }

  async start(spec: BackendRunSpec): Promise<SessionRef> {
    this.specs.push(spec);
    return { backendId: this.backendId, sessionId: `s-${this.specs.length}` };
  }

  async send(): Promise<void> {}

  async *events(): AsyncIterable<RunEvent> {
    yield { kind: "message", at: new Date().toISOString(), text: "已更新单任务方案草稿。" };
    yield { kind: "exit", at: new Date().toISOString(), reason: "completed" };
  }

  onApproval(): () => void {
    return () => {};
  }

  async answer(): Promise<void> {}
  async cancel(): Promise<void> {}
  async probe(ref: SessionRef) {
    return { alive: true, status: "idle" as const, activeTurnId: null, detail: ref.sessionId };
  }
  async liveViewUrl(): Promise<string | null> {
    return null;
  }
  async dispose(): Promise<void> {}
}

describe("v0.0.11 single-task intake & MCP confirmation boundary", () => {
  it("hard-blocks MCP wb_plan commit_card & commit_split_cards with 403 human_confirmation_required", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-intake-guard-"));
    tempDirs.push(root);
    const kilnHome = path.join(root, "kiln-home");
    const fakeBackend = new FakeChatBackend();
    const registry = new BackendRegistry();
    registry.register(fakeBackend, { replace: true });

    const server = new KilndServer({
      kilnHome,
      port: 0,
      backendRegistry: registry,
    });
    cleanups.push(async () => {
      await server.stop();
    });
    await server.app.request(
      new Request("http://127.0.0.1/api/settings/providers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providers: [
            {
              id: "pi-fake",
              adapter: "pi_rpc",
              command: "node",
              args: [],
              enabled: true,
              models: ["fake-model"],
            },
          ],
          defaults: {
            intake: { provider: "pi-fake", model: "fake-model" },
          },
        }),
      }),
    );

    const draftRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "d-guard-1",
          space: "local",
          title: "Single-task requirement",
          workspace_mode: "scratch_dir",
          contract: {
            goal: "Build single task",
            end: "Feature ready",
            accept_cmd: "echo ok",
            accept_files_hash: "pending",
            scope: ["out.txt"],
            deliver: { mode: "manual", cmd: null },
          },
        }),
      }),
    );
    expect(draftRes.status).toBe(201);

    const intakeToken = server.issueRunToken({
      taskId: "d-guard-1",
      runId: "r-intake-guard",
      role: "intake" satisfies RoleId,
      contractVersion: 1,
    });

    // 1. upsert_draft remains permitted
    const upsertRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { authorization: `Bearer ${intakeToken}` },
      rawBody: JSON.stringify({
        mode: "upsert_draft",
        draft_id: "d-guard-1",
        title: "Single-task requirement (refined)",
      }),
    });
    expect(upsertRes.status).toBe(200);

    // 2. commit_card is hard-blocked with 403 human_confirmation_required
    const commitCardRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { authorization: `Bearer ${intakeToken}` },
      rawBody: JSON.stringify({
        mode: "commit_card",
        draft_id: "d-guard-1",
        title: "Unauthorized auto task",
        space: "local",
        workspace_mode: "scratch_dir",
        contract: {
          goal: "Auto",
          end: "Auto",
          accept_cmd: "echo ok",
          accept_files_hash: "sha256:auto",
          scope: ["out.txt"],
          deliver: { mode: "manual", cmd: null },
        },
        brief_markdown: "# Auto",
      }),
    });
    expect(commitCardRes.status).toBe(403);
    expect((commitCardRes.body as { error?: string }).error).toBe("human_confirmation_required");

    // 3. commit_split_cards is also hard-blocked with 403 human_confirmation_required
    const splitRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { authorization: `Bearer ${intakeToken}` },
      rawBody: JSON.stringify({
        mode: "commit_split_cards",
        draft_id: "d-guard-1",
        cards: [
          {
            temp_id: "s1",
            title: "Slice 1",
            space: "local",
            workspace_mode: "scratch_dir",
            contract: {
              goal: "g1",
              end: "e1",
              accept_cmd: "echo ok",
              accept_files_hash: "pending",
              scope: ["a.txt"],
              deliver: { mode: "manual", cmd: null },
            },
            brief_markdown: "# S1",
          },
          {
            temp_id: "s2",
            title: "Slice 2",
            space: "local",
            workspace_mode: "scratch_dir",
            depends_on_temp_ids: ["s1"],
            contract: {
              goal: "g2",
              end: "e2",
              accept_cmd: "echo ok",
              accept_files_hash: "pending",
              scope: ["b.txt"],
              deliver: { mode: "manual", cmd: null },
            },
            brief_markdown: "# S2",
          },
        ],
      }),
    });
    expect(splitRes.status).toBe(403);
    expect((splitRes.body as { error?: string }).error).toBe("human_confirmation_required");

    // Draft stays intact & 0 tasks were created
    expect(server.store.listTasks()).toHaveLength(0);
    expect(server.store.readDraft("d-guard-1")?.title).toBe("Single-task requirement (refined)");

    // 4. Explicit human HTTP commit creates 1 task cleanly
    const httpCommit = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-guard-1/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ brief_markdown: "# Confirmed single task" }),
      }),
    );
    expect(httpCommit.status).toBe(201);
    const createdTasks = server.store.listTasks();
    expect(createdTasks).toHaveLength(1);
    const committedId = createdTasks[0]!.id;

    // 4b. Resolver calling wb_plan(update_decision) even with extra auto_resume: true NEVER resolves or wakes waiting task
    server.store.appendStateEvent(committedId, {
      type: "running",
      at: "2026-12-04T00:01:00Z",
      stage: "implement",
      round: 1,
      run_id: "run-wait-1",
    });
    server.stateMachine.requestDecision(
      committedId,
      {
        id: "dec-guard-1",
        task_id: committedId,
        run_id: "run-wait-1",
        contract_version: 1,
        reason: "needs human",
        category: "scope",
        question: "Confirm path?",
        options: [
          {
            id: "opt-resume",
            label: "Resume implement",
            action: "resume",
            target_stage: "implement",
            recommended: true,
          },
        ],
        created_at: "2026-12-04T00:02:00Z",
      },
      "2026-12-04T00:02:00Z",
    );
    server.pendingDecisions.set({
      id: "dec-guard-1",
      task_id: committedId,
      run_id: "run-wait-1",
      contract_version: 1,
      reason: "needs human",
      category: "scope",
      question: "Confirm path?",
      options: [
        {
          id: "opt-resume",
          label: "Resume implement",
          action: "resume",
          target_stage: "implement",
          recommended: true,
        },
      ],
      created_at: "2026-12-04T00:02:00Z",
    });
    const resolverToken = server.issueRunToken({
      taskId: committedId,
      runId: "run-res-guard",
      role: "resolver" satisfies RoleId,
      contractVersion: 1,
    });
    const updateDecRes = await server.invokeMcpRpc({
      method: "POST",
      url: "/rpc/mcp/wb_plan",
      headers: { authorization: `Bearer ${resolverToken}` },
      rawBody: JSON.stringify({
        mode: "update_decision",
        task_id: committedId,
        question: "Updated question waiting for human click",
        options: [
          {
            id: "opt-resume",
            label: "Resume implement",
            action: "resume",
            target_stage: "implement",
            recommended: true,
          },
        ],
        resolution_summary: "Prepared options only",
        auto_resume: true,
      }),
    });
    expect(updateDecRes.status).toBe(200);
    expect((updateDecRes.body as { decisionResolved?: boolean }).decisionResolved).toBe(false);
    expect(server.store.getTaskIndex(committedId)?.status).toBe("waiting");
    expect(server.pendingDecisions.get(committedId)?.question).toBe(
      "Updated question waiting for human click",
    );

    // 5. Verify intake prompt instructs single-task workflow & omits split instructions
    await server.app.request(
      new Request("http://127.0.0.1/api/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "d-prompt-1", space: "local", title: "Prompt check" }),
      }),
    );
    const chatRes = await server.app.request(
      new Request("http://127.0.0.1/api/drafts/d-prompt-1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "这个需求比较大，帮我规划一下" }),
      }),
    );
    expect(chatRes.status).toBe(200);
    expect(fakeBackend.specs.length).toBeGreaterThan(0);
    const sys = fakeBackend.specs[0]!.systemPrompt;
    expect(sys).toContain("严禁私自调用 commit_card");
    expect(sys).toContain("1 个需求始终只对应 1 张任务卡");
    expect(sys).not.toContain("commit_split_cards");
    expect(sys).not.toContain("kiln-split-cards");
  });
});

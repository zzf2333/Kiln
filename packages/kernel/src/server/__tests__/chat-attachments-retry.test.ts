import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftCardSchema, buildWorkflowPreset } from "@kiln/protocol";
import { BackendRegistry, FakeBackend, type BackendAgentDescriptor } from "../../backend/index.js";
import { KilnStore } from "../../store/index.js";
import { saveDraftAttachment } from "../attachments.js";
import { KilnChatEngine } from "../chat.js";
import { PendingDecisionStore } from "../pending-decisions.js";
import { SseHub } from "../sse.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const CODEX_IMAGE_AGENT: BackendAgentDescriptor = {
  id: "codex",
  label: "Codex",
  capabilities: {
    interactiveChat: true,
    approvals: true,
    mcpInjection: false,
    usageCacheBreakdown: true,
    interrupt: true,
    imageInput: true,
    warmSessionReuse: false,
  },
  modes: [{ id: "auto", label: "Auto" }],
  defaultModeId: "auto",
};

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe("KilnChatEngine draft attachment retry & session lifecycle", () => {
  it("does not persist user attachments or session_ref on failed turns, preserves image delivery on retry, and cancels stale session when attachments change", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-chat-att-retry-"));
    tempDirs.push(home);
    const store = new KilnStore({ kilnHome: home });
    const fakeBackend = new FakeBackend({
      backendId: "fake",
      agents: [CODEX_IMAGE_AGENT],
    });
    const cancelSpy = vi.spyOn(fakeBackend, "cancel");
    const registry = new BackendRegistry();
    registry.register(fakeBackend);

    const chat = new KilnChatEngine({
      store,
      backendRegistry: registry,
      pendingDecisions: new PendingDecisionStore(store),
      socketPath: store.paths.kilndSock,
      issueRunToken: () => "tok-att-retry",
      sseHub: new SseHub(),
    });

    const draft = DraftCardSchema.parse({
      schema_version: 1,
      id: "d-att-retry",
      title: "截图重试测试",
      space: "local",
      priority: "P2",
      track: "L2",
      workspace_mode: "scratch_dir",
      workflow: buildWorkflowPreset("quick"),
      depends_on: [],
      created_at: "2026-12-08T02:00:00.000Z",
      updated_at: "2026-12-08T02:00:00.000Z",
    });
    store.writeDraft(draft);

    const { attachment: att1 } = saveDraftAttachment(store, draft.id, {
      filename: "shot1.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });

    // 1. First turn fails asynchronously -> nothing persisted to chat NDJSON or draft.session_ref, failed session cancelled
    fakeBackend.enqueueScript([{ kind: "exit", reason: "failed", detail: "transient rate limit" }]);
    await expect(chat.sendDraftChat(draft.id, "请分析第一张图")).rejects.toThrow(
      /transient rate limit/,
    );
    expect(chat.getDraftChatMessages(draft.id)).toEqual([]);
    expect(store.readDraft(draft.id)?.session_ref).toBeUndefined();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy.mock.calls[0]?.[0]?.sessionId).toBeTruthy();
    expect(fakeBackend.getRecordedSpecs()).toHaveLength(1);
    expect(fakeBackend.getRecordedSpecs()[0]?.attachments).toHaveLength(1);

    // 2. Retry succeeds -> starts fresh session with att1 still attached and persists user message with att1
    fakeBackend.enqueueScript([
      { kind: "message", text: "已收到第一张截图。" },
      { kind: "exit", reason: "completed" },
    ]);
    const res1 = await chat.sendDraftChat(draft.id, "重试请分析第一张图");
    expect(fakeBackend.getRecordedSpecs()).toHaveLength(2);
    expect(fakeBackend.getRecordedSpecs()[1]?.attachments).toHaveLength(1);
    expect(fakeBackend.getRecordedSends()).toHaveLength(0);
    expect(res1.messages.filter((m) => m.who === "me")).toHaveLength(1);
    expect(res1.messages.find((m) => m.who === "me")?.attachments?.map((a) => a.id)).toEqual([
      att1.id,
    ]);
    const sessionRefAfterTurn1 = store.readDraft(draft.id)?.session_ref;
    expect(sessionRefAfterTurn1?.meta?.kiln_chat_attachments_sig).toContain(att1.id);

    // 3. Follow-up text-only turn reuses session via send() and does not duplicate att1 onto Turn 2
    fakeBackend.enqueueScript([
      { kind: "message", text: "文字补充已收到。" },
      { kind: "exit", reason: "completed" },
    ]);
    const res2 = await chat.sendDraftChat(draft.id, "补充说明");
    expect(fakeBackend.getRecordedSpecs()).toHaveLength(2);
    expect(fakeBackend.getRecordedSends()).toHaveLength(1);
    const meMsgs2 = res2.messages.filter((m) => m.who === "me");
    expect(meMsgs2).toHaveLength(2);
    expect(meMsgs2[1]?.attachments).toBeUndefined();

    // 4. Upload second image -> attachmentsSig changes, cancels old session before starting new session, records only att2 on Turn 3
    const { attachment: att2 } = saveDraftAttachment(store, draft.id, {
      filename: "shot2.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    fakeBackend.enqueueScript([
      { kind: "message", text: "已收到第二张截图。" },
      { kind: "exit", reason: "completed" },
    ]);
    const res3 = await chat.sendDraftChat(draft.id, "再看第二张图");
    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(cancelSpy).toHaveBeenNthCalledWith(2, sessionRefAfterTurn1);
    expect(fakeBackend.getRecordedSpecs()).toHaveLength(3);
    expect(fakeBackend.getRecordedSpecs()[2]?.attachments).toHaveLength(2);
    const meMsgs3 = res3.messages.filter((m) => m.who === "me");
    expect(meMsgs3).toHaveLength(3);
    expect(meMsgs3[2]?.attachments?.map((a) => a.id)).toEqual([att2.id]);
  });
});

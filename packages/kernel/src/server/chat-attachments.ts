import { z } from "zod";
import {
  ChatOptionQuestionSchema,
  DraftCardSchema,
  TaskAttachmentSchema,
  type RunEvent,
  type SessionRef,
  type TaskAttachment,
} from "@kiln/protocol";
import type { KilnStore } from "../store/index.js";
import type { SseHub } from "./sse.js";

export const ChatMessageRecordSchema = z.object({
  id: z.string().min(1).optional(),
  role: z.enum(["user", "assistant", "system", "tool"]).optional(),
  who: z.enum(["me", "agent", "tool"]).optional(),
  name: z.string().optional(),
  text: z.string(),
  at: z.string().min(1).optional(),
  toolName: z.string().optional(),
  questions: z.array(ChatOptionQuestionSchema).min(1).optional(),
  attachments: z.array(TaskAttachmentSchema).optional(),
});
export type ChatMessageRecord = z.infer<typeof ChatMessageRecordSchema>;

/**
 * Returns draft attachments that have not yet been recorded on any prior user turn in `history`.
 */
export function selectUnsentTurnAttachments(
  draftAttachments: readonly TaskAttachment[] | undefined,
  history: readonly ChatMessageRecord[],
): TaskAttachment[] {
  if (!draftAttachments || draftAttachments.length === 0) {
    return [];
  }
  const sentIds = new Set<string>();
  for (const msg of history) {
    if (msg.who !== "me" && msg.role !== "user") continue;
    for (const att of msg.attachments ?? []) {
      sentIds.add(att.id);
    }
  }
  return draftAttachments.filter((att) => !sentIds.has(att.id));
}

/**
 * Computes a stable order-independent signature for draft attachments to drive intake session reuse.
 */
export function computeAttachmentsSignature(
  draftAttachments: readonly TaskAttachment[] | undefined,
): string {
  return (draftAttachments ?? [])
    .map((a) => `${a.id}:${a.sha256}`)
    .sort()
    .join(",");
}

/**
 * Formats the draft attachment list section for the intake system prompt.
 */
export function formatDraftAttachmentsPromptSection(
  draftAttachments: readonly TaskAttachment[] | undefined,
): string {
  if (!draftAttachments || draftAttachments.length === 0) {
    return "";
  }
  return `当前草稿附件截图 (${draftAttachments.length})：\n${draftAttachments
    .map((a) => `- ${a.filename} (${a.mime_type}, ${a.size_bytes} bytes, rel_path=${a.rel_path})`)
    .join("\n")}`;
}

export function tagDraftChatSessionRef(
  sessionRef: SessionRef,
  meta: {
    agent: string;
    model: string;
    space: string;
    cwd: string;
    attachmentsSig: string;
  },
): SessionRef {
  return {
    ...sessionRef,
    meta: {
      ...sessionRef.meta,
      kiln_chat_agent: meta.agent,
      kiln_chat_model: meta.model,
      kiln_chat_space: meta.space,
      kiln_chat_cwd: meta.cwd,
      kiln_chat_attachments_sig: meta.attachmentsSig,
    },
  };
}

export function persistDraftSessionRefIfPresent(
  store: KilnStore,
  draftId: string,
  sessionRef: SessionRef,
): void {
  const latest = store.readDraft(draftId);
  if (!latest) return;
  store.writeDraft(
    DraftCardSchema.parse({
      ...latest,
      intake_open: true,
      session_ref: sessionRef,
      updated_at: new Date().toISOString(),
    }),
  );
}

export function createIntakeProgressHandler(
  sseHub: SseHub | undefined,
  draftId: string,
  isProjectRepo: boolean,
): (ev: RunEvent) => void {
  let lastProgressKind: "thinking" | "tool" | null = null;
  return (ev: RunEvent) => {
    if (!sseHub) return;
    if (ev.kind === "thinking") {
      if (lastProgressKind === "thinking") return;
      lastProgressKind = "thinking";
      sseHub.publish({
        type: "intake.progress",
        draftId,
        kind: "thinking",
        text: isProjectRepo ? "正在分析项目结构与方案可行性…" : "正在梳理需求并整理方案…",
        at: ev.at,
      });
    } else if (ev.kind === "tool") {
      lastProgressKind = "tool";
      sseHub.publish({
        type: "intake.progress",
        draftId,
        kind: "tool",
        toolName: ev.name,
        text: ev.target ? `正在读取/调用 ${ev.name} · ${ev.target}` : `正在调用 ${ev.name}`,
        at: ev.at,
      });
    }
  };
}

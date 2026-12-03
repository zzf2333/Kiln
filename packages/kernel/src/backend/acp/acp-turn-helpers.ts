import fs from "node:fs";
import type { ContentBlock, SessionNotification } from "@agentclientprotocol/sdk";
import { MAX_ATTACHMENT_BYTES } from "@kiln/protocol";
import type { TurnEventQueue } from "../stdio-rpc.js";
import type { RunAttachmentInput } from "../types.js";
import { createContextWindowEvent } from "../usage-normalizer.js";

/**
 * Builds ACP prompt content blocks including image attachments when supported.
 */
export function buildAcpPromptBlocks(
  promptText: string,
  imageInputSupported: boolean,
  attachments?: readonly RunAttachmentInput[],
): ContentBlock[] {
  const blocks: ContentBlock[] = [{ type: "text", text: promptText }];
  if (!attachments || attachments.length === 0 || !imageInputSupported) {
    return blocks;
  }

  for (const att of attachments) {
    try {
      const st = fs.statSync(att.path);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) {
        continue;
      }
      const data = fs.readFileSync(att.path).toString("base64");
      blocks.push({
        type: "image",
        mimeType: att.mimeType,
        data,
      });
    } catch {
      // Ignore unreadable attachment files so text execution still proceeds.
    }
  }
  return blocks;
}

/**
 * Translates an ACP `session/update` notification into normalized Kiln `RunEvent`s.
 */
export function pushAcpSessionNotification(
  queue: TurnEventQueue,
  notification: SessionNotification,
): void {
  const update = notification.update as unknown as Record<string, unknown> | undefined;
  if (!update) {
    return;
  }
  const kind = String(update.sessionUpdate ?? "");
  const at = new Date().toISOString();

  switch (kind) {
    case "agent_message_chunk": {
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      if (content?.type === "text" && typeof content.text === "string" && content.text.length > 0) {
        queue.push({ kind: "message", at, text: content.text, delta: true });
      }
      break;
    }
    case "agent_thought_chunk": {
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      const chars = typeof content?.text === "string" ? content.text.length : 0;
      queue.push(chars > 0 ? { kind: "thinking", at, chars } : { kind: "thinking", at });
      break;
    }
    case "tool_call":
    case "tool_call_update": {
      const title = typeof update.title === "string" ? update.title : undefined;
      const name = typeof update.name === "string" ? update.name : (title ?? "tool");
      const locations = Array.isArray(update.locations) ? update.locations : [];
      const firstPath =
        locations[0] && typeof (locations[0] as { path?: unknown }).path === "string"
          ? (locations[0] as { path: string }).path
          : undefined;
      if (kind === "tool_call") {
        queue.push({
          kind: "tool",
          at,
          name,
          ...(firstPath ? { target: firstPath } : {}),
        });
      }
      const toolKind = typeof update.kind === "string" ? update.kind.toLowerCase() : "";
      const status = typeof update.status === "string" ? update.status.toLowerCase() : "";
      if ((toolKind === "edit" || toolKind === "write") && status === "completed" && firstPath) {
        queue.push({ kind: "file_write", at, path: firstPath });
      }
      break;
    }
    case "usage_update": {
      // P3 invariant: live usage_update ONLY emits context_window occupancy, NEVER usage_turns billing.
      const used = typeof update.used === "number" ? update.used : undefined;
      const size = typeof update.size === "number" ? update.size : undefined;
      if (used !== undefined && size !== undefined && size > 0) {
        queue.push(createContextWindowEvent(used, size, at));
      }
      break;
    }
    default:
      break;
  }
}

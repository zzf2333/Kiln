import fs from "node:fs";
import {
  MAX_ATTACHMENT_BYTES,
  type AttachmentMimeType,
  type ReasoningEffort,
} from "@kiln/protocol";
import type { RunAttachmentInput } from "./types.js";

export type CodexUserInput = { type: "text"; text: string } | { type: "localImage"; path: string };

export type ClaudeUserContentBlock =
  | {
      type: "image";
      source: {
        type: "base64";
        media_type: AttachmentMimeType;
        data: string;
      };
    }
  | { type: "text"; text: string };

export type PiPromptPayload = {
  type: "prompt";
  message: string;
  images?: Array<{
    type: "image";
    data: string;
    mimeType: AttachmentMimeType;
  }>;
};

/**
 * Filters attachment inputs to readable regular files within `MAX_ATTACHMENT_BYTES`.
 */
export function filterValidImageAttachments(
  attachments?: readonly RunAttachmentInput[],
): RunAttachmentInput[] {
  if (!attachments || attachments.length === 0) {
    return [];
  }
  const valid: RunAttachmentInput[] = [];
  for (const att of attachments) {
    try {
      const st = fs.statSync(att.path);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) {
        continue;
      }
      valid.push(att);
    } catch {
      // Skip unreadable attachment files so text turns still proceed.
    }
  }
  return valid;
}

function readAttachmentWithinLimit(filePath: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_ATTACHMENT_BYTES) {
      return null;
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset <= 0 || offset > MAX_ATTACHMENT_BYTES) {
      return null;
    }
    if (offset === MAX_ATTACHMENT_BYTES) {
      const probe = Buffer.allocUnsafe(1);
      if (fs.readSync(fd, probe, 0, 1, offset) > 0) {
        return null;
      }
    }
    return offset === buf.length ? buf : buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore fd close error on read-only stream.
      }
    }
  }
}

/**
 * Reads valid image attachments as raw base64 strings using fd-bounded reads.
 */
export function readValidAttachmentsBase64(
  attachments?: readonly RunAttachmentInput[],
): Array<RunAttachmentInput & { data: string }> {
  const valid = filterValidImageAttachments(attachments);
  if (valid.length === 0) {
    return [];
  }
  const out: Array<RunAttachmentInput & { data: string }> = [];
  for (const att of valid) {
    const buf = readAttachmentWithinLimit(att.path);
    if (buf) {
      out.push({ ...att, data: buf.toString("base64") });
    }
  }
  return out;
}

/**
 * Builds Codex `turn/start` `UserInput[]` items with `localImage` blocks for valid files.
 */
export function buildCodexTurnInput(
  promptText: string,
  attachments?: readonly RunAttachmentInput[],
): CodexUserInput[] {
  const valid = filterValidImageAttachments(attachments);
  const input: CodexUserInput[] = [{ type: "text", text: promptText }];
  for (const att of valid) {
    input.push({ type: "localImage", path: att.path });
  }
  return input;
}

/**
 * Builds Claude CLI `stream-json` user `message.content`, keeping plain string when no images exist.
 */
export function buildClaudeUserContent(
  promptText: string,
  attachments?: readonly RunAttachmentInput[],
): string | ClaudeUserContentBlock[] {
  const encoded = readValidAttachmentsBase64(attachments);
  if (encoded.length === 0) {
    return promptText;
  }
  const blocks: ClaudeUserContentBlock[] = encoded.map((att) => ({
    type: "image",
    source: {
      type: "base64",
      media_type: att.mimeType,
      data: att.data,
    },
  }));
  blocks.push({ type: "text", text: promptText });
  return blocks;
}

/**
 * Builds Pi RPC `prompt` command payload with `images[]` when valid attachments are attached.
 */
export function buildPiPromptPayload(
  promptText: string,
  attachments?: readonly RunAttachmentInput[],
): PiPromptPayload {
  const encoded = readValidAttachmentsBase64(attachments);
  if (encoded.length === 0) {
    return { type: "prompt", message: promptText };
  }
  return {
    type: "prompt",
    message: promptText,
    images: encoded.map((att) => ({
      type: "image" as const,
      data: att.data,
      mimeType: att.mimeType,
    })),
  };
}

export const GRANULAR_APPROVAL_POLICY = {
  granular: {
    mcp_elicitations: true,
    rules: false,
    sandbox_approval: false,
    request_permissions: false,
    skill_approval: false,
  },
} as const;

export function buildCodexThreadParams(params: {
  threadId?: string;
  cwd: string;
  model: string;
  isReadOnly: boolean;
  mcpServersConfig: Record<string, unknown>;
}) {
  return {
    ...(params.threadId ? { threadId: params.threadId, excludeTurns: true } : { ephemeral: false }),
    cwd: params.cwd,
    model: params.model,
    approvalPolicy: GRANULAR_APPROVAL_POLICY,
    sandbox: params.isReadOnly ? "read-only" : "workspace-write",
    ...(Object.keys(params.mcpServersConfig).length > 0
      ? { config: { mcp_servers: params.mcpServersConfig } }
      : {}),
  };
}

export function buildCodexTurnStartParams(params: {
  threadId: string;
  promptText: string;
  attachments?: readonly RunAttachmentInput[];
  reasoningEffort?: ReasoningEffort;
  isReadOnly: boolean;
  allowedWriteRoots?: readonly string[];
  cwd: string;
}) {
  return {
    threadId: params.threadId,
    input: buildCodexTurnInput(params.promptText, params.attachments),
    ...(params.reasoningEffort ? { effort: params.reasoningEffort } : {}),
    approvalPolicy: GRANULAR_APPROVAL_POLICY,
    sandboxPolicy: params.isReadOnly
      ? { type: "readOnly" as const, networkAccess: false }
      : {
          type: "workspaceWrite" as const,
          writableRoots: params.allowedWriteRoots?.length
            ? [...params.allowedWriteRoots]
            : [params.cwd],
          networkAccess: false,
        },
  };
}

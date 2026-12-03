import type { Context } from "hono";
import { z } from "zod";
import { MAX_ATTACHMENT_UPLOAD_BODY_BYTES } from "./attachments.js";
import { ServerHttpError } from "./errors.js";

const AttachmentJsonUploadSchema = z.object({
  filename: z.string().trim().min(1),
  mime_type: z.string().trim().min(1),
  data_base64: z.string().min(1),
});

export async function readAttachmentUploadPayload(
  c: Context,
): Promise<{ filename: string; mimeType: string; bytes: Buffer }> {
  const rawLen = c.req.header("content-length");
  if (rawLen && /^\d+$/.test(rawLen.trim())) {
    const contentLen = Number.parseInt(rawLen.trim(), 10);
    if (contentLen > MAX_ATTACHMENT_UPLOAD_BODY_BYTES) {
      throw new ServerHttpError(413, {
        error: "payload_too_large",
        message: `Attachment upload exceeds ${MAX_ATTACHMENT_UPLOAD_BODY_BYTES} bytes`,
      });
    }
  }

  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.raw.formData();
    const fileEntry = form.get("file");
    if (!fileEntry || typeof fileEntry === "string") {
      throw new ServerHttpError(400, {
        error: "invalid_request",
        message: 'Multipart form upload requires a binary "file" field',
      });
    }
    if (fileEntry.size > MAX_ATTACHMENT_UPLOAD_BODY_BYTES) {
      throw new ServerHttpError(413, {
        error: "attachment_too_large",
        message: `Uploaded file exceeds ${MAX_ATTACHMENT_UPLOAD_BODY_BYTES} bytes`,
      });
    }
    const buf = Buffer.from(await fileEntry.arrayBuffer());
    return {
      filename: fileEntry.name || "screenshot.png",
      mimeType: fileEntry.type || "application/octet-stream",
      bytes: buf,
    };
  }

  const rawText = await c.req.text();
  if (Buffer.byteLength(rawText, "utf8") > MAX_ATTACHMENT_UPLOAD_BODY_BYTES) {
    throw new ServerHttpError(413, {
      error: "payload_too_large",
      message: `Attachment upload exceeds ${MAX_ATTACHMENT_UPLOAD_BODY_BYTES} bytes`,
    });
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText) as unknown;
  } catch {
    throw new ServerHttpError(400, {
      error: "invalid_json",
      message: "Request body must be valid JSON",
    });
  }
  const parsed = AttachmentJsonUploadSchema.parse(rawJson);
  const cleanedB64 = parsed.data_base64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedB64) || cleanedB64.length % 4 !== 0) {
    throw new ServerHttpError(400, {
      error: "invalid_request",
      message: "data_base64 must be valid base64",
    });
  }
  return {
    filename: parsed.filename,
    mimeType: parsed.mime_type,
    bytes: Buffer.from(cleanedB64, "base64"),
  };
}

import type { ChatMessage, TaskAttachment } from "../api/types";
import type { IntakeReadinessDiagnosis } from "./readiness";

export function collectSentAttachmentIds(messages: readonly ChatMessage[]): Set<string> {
  const sent = new Set<string>();
  for (const msg of messages) {
    if (msg.who !== "me" && msg.role !== "user") continue;
    for (const att of msg.attachments ?? []) {
      sent.add(att.id);
    }
  }
  return sent;
}

export function selectPendingIntakeAttachments(
  attachments: readonly TaskAttachment[],
  messages: readonly ChatMessage[],
): TaskAttachment[] {
  if (attachments.length === 0) return [];
  const sent = collectSentAttachmentIds(messages);
  return attachments.filter((att) => !sent.has(att.id));
}

export function stripFailedUserMsgAttachments(
  messages: readonly ChatMessage[],
  failedMsgId: string,
): ChatMessage[] {
  return messages.map((msg) => {
    if (msg.id !== failedMsgId || !msg.attachments) return msg;
    const { attachments: _omit, ...rest } = msg;
    return rest;
  });
}

export function buildIntakeSendErrorMessage(
  err: unknown,
  authMode: string,
  readiness: IntakeReadinessDiagnosis,
  retryText: string,
): ChatMessage {
  const errAction =
    readiness.status === "blocked"
      ? readiness.primaryAction
      : {
          view: (authMode === "local" ? "settings_providers" : "lineup") as
            | "settings_providers"
            | "lineup",
          label: authMode === "local" ? "前往设置 → Providers 订阅底座" : "前往工作流配置",
        };
  const rawErrText = err instanceof Error ? err.message : "";
  const errHint = rawErrText
    ? `对话请求未完成（${rawErrText}）。${
        readiness.status === "blocked"
          ? readiness.description
          : "你可以前往接入或检查可用底座，或直接在右侧填写立项字段并提交。"
      }`
    : "对话暂不可用，请先接入可用 Agent 底座或直接在右侧填写立项字段。";
  return {
    who: "agent",
    name: "系统提示",
    text: errHint,
    actionLabel: errAction.label,
    actionView: errAction.view,
    ...(errAction.providerId ? { actionProviderId: errAction.providerId } : {}),
    retryText,
  };
}

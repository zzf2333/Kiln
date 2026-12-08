import type { ChatMessage, TaskAttachment } from "../api/types";
import { parseClarificationQuestions } from "../state/clarification-parser";
import type { ComposerQuickPrompt } from "./ChatComposer";
import { CloseIcon, ImageIcon } from "./Icons";

export function buildIntakeQuickPrompts(params: {
  messages: readonly ChatMessage[];
  isProjectMode: boolean;
  intakeBusy: boolean;
}): ComposerQuickPrompt[] {
  const { messages, isProjectMode, intakeBusy } = params;
  const lastNonToolMsg = [...messages].reverse().find((m) => m.who !== "tool");
  const latestHasOptions =
    !intakeBusy &&
    lastNonToolMsg?.who === "agent" &&
    parseClarificationQuestions(lastNonToolMsg.text).length > 0;

  if (messages.length <= 1) {
    return isProjectMode
      ? [
          { label: "新功能实现", text: "帮我在当前项目中设计并实现：" },
          { label: "定位修复 Bug", text: "帮我排查并修复一个问题：" },
          { label: "结构重构方案", text: "先不写代码，帮我调研并梳理改造方案：" },
        ]
      : [
          { label: "磁盘 / 残留清理", text: "帮我扫描并安全清理本机残余文件：" },
          { label: "本机配置排查", text: "帮我检查并调整本机配置：" },
          { label: "一次性分析脚本", text: "在临时沙盒写个脚本帮我处理：" },
        ];
  }
  if (latestHasOptions) return [];
  return [
    { label: "按推荐走", text: "以上问题均按推荐方案走", autoSend: true },
    { label: "生成方案 /brief", text: "/brief", autoSend: true },
    { label: "补全契约 /fill", text: "/fill", autoSend: true },
  ];
}

export function DraftAttachmentsSummary({
  attachments,
  pendingIds,
  busy,
  attachmentUrlFor,
  onPreview,
  onDelete,
}: {
  attachments: readonly TaskAttachment[];
  pendingIds: ReadonlySet<string>;
  busy: boolean;
  attachmentUrlFor: (att: TaskAttachment) => string;
  onPreview: (att: TaskAttachment) => void;
  onDelete: (attachmentId: string) => void;
}) {
  if (attachments.length === 0) return null;
  const sentAtts = attachments.filter((att) => !pendingIds.has(att.id));
  const pendingCount = attachments.length - sentAtts.length;

  return (
    <div className="draft-att-sec" aria-label="草稿截图清单">
      <div className="draft-att-head">
        <span>已附 {attachments.length} 张截图，提交后随卡片保存</span>
        {pendingCount > 0 ? (
          <span className="draft-att-pending">· {pendingCount} 张待随下条消息发送</span>
        ) : null}
      </div>
      {sentAtts.length > 0 ? (
        <div className="draft-att-list">
          {sentAtts.map((att) => {
            const url = attachmentUrlFor(att);
            return (
              <div key={att.id} className="att-chip">
                <button
                  type="button"
                  className="att-chip-preview"
                  disabled={!url}
                  aria-label={url ? `查看草稿截图 ${att.filename}` : `已移除的图片 ${att.filename}`}
                  onClick={() => {
                    if (url) onPreview(att);
                  }}
                >
                  {url ? <img src={url} alt={att.filename} /> : <ImageIcon />}
                  <span className="att-chip-name">{att.filename}</span>
                </button>
                <button
                  type="button"
                  className="att-chip-del"
                  aria-label={`从草稿移除 ${att.filename}`}
                  disabled={busy}
                  onClick={() => onDelete(att.id)}
                >
                  <CloseIcon />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

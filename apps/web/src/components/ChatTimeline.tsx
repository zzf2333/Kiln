import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, TaskAttachment } from "../api/types";
import {
  normalizeStructuredQuestions,
  parseClarificationQuestions,
} from "../state/clarification-parser";
import { fmtTime } from "../state/format";
import type { IntakeProgressItem } from "../state/store";
import { CornerUpLeftIcon, ImageIcon } from "./Icons";
import { ChatThinkingCard } from "./ChatThinkingCard";
import { MarkdownContent } from "./MarkdownContent";
import { OptionPickerCard } from "./OptionPickerCard";

export interface ChatTimelineProps {
  messages: ReadonlyArray<ChatMessage>;
  busy: boolean;
  busyLabel: string;
  progressLogs?: ReadonlyArray<IntakeProgressItem>;
  roleLabel: string;
  defaultAgentName: string;
  emptySlot?: ReactNode;
  attachmentUrlFor?: (att: TaskAttachment) => string;
  onPreviewAttachment?: (att: TaskAttachment) => void;
  onQuickReply?: (text: string) => void;
  onFillComposer?: (text: string) => void;
  onMessageAction?: (msg: ChatMessage) => void;
  onRetryMessage?: (text: string) => void;
}

interface ParsedToolStep {
  id: string;
  toolName: string;
  verb: string;
  preview: string;
  fullDetail: string;
  expandable: boolean;
  count: number;
  status: "ok" | "warn" | "neutral";
  at?: string;
}

type TimelineSegment =
  | { kind: "message"; who: "me" | "agent"; msg: ChatMessage }
  | { kind: "worklog"; key: string; steps: ParsedToolStep[]; rawCount: number };

const PREVIEW_MAX_CHARS = 96;

function toolVerbOf(toolName: string): string {
  switch (toolName) {
    case "run_command":
    case "execute_command":
      return "运行命令";
    case "read_file":
    case "view_file":
      return "读取文件";
    case "grep_search":
    case "find_by_name":
    case "list_dir":
    case "search_web":
      return "检索查阅";
    case "draft_patch":
    case "wb_plan":
      return "同步草稿";
    case "contract_patch":
      return "更新契约";
    case "manage_task":
      return "后台任务";
    default:
      return toolName || "工具调用";
  }
}

function parseToolMessage(msg: ChatMessage, idx: number): ParsedToolStep {
  const rawText = (msg.text ?? "").trim();
  let toolName = (msg.toolName ?? "").trim();
  let rawArg = "";

  if (toolName && rawText.startsWith(`${toolName} · `)) {
    rawArg = rawText.slice(toolName.length + 3).trim();
  } else if (toolName && rawText === toolName) {
    rawArg = "";
  } else {
    const sepIdx = rawText.indexOf(" · ");
    if (sepIdx > 0) {
      if (!toolName) toolName = rawText.slice(0, sepIdx).trim();
      rawArg = rawText.slice(sepIdx + 3).trim();
    } else {
      if (!toolName) toolName = rawText || "tool";
      if (rawText !== toolName) rawArg = rawText;
    }
  }

  let status: "ok" | "warn" | "neutral" = "neutral";
  if (toolName === "draft_patch" || toolName === "contract_patch" || toolName === "wb_plan") {
    status = /失败|未通过|错误/.test(rawArg) ? "warn" : "ok";
  }

  const singleLine = rawArg.replace(/\s+/g, " ").trim();
  const expandable = rawArg.includes("\n") || singleLine.length > PREVIEW_MAX_CHARS;
  const preview =
    singleLine.length > PREVIEW_MAX_CHARS
      ? `${singleLine.slice(0, PREVIEW_MAX_CHARS - 1)}…`
      : singleLine;

  return {
    id: msg.id ?? `tool-${idx}`,
    toolName,
    verb: toolVerbOf(toolName),
    preview,
    fullDetail: rawArg,
    expandable,
    count: 1,
    status,
    ...(msg.at ? { at: msg.at } : {}),
  };
}

function buildWorkLogSteps(rawTools: ReadonlyArray<ChatMessage>): ParsedToolStep[] {
  const steps: ParsedToolStep[] = [];
  rawTools.forEach((m, i) => {
    const parsed = parseToolMessage(m, i);
    const prev = steps[steps.length - 1];
    if (
      prev &&
      parsed.fullDetail === "" &&
      prev.fullDetail === "" &&
      parsed.toolName === prev.toolName &&
      parsed.status === prev.status
    ) {
      prev.count += 1;
      if (parsed.at) prev.at = parsed.at;
      return;
    }
    steps.push(parsed);
  });
  return steps;
}

function groupTimelineSegments(messages: ReadonlyArray<ChatMessage>): TimelineSegment[] {
  const segments: TimelineSegment[] = [];
  let toolBuf: ChatMessage[] = [];
  let toolGroupSeq = 0;

  const flushTools = (): void => {
    if (toolBuf.length === 0) return;
    const steps = buildWorkLogSteps(toolBuf);
    const firstId = toolBuf[0]?.id ?? `grp-${toolGroupSeq}`;
    segments.push({
      kind: "worklog",
      key: `wl-${toolGroupSeq}-${firstId}`,
      steps,
      rawCount: toolBuf.length,
    });
    toolBuf = [];
    toolGroupSeq += 1;
  };

  for (const m of messages) {
    const who = m.who ?? (m.role === "user" ? "me" : m.role === "tool" ? "tool" : "agent");
    if (who === "tool") {
      toolBuf.push(m);
      continue;
    }
    flushTools();
    segments.push({ kind: "message", who, msg: m });
  }
  flushTools();
  return segments;
}

function summarizeWorkLog(steps: ReadonlyArray<ParsedToolStep>, rawCount: number): string {
  const countsByVerb = new Map<string, number>();
  for (const s of steps) {
    countsByVerb.set(s.verb, (countsByVerb.get(s.verb) ?? 0) + s.count);
  }
  const parts = Array.from(countsByVerb.entries())
    .slice(0, 3)
    .map(([verb, cnt]) => `${verb} ×${cnt}`);
  const breakdown = parts.length > 0 ? `（${parts.join(" · ")}）` : "";
  return `探索与操作 · ${rawCount} 步${breakdown}`;
}

function WorkLogGroupCard({ steps, rawCount }: { steps: ParsedToolStep[]; rawCount: number }) {
  const [expanded, setExpanded] = useState(false);
  const [openStepIds, setOpenStepIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const hasWarn = steps.some((s) => s.status === "warn");

  const toggleStepDetail = (id: string): void => {
    setOpenStepIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const copyCommand = async (id: string, text: string): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className={`worklog ${hasWarn ? "has-warn" : ""}`} aria-label="探索与操作记录">
      <button
        type="button"
        className="worklog-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="worklog-toggle-l">
          <span className={`worklog-chevron ${expanded ? "is-open" : ""}`} aria-hidden="true">
            ▸
          </span>
          <span className={`worklog-dot ${hasWarn ? "is-warn" : ""}`} />
          <span className="worklog-summary">{summarizeWorkLog(steps, rawCount)}</span>
          {hasWarn ? <span className="worklog-warn-badge">含提示</span> : null}
        </span>
        <span className="worklog-toggle-r">{expanded ? "收起" : "展开详情"}</span>
      </button>

      {expanded ? (
        <ul className="worklog-rail">
          {steps.map((step) => {
            const detailOpen = Boolean(openStepIds[step.id]);
            return (
              <li key={step.id} className={`worklog-item is-${step.status}`}>
                <span className="worklog-node" aria-hidden="true" />
                <div className="worklog-body">
                  <div className="worklog-row">
                    <span className="worklog-verb">{step.verb}</span>
                    {step.count > 1 ? (
                      <span className="worklog-count mono">×{step.count}</span>
                    ) : null}
                    {step.preview ? (
                      <span className="worklog-detail mono">{step.preview}</span>
                    ) : null}
                    {step.expandable ? (
                      <button
                        type="button"
                        className="worklog-more"
                        onClick={() => toggleStepDetail(step.id)}
                      >
                        {detailOpen ? "收起" : "完整内容"}
                      </button>
                    ) : null}
                  </div>
                  {detailOpen && step.fullDetail ? (
                    <div className="worklog-cmd-wrap">
                      <pre className="worklog-cmd mono">{step.fullDetail}</pre>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm md-copy-btn worklog-cmd-copy"
                        onClick={() => void copyCommand(step.id, step.fullDetail)}
                      >
                        {copiedId === step.id ? "已复制" : "复制"}
                      </button>
                    </div>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function UserMessageCard({
  msg,
  attachmentUrlFor,
  onPreviewAttachment,
  onFillComposer,
}: {
  msg: ChatMessage;
  attachmentUrlFor?: (att: TaskAttachment) => string;
  onPreviewAttachment?: (att: TaskAttachment) => void;
  onFillComposer?: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const msgAtts = msg.attachments ?? [];

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(msg.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="msg me">
      {msgAtts.length > 0 ? (
        <div className="msg-me-atts" data-msg-attachments-count={msgAtts.length}>
          <div className="msg-me-atts-head">
            <span className="msg-me-atts-badge">已随本轮发送 {msgAtts.length} 张图</span>
          </div>
          <div className="msg-me-atts-grid">
            {msgAtts.map((att) => {
              const url = attachmentUrlFor?.(att) ?? "";
              return (
                <button
                  key={att.id}
                  type="button"
                  className="msg-att-chip"
                  disabled={!url || !onPreviewAttachment}
                  aria-label={
                    url ? `查看已发送图片 ${att.filename}` : `已移除的图片 ${att.filename}`
                  }
                  onClick={() => {
                    if (url && onPreviewAttachment) onPreviewAttachment(att);
                  }}
                >
                  {url ? <img src={url} alt={att.filename} /> : <ImageIcon />}
                  <span className="msg-att-chip-name">{att.filename}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <div className="msg-text">{msg.text}</div>
      <div className="msg-me-acts">
        <button
          type="button"
          className="msg-me-btn"
          aria-label="复制我发送的内容"
          onClick={() => void handleCopy()}
        >
          {copied ? "已复制" : "复制"}
        </button>
        {onFillComposer ? (
          <button
            type="button"
            className="msg-me-btn"
            aria-label="回填到输入框继续编辑"
            onClick={() => onFillComposer(msg.text)}
          >
            <CornerUpLeftIcon />
            <span>回填编辑</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function AgentMessageCard({
  msg,
  roleLabel,
  defaultAgentName,
  onMessageAction,
  onRetryMessage,
}: {
  msg: ChatMessage;
  roleLabel: string;
  defaultAgentName: string;
  onMessageAction?: (msg: ChatMessage) => void;
  onRetryMessage?: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard?.writeText(msg.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <article className="msg agent">
      <header className="msg-head">
        <div className="msg-head-l">
          <span className="msg-role-dot" aria-hidden="true" />
          <span className="msg-who">{roleLabel}</span>
          <span className="msg-agent mono">{msg.name ?? defaultAgentName}</span>
          {msg.at ? <span className="msg-time mono">{fmtTime(msg.at)}</span> : null}
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm msg-copy-btn"
          aria-label="复制消息正文"
          onClick={() => void handleCopy()}
        >
          {copied ? "已复制" : "复制"}
        </button>
      </header>
      <MarkdownContent text={msg.text} className="msg-md" />
      {(msg.actionLabel && onMessageAction) || (msg.retryText && onRetryMessage) ? (
        <div className="msg-inline-actions">
          {msg.actionLabel && onMessageAction ? (
            <button
              type="button"
              className="btn btn-sm btn-light"
              onClick={() => onMessageAction(msg)}
            >
              {msg.actionLabel}
            </button>
          ) : null}
          {msg.retryText && onRetryMessage ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onRetryMessage(msg.retryText!)}
            >
              重新发送原消息
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export function ChatTimeline({
  messages,
  busy,
  busyLabel,
  progressLogs = [],
  roleLabel,
  defaultAgentName,
  emptySlot,
  attachmentUrlFor,
  onPreviewAttachment,
  onQuickReply,
  onFillComposer,
  onMessageAction,
  onRetryMessage,
}: ChatTimelineProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const liveRailRef = useRef<HTMLUListElement | null>(null);
  const stickBottomRef = useRef(true);
  const prevBusyRef = useRef(busy);
  const prevMsgCountRef = useRef(messages.length);
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const scrollToBottom = (smooth = false): void => {
    const el = scrollerRef.current;
    if (!el) return;
    stickBottomRef.current = true;
    setShowJumpBottom(false);
    if (smooth && typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  };

  const handleScroll = (): void => {
    const el = scrollerRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= 120;
    stickBottomRef.current = nearBottom;
    setShowJumpBottom(!nearBottom);
  };

  useEffect(() => {
    const justStartedBusy = busy && !prevBusyRef.current;
    const hasNewUserMsg =
      messages.length > prevMsgCountRef.current && messages[messages.length - 1]?.who === "me";
    prevBusyRef.current = busy;
    prevMsgCountRef.current = messages.length;

    if (justStartedBusy || hasNewUserMsg) {
      stickBottomRef.current = true;
      setShowJumpBottom(false);
    }
    if (stickBottomRef.current && scrollerRef.current) {
      scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
    }
  }, [messages, busy, progressLogs.length]);

  useEffect(() => {
    if (busy && liveRailRef.current) {
      liveRailRef.current.scrollTop = liveRailRef.current.scrollHeight;
    }
  }, [busy, progressLogs.length]);

  const segments = groupTimelineSegments(messages);
  let lastChatSegIdx = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i]!.kind === "message") {
      lastChatSegIdx = i;
      break;
    }
  }

  const lastChatSeg = lastChatSegIdx >= 0 ? segments[lastChatSegIdx] : undefined;
  const lastAgentMsg =
    !busy && lastChatSeg && lastChatSeg.kind === "message" && lastChatSeg.who === "agent"
      ? lastChatSeg.msg
      : undefined;
  const activeQuestions = useMemo(() => {
    if (!lastAgentMsg) return [];
    const structured = normalizeStructuredQuestions(lastAgentMsg.questions);
    if (structured.length > 0) return structured;
    return lastAgentMsg.text ? parseClarificationQuestions(lastAgentMsg.text) : [];
  }, [lastAgentMsg]);
  const activeQuestionsSig = useMemo(
    () =>
      activeQuestions
        .map(
          (q) =>
            `${q.number}:${q.multiSelect ? "M" : "S"}:${q.title}:${q.options.map((o) => o.key).join(",")}`,
        )
        .join("|"),
    [activeQuestions],
  );
  const [wizardCollapsed, setWizardCollapsed] = useState(false);

  useEffect(() => {
    setWizardCollapsed(false);
  }, [activeQuestionsSig]);

  const showWizard = activeQuestions.length > 0 && Boolean(onQuickReply) && Boolean(onFillComposer);

  return (
    <div className="msgs-wrap">
      <div
        className={`msgs ${showWizard ? (wizardCollapsed ? "has-wizard-min" : "has-wizard-open") : ""}`}
        id="msgs"
        ref={scrollerRef}
        onScroll={handleScroll}
      >
        <div className="msgs-track">
          {emptySlot}

          {segments.map((seg, idx) => {
            if (seg.kind === "worklog") {
              return <WorkLogGroupCard key={seg.key} steps={seg.steps} rawCount={seg.rawCount} />;
            }
            if (seg.who === "me") {
              return (
                <UserMessageCard
                  key={seg.msg.id ?? `me-${idx}`}
                  msg={seg.msg}
                  attachmentUrlFor={attachmentUrlFor}
                  onPreviewAttachment={onPreviewAttachment}
                  onFillComposer={onFillComposer}
                />
              );
            }
            return (
              <AgentMessageCard
                key={seg.msg.id ?? `ag-${idx}`}
                msg={seg.msg}
                roleLabel={roleLabel}
                defaultAgentName={defaultAgentName}
                onMessageAction={onMessageAction}
                onRetryMessage={onRetryMessage}
              />
            );
          })}

          {busy ? (
            <ChatThinkingCard
              roleLabel={roleLabel}
              busyLabel={busyLabel}
              progressLogs={progressLogs}
              liveRailRef={liveRailRef}
            />
          ) : null}
        </div>
      </div>

      {showWizard && onQuickReply && onFillComposer ? (
        <OptionPickerCard
          questions={activeQuestions}
          disabled={busy}
          collapsed={wizardCollapsed}
          onCollapsedChange={setWizardCollapsed}
          onSubmit={onQuickReply}
          onFill={onFillComposer}
        />
      ) : null}

      {showJumpBottom && (!showWizard || wizardCollapsed) ? (
        <button
          type="button"
          className={`scroll-bottom-btn ${showWizard && wizardCollapsed ? "is-above-pill" : ""}`}
          onClick={() => scrollToBottom(true)}
        >
          ↓ 回到底部
        </button>
      ) : null}
    </div>
  );
}

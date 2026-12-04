import { useEffect, useMemo, useRef, useState } from "react";
import { fetchChatCommands, fetchSpaceFiles } from "../api/client";
import type {
  ChatCommandAction,
  ChatCommandItem,
  ChatMcpServerItem,
  SpaceFileEntry,
  TaskAttachment,
} from "../api/types";
import { useKilnStore } from "../state/store";
import { CloseIcon, ImageIcon, SendIcon } from "./Icons";
import { ProviderAvatar } from "./ProviderAvatar";

export interface ComposerTrigger {
  kind: "/" | "@";
  start: number;
  end: number;
  query: string;
}

export interface ComposerQuickPrompt {
  label: string;
  text: string;
  autoSend?: boolean;
}

export function detectComposerTrigger(text: string, rawCaret: number): ComposerTrigger | null {
  const caret = Math.max(0, Math.min(text.length, rawCaret));
  let tokenStart = caret;
  while (tokenStart > 0 && !/\s/.test(text[tokenStart - 1]!)) {
    tokenStart -= 1;
  }
  const token = text.slice(tokenStart, caret);
  if (token.startsWith("/")) {
    // Slash commands only trigger when "/" starts the first non-whitespace token of the message.
    if (text.slice(0, tokenStart).trim().length === 0) {
      return {
        kind: "/",
        start: tokenStart,
        end: caret,
        query: token.slice(1),
      };
    }
    return null;
  }
  if (token.startsWith("@")) {
    if (tokenStart === 0 || /\s/.test(text[tokenStart - 1]!)) {
      return {
        kind: "@",
        start: tokenStart,
        end: caret,
        query: token.slice(1),
      };
    }
    return null;
  }
  return null;
}

const FALLBACK_KILN_COMMANDS: Record<"intake" | "resolver", ChatCommandItem[]> = {
  intake: [
    {
      name: "brief",
      description: "生成或更新右侧《产品方案 (BRIEF.md)》并同步立项契约",
      argumentHint: "[补充说明]",
      kind: "command",
      source: "kiln",
      action: "generate_brief",
    },
    {
      name: "fill",
      description: "让立项助手自动补全剩余缺失的立项字段",
      argumentHint: "[补充要求]",
      kind: "command",
      source: "kiln",
      action: "fill_draft",
    },
    {
      name: "split",
      description: "评估需求体量并建议垂直 MVP 切片拆分方案",
      argumentHint: "[拆分偏好]",
      kind: "command",
      source: "kiln",
      action: "split_slices",
    },
    {
      name: "new",
      description: "清空当前立项对话并开始新草稿（本地操作，不消耗 Token）",
      argumentHint: "",
      kind: "command",
      source: "kiln",
      action: "new_draft",
    },
  ],
  resolver: [
    {
      name: "summary",
      description: "梳理当前待决分歧、备选方案利弊与推荐决策",
      argumentHint: "",
      kind: "command",
      source: "kiln",
    },
    {
      name: "contract",
      description: "基于当前讨论生成需要修订的契约字段方案",
      argumentHint: "[修订说明]",
      kind: "command",
      source: "kiln",
    },
  ],
};

interface MentionPopupItem {
  key: string;
  insertValue: string;
  displayLabel: string;
  category: "file" | "dir" | "mcp" | "task" | "ledger";
  meta: string;
  badge: string;
}

type PopupEntry =
  | {
      type: "command";
      key: string;
      item: ChatCommandItem;
    }
  | {
      type: "mention";
      key: string;
      item: MentionPopupItem;
    };

interface InlineMentionChip {
  token: string;
  label: string;
  start: number;
  end: number;
  kind: "mcp" | "task" | "ledger" | "path";
}

function extractInlineMentions(text: string): InlineMentionChip[] {
  const chips: InlineMentionChip[] = [];
  const re = /(?:^|(\s))@([^\s@]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const leadingWsLen = match[1] ? match[1].length : 0;
    const token = match[2] ?? "";
    if (!token) continue;
    const start = match.index + leadingWsLen;
    const end = start + 1 + token.length;
    const kind: InlineMentionChip["kind"] = token.startsWith("mcp:")
      ? "mcp"
      : token.startsWith("task:")
        ? "task"
        : token.startsWith("ledger:")
          ? "ledger"
          : "path";
    const label = kind === "path" && token.length > 32 ? `…${token.slice(-29)}` : `@${token}`;
    chips.push({ token, label, start, end, kind });
  }
  return chips;
}

function scoreFuzzyMatch(candidate: string, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const target = candidate.toLowerCase();
  if (target === q) return 0;
  if (target.startsWith(q)) return 10 + target.length * 0.001;
  const idx = target.indexOf(q);
  if (idx !== -1) return 20 + idx * 0.01 + target.length * 0.001;
  let qi = 0;
  let gap = 0;
  for (let ti = 0; ti < target.length && qi < q.length; ti += 1) {
    if (target[ti] === q[qi]) {
      qi += 1;
    } else if (qi > 0) {
      gap += 1;
    }
  }
  if (qi === q.length) {
    return 100 + gap + target.length * 0.001;
  }
  return null;
}

export interface ChatComposerProps {
  id?: string;
  role: "intake" | "resolver";
  spaceId: string;
  isProjectSpace: boolean;
  draftId?: string | null;
  taskId?: string | null;
  value: string;
  disabled: boolean;
  busy?: boolean;
  placeholder: string;
  onChange: (nextValue: string) => void;
  onSend: (textToSend?: string) => void;
  onClientCommand?: (action: ChatCommandAction) => boolean;
  attachments?: TaskAttachment[];
  attachmentUrlFor?: (attachment: TaskAttachment) => string;
  attachmentBusy?: boolean;
  onUploadImageFiles?: (files: File[]) => void;
  onRemoveAttachment?: (attachmentId: string) => void;
  onPreviewAttachment?: (attachment: TaskAttachment) => void;
  quickPrompts?: ReadonlyArray<ComposerQuickPrompt>;
  recentUserMessages?: ReadonlyArray<string>;
  onOpenWorkflow?: () => void;
}

interface CachedExtensionsPayload {
  commands: ChatCommandItem[];
  mcpServers: ChatMcpServerItem[];
}

export function ChatComposer({
  id = "chatIn",
  role,
  spaceId,
  isProjectSpace: _isProjectSpace,
  draftId,
  taskId,
  value,
  disabled,
  busy = false,
  placeholder,
  onChange,
  onSend,
  onClientCommand,
  attachments,
  attachmentUrlFor,
  attachmentBusy = false,
  onUploadImageFiles,
  onRemoveAttachment,
  onPreviewAttachment,
  quickPrompts,
  recentUserMessages,
  onOpenWorkflow,
}: ChatComposerProps) {
  const { state } = useKilnStore();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const popupListRef = useRef<HTMLDivElement | null>(null);
  const commandsCacheRef = useRef<Map<string, CachedExtensionsPayload>>(new Map());
  const fileReqSeqRef = useRef(0);
  const composingRef = useRef(false);

  const [caretPos, setCaretPos] = useState(value.length);
  const [dismissedAnchor, setDismissedAnchor] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dragOver, setDragOver] = useState(false);

  const wfBinding =
    role === "intake"
      ? state.workflows?.stage_bindings?.intake
      : (state.workflows?.stage_bindings?.resolver ?? state.workflows?.stage_bindings?.advisor);
  const rosterEntry = state.roster?.roster?.[role === "intake" ? "pm" : "resolver"];
  const activeAgent =
    wfBinding?.provider || (rosterEntry?.enabled ? rosterEntry.primary?.provider : undefined) || "";
  const activeModel =
    wfBinding?.model || (rosterEntry?.enabled ? rosterEntry.primary?.model : undefined) || "";
  const activeEffort =
    wfBinding?.effort || (rosterEntry?.enabled ? rosterEntry.primary?.effort : undefined) || "";

  const [commands, setCommands] = useState<ChatCommandItem[]>(() => FALLBACK_KILN_COMMANDS[role]);
  const [mcpServers, setMcpServers] = useState<ChatMcpServerItem[]>([]);
  const [commandsLoading, setCommandsLoading] = useState(false);

  const [spaceFiles, setSpaceFiles] = useState<SpaceFileEntry[]>([]);
  const [filesRootLabel, setFilesRootLabel] = useState<string | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);

  const effectiveSpaceId = spaceId || "local";
  const commandCacheKey = `${role}|${effectiveSpaceId}|${draftId ?? ""}|${taskId ?? ""}|${activeAgent}|${activeModel}`;

  useEffect(() => {
    const cached = commandsCacheRef.current.get(commandCacheKey);
    if (cached) {
      setCommands(cached.commands);
      setMcpServers(cached.mcpServers);
      return;
    }

    let cancelled = false;
    setCommands(FALLBACK_KILN_COMMANDS[role]);
    setMcpServers([]);
    setCommandsLoading(true);
    void fetchChatCommands({
      role,
      ...(effectiveSpaceId ? { spaceId: effectiveSpaceId } : {}),
      ...(draftId ? { draftId } : {}),
      ...(taskId ? { taskId } : {}),
    })
      .then((res) => {
        if (cancelled) return;
        const list =
          Array.isArray(res.commands) && res.commands.length > 0
            ? res.commands
            : FALLBACK_KILN_COMMANDS[role];
        const mcps = Array.isArray(res.mcpServers) ? res.mcpServers : [];
        commandsCacheRef.current.set(commandCacheKey, { commands: list, mcpServers: mcps });
        setCommands(list);
        setMcpServers(mcps);
      })
      .catch(() => {
        if (cancelled) return;
        setCommands(FALLBACK_KILN_COMMANDS[role]);
        setMcpServers([]);
      })
      .finally(() => {
        if (!cancelled) {
          setCommandsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [commandCacheKey, role, effectiveSpaceId, draftId, taskId]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const measured = el.scrollHeight;
    if (Number.isFinite(measured) && measured > 0) {
      el.style.height = `${Math.min(200, Math.max(44, measured))}px`;
    } else {
      el.style.height = "44px";
    }
  }, [value]);

  const rawTrigger = useMemo(() => detectComposerTrigger(value, caretPos), [value, caretPos]);
  const currentAnchor = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}` : null;
  const trigger = rawTrigger && currentAnchor !== dismissedAnchor ? rawTrigger : null;

  useEffect(() => {
    if (!rawTrigger || currentAnchor !== dismissedAnchor) {
      if (dismissedAnchor !== null && currentAnchor !== dismissedAnchor) {
        setDismissedAnchor(null);
      }
    }
  }, [rawTrigger, currentAnchor, dismissedAnchor]);

  const mentionQuery = trigger?.kind === "@" ? trigger.query : "";
  const isMentionActive = trigger?.kind === "@";

  useEffect(() => {
    if (!isMentionActive) {
      setSpaceFiles([]);
      setFilesRootLabel(null);
      setFilesLoading(false);
      return;
    }

    const seq = ++fileReqSeqRef.current;
    setFilesLoading(true);
    const delayMs = mentionQuery.trim().length === 0 ? 0 : 100;
    const timer = setTimeout(() => {
      void fetchSpaceFiles(effectiveSpaceId, mentionQuery, 30)
        .then((res) => {
          if (seq !== fileReqSeqRef.current) return;
          setSpaceFiles(Array.isArray(res.files) ? res.files : []);
          setFilesRootLabel(res.rootLabel ?? null);
        })
        .catch(() => {
          if (seq !== fileReqSeqRef.current) return;
          setSpaceFiles([]);
          setFilesRootLabel(null);
        })
        .finally(() => {
          if (seq === fileReqSeqRef.current) {
            setFilesLoading(false);
          }
        });
    }, delayMs);

    return () => {
      clearTimeout(timer);
    };
  }, [isMentionActive, effectiveSpaceId, mentionQuery]);

  const filteredCommands = useMemo<ChatCommandItem[]>(() => {
    if (!trigger || trigger.kind !== "/") return [];
    const q = trigger.query.trim();
    if (!q) {
      return [
        ...commands.filter((c) => c.source === "kiln"),
        ...commands.filter((c) => c.source === "skill"),
      ];
    }
    const scored: Array<{ score: number; cmd: ChatCommandItem }> = [];
    for (const cmd of commands) {
      const nameScore = scoreFuzzyMatch(cmd.name, q);
      const descScore = scoreFuzzyMatch(cmd.description, q);
      const best = nameScore !== null ? nameScore : descScore !== null ? descScore + 200 : null;
      if (best !== null) {
        scored.push({ score: best, cmd });
      }
    }
    scored.sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      if (a.cmd.source !== b.cmd.source) {
        return a.cmd.source === "kiln" ? -1 : 1;
      }
      return a.cmd.name.localeCompare(b.cmd.name);
    });
    return scored.slice(0, 32).map((s) => s.cmd);
  }, [trigger, commands]);

  const filteredMentions = useMemo<MentionPopupItem[]>(() => {
    if (!trigger || trigger.kind !== "@") return [];
    const q = trigger.query.trim();

    const fileEntries: MentionPopupItem[] = spaceFiles.map((f) => ({
      key: `${f.kind}:${f.path}`,
      insertValue: f.path,
      displayLabel: f.path,
      category: f.kind,
      meta: f.kind === "dir" ? "目录 · Tab 展开 / Enter 插入" : "文件",
      badge: f.kind === "dir" ? "DIR" : "FILE",
    }));

    const mcpEntries: MentionPopupItem[] = mcpServers.map((m) => ({
      key: `mcp:${m.name}`,
      insertValue: `mcp:${m.name}`,
      displayLabel: `@mcp:${m.name}`,
      category: "mcp",
      meta: `${m.origin} · MCP 服务`,
      badge: "MCP",
    }));

    const taskEntries: MentionPopupItem[] = state.tasks
      .filter((t) => t.status !== "cancelled")
      .slice(0, 40)
      .map((t) => ({
        key: `task:${t.id}`,
        insertValue: `task:${t.id}`,
        displayLabel: `@task:${t.id}`,
        category: "task",
        meta: `${t.title} · ${t.status}`,
        badge: "TASK",
      }));

    const ledgerEntries: MentionPopupItem[] = Object.entries(state.ledgers)
      .filter(([, list]) => list.length > 0)
      .map(([spId, list]) => ({
        key: `ledger:${spId}`,
        insertValue: `ledger:${spId}`,
        displayLabel: `@ledger:${spId}`,
        category: "ledger",
        meta: `${state.spaces[spId]?.name ?? spId} · ${list.length} 条约束`,
        badge: "RULE",
      }));

    if (!q) {
      return [
        ...fileEntries.slice(0, 18),
        ...mcpEntries.slice(0, 8),
        ...taskEntries.slice(0, 6),
        ...ledgerEntries.slice(0, 4),
      ];
    }

    const scoredNonFile: Array<{ score: number; item: MentionPopupItem }> = [];
    for (const item of [...mcpEntries, ...taskEntries, ...ledgerEntries]) {
      const s1 = scoreFuzzyMatch(item.insertValue, q);
      const s2 = scoreFuzzyMatch(item.meta, q);
      const best = s1 !== null ? s1 : s2 !== null ? s2 + 120 : null;
      if (best !== null) {
        scoredNonFile.push({ score: best, item });
      }
    }
    scoredNonFile.sort((a, b) => a.score - b.score);

    const isExplicitMcpOrTaskQuery =
      q.startsWith("mcp:") || q.startsWith("task:") || q.startsWith("ledger:");
    if (isExplicitMcpOrTaskQuery) {
      return [...scoredNonFile.map((s) => s.item), ...fileEntries].slice(0, 28);
    }
    return [...fileEntries.slice(0, 18), ...scoredNonFile.map((s) => s.item)].slice(0, 28);
  }, [trigger, spaceFiles, mcpServers, state.tasks, state.ledgers, state.spaces]);

  const entries = useMemo<PopupEntry[]>(() => {
    if (!trigger) return [];
    if (trigger.kind === "/") {
      return filteredCommands.map((item) => ({
        type: "command",
        key: `${item.source}:${item.name}`,
        item,
      }));
    }
    return filteredMentions.map((item) => ({
      type: "mention",
      key: item.key,
      item,
    }));
  }, [trigger, filteredCommands, filteredMentions]);

  useEffect(() => {
    setActiveIndex(0);
  }, [trigger?.kind, trigger?.start, trigger?.query, entries.length]);

  useEffect(() => {
    const listEl = popupListRef.current;
    if (!listEl) return;
    const activeEl = listEl.querySelector<HTMLElement>(`[data-popup-idx="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const syncCaretFromTarget = (el: HTMLTextAreaElement): void => {
    setCaretPos(el.selectionStart ?? el.value.length);
  };

  const focusWithCaret = (pos: number): void => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange?.(pos, pos);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const cur = textareaRef.current;
        if (cur) {
          cur.focus();
          cur.setSelectionRange?.(pos, pos);
        }
      });
    }
  };

  const triggerInsertChar = (kind: "@" | "/"): void => {
    if (disabled || attachmentBusy) return;
    setDismissedAnchor(null);
    if (kind === "/") {
      if (value.trimStart().startsWith("/")) {
        const slashIdx = value.indexOf("/");
        setCaretPos(slashIdx + 1);
        focusWithCaret(slashIdx + 1);
        return;
      }
      const next = value.trim().length > 0 ? `/ ${value.trimStart()}` : "/";
      onChange(next);
      setCaretPos(1);
      focusWithCaret(1);
      return;
    }

    const el = textareaRef.current;
    const pos = el?.selectionStart ?? value.length;
    const before = value.slice(0, pos);
    const after = value.slice(pos);
    const needSpaceBefore = before.length > 0 && !/\s$/.test(before);
    const insert = `${needSpaceBefore ? " " : ""}@`;
    const next = `${before}${insert}${after}`;
    const nextCaret = before.length + insert.length;
    onChange(next);
    setCaretPos(nextCaret);
    focusWithCaret(nextCaret);
  };

  const removeInlineMention = (chip: InlineMentionChip): void => {
    if (disabled) return;
    const before = value.slice(0, chip.start);
    const after = value.slice(chip.end);
    const merged = `${before.replace(/[ \t]+$/, "")}${before.trimEnd() && after.trimStart() ? " " : ""}${after.replace(/^[ \t]+/, "")}`;
    onChange(merged);
    setCaretPos(merged.length);
  };

  const applySelection = (entry: PopupEntry, options?: { drillDir?: boolean }): void => {
    if (!trigger) return;
    if (entry.type === "command" && entry.item.action === "new_draft") {
      if (disabled || attachmentBusy) {
        return;
      }
      if (onClientCommand?.("new_draft")) {
        onChange("");
        setCaretPos(0);
        setDismissedAnchor(null);
        return;
      }
    }

    const isDirDrill =
      Boolean(options?.drillDir) && entry.type === "mention" && entry.item.category === "dir";

    const insertText =
      entry.type === "command"
        ? `/${entry.item.name} `
        : isDirDrill
          ? `@${entry.item.insertValue}`
          : `@${entry.item.insertValue} `;

    const before = value.slice(0, trigger.start);
    const after = isDirDrill
      ? value.slice(trigger.end)
      : value.slice(trigger.end).replace(/^\s/, "");
    const nextValue = `${before}${insertText}${after}`;
    const nextCaret = before.length + insertText.length;

    onChange(nextValue);
    setCaretPos(nextCaret);
    setDismissedAnchor(null);
    focusWithCaret(nextCaret);
  };

  const showPopup =
    !disabled &&
    trigger !== null &&
    (entries.length > 0 ||
      trigger.kind === "@" ||
      (trigger.kind === "/" && (commandsLoading || trigger.query.length > 0)));

  const inlineMentions = useMemo(() => extractInlineMentions(value), [value]);
  const hasContextChips = Boolean(
    (attachments && attachments.length > 0) || inlineMentions.length > 0,
  );
  const showQuickBar = Boolean(quickPrompts && quickPrompts.length > 0 && !showPopup && !disabled);

  const kilnCommandEntries = useMemo(
    () =>
      entries
        .map((e, idx) => ({ e, idx }))
        .filter((x) => x.e.type === "command" && x.e.item.source === "kiln"),
    [entries],
  );
  const skillCommandEntries = useMemo(
    () =>
      entries
        .map((e, idx) => ({ e, idx }))
        .filter((x) => x.e.type === "command" && x.e.item.source === "skill"),
    [entries],
  );

  const fileMentionEntries = useMemo(
    () =>
      entries
        .map((e, idx) => ({ e, idx }))
        .filter(
          (x) =>
            x.e.type === "mention" && (x.e.item.category === "dir" || x.e.item.category === "file"),
        ),
    [entries],
  );
  const mcpMentionEntries = useMemo(
    () =>
      entries
        .map((e, idx) => ({ e, idx }))
        .filter((x) => x.e.type === "mention" && x.e.item.category === "mcp"),
    [entries],
  );
  const taskMentionEntries = useMemo(
    () =>
      entries
        .map((e, idx) => ({ e, idx }))
        .filter((x) => x.e.type === "mention" && x.e.item.category === "task"),
    [entries],
  );
  const ledgerMentionEntries = useMemo(
    () =>
      entries
        .map((e, idx) => ({ e, idx }))
        .filter((x) => x.e.type === "mention" && x.e.item.category === "ledger"),
    [entries],
  );

  const renderCommandRow = (entry: PopupEntry & { type: "command" }, idx: number) => {
    const isSelected = idx === activeIndex;
    const badgeLabel =
      entry.item.source === "kiln" ? "Kiln" : entry.item.scope === "project" ? "项目技能" : "技能";
    const badgeClass = entry.item.source === "kiln" ? "is-kiln" : "is-skill";
    return (
      <button
        key={entry.key}
        type="button"
        role="option"
        aria-selected={isSelected}
        data-popup-idx={idx}
        className={`composer-popup-item ${isSelected ? "is-active" : ""}`}
        title={entry.item.description}
        onMouseEnter={() => setActiveIndex(idx)}
        onMouseDown={(e) => {
          e.preventDefault();
          applySelection(entry);
        }}
      >
        <div className="composer-popup-main">
          <span className="composer-popup-name mono">/{entry.item.name}</span>
          {entry.item.argumentHint ? (
            <span className="composer-popup-hint mono">{entry.item.argumentHint}</span>
          ) : null}
          <span className={`composer-popup-badge ${badgeClass}`}>{badgeLabel}</span>
        </div>
        <div className="composer-popup-desc">{entry.item.description}</div>
      </button>
    );
  };

  const renderMentionRow = (entry: PopupEntry & { type: "mention" }, idx: number) => {
    const isSelected = idx === activeIndex;
    const badgeClass = entry.item.category === "mcp" ? "is-mcp" : "is-ref";
    return (
      <button
        key={entry.key}
        type="button"
        role="option"
        aria-selected={isSelected}
        data-popup-idx={idx}
        className={`composer-popup-item ${isSelected ? "is-active" : ""}`}
        title={`${entry.item.displayLabel} · ${entry.item.meta}`}
        onMouseEnter={() => setActiveIndex(idx)}
        onMouseDown={(e) => {
          e.preventDefault();
          applySelection(entry);
        }}
      >
        <div className="composer-popup-main">
          <span className={`composer-popup-badge ${badgeClass}`}>{entry.item.badge}</span>
          <span className="composer-popup-name mono">{entry.item.displayLabel}</span>
        </div>
        <div className="composer-popup-desc">{entry.item.meta}</div>
      </button>
    );
  };

  return (
    <div
      className={`composer ${dragOver ? "is-drag-over" : ""}`}
      onDragOver={(e) => {
        if (!onUploadImageFiles || disabled) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => {
        if (dragOver) setDragOver(false);
      }}
      onDrop={(e) => {
        if (!onUploadImageFiles || disabled) return;
        e.preventDefault();
        setDragOver(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (files.length > 0) {
          onUploadImageFiles(files);
        }
      }}
    >
      <div className="composer-stack">
        {showQuickBar ? (
          <div className="composer-quickbar" aria-label="快捷操作">
            {quickPrompts!.map((qp) => (
              <button
                key={`${qp.label}-${qp.text}`}
                type="button"
                className="composer-quick-chip"
                disabled={disabled || attachmentBusy}
                onClick={() => {
                  if (qp.autoSend) {
                    onSend(qp.text);
                  } else {
                    onChange(qp.text);
                    const endPos = qp.text.length;
                    setCaretPos(endPos);
                    focusWithCaret(endPos);
                  }
                }}
              >
                {qp.label}
              </button>
            ))}
          </div>
        ) : null}

        <div className={`composer-card ${disabled ? "is-disabled" : ""}`}>
          {showPopup ? (
            <div
              className="composer-popup"
              role="listbox"
              aria-label={trigger?.kind === "/" ? "指令与技能补全" : "选择文件、MCP、任务或账本"}
            >
              <div className="composer-popup-head">
                <span>
                  {trigger?.kind === "/"
                    ? "指令与技能"
                    : `引用上下文${filesRootLabel ? ` · ${filesRootLabel}` : ""}`}
                </span>
                <span className="mono muted">
                  {trigger?.kind === "@"
                    ? "↑↓ 选择 · Tab 进目录/插入 · Enter 插入 · Esc 关闭"
                    : "↑↓ 选择 · Tab/Enter 插入 · Esc 关闭"}
                </span>
              </div>

              <div className="composer-popup-list" ref={popupListRef}>
                {trigger?.kind === "/" ? (
                  entries.length > 0 ? (
                    trigger.query.trim().length > 0 ? (
                      entries.map((entry, idx) =>
                        entry.type === "command" ? renderCommandRow(entry, idx) : null,
                      )
                    ) : (
                      <>
                        {kilnCommandEntries.length > 0 ? (
                          <>
                            <div className="composer-popup-group">Kiln 快捷指令</div>
                            {kilnCommandEntries.map(({ e, idx }) =>
                              renderCommandRow(e as PopupEntry & { type: "command" }, idx),
                            )}
                          </>
                        ) : null}
                        {skillCommandEntries.length > 0 ? (
                          <>
                            <div className="composer-popup-group">Skills 技能</div>
                            {skillCommandEntries.map(({ e, idx }) =>
                              renderCommandRow(e as PopupEntry & { type: "command" }, idx),
                            )}
                          </>
                        ) : null}
                      </>
                    )
                  ) : (
                    <div className="composer-popup-empty">
                      {commandsLoading
                        ? "正在扫描可用指令与 Skills…"
                        : "未找到匹配的指令或技能，继续回车将原样发送"}
                    </div>
                  )
                ) : entries.length > 0 ? (
                  trigger?.query.trim().length === 0 ? (
                    <>
                      {fileMentionEntries.length > 0 ? (
                        <>
                          <div className="composer-popup-group">
                            {filesRootLabel ? `当前目录（${filesRootLabel}）` : "当前目录文件"}
                          </div>
                          {fileMentionEntries.map(({ e, idx }) =>
                            renderMentionRow(e as PopupEntry & { type: "mention" }, idx),
                          )}
                        </>
                      ) : null}
                      {mcpMentionEntries.length > 0 ? (
                        <>
                          <div className="composer-popup-group">MCP 服务</div>
                          {mcpMentionEntries.map(({ e, idx }) =>
                            renderMentionRow(e as PopupEntry & { type: "mention" }, idx),
                          )}
                        </>
                      ) : null}
                      {taskMentionEntries.length > 0 ? (
                        <>
                          <div className="composer-popup-group">在途任务</div>
                          {taskMentionEntries.map(({ e, idx }) =>
                            renderMentionRow(e as PopupEntry & { type: "mention" }, idx),
                          )}
                        </>
                      ) : null}
                      {ledgerMentionEntries.length > 0 ? (
                        <>
                          <div className="composer-popup-group">决策账本</div>
                          {ledgerMentionEntries.map(({ e, idx }) =>
                            renderMentionRow(e as PopupEntry & { type: "mention" }, idx),
                          )}
                        </>
                      ) : null}
                    </>
                  ) : (
                    entries.map((entry, idx) =>
                      entry.type === "mention" ? renderMentionRow(entry, idx) : null,
                    )
                  )
                ) : (
                  <div className="composer-popup-empty">
                    {filesLoading
                      ? "正在读取当前目录文件…"
                      : "未找到匹配的文件、MCP 服务、任务或账本"}
                  </div>
                )}
              </div>
            </div>
          ) : null}

          {hasContextChips ? (
            <div className="composer-ctx-row">
              {attachments && attachments.length > 0 ? (
                <div className="composer-atts" aria-label="已附图片">
                  {attachments.map((att) => {
                    const url = attachmentUrlFor?.(att);
                    return (
                      <div key={att.id} className="att-chip">
                        <button
                          type="button"
                          className="att-chip-preview"
                          title={`预览 ${att.filename}`}
                          onClick={() => onPreviewAttachment?.(att)}
                        >
                          {url ? <img src={url} alt={att.filename} /> : <ImageIcon />}
                          <span className="att-chip-name">{att.filename}</span>
                        </button>
                        {onRemoveAttachment ? (
                          <button
                            type="button"
                            className="att-chip-del"
                            aria-label={`删除附件 ${att.filename}`}
                            disabled={disabled || attachmentBusy}
                            onClick={() => onRemoveAttachment(att.id)}
                          >
                            <CloseIcon />
                          </button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {inlineMentions.map((chip) => (
                <span key={`${chip.start}-${chip.token}`} className="ctx-ref-chip">
                  <span className="mono">{chip.label}</span>
                  <button
                    type="button"
                    className="ctx-ref-del"
                    aria-label={`移除引用 ${chip.token}`}
                    disabled={disabled}
                    onClick={() => removeInlineMention(chip)}
                  >
                    <CloseIcon />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            id={id}
            className="composer-textarea"
            rows={2}
            placeholder={placeholder}
            value={value}
            disabled={disabled}
            aria-autocomplete={showPopup ? "list" : "none"}
            onPaste={(e) => {
              if (!onUploadImageFiles || disabled) return;
              const files: File[] = [];
              const items = e.clipboardData?.items;
              if (items) {
                for (let i = 0; i < items.length; i += 1) {
                  const item = items[i];
                  if (item && item.kind === "file") {
                    const file = item.getAsFile();
                    if (file && file.type.startsWith("image/")) {
                      files.push(file);
                    }
                  }
                }
              }
              if (files.length === 0 && e.clipboardData?.files) {
                for (let i = 0; i < e.clipboardData.files.length; i += 1) {
                  const file = e.clipboardData.files[i];
                  if (file && file.type.startsWith("image/")) {
                    files.push(file);
                  }
                }
              }
              if (files.length > 0) {
                e.preventDefault();
                onUploadImageFiles(files);
              }
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              syncCaretFromTarget(e.currentTarget as HTMLTextAreaElement);
            }}
            onChange={(e) => {
              const target = e.currentTarget as HTMLTextAreaElement;
              setDismissedAnchor(null);
              setCaretPos(target.selectionStart ?? target.value.length);
              onChange(target.value);
            }}
            onClick={(e) => syncCaretFromTarget(e.currentTarget as HTMLTextAreaElement)}
            onKeyUp={(e) => {
              if (
                e.key === "ArrowUp" ||
                e.key === "ArrowDown" ||
                e.key === "Enter" ||
                e.key === "Tab" ||
                e.key === "Escape"
              ) {
                return;
              }
              syncCaretFromTarget(e.currentTarget as HTMLTextAreaElement);
            }}
            onKeyDown={(e) => {
              if (composingRef.current || e.nativeEvent.isComposing) {
                return;
              }

              if (showPopup && e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setDismissedAnchor(currentAnchor);
                return;
              }

              if (trigger !== null && entries.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev + 1) % entries.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveIndex((prev) => (prev - 1 + entries.length) % entries.length);
                  return;
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                  e.preventDefault();
                  const chosen = entries[activeIndex] ?? entries[0];
                  if (chosen) {
                    applySelection(chosen, { drillDir: e.key === "Tab" });
                  }
                  return;
                }
              }

              if (
                e.key === "ArrowUp" &&
                value.length === 0 &&
                !showPopup &&
                recentUserMessages &&
                recentUserMessages.length > 0
              ) {
                e.preventDefault();
                const lastText = recentUserMessages[recentUserMessages.length - 1]!;
                onChange(lastText);
                setCaretPos(lastText.length);
                focusWithCaret(lastText.length);
                return;
              }

              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!disabled && !attachmentBusy && value.trim()) {
                  onSend();
                }
              }
            }}
          />

          <div className="composer-toolbar">
            <div className="composer-tools-l">
              {onUploadImageFiles ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    hidden
                    onChange={(e) => {
                      const files = Array.from(e.currentTarget.files ?? []);
                      e.currentTarget.value = "";
                      if (files.length > 0) {
                        onUploadImageFiles(files);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="composer-tool-btn composer-att-btn"
                    title="上传或粘贴图片截图"
                    aria-label="上传图片截图"
                    disabled={disabled || attachmentBusy}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <ImageIcon />
                  </button>
                </>
              ) : null}

              <button
                type="button"
                className={`composer-tool-btn mono ${trigger?.kind === "@" ? "on" : ""}`}
                title="引用文件、MCP 或任务 (@)"
                aria-label="引用上下文"
                disabled={disabled || attachmentBusy}
                onClick={() => triggerInsertChar("@")}
              >
                @
              </button>

              <button
                type="button"
                className={`composer-tool-btn mono ${trigger?.kind === "/" ? "on" : ""}`}
                title="调用快捷指令或技能 (/)"
                aria-label="调用指令或技能"
                disabled={disabled || attachmentBusy}
                onClick={() => triggerInsertChar("/")}
              >
                /
              </button>

              {activeAgent && activeModel ? (
                <button
                  type="button"
                  className="composer-model-pill"
                  title="查看或切换当前对话所用的订阅与模型"
                  onClick={() => onOpenWorkflow?.()}
                >
                  <ProviderAvatar providerId={activeAgent} size="xs" />
                  <span className="mono">{activeModel}</span>
                  {activeEffort ? <span className="composer-effort">{activeEffort}</span> : null}
                </button>
              ) : null}
            </div>

            <div className="composer-tools-r">
              {value.length > 0 && !disabled ? (
                <button
                  type="button"
                  className="composer-clear-btn"
                  onClick={() => {
                    onChange("");
                    setCaretPos(0);
                    textareaRef.current?.focus();
                  }}
                >
                  清空
                </button>
              ) : (
                <span className="composer-kbd-hint">⏎ 发送 · ⇧⏎ 换行</span>
              )}

              <button
                type="button"
                className={`btn btn-sm btn-light composer-send-btn ${busy ? "is-busy" : ""}`}
                disabled={disabled || attachmentBusy || !value.trim()}
                onClick={() => onSend()}
              >
                <SendIcon />
                <span>{busy ? "生成中…" : "发送"}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

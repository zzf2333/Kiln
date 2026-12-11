import { useEffect, useRef } from "react";
import type { PendingDecision } from "@kiln/protocol/web";
import type { BootstrapTask } from "../api/types";

const MAX_SEEN_DECISION_IDS = 500;

export function isKilnDesktopHost(
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  return /KilnDesktop/i.test(userAgent);
}

export function formatWorkbenchDocumentTitle(pendingCount: number): string {
  return pendingCount > 0 ? `(${pendingCount} 待决) Kiln` : "Kiln";
}

function compactText(raw: string, maxLen = 110): string {
  const singleLine = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_#>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Keeps browser `document.title` synced with pending approval count and fires
 * Web Notifications when running in a background browser tab (suppressed inside
 * the Electron desktop shell, which handles native OS notifications directly).
 */
export function useDecisionNotifications(params: {
  pendingDecisions: readonly PendingDecision[];
  tasks: readonly BootstrapTask[];
  bootstrapped: boolean;
  onOpenTask: (taskId: string) => void;
}): void {
  const { pendingDecisions, tasks, bootstrapped, onOpenTask } = params;
  const seededRef = useRef(false);
  const seenIdsRef = useRef(new Set<string>());
  const onOpenTaskRef = useRef(onOpenTask);
  onOpenTaskRef.current = onOpenTask;

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.title = formatWorkbenchDocumentTitle(pendingDecisions.length);
  }, [pendingDecisions.length]);

  useEffect(() => {
    return () => {
      if (typeof document !== "undefined") {
        document.title = "Kiln";
      }
    };
  }, []);

  useEffect(() => {
    if (!bootstrapped) return;
    const seen = seenIdsRef.current;

    const remember = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      if (seen.size > MAX_SEEN_DECISION_IDS) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
    };

    if (!seededRef.current) {
      seededRef.current = true;
      for (const dec of pendingDecisions) {
        remember(dec.id);
      }
      return;
    }

    const fresh: PendingDecision[] = [];
    for (const dec of pendingDecisions) {
      if (!seen.has(dec.id)) {
        remember(dec.id);
        fresh.push(dec);
      }
    }
    if (fresh.length === 0) return;

    if (
      isKilnDesktopHost() ||
      typeof document === "undefined" ||
      !document.hidden ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    ) {
      return;
    }

    const titleByTaskId = new Map<string, string>();
    for (const t of tasks) {
      if (t.title.trim()) titleByTaskId.set(t.id, t.title.trim());
    }

    for (const dec of fresh) {
      const taskLabel = titleByTaskId.get(dec.task_id) ?? dec.task_id;
      const body = compactText(`${taskLabel}：${dec.question}`);
      try {
        const notif = new Notification("Kiln 需要你拍板", {
          body,
          tag: dec.id,
        });
        notif.onclick = () => {
          if (typeof window !== "undefined") {
            window.focus();
          }
          onOpenTaskRef.current(dec.task_id);
          notif.close();
        };
      } catch {
        // Ignore browser notification errors in restricted contexts
      }
    }
  }, [bootstrapped, pendingDecisions, tasks]);
}

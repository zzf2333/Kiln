import http from "node:http";
import { Notification } from "electron";
import { validateKilndUrl, type NormalizedKilndUrl } from "./model.js";

export interface PendingDecisionSummary {
  id: string;
  taskId: string;
  taskTitle: string | null;
  question: string;
  reason: string | null;
}

export interface DesktopNotificationLike {
  show(): void;
  on(event: "click" | "close", listener: () => void): void;
}

export interface DesktopDecisionNotifierOptions {
  isSupported?: () => boolean;
  isWindowFocused: () => boolean;
  onOpenTask: (taskId: string) => void;
  onAttention?: () => void;
  createNotification?: (opts: {
    title: string;
    body: string;
    silent: boolean;
  }) => DesktopNotificationLike;
  maxSeenIds?: number;
}

const DEFAULT_MAX_SEEN_IDS = 500;
const FETCH_TIMEOUT_MS = 4_000;

export function buildTaskDetailUrl(origin: NormalizedKilndUrl, taskId: string): string {
  const validated = validateKilndUrl(origin.baseUrl);
  return `${validated.baseUrl}/#task=${encodeURIComponent(taskId)}`;
}

function compactNotificationText(raw: string, maxLen = 110): string {
  const singleLine = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_#>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function parsePendingDecisionsFromBootstrapJson(body: string): PendingDecisionSummary[] {
  const parsed = JSON.parse(body) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.pendingDecisions)) {
    return [];
  }

  const titleByTaskId = new Map<string, string>();
  if (Array.isArray(parsed.tasks)) {
    for (const item of parsed.tasks) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id === "string" && typeof rec.title === "string" && rec.title.trim()) {
        titleByTaskId.set(rec.id, rec.title.trim());
      }
    }
  }

  const out: PendingDecisionSummary[] = [];
  for (const item of parsed.pendingDecisions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      !rec.id.trim() ||
      typeof rec.task_id !== "string" ||
      !rec.task_id.trim() ||
      typeof rec.question !== "string"
    ) {
      continue;
    }
    out.push({
      id: rec.id.trim(),
      taskId: rec.task_id.trim(),
      taskTitle: titleByTaskId.get(rec.task_id.trim()) ?? null,
      question: rec.question,
      reason: typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : null,
    });
  }
  return out;
}

export async function fetchPendingDecisionsSnapshot(
  url: NormalizedKilndUrl,
): Promise<PendingDecisionSummary[]> {
  const validated = validateKilndUrl(url.baseUrl);
  const body = await new Promise<string>((resolve, reject) => {
    const req = http.request(
      {
        hostname: validated.host,
        port: validated.port,
        path: "/api/bootstrap",
        method: "GET",
        headers: {
          Host: validated.hostHeader,
          Accept: "application/json",
        },
        timeout: FETCH_TIMEOUT_MS,
      },
      (res) => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume();
          reject(new Error(`bootstrap status ${res.statusCode ?? 0}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    );
    req.on("timeout", () => req.destroy(new Error("bootstrap request timed out")));
    req.on("error", reject);
    req.end();
  });
  return parsePendingDecisionsFromBootstrapJson(body);
}

/**
 * Reconnect-safe native desktop notifier for newly arriving approval (`waiting`) decisions.
 * Retains strong references to active Electron `Notification` instances until click/close
 * so V8 GC cannot drop click handlers while a banner is visible.
 */
export class DesktopDecisionNotifier {
  private readonly seenIds = new Set<string>();
  private readonly activeNotifications = new Set<DesktopNotificationLike>();
  private readonly isSupported: () => boolean;
  private readonly isWindowFocused: () => boolean;
  private readonly onOpenTask: (taskId: string) => void;
  private readonly onAttention?: () => void;
  private readonly createNotification: (opts: {
    title: string;
    body: string;
    silent: boolean;
  }) => DesktopNotificationLike;
  private readonly maxSeenIds: number;
  private seeded = false;

  constructor(options: DesktopDecisionNotifierOptions) {
    this.isSupported = options.isSupported ?? (() => Notification.isSupported());
    this.isWindowFocused = options.isWindowFocused;
    this.onOpenTask = options.onOpenTask;
    this.onAttention = options.onAttention;
    this.createNotification =
      options.createNotification ??
      ((opts) =>
        new Notification({
          title: opts.title,
          body: opts.body,
          silent: opts.silent,
        }));
    this.maxSeenIds = Math.max(16, options.maxSeenIds ?? DEFAULT_MAX_SEEN_IDS);
  }

  private rememberId(id: string): void {
    if (this.seenIds.has(id)) return;
    this.seenIds.add(id);
    if (this.seenIds.size > this.maxSeenIds) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) {
        this.seenIds.delete(oldest);
      }
    }
  }

  /**
   * Reconciles the latest pending decisions snapshot.
   * The very first call seeds existing decision IDs without spamming on app startup;
   * subsequent new `decision.id` arrivals fire native notifications when the window is not focused.
   */
  reconcile(items: readonly PendingDecisionSummary[]): number {
    if (!this.seeded) {
      this.seeded = true;
      for (const item of items) {
        this.rememberId(item.id);
      }
      return 0;
    }

    const fresh: PendingDecisionSummary[] = [];
    for (const item of items) {
      if (!this.seenIds.has(item.id)) {
        this.rememberId(item.id);
        fresh.push(item);
      }
    }
    if (fresh.length === 0) return 0;

    if (this.isWindowFocused()) {
      return 0;
    }

    this.onAttention?.();
    if (!this.isSupported()) {
      return 0;
    }

    let fired = 0;
    for (const item of fresh) {
      const prefix = item.taskTitle ? `${item.taskTitle}：` : `${item.taskId}：`;
      const body = compactNotificationText(`${prefix}${item.question}`);
      const notif = this.createNotification({
        title: "Kiln 需要你拍板",
        body,
        silent: false,
      });
      this.activeNotifications.add(notif);
      notif.on("click", () => {
        this.activeNotifications.delete(notif);
        this.onOpenTask(item.taskId);
      });
      notif.on("close", () => {
        this.activeNotifications.delete(notif);
      });
      notif.show();
      fired += 1;
    }
    return fired;
  }

  get activeCount(): number {
    return this.activeNotifications.size;
  }
}

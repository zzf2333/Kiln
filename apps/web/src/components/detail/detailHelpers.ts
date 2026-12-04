import type { GateReport, StageId } from "@kiln/protocol/web";
import type { TaskDetailResponse, TaskRunDetail } from "../../api/types";
import { fmtTime } from "../../state/format";

export type RunVisualState = "active" | "paused" | "paused_manual" | "returned" | "done";

export interface NormalizedRun {
  raw: TaskRunDetail;
  stage: StageId;
  round: number;
  startMs: number;
  endMs: number | null;
  visualState: RunVisualState;
  executorLabel: string;
  outLabel: string;
}

export type RunToolEvent = Extract<TaskRunDetail["events"][number], { kind: "tool" }>;

export interface ObservedToolSummary {
  shellToolCalls: number;
  mcpToolCalls: number;
  writePaths: string[];
  failedToolEnds: RunToolEvent[];
  repeatedFailure: { name: string; count: number } | null;
}

export interface LiveBurnStep {
  id: string;
  label: string;
  timeText: string;
  done: boolean;
  isError: boolean;
}

export function summarizeObservedRunTools(
  events: readonly TaskRunDetail["events"][number][],
): ObservedToolSummary {
  let shellToolCalls = 0;
  let mcpToolCalls = 0;
  const writePathSet = new Set<string>();
  const failedToolEnds: RunToolEvent[] = [];
  let streakName: string | null = null;
  let streakCount = 0;
  let bestRepeated: { name: string; count: number } | null = null;

  for (const ev of events) {
    if (ev.kind === "file_write") {
      if (ev.path.trim()) writePathSet.add(ev.path.trim());
      continue;
    }
    if (ev.kind !== "tool") continue;
    const isStart = ev.phase === "start";
    const isEnd = ev.phase === "end";
    if (!isEnd) {
      if (/(?:^|\.|__)(?:wb_|mcp)/i.test(ev.name)) {
        mcpToolCalls += 1;
      } else {
        shellToolCalls += 1;
      }
    }
    if (isEnd && ev.isError) {
      failedToolEnds.push(ev);
      if (streakName === ev.name) {
        streakCount += 1;
      } else {
        streakName = ev.name;
        streakCount = 1;
      }
      if (streakCount >= 3 && (!bestRepeated || streakCount > bestRepeated.count)) {
        bestRepeated = { name: ev.name, count: streakCount };
      }
    } else if (isEnd && !isStart && !ev.isError) {
      streakName = null;
      streakCount = 0;
    }
  }

  return {
    shellToolCalls,
    mcpToolCalls,
    writePaths: Array.from(writePathSet),
    failedToolEnds,
    repeatedFailure: bestRepeated,
  };
}

export function extractLiveBurnSteps(
  events: readonly TaskRunDetail["events"][number][],
): LiveBurnStep[] {
  const items: LiveBurnStep[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.kind === "tool") {
      const target = ev.target ? ` ${ev.target}` : "";
      const detail = ev.detail && ev.isError ? ` (${ev.detail})` : "";
      const label = `${ev.name}${target}${detail}`;
      const isEnd = ev.phase === "end";
      if (isEnd && items.length > 0) {
        const prev = items[items.length - 1]!;
        if (!prev.done && prev.label.startsWith(ev.name)) {
          prev.done = true;
          prev.isError = Boolean(ev.isError);
          prev.timeText = fmtTime(ev.at);
          continue;
        }
      }
      items.push({
        id: `ev-${i}`,
        label,
        timeText: fmtTime(ev.at),
        done: isEnd,
        isError: Boolean(ev.isError),
      });
    } else if (ev.kind === "file_write") {
      items.push({
        id: `ev-${i}`,
        label: `write_file ${ev.path}`,
        timeText: fmtTime(ev.at),
        done: true,
        isError: false,
      });
    }
  }
  const tail = items.slice(-5);
  if (tail.length > 0 && tail.every((s) => s.done) && !tail[tail.length - 1]!.isError) {
    tail[tail.length - 1] = { ...tail[tail.length - 1]!, done: false };
  }
  return tail;
}

export function parseStageFromDir(dirName: string): StageId {
  const parts = dirName.split("-");
  const candidate = parts.length > 1 ? parts.slice(1).join("-") : dirName;
  const known: StageId[] = [
    "intake",
    "plan",
    "implement",
    "research",
    "verify",
    "review",
    "accept",
    "triage",
    "advise",
    "deliver",
  ];
  return known.includes(candidate as StageId) ? (candidate as StageId) : "implement";
}

export function isGatePassed(gate: GateReport): boolean {
  return (
    gate.schema_ok && gate.scope_ok && gate.artifacts_ok !== false && gate.accept_exit_code === 0
  );
}

export function verdictMeta(vs: RunVisualState, stage: StageId): [string, string] {
  if (vs === "active") return ["进行中", "live"];
  if (vs === "paused") return ["等你决定", "ask"];
  if (vs === "paused_manual") return ["已暂停", "paused"];
  if (vs === "returned") return ["退回", "bad"];
  return [stage === "verify" || stage === "review" || stage === "accept" ? "通过" : "完成", "ok"];
}

export function normalizeTaskRuns(detail: TaskDetailResponse, nowMs: number): NormalizedRun[] {
  const { card, state: taskState, pendingDecision } = detail;
  return detail.runs.map((r, idx) => {
    const stage = r.meta?.stage ?? parseStageFromDir(r.dirName);
    const round = r.meta?.round ?? 1;
    const startIso = r.startedAt ?? r.meta?.started_at ?? r.events[0]?.at ?? card.created_at;
    const startMs = Number.isFinite(new Date(startIso).getTime())
      ? new Date(startIso).getTime()
      : nowMs;

    const exitEvent = r.events.find((e) => e.kind === "exit");
    const lastEvent = r.events[r.events.length - 1];
    const isActiveRun =
      r.status === "active" ||
      (taskState.status === "running" &&
        r.meta?.run_id !== undefined &&
        r.meta.run_id === taskState.activeRunId);

    let endMs: number | null = null;
    if (!isActiveRun) {
      if (r.endedAt) {
        endMs = new Date(r.endedAt).getTime();
      } else if (exitEvent) {
        endMs = new Date(exitEvent.at).getTime();
      } else if (r.gate?.checked_at) {
        endMs = new Date(r.gate.checked_at).getTime();
      } else if (lastEvent) {
        endMs = new Date(lastEvent.at).getTime();
      } else {
        endMs = startMs + 60_000;
      }
      if (!Number.isFinite(endMs) || endMs < startMs) {
        endMs = startMs + 60_000;
      }
    }

    const isLastRun = idx === detail.runs.length - 1;
    const gateFailed = r.gate !== null && !isGatePassed(r.gate);
    const receiptReturned =
      r.receipt !== null && /\bverdict:\s*(changes_requested|fail)\b/i.test(r.receipt);
    const exitFailed = exitEvent?.kind === "exit" && exitEvent.reason === "failed";

    let visualState: RunVisualState = "done";
    if (isActiveRun) {
      visualState = "active";
    } else if (taskState.status === "paused" && isLastRun) {
      visualState = "paused_manual";
    } else if (
      taskState.status === "waiting" &&
      ((pendingDecision?.run_id && r.meta?.run_id === pendingDecision.run_id) ||
        (!pendingDecision?.run_id && isLastRun))
    ) {
      visualState = "paused";
    } else if (gateFailed || receiptReturned || exitFailed) {
      visualState = "returned";
    }

    const executorLabel = r.meta ? `${r.meta.role} · ${r.meta.agent} / ${r.meta.model}` : "内核";
    const outLabel = r.gate
      ? `exit ${r.gate.accept_exit_code}`
      : r.receipt
        ? "RECEIPT.md"
        : isActiveRun
          ? "进行中"
          : r.dirName;

    return { raw: r, stage, round, startMs, endMs, visualState, executorLabel, outLabel };
  });
}

export function computeStationStatus(
  st: StageId,
  normalizedRuns: readonly NormalizedRun[],
  detail: TaskDetailResponse,
): { cls: string; sub: string } {
  const { card, state: taskState } = detail;
  const matching = normalizedRuns.filter((r) => r.stage === st);
  if (matching.length === 0) {
    if (st === "intake") {
      return { cls: "done", sub: fmtTime(card.created_at) };
    }
    if (st === "verify") {
      if (taskState.status === "running" && taskState.stage === "verify") {
        return { cls: "live", sub: "进行中" };
      }
      for (let i = normalizedRuns.length - 1; i >= 0; i--) {
        const implRun = normalizedRuns[i]!;
        if (implRun.stage === "implement" && implRun.raw.gate != null) {
          return isGatePassed(implRun.raw.gate)
            ? { cls: "done", sub: "门禁通过" }
            : { cls: "returned", sub: "门禁未过" };
        }
      }
    }
    if (st === "deliver") {
      if (taskState.status === "done") {
        const doneEvent = detail.stateEvents
          ? [...detail.stateEvents].reverse().find((ev) => ev.type === "done")
          : undefined;
        return { cls: "done", sub: fmtTime(doneEvent?.at ?? card.updated_at) };
      }
      if (taskState.status === "running" && taskState.stage === "deliver") {
        return { cls: "live", sub: "进行中" };
      }
      if (taskState.status === "waiting" && taskState.stage === "deliver") {
        return { cls: "blocked", sub: "等你决定" };
      }
      if (taskState.status === "paused" && taskState.stage === "deliver") {
        return { cls: "paused-manual", sub: "已暂停" };
      }
      if (taskState.status === "external") {
        return { cls: "live", sub: "等待外部" };
      }
    }
    return { cls: "todo", sub: "—" };
  }
  const last = matching[matching.length - 1]!;
  if (last.visualState === "active") {
    return { cls: "live", sub: `进行中${last.round > 1 ? ` · 第 ${last.round} 轮` : ""}` };
  }
  if (last.visualState === "paused") {
    return { cls: "blocked", sub: "等你决定" };
  }
  if (last.visualState === "paused_manual") {
    return { cls: "paused-manual", sub: "已暂停" };
  }
  if (last.visualState === "returned") {
    return { cls: "returned", sub: "已退回" };
  }
  const endIso = last.endMs ? new Date(last.endMs).toISOString() : null;
  return {
    cls: "done",
    sub: `${fmtTime(endIso)}${matching.length > 1 ? ` · ${matching.length} 轮` : ""}`,
  };
}

export function formatRawRunEvent(ev: TaskRunDetail["events"][number]): string {
  if (ev.kind === "message") return ev.text;
  if (ev.kind === "session_bound") {
    return `[session] ${ev.providerSessionId}${ev.providerSessionPath ? ` (${ev.providerSessionPath})` : ""}`;
  }
  if (ev.kind === "tool") {
    const phaseTag = ev.phase ? `:${ev.phase}` : "";
    const errTag = ev.isError ? ":error" : "";
    const exitTag = typeof ev.exitCode === "number" ? ` (exit=${ev.exitCode})` : "";
    const detailTag = ev.detail ? ` — ${ev.detail}` : "";
    return `[tool${phaseTag}${errTag}] ${ev.name}${ev.target ? ` -> ${ev.target}` : ""}${exitTag}${detailTag}`;
  }
  if (ev.kind === "file_write") return `[write] ${ev.path}`;
  if (ev.kind === "approval") return `[approval] ${ev.action}: ${ev.detail}`;
  if (ev.kind === "usage") {
    return `[usage] ${ev.agent}/${ev.model} in=${ev.inputTokens} cached=${ev.cachedInputTokens} out=${ev.outputTokens}`;
  }
  if (ev.kind === "stall_warning") {
    const phaseLabel = ev.phase === "soft_warning" ? "软告警" : "停滞中止";
    const actionLabel =
      ev.action === "retry_stage"
        ? " → 自动重入当前阶段"
        : ev.action === "invoke_advisor"
          ? " → 转入 advisor 破局"
          : ev.action === "escalate_failure"
            ? " → 异常升级待人处理"
            : "";
    return `[stall_warning · ${phaseLabel}] silent=${ev.silentSec}s probe=${ev.probeAlive === null || ev.probeAlive === undefined ? "unknown" : ev.probeAlive ? "alive" : "dead"}${actionLabel}${ev.detail ? ` (${ev.detail})` : ""}`;
  }
  if (ev.kind === "exit") {
    return `[exit] ${ev.reason}${ev.detail ? ` (${ev.detail})` : ""}`;
  }
  return "[thinking]";
}

export function formatSteerToast(res: { interrupted: boolean; mode?: string }): string {
  if (res.mode === "interrupt_in_place") return "已同轮即时切入新指令";
  return res.interrupted ? "已中断当前棒并携新指令重跑" : "已记录补充纠偏指令，下一棒生效";
}

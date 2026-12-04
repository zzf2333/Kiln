import type { RunMeta, StageId, StateEvent, SteerNote } from "@kiln/protocol";
import { isReadOnlyRole } from "../backend/index.js";

export interface UnconsumedSteerNote {
  steer_id: string;
  at: string;
  message: string;
  stage?: StageId;
}

/**
 * Projects durable `steered` events from `state.ndjson` into UI/handoff `SteerNote[]`.
 */
export function extractActiveSteerNotes(
  events: readonly StateEvent[],
  contractVersion?: number,
): SteerNote[] {
  const notes: SteerNote[] = [];
  for (const ev of events) {
    if (ev.type !== "steered") {
      continue;
    }
    if (contractVersion !== undefined && ev.contract_version !== contractVersion) {
      continue;
    }
    notes.push({
      id: ev.steer_id,
      at: ev.at,
      message: ev.message,
      interrupt: ev.interrupt,
      contract_version: ev.contract_version,
      ...(ev.stage !== undefined ? { stage: ev.stage } : {}),
    });
  }
  return notes;
}

/**
 * Returns non-interrupt `steered` directives queued after `runId` started that have not yet been
 * absorbed into an in-place same-run steer (`ev.in_place_run_id === runId`).
 */
export function extractUnconsumedPostDispatchSteers(
  events: readonly StateEvent[],
  runId: string,
  runStartedAt: string,
  contractVersion: number,
): UnconsumedSteerNote[] {
  let runEventIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === "running" && ev.run_id === runId) {
      runEventIdx = i;
      break;
    }
  }

  let postDispatchEvents: readonly StateEvent[];
  if (runEventIdx >= 0) {
    postDispatchEvents = events.slice(runEventIdx + 1);
  } else {
    const startedMs = Date.parse(runStartedAt);
    if (!Number.isFinite(startedMs)) {
      return [];
    }
    postDispatchEvents = events.filter((ev) => {
      const evMs = Date.parse(ev.at);
      return Number.isFinite(evMs) && evMs >= startedMs;
    });
  }

  const absorbedIds = new Set<string>();
  let legacyBaselineIdx = -1;
  for (let i = 0; i < postDispatchEvents.length; i += 1) {
    const ev = postDispatchEvents[i]!;
    if (
      ev.type === "steered" &&
      ev.contract_version === contractVersion &&
      ev.in_place_run_id === runId
    ) {
      if (ev.absorbed_steer_ids !== undefined) {
        for (const id of ev.absorbed_steer_ids) {
          absorbedIds.add(id);
        }
      } else {
        legacyBaselineIdx = i;
      }
    }
  }

  const out: UnconsumedSteerNote[] = [];
  for (let i = 0; i < postDispatchEvents.length; i += 1) {
    if (i <= legacyBaselineIdx) {
      continue;
    }
    const ev = postDispatchEvents[i]!;
    if (
      ev.type === "steered" &&
      !ev.interrupt &&
      ev.contract_version === contractVersion &&
      !absorbedIds.has(ev.steer_id)
    ) {
      out.push({
        steer_id: ev.steer_id,
        at: ev.at,
        message: ev.message,
        ...(ev.stage !== undefined ? { stage: ev.stage } : {}),
      });
    }
  }
  return out;
}

/**
 * Returns true if any non-interrupt `steered` directive arrived after the current run started
 * (or after its latest in-place steer absorption) so a follow-up rework round is required.
 */
export function hasUnconsumedPostDispatchSteer(
  events: readonly StateEvent[],
  runId: string,
  runStartedAt: string,
  contractVersion: number,
): boolean {
  return (
    extractUnconsumedPostDispatchSteers(events, runId, runStartedAt, contractVersion).length > 0
  );
}

/**
 * Builds the live prompt injected into a warm session during same-run in-place steer.
 */
export function buildInPlaceSteerPrompt(input: {
  taskId: string;
  runMeta: RunMeta;
  queuedMessages: readonly string[];
  message: string;
  at: string;
}): string {
  const parts = [
    `[用户即时纠偏（同轮续跑 · ${input.at}）]`,
    `当前阶段仍沿用运行 \`${input.runMeta.run_id}\`（contract_version: v${input.runMeta.contract_version}，任务 ${input.taskId}），未改契约边界与工作区租约。`,
  ];
  if (input.queuedMessages.length > 0) {
    parts.push(
      [
        "此前本轮运行期间已排队的补充纠偏指令（一并同轮吸收生效）：",
        ...input.queuedMessages.map((msg, idx) => `${idx + 1}. ${msg}`),
      ].join("\n"),
    );
  }
  parts.push("请立即吸收以上纠偏要求并在本回合继续推进至提交阶段回执：", input.message);
  return parts.join("\n\n");
}

/**
 * Builds the in-run reminder prompt when an agent ended output without a valid receipt.
 */
export function buildInRunReceiptNudgePrompt(params: {
  receiptPath: string;
  runMeta: RunMeta;
  reason: string;
  mcpEnabled: boolean;
  attempt: number;
  maxAttempts: number;
}): string {
  const { receiptPath, runMeta, reason, mcpEnabled, attempt, maxAttempts } = params;
  const submitAction = mcpEnabled
    ? `调用 \`wb_submit_receipt\` 提交合法回执（如确有阻塞请调用 \`wb_ask_decision\`）`
    : isReadOnlyRole(runMeta.role)
      ? `严禁再调用任何工具或尝试写文件！请立即在本次回复正文中直接原样输出完整合法回执（第一行必须是 \`---\`，不要包裹代码围栏）`
      : runMeta.role === "verifier"
        ? `严禁再重复执行检查命令或修改工作区文件！请立即将合法回执写入 \`${receiptPath}\`，或直接在本次回复正文中输出完整合法回执（第一行必须是 \`---\`，不要包裹代码围栏）`
        : `将合法回执写入工作区外指定绝对路径 \`${receiptPath}\`（严禁在当前项目工作区内创建相对路径 \`RECEIPT.md\` 等越界文件）`;
  return [
    `### 单步单会话闭环提醒（第 ${attempt}/${maxAttempts} 次）`,
    `你本轮虽然结束了输出，但当前阶段 \`${runMeta.stage}\` 尚未收到可结案的回执：${reason}`,
    `请**就在当前会话内**直接补齐并${submitAction}（不要忽略该要求或重述计划）：`,
    `- \`run_id\`: \`${runMeta.run_id}\``,
    `- \`contract_version\`: \`${runMeta.contract_version}\``,
  ].join("\n");
}

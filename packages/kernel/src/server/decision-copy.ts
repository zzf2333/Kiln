import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DecisionOptionSchema,
  PendingDecisionSchema,
  parseFrontmatterMarkdown,
  type DecisionOption,
  type PendingDecision,
} from "@kiln/protocol";

/**
 * 面向所有向人类发起「需要你决定」请求的 Agent（`wb_ask_decision` / `outcome: need_decision`）的通俗化书写规范。
 */
export const HUMAN_DECISION_WRITING_GUIDANCE = [
  `**向人类请求拍板时的表达要求（必须遵守）**：`,
  `- \`reason\`：只填 ≤24 字的简短中文原因标签（如「工作区代码落后于主分支」「缺少接口字段说明」）；**严禁把整段长分析或英文报错塞进 \`reason\`**。`,
  `- \`question\`：面向不熟悉内部细节的真人决策者，用通俗直白、详细易懂的中文（Markdown 分段/列表）讲清 4 件事：① **发生了什么（前因）**、② **为什么会卡在这里（原因）**、③ **不处理或选错会有什么后果（影响）**、④ **现在需要对方做什么**。若提供终端命令，请放在代码块里，并用大白话说明「执行后看到什么代表成功、是否会影响其他改动」；若出现分支、工作树、scope、Fast-forward 等技术名词，必须紧跟一句大白话解释其含义。`,
  `- \`options\`：每个选项的 \`label\` 写清一眼看懂的中文动作；**必填 \`cost_note\`**，用通俗中文详细说明选择该项后系统具体会做什么、是否会改动文件或丢弃已有进度、以及预期结果。`,
].join("\n");

/**
 * 面向讨论助手 `resolver`（`wb_plan(mode: "update_decision")` / `kiln-decision-patch`）的通俗化书写规范。
 */
export const RESOLVER_DECISION_WRITING_GUIDANCE = [
  `**同步右侧「需要你决定」卡片时的表达要求（必须遵守）**：`,
  `- \`question\`：用通俗直白、详细易懂的中文（Markdown 分段/列表）写清 ① **前因（发生了什么）**、② **卡点（为什么无法自动继续）**、③ **后果（不处理或选错的影响）**、④ **下一步具体怎么做**。避免堆砌未解释的 Git/内部术语，终端命令请放在代码块并说明「执行后看到什么算成功」。`,
  `- \`options\`：每项 \`label\` 用简短中文动作，并用 \`cost_note\`（或 \`note\`）详细写明选择该项后的执行步骤、文件改动范围、风险代价与预期结果。`,
].join("\n");

/**
 * 对话选项组件协议说明（供 intake 与 resolve 对话角色共用）。
 */
export const KILN_OPTIONS_PROMPT_INSTRUCTION = [
  `选项组件协议（重要）：正文可自由使用对比表格或要点阐述利弊，但**只要本轮回复需要用户做选择或确认**（包括多方案 A/B/C 对比、多题澄清、或“同意并继续 / 有补充说明”这类二选一确认），**必须**在回复最末尾附一个 \`\`\`kiln-options\\n{...}\\n\`\`\` JSON 代码块（即使前面或末尾已附 \`kiln-draft-patch\` / \`kiln-decision-patch\` / \`kiln-contract-patch\`，只要同时需要用户点选或确认，也一并附带；纯信息汇报无需用户选答时不要附带）。`,
  `格式：\`\`\`kiln-options\n{"questions":[{"number":"1","title":"<简短问题标题>","multi_select":false,"options":[{"key":"A","label":"<简短选项标题>","detail":"<收益与代价说明>","recommended":true,"needs_input":false},{"key":"B","label":"<备选或补充说明选项>","detail":"<适用条件与代价>","needs_input":false}]}]}\n\`\`\`（最多 6 个选项 \`A\`–\`F\`，推荐项设 \`recommended: true\`，需用户补充具体名称/原因的选项设 \`needs_input: true\`，多选题设 \`multi_select: true\`；系统会自动剥离此块并弹出底部选择向导）。`,
].join("\n");

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function updateFenceState(
  line: string,
  fence: { char: "`" | "~"; len: number } | null,
): { char: "`" | "~"; len: number } | null {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return fence;
  const marker = match[1]!;
  const markerChar = marker[0] as "`" | "~";
  if (!fence) {
    if (markerChar === "`" && match[2]!.includes("`")) {
      return null;
    }
    return { char: markerChar, len: marker.length };
  }
  if (fence.char === markerChar && marker.length >= fence.len && match[2]!.trim().length === 0) {
    return null;
  }
  return fence;
}

/**
 * Extracts the content under a Markdown heading (`#`–`###`) in a receipt body,
 * ignoring `#` lines inside fenced code blocks.
 */
export function extractSection(markdownBody: string, heading: string): string {
  const headingRe = new RegExp(`^#{1,3}[ \\t]+${escapeRegExp(heading)}(?:[ \\t:(（][^\\r\\n]*)?$`);
  const anyHeadingRe = /^#{1,3}[ \t]+/;
  const lines = markdownBody.split(/\r?\n/);

  let fence: { char: "`" | "~"; len: number } | null = null;
  let capturing = false;
  const collected: string[] = [];

  for (const line of lines) {
    const nextFence = updateFenceState(line, fence);
    const inFence = fence !== null || nextFence !== null;
    fence = nextFence;

    if (!inFence && !capturing && headingRe.test(line)) {
      capturing = true;
      continue;
    }
    if (capturing) {
      if (!inFence && anyHeadingRe.test(line)) {
        break;
      }
      collected.push(line);
    }
  }

  return collected.join("\n").trim();
}

function uniqueOptionId(baseId: string, existing: readonly DecisionOption[]): string {
  if (!existing.some((opt) => opt.id === baseId)) {
    return baseId;
  }
  let suffix = 1;
  while (existing.some((opt) => opt.id === `${baseId}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseId}-${suffix}`;
}

/**
 * Extracts a structured `PendingDecision` from a role receipt submitted with `outcome: need_decision`,
 * preserving full background details from `## 未完成或待决问题` / `## 待决问题`.
 */
export function extractDecisionFromNeedDecisionReceipt(
  rawReceipt: string,
  taskId: string,
  runId: string,
  contractVersion: number,
  body: string,
): PendingDecision {
  const parsedFm = parseFrontmatterMarkdown(rawReceipt).frontmatter;
  const issueSection = (
    extractSection(body, "未完成或待决问题") || extractSection(body, "待决问题")
  ).trim();
  const hasUsefulIssueSection = issueSection.length > 0 && !/^无[。.！!]?$/.test(issueSection);

  const fmQuestion =
    typeof parsedFm.question === "string" && parsedFm.question.trim().length > 0
      ? parsedFm.question.trim()
      : "";

  let question: string;
  if (fmQuestion) {
    question =
      hasUsefulIssueSection && !fmQuestion.includes(issueSection)
        ? `${fmQuestion}\n\n${issueSection.slice(0, 1800)}`
        : fmQuestion;
  } else if (hasUsefulIssueSection) {
    question = issueSection.slice(0, 2400);
  } else {
    question = `任务 "${taskId}" 在执行过程中提出待决问题，请确认继续方案`;
  }

  const reason =
    typeof parsedFm.reason === "string" && parsedFm.reason.trim().length > 0
      ? parsedFm.reason.trim()
      : "worker_need_decision";

  const category =
    typeof parsedFm.category === "string" && parsedFm.category.trim().length > 0
      ? parsedFm.category.trim()
      : "worker_decision";

  let options: DecisionOption[] | null = null;
  if (Array.isArray(parsedFm.options)) {
    const parsedOpts = z.array(DecisionOptionSchema).min(1).safeParse(parsedFm.options);
    if (parsedOpts.success) {
      options = parsedOpts.data;
    }
  }

  if (!options) {
    const parsedFromBullets: DecisionOption[] = [];
    const sourceText = hasUsefulIssueSection ? issueSection : body;
    for (const line of sourceText.split(/\r?\n/)) {
      const m =
        /^[-*]\s+\[([^\]]+)\]\s+(.+?)(?:\s+\(action:\s*(resume|return_external|finish|cancel)\))?$/i.exec(
          line.trim(),
        );
      if (!m) continue;
      const optId = m[1]!.trim();
      const optLabel = m[2]!.trim();
      if (optId.length === 0 || optLabel.length === 0 || /^[xX]$/.test(optId)) {
        continue;
      }
      const parsedOpt = DecisionOptionSchema.safeParse({
        id: optId,
        label: optLabel,
        action: (m[3]?.toLowerCase() ?? "resume") as DecisionOption["action"],
        recommended: parsedFromBullets.length === 0,
      });
      if (parsedOpt.success) {
        parsedFromBullets.push(parsedOpt.data);
      }
    }
    if (parsedFromBullets.length > 0) {
      options = parsedFromBullets;
    }
  }

  let strippedReturnExternal = false;
  if (options) {
    const filtered = options.filter((opt) => opt.action !== "return_external");
    if (filtered.length !== options.length) {
      strippedReturnExternal = true;
      options = filtered;
    }
  }

  if (!options || options.length === 0) {
    options = [
      DecisionOptionSchema.parse({
        id: "opt-resume",
        label: "确认澄清并继续推进当前阶段",
        action: "resume",
        target_stage: "implement",
        cost_note: "带着你的补充说明唤醒任务，重新进入实施阶段继续执行。",
        recommended: true,
      }),
      DecisionOptionSchema.parse({
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        cost_note: "立即终止当前任务，不会把未完成的改动合入主分支。",
        recommended: false,
      }),
    ];
  } else if (strippedReturnExternal) {
    if (!options.some((opt) => opt.action === "resume")) {
      options.unshift(
        DecisionOptionSchema.parse({
          id: uniqueOptionId("opt-resume", options),
          label: "确认澄清并继续推进当前阶段",
          action: "resume",
          target_stage: "implement",
          cost_note: "带着你的补充说明唤醒任务，重新进入实施阶段继续执行。",
          recommended: !options.some((opt) => opt.recommended),
        }),
      );
    }
    if (!options.some((opt) => opt.action === "cancel")) {
      options.push(
        DecisionOptionSchema.parse({
          id: uniqueOptionId("opt-cancel", options),
          label: "取消任务",
          action: "cancel",
          cost_note: "立即终止当前任务，不会把未完成的改动合入主分支。",
          recommended: false,
        }),
      );
    }
    if (!options.some((opt) => opt.recommended)) {
      const promoteIdx = options.findIndex((opt) => opt.action === "resume");
      const targetIdx = promoteIdx >= 0 ? promoteIdx : 0;
      options[targetIdx] = { ...options[targetIdx]!, recommended: true };
    }
  }

  const effectiveQuestion = strippedReturnExternal
    ? `${question}\n\n（注：执行阶段不支持自动转入外部等待，已由内核移除不合法的 return_external 选项）`
    : question;

  return PendingDecisionSchema.parse({
    id: `dec-${randomUUID().slice(0, 8)}`,
    task_id: taskId,
    run_id: runId,
    contract_version: contractVersion,
    reason,
    category,
    question: effectiveQuestion,
    options,
    created_at: new Date().toISOString(),
  });
}

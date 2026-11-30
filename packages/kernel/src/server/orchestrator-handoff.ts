import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  DecisionOptionSchema,
  PendingDecisionSchema,
  getImplementAgentMode,
  getVerifyGateCheckMode,
  parseFrontmatterMarkdown,
  serializeFrontmatterMarkdown,
  type AcceptEntryKind,
  type AcceptServiceStatus,
  type AdvisorRequest,
  type DecisionOption,
  type PendingDecision,
  type RoleId,
  type StageId,
  type StateEvent,
  type SteerNote,
  type TaskCard,
  type VerifierCapability,
} from "@kiln/protocol";
import { isReadOnlyRole } from "../backend/index.js";
import type { KilnStore } from "../store/index.js";
import { parseContextMapHeader } from "./context-map.js";
import { selectActiveLedgerEntriesForHandoff } from "./improvements.js";
import { readOptionalText } from "./pending-decisions.js";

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
 * Returns true if a non-interrupt `steered` directive arrived after the current run started
 * so the worker could not have observed it in its initial dispatch prompt.
 */
export function hasUnconsumedPostDispatchSteer(
  events: readonly StateEvent[],
  runId: string,
  runStartedAt: string,
  contractVersion: number,
): boolean {
  let runEventIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === "running" && ev.run_id === runId) {
      runEventIdx = i;
      break;
    }
  }
  if (runEventIdx >= 0) {
    return events
      .slice(runEventIdx + 1)
      .some(
        (ev) => ev.type === "steered" && !ev.interrupt && ev.contract_version === contractVersion,
      );
  }
  const startedMs = Date.parse(runStartedAt);
  if (!Number.isFinite(startedMs)) {
    return false;
  }
  return events.some(
    (ev) =>
      ev.type === "steered" &&
      !ev.interrupt &&
      ev.contract_version === contractVersion &&
      Date.parse(ev.at) > startedMs,
  );
}

export function extractSection(markdownBody: string, heading: string): string {
  const pattern = new RegExp(`^#{1,3}[ \\t]+${heading}(?:[ \\t:(（][^\\r\\n]*)?(?=\\r?\\n|$)`, "m");
  const match = pattern.exec(markdownBody);
  if (!match) return "";
  const after = markdownBody.slice(match.index + match[0].length);
  const next = /^#{1,3}[ \t]+/m.exec(after);
  return (next ? after.slice(0, next.index) : after).trim();
}

export function buildReceiptTemplateSection(params: {
  role: RoleId;
  workspaceMode: TaskCard["workspace_mode"];
  verifierEntryMode?: "cli" | "browser" | "desktop_gui";
}): string {
  const { role, workspaceMode, verifierEntryMode = "cli" } = params;
  const fallbackRef = workspaceMode === "git_worktree" ? "HEAD" : workspaceMode;
  const staticRunIdPlaceholder = "<REPLACE_WITH_RUN_ID>";
  const staticInputRefPlaceholder = workspaceMode === "git_worktree" ? "HEAD" : fallbackRef;

  let templateMarkdown: string;
  let fieldNotes: string[];

  switch (role) {
    case "worker": {
      templateMarkdown = serializeFrontmatterMarkdown(
        {
          run_id: staticRunIdPlaceholder,
          contract_version: 1,
          outcome: "completed",
          input_ref: staticInputRefPlaceholder,
          output_ref: "<产物路径或提交Hash>",
          changed_paths: ["<改动文件相对路径>"],
          accept_result: "pass",
          is_bugfix: false,
          complexity_escalate: false,
        },
        [
          "## 改动说明",
          "<简要说明本次修改内容>",
          "",
          "## 验证命令与真实输出",
          "<粘贴真实执行的验收命令与输出摘要>",
          "",
          "## 未完成或待决问题",
          "无",
          "",
        ].join("\n"),
      );
      fieldNotes = [
        "- `run_id` / `contract_version`: 提交时务必替换为末尾「本轮执行指令」给出的真实值",
        "- `outcome`: 仅允许 `completed` | `need_decision`（若提交 `need_decision`，尤其是 file-protocol 工作区如 `pi`，可在 frontmatter 附带 `category` 如 `workflow_replan` / `technical_ambiguity` / `implementation_choice` 与 `question`，由内核自动唤醒 `advisor`）",
        "- `accept_result`: 仅允许 `pass` | `fail` | `skipped`",
        "- `changed_paths`: 字符串数组（相对路径，或 `host_scoped` 下的绝对白名单路径）",
        "- `is_bugfix`: 布尔值；若为 `true`，必须额外包含非空的 `## 修前复现证据` 二级标题章节",
      ];
      break;
    }
    case "reviewer": {
      templateMarkdown = serializeFrontmatterMarkdown(
        {
          run_id: staticRunIdPlaceholder,
          contract_version: 1,
          reviewed_ref: staticInputRefPlaceholder,
          verdict: "pass",
          p0: 0,
          p1: 0,
          p2: 0,
        },
        [
          "## 结论",
          "<审查总结与放行/退回结论>",
          "",
          "## 缺陷清单",
          "无",
          "",
          "## 测试真实性与复现核查",
          "<核查验收命令与测试是否真实有效>",
          "",
        ].join("\n"),
      );
      fieldNotes = [
        "- `run_id` / `contract_version`: 提交时务必替换为末尾「本轮执行指令」给出的真实值",
        "- `verdict`: 仅允许 `pass` | `changes_requested`",
        "- **重要**：`p0`、`p1`、`p2` 必须为非负整数（如 `0`、`1`），**绝不能写成数组 `[]`**；具体问题明细请写在 `## 缺陷清单` 正文中",
        '- 可选结构化字段 `findings`: 数组项 `{ severity: "P0"|"P1"|"P2", title, location?, detail? }`（仍须保留整型 `p0/p1/p2` 与正文 `## 缺陷清单`）',
        "- `reviewed_ref`: 被审查的提交 Hash 或工作区产物引用（非空字符串）",
      ];
      break;
    }
    case "verifier": {
      const requiresScreenshot =
        verifierEntryMode === "browser" || verifierEntryMode === "desktop_gui";
      const sampleEvidence = requiresScreenshot ? ["evidence/scenario-1.png"] : [];
      templateMarkdown = serializeFrontmatterMarkdown(
        {
          run_id: staticRunIdPlaceholder,
          contract_version: 1,
          verified_ref: staticInputRefPlaceholder,
          verdict: "pass",
          entry_mode: verifierEntryMode,
          passed_scenarios: 1,
          failed_scenarios: 0,
          console_errors_count: 0,
          evidence_files: [...sampleEvidence],
          scenarios: [
            {
              name: "主流程真实操作验收",
              status: "pass",
              note: requiresScreenshot
                ? "<简述实际触发的动作与页面/桌面反馈>"
                : "<记录真实执行的终端命令、退出码与关键输出摘要>",
              evidence_files: [...sampleEvidence],
            },
          ],
        },
        [
          "## 验收场景明细",
          "- 场景 1：<逐项记录真实输入、动作、观测到的状态变更与视觉/终端结果>",
          "",
        ].join("\n"),
      );
      fieldNotes = [
        "- `run_id` / `contract_version`: 提交时务必替换为末尾「本轮执行指令」给出的真实值",
        "- `verdict`: 仅允许 `pass` | `fail`（与 `failed_scenarios > 0` 或任意失败场景互斥）",
        "- `entry_mode`: 推荐明确声明 `browser` | `desktop_gui` | `cli` | `artifact`",
        "- `passed_scenarios`、`failed_scenarios`: 必须为非负整数",
        requiresScreenshot
          ? "- `evidence_files` / `scenarios`: 当前任务需真实界面截图，请将非空截图落盘于本轮 `evidence/` 目录并列出相对路径；严禁引用未生成的文件"
          : "- `evidence_files` / `scenarios`: CLI 任务默认无需截图，请保持 `evidence_files: []`；仅当确有真实非空终端日志写入本轮 `evidence/` 目录时才填写对应相对路径，严禁引用不存在的 `.png` 或日志文件",
        "- `verified_ref`: 被验收对象引用（非空字符串）",
      ];
      break;
    }
    case "triage": {
      templateMarkdown = serializeFrontmatterMarkdown(
        {
          run_id: staticRunIdPlaceholder,
          contract_version: 1,
          recommendation: "retry",
          summary: "<一句异常研判摘要>",
        },
        [
          "## 异常事实",
          "<列出观察到的错误日志、状态与失败证据>",
          "",
          "## 研判结论",
          "<给出根因判断与推荐动作>",
          "",
        ].join("\n"),
      );
      fieldNotes = [
        "- `run_id` / `contract_version`: 提交时务必替换为末尾「本轮执行指令」给出的真实值",
        "- `recommendation`: 仅允许 `retry` | `escalate_advisor` | `ask_human`",
        "- `summary`: 非空字符串摘要",
      ];
      break;
    }
    case "advisor": {
      templateMarkdown = serializeFrontmatterMarkdown(
        {
          run_id: staticRunIdPlaceholder,
          contract_version: 1,
          outcome: "resolved",
          chosen_approach: "<选定技术方案>",
        },
        [
          "## 技术取舍",
          "<说明备选方案对比与选型依据>",
          "",
          "## 授权裁决",
          "<明确后续实施方向与边界>",
          "",
        ].join("\n"),
      );
      fieldNotes = [
        "- `run_id` / `contract_version`: 提交时务必替换为末尾「本轮执行指令」给出的真实值",
        "- `outcome`: 仅允许 `resolved` | `need_decision`",
        "- `chosen_approach`: 非空字符串",
        "- `decision_kind` / `target_stage`: 可选；`decision_kind` 支持 `plan` | `technical_ambiguity` | `review_deadlock` | `stuck_recovery` | `workflow_replan` | `subtask_split`；`target_stage` 仅限 `implement` | `review`",
        '- `workflow_patch` (可选，与 `spawn_subtasks` 互斥): 动态重排剩余流程 `{ rationale, replace_remaining_steps }`（严禁删除既有 `accept`/`deliver`）。`replace_remaining_steps` 元素必须严格符合 `WorkflowStep`：`{ kind: "agent", stage: "research", role: "advisor", fresh_context: true, roster_role?: "researcher" | "debugger" }`、`{ kind: "agent", stage: "plan", role: "advisor", fresh_context: true }`、`{ kind: "agent", stage: "implement", role: "worker", fresh_context: false, roster_role?: "main_dev" | "fast_fix" | "frontend_ui" | "doc_writer" }`、`{ kind: "gate", stage: "verify", check: "full" }`、`{ kind: "agent", stage: "review", role: "reviewer", fresh_context: true }`',
        "- `spawn_subtasks` (可选，与 `workflow_patch` 互斥): 2–12 张并行/有向依赖子卡提案 `[{ temp_id, title, depends_on_temp_ids, roster_role?, include_review, contract: { goal, end, scope, accept_cmd? }, brief_markdown }]`（2–4 张且 scope 属父卡严格子集时自动裂变并行）",
        "- `requires_contract_change` / `requires_scope_expansion` / `requires_human_approval`: 布尔值（默认 `false`；任一为 `true` 将触发内核护栏转交人类批准）",
      ];
      break;
    }
    default:
      return "";
  }

  return [
    `## 阶段回执格式要求`,
    `请严格按以下 \`${role}\` 角色模板提交回执（YAML frontmatter 与必需二级标题缺一不可；格式校验失败将返回 \`400 invalid_receipt\` 且不会消耗当前阶段租约，可按报错修正后同回合重提）：`,
    ...fieldNotes,
    ``,
    "```markdown",
    templateMarkdown.trimEnd(),
    "```",
  ].join("\n");
}

export interface HandoffPayload {
  stablePrefix: string;
  dynamicTail: string;
  fullMarkdown: string;
}

export interface AcceptEnvHandoffContext {
  entryKind: AcceptEntryKind;
  requiredCapability?: VerifierCapability;
  primaryUrl?: string;
  services?: AcceptServiceStatus[];
  observeHttp?: boolean;
  entryHint?: string;
  evidenceDir: string;
}

export interface BuildHandoffParams {
  store: KilnStore;
  card: TaskCard;
  runId: string;
  runDirName: string;
  stage: StageId;
  round: number;
  role: RoleId;
  cwd: string;
  inputRef?: string;
  mcpEnabled: boolean;
  advisorReq?: AdvisorRequest | null;
  rosterRoleId?: string;
  stepLabel?: string;
  customInstructions?: string;
  escalatedFrom?: string;
  escalatedDiffStat?: string;
  deliverConflictNote?: string;
  previousFailureSummary?: string | null;
  previousReviewSummary?: string | null;
  cumulativeDiffStat?: string | null;
  previousAcceptSummary?: string | null;
  acceptEnvContext?: AcceptEnvHandoffContext | null;
  implementMode?: "normal" | "dry_run_only" | "test_first_lock";
  lockedContractTests?: readonly string[];
  receiptPathOverride?: string;
}

function buildLayer0WorkspaceSafetyNote(card: TaskCard, role: RoleId, stage: StageId): string {
  const isReadOnlyStageOrRole =
    role !== "worker" ||
    stage === "plan" ||
    stage === "research" ||
    stage === "review" ||
    stage === "triage" ||
    stage === "advise" ||
    stage === "accept";
  if (isReadOnlyStageOrRole) {
    return `当前为严格只读核查模式：工作区位于下文指定路径，严禁修改源码、写暂存文件或执行 git commit、git merge 或 git push。`;
  }

  const isHostTwoPhase =
    card.workspace_mode === "host_scoped" &&
    (getImplementAgentMode(card) === "dry_run_only" ||
      getVerifyGateCheckMode(card) === "staged_only");

  if (isHostTwoPhase) {
    return `当前为 host_op 两阶段确定性执行（Phase 1 · dry_run_only）：只能把待写入/待执行的脚本、配置文件等产物放入下文指定沙盒暂存目录 staged/，并在回执 changed_paths 中列出对应的宿主机目标绝对路径，严禁直接修改宿主机目标或运行直接改动宿主机的正式命令！Phase 1 门禁采用 staged_only（不会预先运行宿主机正式 accept_cmd），工作区根目录若存在 \`host-snapshot.json\`（由 kilnd 宿主机预采集的只读进程与已装应用快照），请优先直接读取使用；沙盒内 \`/bin/ps\` 或 \`sfltool\` 权限受限属于正常现象，不得仅以此将全部明确目标降级为 0 项。鉴于 Phase 1 盘点与人工交付审批之间可能存在时间差，宿主机清理/迁移脚本在正式执行时若遇目标原路径已不存在，应幂等记录 \`already_missing\` 跳过，仅对越界、符号链接逃逸或权限异常返回非零退出码。在确认待执行目标非空且完成暂存与 dry-run 自检后请直接提交 outcome: completed（accept_result 可填 skipped 或 pass），若最终可执行目标确实为 0 项则必须提交 outcome: need_decision 说明原因并请求用户确认，严禁把“0 项空动作计划”作为 outcome: completed 推入交付审批，严禁提出 action: return_external。后续落盘审批、交付命令执行与最终 accept_cmd 验真将由 Kiln 内核在 deliver 阶段原子完成。`;
  }
  if (card.workspace_mode === "host_scoped") {
    return `当前为 host_scoped 模式：只能把待写文件写入下文指定沙盒暂存目录 staged/，并在回执 changed_paths 中列出对应的宿主机目标绝对路径，严禁直接修改宿主机目标文件！如存在 \`host-snapshot.json\` 请优先读取使用，不得跳过关键业务动作提交 0 项空计划；提交 outcome: completed 后将由 Kiln 内核向用户发起落盘审批并原子写入，严禁使用或提出 action: return_external。`;
  }
  if (card.workspace_mode === "git_worktree") {
    return `当前为 git_worktree 模式：你只需编辑下文指定工作区内 scope 允许的文件并运行验收命令，严禁在受限沙箱里执行 git commit、git merge 或 git push；通过门禁后将由 kilnd 内核统一提交并合入。`;
  }
  return `当前为 scratch_dir 模式：仅可在下文指定的独立产物目录内写入产物并如实在 changed_paths 中声明相对路径。`;
}

function buildStageCognitiveDirective(params: {
  stage: StageId;
  card: TaskCard;
  cwd: string;
  rosterRoleId?: string;
  hasResearchDoc?: boolean;
  round?: number;
  hasAdvisorOrHumanDecision?: boolean;
  hasDownstreamHumanApproval?: boolean;
  implementMode?: "normal" | "dry_run_only" | "test_first_lock";
  lockedContractTests?: readonly string[];
  receiptPathOverride?: string;
}): string {
  const {
    stage,
    card,
    cwd,
    rosterRoleId,
    hasResearchDoc,
    round = 1,
    hasAdvisorOrHumanDecision = false,
    hasDownstreamHumanApproval = false,
    implementMode = "normal",
    lockedContractTests = [],
  } = params;
  if (stage === "research") {
    return [
      `### 阶段认知与自由度模式 · 前置调研阶段 (research · advisor) · 高密度代码地图`,
      `- 当前正在只读分析目标工作区 ${cwd} 与《产品方案》(BRIEF.md)。`,
      `- 鼓励广度查证代码现状、调用链、依赖边界与风险前提，**只报告客观事实与精确文件/符号索引，不拍板产品或最终架构方案**，严禁直接修改源码或暂存文件。`,
      `- 请在回执正文按固定 4 段结构输出高密度调研结论（供下游方案/PM 直接使用）：`,
      `  1. \`## 项目环境与运行基线\``,
      `  2. \`## 相关文件与精确符号\`（文件路径 + 符号/行号 + 一句话职责）`,
      `  3. \`## 现有调用链与不变量\``,
      `  4. \`## 已核查风险与可用验收命令\``,
      `- 完成后提交 advisor 角色回执（outcome: resolved）；若必须改契约/扩 scope/人类审批，请在 frontmatter 置位 requires_* 字段或提交 outcome: need_decision。`,
    ].join("\n");
  }
  if (stage === "plan") {
    const planGranularityNote =
      card.track === "L1"
        ? `- 当前为 L1 轻量任务：直接收敛给出唯一清晰、可执行的实施方案即可，不要无故发散多套重方案。`
        : `- 当前为 ${card.track} 复杂任务：严守立项阶段已确认的产品方向（不得推翻 BRIEF）；请先在内部技术层面对比 **2–3 条可行实现路线** 的利弊与风险，再收敛为唯一可执行的 \`PLAN.md\`，并明确写出**前置验收场景**与 **\`Re-plan if\` 停手重规划条件**。`;
    const reconReuseNote = hasResearchDoc
      ? `- **上游已提供 \`RESEARCH.md\` 代码地图**：请先以调研结论为事实底图做架构权衡与方案设计，仅对关键不变量或存疑文件做定点核查，避免重复全仓 grep 扫描。`
      : "";
    return [
      `### 阶段认知与自由度模式：方案设计模式（plan · 只读）`,
      `- 当前正在只读分析目标工作区 ${cwd}、BRIEF.md 与调研结论。`,
      ...(reconReuseNote ? [reconReuseNote] : []),
      planGranularityNote,
      `- 若大任务在目标与 \`contract.scope\` 内可拆为 2–4 个正交并行模块，可在回执 frontmatter 提交 \`spawn_subtasks\` 自动裂变为并行子卡并让父卡进入总验收屏障（超 4 张或越界需人类审批；\`host_scoped\` 禁拆子卡）。`,
      `- 严禁直接修改源码或暂存文件；完成后提交 advisor 角色回执（outcome: resolved）；若必须改契约/扩 scope/人类审批，请在 frontmatter 置位 requires_* 字段或提交 outcome: need_decision。`,
    ].join("\n");
  }
  if (stage === "advise") {
    return [
      `### 阶段认知与自由度模式：顾问裁决模式（advise · 只读）`,
      `- 当前正在只读分析目标工作区 ${cwd}、产品方案、历史裁决与触发上下文。`,
      `- 严禁直接修改源码或暂存文件；严禁擅自更改交付目标、扩大 contract.scope 或越过人类红线。`,
      `- **收敛效率纪律**：仅聚焦触发本次阻塞的争议点做定点只读核查，严禁对无关文件或整台宿主机从头全量重扫；裁决正文须精炼可执行，勿复述上下文里已有的长段背景。`,
      `- 若当前问题源于流程步骤/角色不适配（如缺少前置调研 \`researcher\`/\`debugger\`、缺少 \`plan\`、或需切换实施角色 \`main_dev\`/\`fast_fix\`/\`frontend_ui\`/\`doc_writer\`），可在 \`outcome: resolved\` 中附 \`workflow_patch\` 重排剩余流程；若发现需拆解多模块，可附 \`spawn_subtasks\`（不与 \`workflow_patch\` 同用）。`,
      `- 请在已授权契约内给出明确可执行的单一选型建议并提交 outcome: resolved（可通过 target_stage 指定回到 implement 或 review）；若判定必须修改契约（requires_contract_change: true）、扩大 scope（requires_scope_expansion: true）或需人类批准红线副作用（requires_human_approval: true），请如实在 frontmatter 标明或提交 outcome: need_decision，由内核转交本人拍板。`,
    ].join("\n");
  }
  if (stage === "verify") {
    return `### 阶段认知与自由度模式：独立测试增强（verify · ${rosterRoleId ?? "tester"}）\n- 工作区位于 ${cwd}。请聚焦补充或核查测试覆盖与边界用例，严禁改动 contract.scope 之外文件、严禁篡改冻结测试文件、严禁跳过真实验证。\n- 完成后提交 worker 角色回执，Kiln 内核仍将统一重跑确定性验收门禁（accept_cmd）与范围/冻结校验。`;
  }
  if (stage === "deliver") {
    return `### 阶段认知与自由度模式：合并交付准备（deliver · ${rosterRoleId ?? "deliverer"}）\n- 工作区位于 ${cwd}。你仅可在隔离工作树内完成提交整理或合并前冲突预检，严禁在工作树内执行 git push 或修改主仓库。\n- 完成后提交 worker 角色回执，最终合并、审批与交付落盘由 Kiln 内核确定性执行。`;
  }
  if (stage === "review") {
    const lines = [
      `### 阶段认知与自由度模式：独立对抗审查（review · 只读冷隔离 · round ${round}）`,
      `- 请审查改动是否满足 BRIEF 与交付契约、是否存在真实可复现缺陷以及测试是否真实有效；严禁修改工作区文件，提交 reviewer 角色回执。`,
      `- **P1 严格分级红线**：仅**确定性可复现错误、真实数据误删/损坏风险、安全边界绕过、崩溃或明确违反契约**才可标为 P0/P1 并阻塞放行；低概率理论并发假想、风格措辞或提示性建议${
        hasDownstreamHumanApproval ? "（且本任务产物具备可逆隔离或下游人工审批把关）" : ""
      }一律归为 **P2**（\`p0: 0, p1: 0, verdict: pass\`），严禁拿低概率假想竞态阻塞交付。`,
    ];
    if (hasAdvisorOrHumanDecision) {
      lines.push(
        `- **尊重已生效裁决**：上方「历史裁决」中由 \`advisor\` 或 \`human\` 明确拍板的取舍与排除边界属于已授权基线，**严禁在审查中推翻或二次否定**；仅核验实现是否忠实落地该裁决及是否引入新回归。`,
      );
    }
    if (round >= 2) {
      lines.push(
        `- **第 ${round} 轮复核收敛模式**：请对照下方「上轮审查缺陷清单」优先验证上轮指出的 P0/P1 是否已修复、修补是否引入新回归；**严禁为退回而另起炉灶新造边缘理论级 P1**。若上轮 P0/P1 均已修复且无确定性严重缺陷，请果断给出 \`verdict: pass\`。`,
      );
    }
    return lines.join("\n");
  }
  if (stage === "accept") {
    return [
      `### 阶段认知与自由度模式：真实用户黑盒验收（accept · 只读黑盒）`,
      `- 请从真实用户入口严格按 BRIEF 场景与边界逐项验证交付产物与体验，严禁修改任何工作区/源码文件，仅可写验收回执或 evidence 证据文件。`,
      `- 同一条验证命令或检查通过一次即可记录结果并进入下一步，严禁反复重跑同一个已通过的命令。`,
      `- 全部场景验证完成后立即退出工具调用并按要求提交 \`verifier\` 角色回执；若收到内核收尾提示，请立即停止工具调用并输出完整回执。`,
    ].join("\n");
  }
  if (stage === "triage") {
    return `### 阶段认知与自由度模式：异常研判（triage · 只读）\n- 请基于失败事实与磁盘日志判定根因并给出 retry / escalate_advisor / ask_human 建议，严禁修改工作区文件，提交 triage 角色回执。`;
  }
  if (implementMode === "test_first_lock") {
    return [
      `### 阶段认知与自由度模式：红绿建测物理隔离 · 红灯出卷阶段 (implement · test_first_lock · 只写失败测试)`,
      `- 工作区位于 ${cwd}。你正在执行 **E1 红绿建测前置出卷节点**，职责是为契约目标编写可验证的失败测试。`,
      `- **严格路径白名单**：本步改动必须 100% 仅限 \`contract.scope\` 内的测试文件（\`*.test.*\`、\`*.spec.*\`、\`**/__tests__/**\` 或 \`evals/**\`）；**严禁新增或修改任何业务源码，也严禁篡改既有冻结文件**。`,
      `- **红灯前提约束**：提交回执前，你新增/修改的测试在当前未实现业务源码下**必须确定性失败（\`accept_cmd\` 返回非 0 退出码）**。内核回执后将依次执行 3 道 0-Token 物理安检（仅测试文件变动 → \`accept_cmd\` 红灯复验 → 提交并与 SHA256 动态锁定写入 \`frozen_baseline.json\`），一旦发现改动业务源码或 \`accept_cmd\` 意外 exit 0 将立即回滚重出。`,
      `- 若经只读核查发现需求存在无法先写测试的技术歧义，请提交 \`outcome: "need_decision"\`（\`category: "technical_ambiguity"\`）说明原因。`,
    ].join("\n");
  }
  if (card.workspace_mode === "host_scoped") {
    return [
      `### 阶段认知与自由度模式：本机暂存收敛执行（implement · host_scoped）`,
      `- 请严格遵循定稿方案与交付契约生成暂存产物，所有写盘仅限 \`staged/\`（工作区根目录 \`host-snapshot.json\` 为只读宿主快照，严禁修改）。`,
      `- 沙盒内 \`/bin/ps\`、\`sfltool\` 等系统枚举命令被拒时，**应优先采信 \`host-snapshot.json\` 与 \`launchctl\` 结果**；对无对应已装 \`.app\`/输入法、不在 \`host-snapshot.json\` 活跃进程中且无活跃 \`launchctl\` 作业的高置信度目标，应纳入可执行清单（可逆隔离方案下安全可控），交由后续人工交付审批终审。`,
      `- 若最终判定可执行目标数为 0，禁止提交 \`outcome: completed\` 静默送审空方案，须提交 \`outcome: need_decision\` 说明缺口并请求用户决定。`,
    ].join("\n");
  }
  const lockedTestsNote =
    lockedContractTests.length > 0
      ? `\n- **红绿建测锁定考卷生效中**：下列测试文件已被 \`test_first_lock\` 锁定并纳入 \`frozen_baseline.json\` 冻结基线，**严禁修改、删除或削弱断言**（一旦触碰将被 0-Token 门禁立即拒收）：${lockedContractTests.map((p) => `\`${p}\``).join("、")}。你只能修改业务源码使测试由红转绿；若经严格核查确信某条锁定测试本身与 \`BRIEF\`/\`PLAN\` 矛盾，请勿私自改测试，须提交 \`outcome: "need_decision"\`（\`category: "technical_ambiguity"\`）请求 \`advisor\` 通过 \`workflow_patch\` 解锁重出。`
      : "";
  return `### 阶段认知与自由度模式：严格收敛执行（implement）\n- 请严格遵循定稿方案与交付契约做最小完整落地，严禁越过 \`contract.scope\` 或自行扩大需求边界；若触发方案中的 \`Re-plan if\` 条件、发现不可逾越前提或需要重编排步骤/角色，请立即通过 \`outcome: need_decision\`（\`category: "workflow_replan"\`）上报以唤醒 \`advisor\` 重排，而非盲目强改。${lockedTestsNote}`;
}

/**
 * Strips duplicated YAML frontmatter `rationale` payloads from append-only `decisions.md`
 * entries before embedding them in HANDOFF.md, keeping full readable bodies intact.
 */
export function formatDecisionsForHandoff(rawDecisions: string): string {
  const trimmed = rawDecisions.trim();
  if (!trimmed) return "";
  const lines = trimmed.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const isStartBoundary = lines[i] === "---" && (i === 0 || lines[i - 1]?.trim() === "");
    if (isStartBoundary) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j] === "---") {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        const fmLines = lines.slice(i + 1, closeIdx);
        const hasDecisionMeta = fmLines.some((l) =>
          /^(?:decider|decided_at|schema_version):/.test(l),
        );
        if (hasDecisionMeta) {
          const metaMap: Record<string, string> = {};
          for (const l of fmLines) {
            const m = /^(id|decider|contract_version|action|decided_at):\s*(.+)$/.exec(l);
            if (m) metaMap[m[1]!] = m[2]!.trim();
          }
          const parts = [
            metaMap.id ? `id=${metaMap.id}` : "",
            metaMap.decider ? `decider=${metaMap.decider}` : "",
            metaMap.contract_version ? `v${metaMap.contract_version}` : "",
            metaMap.action ? `action=${metaMap.action}` : "",
            metaMap.decided_at ? `at=${metaMap.decided_at}` : "",
          ].filter(Boolean);
          out.push(parts.length > 0 ? `[裁决记录 · ${parts.join(" | ")}]` : "[裁决记录]");
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out.push(lines[i]!);
    i += 1;
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Builds a prefix-cache-friendly 4-layer HANDOFF payload:
 * Layer 0 (cross-task static safety + static receipt schema)
 * -> Layer 1 (space ledger)
 * -> Layer 2 (task-frozen contract, paths, stage-projected artifacts, attachments, append-only decisions)
 * -> Dynamic Boundary -> Layer 3 (per-run metadata, stage cognitive directive, failure/review deltas, steer).
 */
export function buildHandoffPayload(params: BuildHandoffParams): HandoffPayload {
  const {
    store,
    card,
    runId,
    runDirName,
    stage,
    round,
    role,
    cwd,
    inputRef,
    mcpEnabled,
    advisorReq,
    rosterRoleId,
    stepLabel,
    customInstructions,
    escalatedFrom,
    escalatedDiffStat,
    deliverConflictNote,
    previousFailureSummary,
    previousReviewSummary,
    cumulativeDiffStat,
    previousAcceptSummary,
    acceptEnvContext,
    implementMode,
    lockedContractTests,
    receiptPathOverride,
  } = params;

  const brief = readOptionalText(store.paths.briefMd(card.id)) ?? "";
  const researchDoc =
    stage !== "research" ? (readOptionalText(store.paths.researchMd(card.id)) ?? "") : "";
  const planDoc =
    stage !== "plan" && stage !== "research"
      ? (readOptionalText(store.paths.planMd(card.id)) ?? "")
      : "";
  const rawDecisions = readOptionalText(store.paths.decisionsMd(card.id)) ?? "";
  const decisions = rawDecisions ? formatDecisionsForHandoff(rawDecisions) : "";
  const hasAdvisorOrHumanDecision =
    decisions.length > 0 &&
    /decider=(advisor|human)|技术顾问裁决|最终决定与重跑范围/.test(decisions);
  const hasDownstreamHumanApproval =
    card.workspace_mode === "host_scoped" ||
    Boolean(card.contract.human_accept) ||
    Boolean(card.workflow?.steps.some((s) => s.kind === "approval"));
  const ledger = store.readLedger(card.space);
  const activeLedgerEntries = ledger ? selectActiveLedgerEntriesForHandoff(ledger.entries) : [];
  const ledgerText =
    activeLedgerEntries.length > 0
      ? activeLedgerEntries.map((e) => `- ${e.rule}`).join("\n")
      : "(无)";

  const stateEvents = store.readStateEvents(card.id);
  const steerNotes = extractActiveSteerNotes(stateEvents, card.contract_version);
  const latestImplementDecidedNotes: Array<{
    at: string;
    decision_id: string;
    target_stage?: string;
    summary?: string;
  }> = [];
  if (stage === "implement") {
    let lastImplRunIdx = -1;
    for (let idx = stateEvents.length - 1; idx >= 0; idx -= 1) {
      const ev = stateEvents[idx]!;
      if (ev.type === "running" && ev.stage === "implement") {
        lastImplRunIdx = idx;
        break;
      }
    }
    const decisionBlocks = decisions
      ? decisions.split(/(?=^\[裁决记录)/m).map((block) => block.trim())
      : [];
    for (const ev of stateEvents.slice(lastImplRunIdx + 1)) {
      if (ev.type === "decided" && ev.action === "resume") {
        const matchedBlock = decisionBlocks.find((block) => block.includes(`id=${ev.decision_id}`));
        latestImplementDecidedNotes.push({
          at: ev.at,
          decision_id: ev.decision_id,
          ...(ev.target_stage !== undefined ? { target_stage: ev.target_stage } : {}),
          ...(matchedBlock ? { summary: matchedBlock } : {}),
        });
      }
    }
  }

  const advisorRoutingHint =
    role === "worker" || role === "reviewer"
      ? `- 若遇到纯技术选型、架构/数据结构取舍或界面排版歧义（不改变产品目标、外部行为、\`contract.scope\` 与人类红线），请将 \`category\` 设为 \`technical_ambiguity\`（或 \`design_tradeoff\` / \`layout_ambiguity\`），内核将优先交由技术顾问决策；若涉及改需求目标、扩范围或高风险外部动作，请使用对应人类审批类别直接交由用户拍板。`
      : "";

  // Layer 0: cross-task static protocol & receipt schema (zero per-task/per-run volatile fields)
  const isReadOnlyNoMcp = !mcpEnabled && isReadOnlyRole(role);
  const genericProtocolNote = mcpEnabled
    ? [
        `请使用 kiln-mcp 工具（wb_get_context / wb_read_ledger / wb_submit_receipt / wb_ask_decision）提交阶段产物。`,
        ...(advisorRoutingHint ? [advisorRoutingHint] : []),
      ].join("\n")
    : isReadOnlyNoMcp
      ? [
          `当前为只读无 MCP 会话（已禁用文件写入工具）：严禁尝试写盘或寻找写文件方式。`,
          `- 每个需核查的文件或目录最多读取 1 次，完成核对后立即停止调用任何工具！`,
          `- 请在**最终回复正文**中直接原样输出完整阶段回执（第一行必须是 \`---\`，不要包裹 \`\`\`markdown 代码围栏，且包含全部必需二级标题）；\`kilnd\` 将自动校验并持久化回执。`,
          `- 若遇到阻塞需要裁决，请在回执 frontmatter 填写 outcome: need_decision、category、question 与 options，并在正文 "## 未完成或待决问题" 写明详情。`,
          ...(advisorRoutingHint ? [advisorRoutingHint] : []),
        ].join("\n")
      : [
          `当前执行环境未注入 MCP，请严格遵守文件降级协议：`,
          `- 阶段回执**只能**写入下文末尾「# 本轮执行指令」给出的**工作区外回执绝对路径**（位于 \`.kiln/tasks/.../runs/.../\` 目录）；**严禁在当前项目工作区 (\`cwd\`) 内创建回执或任何临时协议文件**，否则必触发 \`scope_ok=false\` 范围门禁拦截！`,
          `- 若遇到阻塞需要裁决，请在回执 frontmatter 填写 outcome: need_decision、category、question 与 options，并在正文 "## 未完成或待决问题" 写明详情。`,
          ...(advisorRoutingHint ? [advisorRoutingHint] : []),
        ].join("\n");

  const effectiveAcceptCfg =
    card.contract.accept_entry ?? store.readSpace(card.space)?.accept_entry;
  const effectiveEntryKind = effectiveAcceptCfg?.kind ?? acceptEnvContext?.entryKind;
  const effectiveReqCap =
    effectiveAcceptCfg && "required_capability" in effectiveAcceptCfg
      ? effectiveAcceptCfg.required_capability
      : acceptEnvContext?.requiredCapability;
  const verifierEntryMode: "cli" | "browser" | "desktop_gui" =
    effectiveEntryKind === "desktop_app" || effectiveReqCap === "desktop_gui"
      ? "desktop_gui"
      : (effectiveEntryKind === "http_server" && effectiveReqCap === "browser") ||
          effectiveReqCap === "browser"
        ? "browser"
        : "cli";

  const receiptTemplateSection = buildReceiptTemplateSection({
    role,
    workspaceMode: card.workspace_mode,
    verifierEntryMode,
  });

  const sortedAttachments = [...(card.attachments ?? [])].sort((a, b) =>
    a.rel_path.localeCompare(b.rel_path),
  );

  // Stage context projection (progressive disclosure against Context Rot)
  const artifactSections: string[] = [];
  if (brief) {
    artifactSections.push(`## 立项说明 (BRIEF)\n${brief}`);
  }
  if (researchDoc) {
    if (stage === "implement" && planDoc.trim().length > 0) {
      artifactSections.push(
        `## 调研结论 (RESEARCH.md 指针)\n- 调研结论已收敛至下方 \`PLAN.md\`，如需核查原始代码地图请按需读取：${store.paths.researchMd(card.id)}`,
      );
    } else if (stage !== "accept") {
      artifactSections.push(`## 调研结论 (RESEARCH.md)\n${researchDoc}`);
    }
  }
  if (planDoc) {
    if (stage === "accept") {
      artifactSections.push(
        `## 技术实施方案 (PLAN.md 指针)\n- 真实验收应保持用户视角黑盒核查；如需对照方案详情可按需读取：${store.paths.planMd(card.id)}`,
      );
    } else {
      artifactSections.push(`## 技术实施方案 (PLAN.md)\n${planDoc}`);
    }
  }
  const contextMapDoc =
    stage !== "accept" ? readOptionalText(store.paths.contextMapMd(card.id)) : null;
  if (contextMapDoc) {
    const counts = parseContextMapHeader(contextMapDoc);
    const statsLabel = counts
      ? `（Scope ${counts.scope} 文件 / 关联单测 ${counts.tests} 个 / 反向引用 ${counts.importers} 处 / Scope 外调用 ${counts.oos} 处）`
      : "";
    artifactSections.push(
      `## 代码地图索引 (CONTEXT_MAP.md 指针)\n- 路径：${store.paths.contextMapMd(card.id)}${statsLabel}\n- 如需定位 Scope 导出骨架、反向调用爆炸半径或关联单测，请按需 read_file 读取上述文件（本轮未全量内联以节省上下文）。`,
    );
  }

  const workspacePathLine =
    card.workspace_mode === "host_scoped"
      ? `- 沙盒暂存目录 (stagedDir): ${store.paths.stagedDir(card.id)}\n- 宿主机只读快照: ${path.join(cwd, "host-snapshot.json")}`
      : `- 工作区路径 (cwd): ${cwd}`;

  const stablePrefix = [
    `## 安全与协议要求`,
    buildLayer0WorkspaceSafetyNote(card, role, stage),
    genericProtocolNote,
    ...(customInstructions && customInstructions.trim().length > 0
      ? [``, `## 槽位专属指令 (${stepLabel ?? rosterRoleId ?? role})`, customInstructions.trim()]
      : stepLabel && stepLabel.trim().length > 0
        ? [``, `## 当前步骤 (${stepLabel.trim()})`]
        : []),
    ``,
    ...(receiptTemplateSection ? [receiptTemplateSection, ``] : []),
    `## 空间决策账本 (${card.space})`,
    ledgerText,
    ``,
    `## 交付契约`,
    `- task_id: ${card.id}`,
    `- contract_version: ${card.contract_version}`,
    `- workspace_mode: ${card.workspace_mode}`,
    workspacePathLine,
    `- 目标: ${card.contract.goal}`,
    `- 终点: ${card.contract.end}`,
    `- 验收命令: \`${card.contract.accept_cmd}\``,
    `- 可改范围: ${card.contract.scope.join(", ")}`,
    ``,
    ...(artifactSections.length > 0 ? [...artifactSections, ``] : []),
    ...(sortedAttachments.length > 0
      ? [
          `## 任务附件 (${sortedAttachments.length})`,
          ...sortedAttachments.map((att) => {
            const diskName = path.posix.basename(att.rel_path.replace(/\\/g, "/"));
            return `- ${att.filename} (${att.mime_type}) -> ${store.paths.taskAttachmentFile(card.id, diskName)}`;
          }),
          ``,
        ]
      : []),
    ...(decisions ? [`## 历史裁决 (decisions)`, decisions, ``] : []),
  ].join("\n");

  const advisorContextSection = advisorReq
    ? [
        `## 触发顾问的待决与异常上下文`,
        `- 触发原因: ${advisorReq.trigger} (${advisorReq.reason})`,
        `- 来源阶段: ${advisorReq.source_stage}${advisorReq.source_role ? ` · ${advisorReq.source_role}` : ""} (${advisorReq.source_run_id})`,
        `- 问题类别: ${advisorReq.category}`,
        ...(advisorReq.failure_fingerprint
          ? [
              `- 连续同错指纹: ${advisorReq.failure_fingerprint}（连续 ${advisorReq.consecutive_failures ?? 1} 次）`,
            ]
          : []),
        `- 问题描述: ${advisorReq.question}`,
        ...(advisorReq.options.length > 0
          ? [
              `- 原候选选项:\n${advisorReq.options
                .map((o) => `  - [${o.id}] ${o.label} (action=${o.action})`)
                .join("\n")}`,
            ]
          : []),
      ].join("\n")
    : "";

  const steerSection =
    steerNotes.length > 0
      ? [
          `## 运行中补充纠偏指令（Steer，未变更契约）`,
          `以下为用户在任务执行期间补充的纠偏提示，请在不违反 \`contract.scope\`、验收命令与人类红线的前提下优先遵循：`,
          ...steerNotes.map((n) => `- [${n.at}${n.interrupt ? " · 已中断重跑" : ""}] ${n.message}`),
        ].join("\n")
      : "";

  const failureDeltaSection =
    previousFailureSummary && previousFailureSummary.trim().length > 0
      ? [`## 上轮门禁失败摘要`, previousFailureSummary.trim()].join("\n")
      : "";

  const reviewDeltaHeading =
    stage === "review" ? "## 上轮审查缺陷清单（本轮复核收敛基线）" : "## 上轮审查退回摘要";
  const reviewDeltaSection =
    previousReviewSummary && previousReviewSummary.trim().length > 0
      ? [reviewDeltaHeading, previousReviewSummary.trim()].join("\n")
      : "";

  const cumulativeDiffSection =
    stage === "review" && cumulativeDiffStat && cumulativeDiffStat.trim().length > 0
      ? [
          `## 全量变更面核查清单（防局部视野盲区 · 必须全量核对）`,
          `以下为本任务自基线以来累计变更的全部文件范围（含此前轮次及本轮返工修改）。在延续上轮审查记忆核验 P0/P1 修复情况的同时，**必须对照全量变更面排查修补引入的连带回归**，严禁只盯上轮指出的局部行号：`,
          "```",
          cumulativeDiffStat.trim(),
          "```",
        ].join("\n")
      : "";

  const acceptDeltaSection =
    previousAcceptSummary && previousAcceptSummary.trim().length > 0
      ? [`## 上轮真实验收失败现场`, previousAcceptSummary.trim()].join("\n")
      : "";

  const spaceAcceptScenarios =
    stage === "accept" ? (store.readSpace(card.space)?.accept_scenarios ?? []) : [];
  const spaceAcceptScenariosSection =
    stage === "accept" && spaceAcceptScenarios.length > 0
      ? [
          `## 空间常驻验收场景（历史复盘防回归，必须逐一核查）`,
          ...spaceAcceptScenarios.map((sc, idx) => `- 回归场景 ${idx + 1}: ${sc}`),
        ].join("\n")
      : "";

  const acceptEnvSection =
    stage === "accept" && acceptEnvContext
      ? [
          `## 被测环境与防假验收要求 (${acceptEnvContext.entryKind})`,
          `- 证据落盘目录 (evidenceDir): \`${acceptEnvContext.evidenceDir}\`（请将截图等真实产物保存在此目录，并在回执中使用 \`evidence/<文件名>\` 相对路径声明）`,
          ...(acceptEnvContext.requiredCapability
            ? [`- 要求验收能力: \`${acceptEnvContext.requiredCapability}\``]
            : []),
          ...(acceptEnvContext.primaryUrl
            ? [`- 主被测访问地址 (accept_url): ${acceptEnvContext.primaryUrl}`]
            : []),
          ...(acceptEnvContext.entryHint ? [`- 入口提示: ${acceptEnvContext.entryHint}`] : []),
          ...(acceptEnvContext.services && acceptEnvContext.services.length > 0
            ? [
                `- 已拉起被测服务：`,
                ...acceptEnvContext.services.map(
                  (svc) =>
                    `  - \`${svc.name}\` [${svc.status}]${svc.url ? ` → ${svc.url}` : svc.port ? ` (port ${svc.port})` : ""}${svc.log_file ? ` · log: ${svc.log_file}` : ""}`,
                ),
              ]
            : []),
          ...(acceptEnvContext.observeHttp
            ? [
                `- **透明流量观测已开启**：内核通过上方代理地址观测真实 HTTP/WS 请求；若报告 \`pass\` 但未产生任何真实请求或缺少真实视觉截图，门禁将直接拦截。`,
              ]
            : []),
          `- **严格只读红线**：严禁修改被测仓库源码；若发现功能/界面缺陷，请如实提交 \`verdict: fail\` 并附失败场景与证据路径交回下游修复。`,
        ].join("\n")
      : "";

  const escalationDeltaSection = escalatedFrom
    ? [
        `## 模型升档接盘摘要 (由 ${escalatedFrom} 升档至 ${rosterRoleId ?? role})`,
        `- 上游便宜/快修槽位 \`${escalatedFrom}\` 触发了确定性升档条件，现已强制冷启并切至当前主力槽位接盘。`,
        `- 请先核查下方已有改动与门禁报错；正确部分可直接沿用，若发现思路偏差请果断局部推翻重构。`,
        ...(escalatedDiffStat && escalatedDiffStat.trim().length > 0
          ? ["```", escalatedDiffStat.trim(), "```"]
          : []),
      ].join("\n")
    : "";

  const deliverConflictSection =
    deliverConflictNote && deliverConflictNote.trim().length > 0
      ? [`## 合并冲突按需处理指令`, deliverConflictNote.trim()].join("\n")
      : "";

  const postRunDecidedSection =
    latestImplementDecidedNotes.length > 0
      ? [
          `## 本轮退回修改裁决（必须响应）`,
          `以下为上一轮执行后最新确认的调整意见，请在既有工作区/暂存产物基础上增量修改后重新提交回执：`,
          ...latestImplementDecidedNotes.map((n) =>
            n.summary
              ? n.summary
              : `- [${n.at}] decision=${n.decision_id}${n.target_stage ? ` -> ${n.target_stage}` : ""}`,
          ),
        ].join("\n")
      : "";

  const dynamicTail = [
    `# 本轮执行指令 (${stage} · round ${round})`,
    `- task_id: ${card.id}`,
    `- run_id: ${runId}`,
    `- role: ${role}`,
    ...(rosterRoleId ? [`- roster_role: ${rosterRoleId}`] : []),
    `- contract_version: ${card.contract_version}`,
    ...(inputRef ? [`- input_ref: ${inputRef}`] : []),
    ...(!mcpEnabled
      ? isReadOnlyNoMcp
        ? [
            `- 本轮为只读无 MCP 回执模式：严禁调用写工具或重复读取文件，请在最终回复正文直接输出完整回执 Markdown（第一行必须是 ---，不要包裹代码围栏）。`,
          ]
        : [
            `- 本轮回执写入路径：${receiptPathOverride ?? store.paths.receiptMd(card.id, runDirName)}`,
            `- ⚠️ 回执路径红线：上方路径位于项目工作区外部，只能写入该绝对路径；严禁在当前项目工作区 (\`${cwd}\`) 下创建相对路径 \`RECEIPT.md\` 或其他越界文件！`,
          ]
      : []),
    `- 提交回执时请将 frontmatter 中的 \`run_id\` 设为 \`${runId}\`、\`contract_version\` 设为 \`${card.contract_version}\`。`,
    ``,
    buildStageCognitiveDirective({
      stage,
      card,
      cwd,
      rosterRoleId,
      hasResearchDoc: researchDoc.trim().length > 0,
      round,
      hasAdvisorOrHumanDecision,
      hasDownstreamHumanApproval,
      ...(implementMode !== undefined ? { implementMode } : {}),
      ...(lockedContractTests !== undefined ? { lockedContractTests } : {}),
    }),
    ``,
    ...(advisorContextSection ? [advisorContextSection, ``] : []),
    ...(escalationDeltaSection ? [escalationDeltaSection, ``] : []),
    ...(deliverConflictSection ? [deliverConflictSection, ``] : []),
    ...(acceptEnvSection ? [acceptEnvSection, ``] : []),
    ...(spaceAcceptScenariosSection ? [spaceAcceptScenariosSection, ``] : []),
    ...(acceptDeltaSection ? [acceptDeltaSection, ``] : []),
    ...(failureDeltaSection ? [failureDeltaSection, ``] : []),
    ...(reviewDeltaSection ? [reviewDeltaSection, ``] : []),
    ...(cumulativeDiffSection ? [cumulativeDiffSection, ``] : []),
    ...(postRunDecidedSection ? [postRunDecidedSection, ``] : []),
    ...(steerSection ? [steerSection, ``] : []),
  ].join("\n");

  const fullMarkdown = `${stablePrefix}\n---\n\n${dynamicTail}`;
  return {
    stablePrefix,
    dynamicTail,
    fullMarkdown,
  };
}

export function buildHandoffMarkdown(params: BuildHandoffParams): string {
  return buildHandoffPayload(params).fullMarkdown;
}

export function extractDecisionFromNeedDecisionReceipt(
  rawReceipt: string,
  taskId: string,
  runId: string,
  contractVersion: number,
  body: string,
): PendingDecision {
  const parsedFm = parseFrontmatterMarkdown(rawReceipt).frontmatter;
  const issueSection = extractSection(body, "未完成或待决问题") || extractSection(body, "待决问题");

  const question =
    typeof parsedFm.question === "string" && parsedFm.question.trim().length > 0
      ? parsedFm.question.trim()
      : issueSection
          .split(/\r?\n/)
          .find((l) => l.trim().length > 0)
          ?.trim() || `任务 "${taskId}" 在执行过程中提出待决问题，请确认继续方案`;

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
    for (const line of body.split(/\r?\n/)) {
      const m =
        /^[-*]\s+\[([^\]]+)\]\s+(.+?)(?:\s+\(action:\s*(resume|return_external|finish|cancel)\))?$/i.exec(
          line.trim(),
        );
      if (m) {
        parsedFromBullets.push(
          DecisionOptionSchema.parse({
            id: m[1]!.trim(),
            label: m[2]!.trim(),
            action: (m[3]?.toLowerCase() ?? "resume") as DecisionOption["action"],
            recommended: parsedFromBullets.length === 0,
          }),
        );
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
        recommended: true,
      }),
      DecisionOptionSchema.parse({
        id: "opt-cancel",
        label: "取消任务",
        action: "cancel",
        recommended: false,
      }),
    ];
  } else if (strippedReturnExternal) {
    if (!options.some((opt) => opt.action === "resume")) {
      options.unshift(
        DecisionOptionSchema.parse({
          id: "opt-resume",
          label: "确认澄清并继续推进当前阶段",
          action: "resume",
          target_stage: "implement",
          recommended: !options.some((opt) => opt.recommended),
        }),
      );
    }
    if (!options.some((opt) => opt.action === "cancel")) {
      options.push(
        DecisionOptionSchema.parse({
          id: "opt-cancel",
          label: "取消任务",
          action: "cancel",
          recommended: false,
        }),
      );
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

const HIGH_RISK_REVIEW_PATH_PREFIXES = [
  "packages/kernel/src/state/",
  "packages/kernel/src/store/",
  "packages/kernel/src/gate/",
  "packages/kernel/src/backend/",
  "packages/kernel/src/server/",
  "packages/mcp/",
  "packages/cli/",
  "apps/desktop/",
  "scripts/install.",
  "scripts/build-binary.mjs",
  ".github/workflows/release.yml",
] as const;

/**
 * Returns true if any modified relative path touches a `high` risk path defined in `REVIEW.md` §2.
 */
export function touchesHighRiskReviewPaths(changedPaths: readonly string[]): boolean {
  for (const rawPath of changedPaths) {
    const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!normalized) {
      continue;
    }
    if (
      HIGH_RISK_REVIEW_PATH_PREFIXES.some((prefix) =>
        prefix.endsWith("/") || prefix.endsWith(".")
          ? normalized.startsWith(prefix)
          : normalized === prefix,
      )
    ) {
      return true;
    }
  }
  return false;
}

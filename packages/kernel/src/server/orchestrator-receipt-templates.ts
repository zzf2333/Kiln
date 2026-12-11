import {
  serializeFrontmatterMarkdown,
  type AcceptEvidencePolicy,
  type RoleId,
  type TaskCard,
  type VerifierEntryMode,
} from "@kiln/protocol";
import { buildVerifierReceiptTemplate } from "./accept-guidance.js";

export function buildReceiptTemplateSection(params: {
  role: RoleId;
  workspaceMode: TaskCard["workspace_mode"];
  verifierEntryMode?: VerifierEntryMode;
  evidencePolicy?: AcceptEvidencePolicy;
}): string {
  const {
    role,
    workspaceMode,
    verifierEntryMode = "cli",
    evidencePolicy = { kind: "none" },
  } = params;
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
        "- `outcome`: 仅允许 `completed` | `need_decision`（若提交 `need_decision`，请务必附带简短中文 `reason`（≤24字）、`category`，并在 `question` 与 `## 未完成或待决问题` 用大白话详细写清「发生了什么前因 → 为什么卡住 → 不处理或选错的后果 → 需要用户做什么」，同时在 `options[].cost_note` 写清各选项动作与影响；非 MCP 如 `pi` 遇内部技术分歧可填 `category: workflow_replan / technical_ambiguity` 由 `advisor` 先行裁决）",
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
      const built = buildVerifierReceiptTemplate({
        workspaceMode,
        verifierEntryMode,
        evidencePolicy,
      });
      templateMarkdown = built.templateMarkdown;
      fieldNotes = built.fieldNotes;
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
        "- `outcome`: 仅允许 `resolved` | `need_decision`（若提交 `need_decision` 转交人类拍板，`chosen_approach` 请用简短通俗中文写清待决焦点，并在正文中按「发生了什么前因 → 为什么卡住 → 不处理或选错的后果 → 建议选项与代价」写明供人工阅读；若具备 `wb_ask_decision` 工具则优先通过工具传入短中文 `reason`、完整 `question` 与带 `cost_note` 的 `options`）",
        "- `chosen_approach`: 非空字符串",
        "- `decision_kind` / `target_stage`: 可选；`decision_kind` 支持 `plan` | `technical_ambiguity` | `review_deadlock` | `stuck_recovery` | `workflow_replan` | `subtask_split` | `contract_amendment`；`target_stage` 支持 `implement` | `review` | `accept`",
        '- `workflow_patch` (可选，与 `spawn_subtasks`、`contract_amendment` 互斥): 动态重排剩余流程 `{ rationale, replace_remaining_steps }`（严禁删除既有 `accept`/`deliver`）。`replace_remaining_steps` 元素必须严格符合 `WorkflowStep`：`{ kind: "agent", stage: "research", role: "advisor", fresh_context: true, roster_role?: "researcher" | "debugger" }`、`{ kind: "agent", stage: "plan", role: "advisor", fresh_context: true }`、`{ kind: "agent", stage: "implement", role: "worker", fresh_context: false, roster_role?: "main_dev" | "fast_fix" | "frontend_ui" | "doc_writer" }`、`{ kind: "gate", stage: "verify", check: "full" }`、`{ kind: "agent", stage: "review", role: "reviewer", fresh_context: true }`',
        "- `spawn_subtasks` (可选，与 `workflow_patch`、`contract_amendment` 互斥): 2–12 张串行/并行有向依赖子卡提案 `[{ temp_id, title, depends_on_temp_ids, roster_role?, include_review, contract: { goal, end, scope, accept_cmd? }, brief_markdown }]`（2–4 张、scope 属父卡子集且仅无依赖并发子卡彼此 scope 互斥时自动裂变；带 `depends_on_temp_ids` 串行依赖的子卡允许 scope 重叠）",
        "- `contract_amendment` (可选，仅 `advise` 阶段且 `git_worktree` + `cruise`/`overnight` 生效，与 `workflow_patch`/`spawn_subtasks` 互斥): 仅在经只读核查实证确认**范围外既有单元测试/快照或局部契约措辞**与交付需求直接矛盾时使用：`{ rationale, add_scope_paths?, clarification_note? }`（`rationale` 需 10–1200 字具体冲突证据；至少提供 `add_scope_paths` 或 `clarification_note` 之一；`add_scope_paths` 最多 5 个具体相对测试/快照路径，严禁通配符、`..`、业务 `src/` 文件、`REVIEW.md` 高风险路径或 E1 冻结测试；`clarification_note` 须正面明确新行为与等价/更强断言替换规则，严禁跳过/禁用/削弱/删除测试；单任务限 1 次，触发自动递增 `contract_version` 并回流 `implement`）",
        "- `requires_contract_change` / `requires_scope_expansion` / `requires_human_approval`: 布尔值（默认 `false`；未附合法 `contract_amendment` 时任一为 `true` 均会触发内核护栏转交人类批准；若触及核心产品目标变更、业务源码扩界、`REVIEW.md` 高风险路径、E1 冻结测试、`host_scoped`/`copilot` 或外部高危副作用，仍必须置位并转交人类）",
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

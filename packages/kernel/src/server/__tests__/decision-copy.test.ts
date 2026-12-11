import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildWorkflowPreset,
  DecisionOptionWithNoteSchema,
  PendingDecisionSchema,
  TaskCardSchema,
  WbPlanInputSchema,
} from "@kiln/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStateMachine } from "../../state/index.js";
import { KilnStore } from "../../store/index.js";
import { extractDecisionFromNeedDecisionReceipt, extractSection } from "../decision-copy.js";
import { buildHandoffMarkdown, buildReceiptTemplateSection } from "../orchestrator-handoff.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiln-decision-copy-"));
  tempDirs.push(dir);
  return dir;
}

describe("decision-copy plain-language guidance and receipt extraction", () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves full multi-line background from ## 未完成或待决问题 when frontmatter question is omitted", () => {
    const rawReceipt = [
      "---",
      'run_id: "run-1"',
      "contract_version: 1",
      "outcome: need_decision",
      "category: scope_clarification",
      'reason: "缺少接口字段说明"',
      "---",
      "## 改动说明",
      "尚未修改代码",
      "",
      "## 未完成或待决问题",
      "1. 前因：现有用户表里同时有 nick_name 和 display_name 两个字段。",
      "2. 卡点：需求文档只写了「展示昵称」，未说明优先级。",
      "3. 后果：选错字段会导致老用户列表展示空白。",
      "",
      "- [opt-display] 优先取 display_name，缺失时回退 nick_name (action: resume)",
      "- [opt-cancel] 暂缓处理并取消任务 (action: cancel)",
      "",
    ].join("\n");

    const body = rawReceipt.split("---").slice(2).join("---").trim();
    const pending = extractDecisionFromNeedDecisionReceipt(
      rawReceipt,
      "t-copy-1",
      "run-1",
      1,
      body,
    );

    expect(PendingDecisionSchema.safeParse(pending).success).toBe(true);
    expect(pending.reason).toBe("缺少接口字段说明");
    expect(pending.question).toContain(
      "1. 前因：现有用户表里同时有 nick_name 和 display_name 两个字段。",
    );
    expect(pending.question).toContain("2. 卡点：需求文档只写了「展示昵称」，未说明优先级。");
    expect(pending.question).toContain("3. 后果：选错字段会导致老用户列表展示空白。");
    expect(pending.options).toEqual([
      expect.objectContaining({
        id: "opt-display",
        action: "resume",
        recommended: true,
      }),
      expect.objectContaining({
        id: "opt-cancel",
        action: "cancel",
        recommended: false,
      }),
    ]);
  });

  it("handles standard Markdown checkboxes (- [ ] / - [x]) in body without throwing ZodError", () => {
    const rawReceipt = [
      "---",
      'run_id: "run-cb"',
      "contract_version: 1",
      "outcome: need_decision",
      "category: scope_clarification",
      'reason: "待确认清理范围"',
      "---",
      "## 未完成或待决问题",
      "- [x] 已排查历史配置文件",
      "- [ ] 请确认是否清理 30 天前的旧缓存",
      "",
    ].join("\n");

    const body = rawReceipt.split("---").slice(2).join("---").trim();
    const pending = extractDecisionFromNeedDecisionReceipt(rawReceipt, "t-cb-1", "run-cb", 1, body);

    expect(PendingDecisionSchema.safeParse(pending).success).toBe(true);
    expect(pending.options).toHaveLength(2);
    expect(pending.options[0]).toMatchObject({
      id: "opt-resume",
      action: "resume",
      recommended: true,
    });
    expect(pending.options[0]!.cost_note).toBeTruthy();
    expect(pending.options[1]).toMatchObject({
      id: "opt-cancel",
      action: "cancel",
      recommended: false,
    });
  });

  it("merges frontmatter question with body details, strips return_external cleanly, preserves recommended, and avoids duplicate option IDs", () => {
    // 1. All-return_external fallback
    const rawOnlyExt = [
      "---",
      'run_id: "run-2"',
      "contract_version: 1",
      "outcome: need_decision",
      "category: scope_clarification",
      'reason: "需要确认清理策略"',
      'question: "请问是否允许清理 30 天前的旧缓存文件？"',
      "options:",
      "  - id: opt-ext",
      '    label: "挂起等待外部"',
      "    action: return_external",
      "    recommended: true",
      "---",
      "## 未完成或待决问题",
      "如果不清理，本地磁盘剩余空间已不足 500MB，后续构建会失败。",
      "",
    ].join("\n");

    const bodyOnlyExt = rawOnlyExt.split("---").slice(2).join("---").trim();
    const pendingOnlyExt = extractDecisionFromNeedDecisionReceipt(
      rawOnlyExt,
      "t-copy-2",
      "run-2",
      1,
      bodyOnlyExt,
    );

    expect(pendingOnlyExt.question).toContain("请问是否允许清理 30 天前的旧缓存文件？");
    expect(pendingOnlyExt.question).toContain("如果不清理，本地磁盘剩余空间已不足 500MB");
    expect(pendingOnlyExt.question).toContain("已由内核移除不合法的 return_external 选项");
    expect(pendingOnlyExt.options.some((o) => o.action === "return_external")).toBe(false);
    expect(pendingOnlyExt.options.some((o) => o.action === "resume" && o.recommended)).toBe(true);
    expect(pendingOnlyExt.options.some((o) => o.action === "cancel")).toBe(true);

    // 2. Mixed return_external (recommended) + finish sharing id "opt-resume" -> backfill unique id + restore recommended
    const rawMixedFinish = [
      "---",
      'run_id: "run-3"',
      "contract_version: 1",
      "outcome: need_decision",
      "category: scope_clarification",
      'question: "混合选项测试"',
      "options:",
      "  - id: opt-ext",
      '    label: "外部等待"',
      "    action: return_external",
      "    recommended: true",
      "  - id: opt-resume",
      '    label: "直接完成"',
      "    action: finish",
      "    recommended: false",
      "---",
      "## 未完成或待决问题",
      "无",
    ].join("\n");
    const pendingMixed = extractDecisionFromNeedDecisionReceipt(
      rawMixedFinish,
      "t-copy-3",
      "run-3",
      1,
      "",
    );
    const ids = pendingMixed.options.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(pendingMixed.options.some((o) => o.action === "resume")).toBe(true);
    expect(pendingMixed.options.some((o) => o.action === "cancel")).toBe(true);
    expect(pendingMixed.options.some((o) => o.recommended)).toBe(true);

    // 3. Mixed return_external (recommended) + resume (non-recommended) -> promotes recommended
    const rawMixedResume = [
      "---",
      'run_id: "run-4"',
      "contract_version: 1",
      "outcome: need_decision",
      'question: "混合 resume 推荐修复"',
      "options:",
      "  - id: opt-ext",
      '    label: "外部等待"',
      "    action: return_external",
      "    recommended: true",
      "  - id: opt-go",
      '    label: "继续执行"',
      "    action: resume",
      "    recommended: false",
      "---",
      "",
    ].join("\n");
    const pendingMixedResume = extractDecisionFromNeedDecisionReceipt(
      rawMixedResume,
      "t-copy-4",
      "run-4",
      1,
      "",
    );
    expect(pendingMixedResume.options.some((o) => o.id === "opt-go" && o.recommended)).toBe(true);

    // 4. Body-list (action: return_external) is also filtered
    const rawBodyExt = [
      "---",
      'run_id: "run-5"',
      "contract_version: 1",
      "outcome: need_decision",
      "---",
      "## 未完成或待决问题",
      "请确认以下动作：",
      "- [opt-wait] 挂起等待 (action: return_external)",
      "- [opt-go] 继续执行 (action: resume)",
      "",
    ].join("\n");
    const bodyExt = rawBodyExt.split("---").slice(2).join("---").trim();
    const pendingBodyExt = extractDecisionFromNeedDecisionReceipt(
      rawBodyExt,
      "t-copy-5",
      "run-5",
      1,
      bodyExt,
    );
    expect(pendingBodyExt.options.some((o) => o.action === "return_external")).toBe(false);
    expect(pendingBodyExt.options.some((o) => o.id === "opt-go" && o.action === "resume")).toBe(
      true,
    );
  });

  it("extractSection ignores # comments inside fenced code blocks", () => {
    const body = [
      "## 未完成或待决问题",
      "请先执行下面命令检查：",
      "```bash",
      "# 查看当前分支状态",
      "git status",
      "```",
      "执行后如果提示 up to date 就可以继续。",
      "",
      "## 改动说明",
      "尚未改文件",
    ].join("\n");

    const section = extractSection(body, "未完成或待决问题");
    expect(section).toContain("# 查看当前分支状态");
    expect(section).toContain("执行后如果提示 up to date 就可以继续。");
    expect(section).not.toContain("尚未改文件");
  });

  it("maps option.note alias to cost_note in WbPlanInputSchema(update_decision) and DecisionOptionWithNoteSchema", () => {
    const parsedPlan = WbPlanInputSchema.parse({
      mode: "update_decision",
      task_id: "t-1",
      question: "请确认是否同步最新代码？",
      options: [
        {
          id: "opt-note",
          label: "同步后继续",
          action: "resume",
          target_stage: "plan",
          note: "执行后将对齐主分支，不丢失已有草稿。",
        },
        {
          id: "opt-both",
          label: "优先保留 cost_note",
          action: "cancel",
          cost_note: "明确的后果说明",
          note: "不应覆盖",
        },
      ],
    });

    expect(parsedPlan.mode).toBe("update_decision");
    if (parsedPlan.mode === "update_decision") {
      expect(parsedPlan.options[0]!.cost_note).toBe("执行后将对齐主分支，不丢失已有草稿。");
      expect(parsedPlan.options[1]!.cost_note).toBe("明确的后果说明");
    }

    const parsedOpt = DecisionOptionWithNoteSchema.parse({
      id: "opt-chat",
      label: "应用方案",
      action: "resume",
      note: "来自讨论助手的后果说明",
    });
    expect(parsedOpt.cost_note).toBe("来自讨论助手的后果说明");
  });

  it("injects plain-language decision writing guidance once into handoff prompts and receipt templates", () => {
    const home = createTempDir();
    const store = new KilnStore({ kilnHome: home });
    try {
      const card = TaskCardSchema.parse({
        schema_version: 1,
        id: "t-handoff-copy",
        title: "检查手递提示词是否包含通俗决策要求",
        space: "local",
        priority: "P2",
        track: "L2",
        workspace_mode: "git_worktree",
        workflow: buildWorkflowPreset("standard_dev"),
        contract_version: 1,
        depends_on: [],
        created_at: "2026-12-09T00:00:00.000Z",
        updated_at: "2026-12-09T00:00:00.000Z",
        contract: {
          goal: "Test handoff decision copy guidance",
          end: "All tests pass",
          accept_cmd: "npm test",
          scope: ["src/**"],
          frozen_files: [],
          non_goals: [],
          require_review: true,
          human_accept: false,
          accept_files_hash: "pending-v1",
          deliver: { mode: "merge_main", cmd: null },
        },
        limits: {
          retries_per_stage: 2,
          review_rounds: 2,
          advisor_calls: 1,
          max_tokens: 500_000,
        },
      });
      const sm = new TaskStateMachine(store);
      sm.createTask(card, "# Brief\nTest guidance.");

      const workerHandoff = buildHandoffMarkdown({
        store,
        card,
        runId: "r-impl",
        runDirName: "001-implement",
        stage: "implement",
        round: 1,
        role: "worker",
        cwd: home,
        mcpEnabled: true,
      });
      expect(workerHandoff).toContain("向人类请求拍板时的表达要求");
      expect(workerHandoff).toContain("≤24 字");

      const planHandoff = buildHandoffMarkdown({
        store,
        card,
        runId: "r-plan",
        runDirName: "002-plan",
        stage: "plan",
        round: 1,
        role: "advisor",
        cwd: home,
        mcpEnabled: false,
      });
      const matches = planHandoff.match(/向人类请求拍板时的表达要求/g) ?? [];
      expect(matches).toHaveLength(1);

      const workerTemplate = buildReceiptTemplateSection({
        role: "worker",
        workspaceMode: "git_worktree",
      });
      expect(workerTemplate).toContain("options[].cost_note");

      const advisorTemplate = buildReceiptTemplateSection({
        role: "advisor",
        workspaceMode: "git_worktree",
      });
      expect(advisorTemplate).toContain("cost_note");
    } finally {
      store.close();
    }
  });
});

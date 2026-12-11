// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import type { PendingDecision } from "@kiln/protocol/web";
import { afterEach, describe, expect, it } from "vitest";
import { DecisionBox } from "../components/DecisionBox";
import { KilnWebStore, StoreContext } from "../state/store";

describe("DecisionBox plain-language brief and readability layout", () => {
  afterEach(() => {
    cleanup();
  });

  it("moves long technical reason out of header, localizes workspace_baseline_mismatch, shows plain-language summary + context block, and renders Markdown in cost_note", () => {
    const store = new KilnWebStore();
    const longReason =
      "核查确认（参见 #1）：源仓库残留旧分支 refs/heads/kiln/t-102 指向 d6ada8d，导致当前工作树缺失 DESIGN.md、scripts/visual-capture.mts 等全部文件；且 d6ada8d..main (853f08f) 含 26 个 contract.scope 范围外文件，implement 子代理在执行期自行合并 main 会触发内核越界门禁拦截。";

    const decision: PendingDecision = {
      id: "dec-baseline-1",
      task_id: "t-102",
      contract_version: 1,
      category: "workspace_baseline_mismatch",
      reason: longReason,
      question:
        "plan 阶段为严格只读（禁止执行 `git merge`），当前工作树仍停在历史同名残留分支 `kiln/t-102` (d6ada8d)，落后 `main` (853f08f) 4 个提交。请先在终端执行：`git -C /private/tmp/kiln-qa/worktree merge --ff-only main`（可见 Fast-forward d6ada8d..853f08f），再点击第一项恢复 plan。",
      options: [
        {
          id: "opt-ff",
          label: "已在终端执行快进命令，恢复 plan 自动拆分子卡",
          action: "resume",
          target_stage: "plan",
          cost_note:
            "请先执行 `git -C /private/tmp/kiln-qa/worktree merge --ff-only main` 确认同步到 `853f08f`，再点击确认进入方案阶段。",
          recommended: true,
        },
        {
          id: "opt-cancel",
          label: "取消当前任务（清理历史旧分支后重新建卡）",
          action: "cancel",
          cost_note: "取消当前任务，随后可执行 `git branch -d kiln/t-102` 清理残留分支。",
          recommended: false,
        },
      ],
      created_at: "2026-12-09T11:47:00.000Z",
    };

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DecisionBox decision={decision} onSubmit={async () => true} />
      </StoreContext.Provider>,
    );

    const header = container.querySelector(".decision-head")!;
    expect(header.textContent).toContain("工作区代码版本落后");
    expect(header.textContent).not.toContain("workspace_baseline_mismatch");
    expect(header.textContent).not.toContain("refs/heads/kiln/t-102");

    // Plain-language callout & detailed context block
    const plainCallout = container.querySelector(".decision-plain-callout")!;
    expect(plainCallout).not.toBeNull();
    expect(within(plainCallout as HTMLElement).getByText("用大白话来说")).toBeTruthy();
    expect(plainCallout.textContent).toContain("旧版本代码");

    const contextBlock = container.querySelector(".decision-context-block")!;
    expect(contextBlock).not.toBeNull();
    expect(within(contextBlock as HTMLElement).getByText("前因与详细说明")).toBeTruthy();
    expect(contextBlock.textContent).toContain("d6ada8d");

    // Question block & foldable raw tech details
    expect(screen.getByText("现在需要你确认 / 操作")).toBeTruthy();
    expect(screen.getByText("展开技术详情")).toBeTruthy();

    // Option cost_note renders Markdown inline code
    const effects = Array.from(container.querySelectorAll(".opt-effect"));
    expect(effects[0]?.querySelector("code")?.textContent).toContain("merge --ff-only main");

    // Bottom hint & placeholder do not leak internal decisions.md filename
    const noteInput = screen.getByLabelText("补充说明（可选）") as HTMLTextAreaElement;
    expect(noteInput.placeholder).not.toContain("decisions.md");
    const execHint = container.querySelector(".decision-exec-hint")!;
    expect(execHint.textContent).not.toContain("decisions.md");
    expect(execHint.textContent).toContain("方案");
  });

  it("keeps short translated reason in header and falls back unknown snake_case categories cleanly", () => {
    const store = new KilnWebStore();
    const decision: PendingDecision = {
      id: "dec-short-1",
      task_id: "t-short",
      contract_version: 1,
      category: "custom_unknown_category",
      reason: "需要确认接口字段命名",
      question: "请问接口返回字段用 `userId` 还是 `user_id`？",
      options: [
        {
          id: "opt-camel",
          label: "统一使用 userId",
          action: "resume",
          target_stage: "implement",
          recommended: true,
        },
        {
          id: "opt-cancel",
          label: "取消任务",
          action: "cancel",
          recommended: false,
        },
      ],
      created_at: "2026-12-09T11:50:00.000Z",
    };

    const { container } = render(
      <StoreContext.Provider value={store}>
        <DecisionBox decision={decision} onSubmit={async () => true} />
      </StoreContext.Provider>,
    );

    const header = container.querySelector(".decision-head")!;
    expect(header.textContent).toContain("需要人工拍板");
    expect(header.textContent).not.toContain("custom_unknown_category");
    expect(header.textContent).toContain("需要确认接口字段命名");
    expect(container.querySelector(".decision-context-block")).toBeNull();
    expect(screen.getByText("展开技术详情")).toBeTruthy();
  });
});

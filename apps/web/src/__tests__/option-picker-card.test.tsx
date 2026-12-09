// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OptionPickerCard } from "../components/OptionPickerCard";
import type { ParsedQuestion } from "../state/clarification-parser";

afterEach(() => {
  cleanup();
});

const SAMPLE_QUESTIONS: ParsedQuestion[] = [
  {
    number: "1",
    title: "清理范围",
    options: [
      { key: "A", label: "全量扫描", detail: "", recommended: true, needsInput: false, raw: "" },
      { key: "B", label: "仅指定目录", detail: "", recommended: false, needsInput: true, raw: "" },
    ],
  },
  {
    number: "2",
    title: "日志保留策略",
    options: [
      { key: "A", label: "全部保留", detail: "", recommended: false, needsInput: false, raw: "" },
      { key: "B", label: "全部删除", detail: "", recommended: false, needsInput: false, raw: "" },
    ],
  },
];

describe("OptionPickerCard note-only steps", () => {
  it("submits step supplement note even when no option is selected on that step", () => {
    const onSubmit = vi.fn();
    const onFill = vi.fn();
    render(
      <OptionPickerCard
        questions={SAMPLE_QUESTIONS}
        disabled={false}
        onSubmit={onSubmit}
        onFill={onFill}
      />,
    );

    // Step 1: pick option A -> auto advances to step 2
    fireEvent.click(screen.getByRole("radio", { name: /全量扫描/ }));
    expect(screen.getByText(/STEP 02 \/ 02/)).toBeTruthy();

    // Step 2: do NOT pick any option; open "+ 补充说明" and enter note
    fireEvent.click(screen.getByRole("button", { name: "+ 补充说明" }));
    const noteInput = screen.getByLabelText("第 2 题补充说明") as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: "只保留最近 7 天日志" } });

    const step2Pill = screen.getByRole("tab", { name: /2\. 日志保留策略/ });
    expect(step2Pill.className).toContain("is-done");
    expect(step2Pill.textContent).toContain("✓ 补充");

    const nextBtn = screen.getByRole("button", { name: "查看汇总" });
    expect(nextBtn.className).toContain("btn-light");
    fireEvent.click(nextBtn);

    expect(screen.getByRole("heading", { name: "汇总确认" })).toBeTruthy();
    expect(screen.getByText("2 / 2 已填")).toBeTruthy();

    const row2 = screen.getByRole("button", { name: /日志保留策略/ });
    expect(row2.className).not.toContain("is-missing");
    expect(row2.textContent).toContain("仅补充说明");
    expect(row2.textContent).toContain("补充：只保留最近 7 天日志");
    expect(row2.textContent).toContain("修改");

    const submitBtn = screen.getByRole("button", { name: "确认并发送" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const submitted = onSubmit.mock.calls[0]?.[0] ?? "";
    expect(submitted).toContain("1. 清理范围：选 A（全量扫描）");
    expect(submitted).toContain("2. 日志保留策略：补充说明：只保留最近 7 天日志");
  });

  it("enables submit, fill, and summary Enter shortcut when only supplement notes are provided", () => {
    const onSubmit = vi.fn();
    const onFill = vi.fn();
    render(
      <OptionPickerCard
        questions={[SAMPLE_QUESTIONS[0]!]}
        disabled={false}
        onSubmit={onSubmit}
        onFill={onFill}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "+ 补充说明" }));
    fireEvent.change(screen.getByLabelText("第 1 题补充说明"), {
      target: { value: "按自定义路径 ~/Downloads/tmp 处理" },
    });
    fireEvent.click(screen.getByRole("button", { name: "查看汇总" }));

    const fillBtn = screen.getByRole("button", { name: "填入输入框" }) as HTMLButtonElement;
    const submitBtn = screen.getByRole("button", { name: "确认并发送" }) as HTMLButtonElement;
    expect(fillBtn.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(false);

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith(
      "1. 清理范围：补充说明：按自定义路径 ~/Downloads/tmp 处理",
    );

    fireEvent.click(fillBtn);
    expect(onFill).toHaveBeenCalledWith("1. 清理范围：补充说明：按自定义路径 ~/Downloads/tmp 处理");
  });

  it("keeps submit disabled and omits step when only whitespace note is entered without selection", () => {
    const onSubmit = vi.fn();
    render(
      <OptionPickerCard
        questions={[SAMPLE_QUESTIONS[0]!]}
        disabled={false}
        onSubmit={onSubmit}
        onFill={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "+ 补充说明" }));
    fireEvent.change(screen.getByLabelText("第 1 题补充说明"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "查看汇总" }));

    const submitBtn = screen.getByRole("button", { name: "确认并发送" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

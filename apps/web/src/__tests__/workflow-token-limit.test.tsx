// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LimitsConfig } from "@kiln/protocol/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowTokenLimitControl } from "../components/workflow/WorkflowTokenLimitControl";
import { KilnWebStore, StoreContext } from "../state/store";

describe("WorkflowTokenLimitControl", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("defaults to disabled and preserves unrelated limits fields when toggled on and updated", async () => {
    const store = new KilnWebStore();
    const initialLimits: LimitsConfig = {
      schema_version: 1,
      max_concurrent_slots: 4,
      p0_extra_slot: true,
      max_waiting_wip: 6,
      retries_per_stage: 2,
      review_rounds: 3,
      advisor_calls: 3,
      enforce_card_token_limit: false,
      max_card_tokens: 5_000_000,
      daily_budget_usd: 25,
      stall_timeout_sec: 900,
    };
    (store as unknown as { setState: (p: { limits: LimitsConfig }) => void }).setState({
      limits: initialLimits,
    });

    const savedPayloads: LimitsConfig[] = [];
    const saveSpy = vi
      .spyOn(store, "saveSettingsSection")
      .mockImplementation(async (_section, payload) => {
        const next = payload as LimitsConfig;
        savedPayloads.push(next);
        (store as unknown as { setState: (p: { limits: LimitsConfig }) => void }).setState({
          limits: next,
        });
        return true;
      });

    render(
      <StoreContext.Provider value={store}>
        <WorkflowTokenLimitControl />
      </StoreContext.Provider>,
    );

    const toggle = screen.getByRole("checkbox", { name: "启用单卡 Token 软上限" });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByLabelText("单卡 Token 软上限数值")).toBeNull();
    expect(screen.getByText(/默认不限/)).toBeTruthy();

    // Toggle ON
    fireEvent.click(toggle);
    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
    expect(savedPayloads[0]).toMatchObject({
      enforce_card_token_limit: true,
      max_card_tokens: 5_000_000,
      daily_budget_usd: 25,
      stall_timeout_sec: 900,
      max_concurrent_slots: 4,
    });

    // Numeric input appears when enabled; changing & clicking 应用 saves updated cap
    const numInput = await screen.findByLabelText("单卡 Token 软上限数值");
    fireEvent.change(numInput, { target: { value: "8000000" } });
    const applyBtn = await screen.findByRole("button", { name: "应用" });
    fireEvent.click(applyBtn);

    await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
    expect(savedPayloads[1]).toMatchObject({
      enforce_card_token_limit: true,
      max_card_tokens: 8_000_000,
      daily_budget_usd: 25,
      stall_timeout_sec: 900,
    });

    // Slice review policy defaults to final_only ("仅最终统一审查（默认）")
    const policyBtn = screen.getByRole("combobox", { name: "切片审查策略" });
    expect(policyBtn.textContent).toContain("仅最终统一审查（默认）");
  });
});

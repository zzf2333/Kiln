// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDefaultWorkflowTemplates,
  flattenWorkflowSteps,
  validateWorkflowBlueprint,
} from "@kiln/protocol/web";
import type { BootstrapResponse, WorkflowsConfig } from "../api/types";
import { App } from "../app";
import { applyQuickTierLineup } from "../components/WorkflowQuickTierBar";

class MockEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function assertValidWorkflowsPayload(payload: WorkflowsConfig): void {
  expect(payload.templates.length).toBeGreaterThanOrEqual(1);
  for (const tpl of payload.templates) {
    const check = validateWorkflowBlueprint(tpl.blueprint);
    expect(check).toEqual({ ok: true });
    for (const node of flattenWorkflowSteps(tpl.blueprint)) {
      if (node.kind === "agent") {
        if (node.label !== undefined) {
          expect(node.label.trim().length).toBeGreaterThan(0);
        }
        if (node.instructions !== undefined) {
          expect(node.instructions.trim().length).toBeGreaterThan(0);
        }
      }
    }
  }
}

function makeWorkflowV7Bootstrap(): BootstrapResponse {
  const workflows: WorkflowsConfig = {
    schema_version: 1,
    default_template_id: "standard_dev",
    heterogeneous_review: false,
    default_autonomy: "cruise",
    stage_bindings: {
      intake: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      implement: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      review: { provider: "claude", model: "claude-opus-4-6", effort: "high" },
      accept: { provider: "codex", model: "gpt-5.4", effort: "medium" },
      advisor: { provider: "claude", model: "claude-opus-4-6", effort: "high" },
    },
    stage_fallbacks: {},
    allow_full_access_fallback: {},
    verifier_capabilities: ["cli"],
    deliver_mode: "kernel",
    templates: createDefaultWorkflowTemplates(),
  };

  return {
    version: "0.0.11",
    tasks: [],
    pendingDecisions: [],
    drafts: [],
    spaces: {
      kiln: {
        schema_version: 1,
        id: "kiln",
        name: "Kiln",
        repo_path: "/tmp/kiln",
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: [],
      },
      local: {
        schema_version: 1,
        id: "local",
        name: "本机与临时",
        default_branch: "main",
        copy_untracked: [],
        clone_deps: [],
        freeze_patterns: [],
      },
    },
    limits: {
      schema_version: 1,
      max_concurrent_slots: 5,
      p0_extra_slot: true,
      max_waiting_wip: 5,
      retries_per_stage: 2,
      review_rounds: 2,
      advisor_calls: 1,
      max_card_tokens: 250_000,
    },
    pricing: { schema_version: 1, models: {} },
    usage: {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      byAgent: {},
      byModel: {},
    },
    runningCount: 0,
    providers: [
      {
        provider_id: "codex",
        label: "Codex CLI",
        adapter: "codex_app_server",
        status: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
      },
      {
        provider_id: "claude",
        label: "Claude Code",
        adapter: "claude_direct",
        status: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
      },
    ],
    agents: [
      {
        id: "codex",
        label: "Codex CLI",
        capabilities: {
          interactiveChat: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
        },
        modes: [],
        models: [{ id: "gpt-5.4", thinkingOptions: ["low", "medium", "high"] }],
      },
      {
        id: "claude",
        label: "Claude Code",
        capabilities: {
          interactiveChat: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
        },
        modes: [],
        models: [{ id: "claude-opus-4-6", thinkingOptions: ["low", "medium", "high"] }],
      },
    ],
    settings: {
      limits: null,
      pricing: null,
      workflows,
    },
  };
}

describe("WorkflowView V7 2D blueprint & stage policy controls", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("wires schema-valid builtin plan E2, test_first_lock, cold continuity, parallel_verify, in_implement slot, and advisor disable/enable", async () => {
    let savedWorkflows: WorkflowsConfig | null = null;
    const boot = makeWorkflowV7Bootstrap();

    fetchMock.mockImplementation(async (url, init) => {
      if (url === "/api/auth/status") {
        return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
      }
      if (url === "/api/bootstrap") {
        return jsonResponse(
          savedWorkflows
            ? { ...boot, settings: { ...boot.settings!, workflows: savedWorkflows } }
            : boot,
        );
      }
      if (url === "/api/settings/workflows" && (init?.method ?? "GET") === "PUT") {
        const parsed = JSON.parse(String(init?.body)) as WorkflowsConfig;
        assertValidWorkflowsPayload(parsed);
        savedWorkflows = parsed;
        return jsonResponse({ ok: true, section: "workflows", data: savedWorkflows });
      }
      return jsonResponse({ ok: true });
    });

    window.location.hash = "#view=lineup";
    const { container } = render(<App />);
    expect(await screen.findByRole("heading", { name: "工作流" })).toBeTruthy();

    // Right slide-over inspector drawer is hidden by default until a node/slot is clicked
    expect(container.querySelector('[data-wf-drawer="open"]')).toBeNull();

    // Click node opens drawer; close button closes; Escape closes when no listbox open; Escape preserves drawer when listbox open
    fireEvent.click(container.querySelector('[data-wf-node="implement"]')!);
    expect(container.querySelector('[data-wf-drawer="open"]')).not.toBeNull();
    fireEvent.click(screen.getByLabelText("主订阅 Provider"));
    await screen.findByRole("listbox", { name: "主订阅 Provider" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector('[data-wf-drawer="open"]')).not.toBeNull();
    fireEvent.keyDown(screen.getByRole("listbox", { name: "主订阅 Provider" }), { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("listbox", { name: "主订阅 Provider" })).toBeNull(),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector('[data-wf-drawer="open"]')).toBeNull();

    fireEvent.click(container.querySelector('[data-wf-node="implement"]')!);
    expect(container.querySelector('[data-wf-drawer="open"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭编辑面板" }));
    expect(container.querySelector('[data-wf-drawer="open"]')).toBeNull();

    fireEvent.click(container.querySelector('[data-wf-node="implement"]')!);
    expect(container.querySelector('[data-wf-drawer="open"]')).not.toBeNull();
    fireEvent.click(container.querySelector(".wf-v7-cad-surface")!);
    expect(container.querySelector('[data-wf-drawer="open"]')).toBeNull();

    // Builtin template label updated without legacy "3↔4"
    const tplCombo = screen.getByLabelText("当前工作流模板");
    expect(tplCombo.textContent).toContain("标准开发（闭环审查与真实验收）");
    expect(tplCombo.textContent).not.toContain("3↔4");

    // Autonomy capsule in topbar updates blueprint header copy
    const topbar = container.querySelector(".topbar")!;
    const capsule = within(topbar as HTMLElement).getByRole("radiogroup", { name: "执行巡航档位" });
    fireEvent.click(within(capsule).getByRole("radio", { name: "夜航" }));
    expect(screen.getByText(/夜航 · 低风险等待超时按保守策略代决/)).toBeTruthy();

    // Builtin plan E2 dual synthesis
    fireEvent.click(screen.getByRole("button", { name: "方案设计" }));
    await waitFor(() => expect(container.querySelector('[data-wf-node="plan"]')).not.toBeNull());
    fireEvent.click(container.querySelector('[data-wf-node="plan"]')!);
    fireEvent.click(screen.getByRole("button", { name: "双脑博弈合成 (E2)" }));
    expect(container.querySelector('[data-wf-node="plan"]')?.textContent).toContain("双脑博弈 E2");

    // Builtin implement -> enable test_first_lock (inserts valid pre-loop cold lock step) + cold continuity on normal implement
    fireEvent.click(container.querySelector('[data-wf-node="implement"]')!);
    fireEvent.click(screen.getByRole("button", { name: "红绿锁卷" }));
    fireEvent.click(screen.getByRole("button", { name: "每次冷启动" }));
    expect(container.querySelector('[data-wf-node="implement_test_first_lock"]')).not.toBeNull();
    expect(container.querySelector('[data-wf-node="implement"]')?.textContent).toContain("冷启动");

    // Builtin review -> enable parallel_verify (eligible because accept->review are adjacent)
    fireEvent.click(container.querySelector('[data-wf-node="review"]')!);
    const parallelSwitch = screen.getByLabelText("并行门禁校验") as HTMLInputElement;
    expect(parallelSwitch.disabled).toBe(false);
    fireEvent.click(parallelSwitch);
    expect(parallelSwitch.checked).toBe(true);

    // in_implement slot preset "实现后自查" uses valid stage="review" with on_fail="continue"
    // Preserves live spaces/newlines during typing, falls back on blur if empty, and trims on blur/save
    const inImplSlot = screen.getByRole("button", { name: "在循环实施区插入写码/自检步骤" });
    fireEvent.click(inImplSlot);
    fireEvent.click(screen.getByRole("button", { name: "实现后自查" }));
    fireEvent.click(screen.getByRole("button", { name: "确认插入步骤" }));
    await waitFor(() => expect(container.textContent).toContain("实现后自查"));
    const labelInput = screen.getByLabelText("自定义步骤名称") as HTMLInputElement;
    const instrInput = screen.getByLabelText("自定义步骤说明") as HTMLTextAreaElement;
    fireEvent.change(labelInput, { target: { value: "API Check " } });
    fireEvent.change(instrInput, { target: { value: "Line 1\nLine 2 " } });
    expect(labelInput.value).toBe("API Check ");
    expect(instrInput.value).toBe("Line 1\nLine 2 ");
    fireEvent.blur(labelInput);
    fireEvent.blur(instrInput);
    expect(labelInput.value).toBe("API Check");
    expect(instrInput.value).toBe("Line 1\nLine 2");

    // Whitespace-only label defaults to "自定义步骤" and whitespace-only instructions omit on blur
    fireEvent.change(labelInput, { target: { value: "   " } });
    fireEvent.change(instrInput, { target: { value: "   " } });
    fireEvent.blur(labelInput);
    fireEvent.blur(instrInput);
    expect(labelInput.value).toBe("自定义步骤");
    expect(instrInput.value).toBe("");

    // Restore trimmed space/newline value to assert final save output
    fireEvent.change(labelInput, { target: { value: "API Check " } });
    fireEvent.change(instrInput, { target: { value: "Line 1\nLine 2 " } });

    // Disable advisor sovereignty -> verify disabled_stages.advisor=true
    fireEvent.click(container.querySelector('[data-wf-node="advisor"]')!);
    const inspectorEl = container.querySelector(".wf-v7-inspector") as HTMLElement;
    expect(within(inspectorEl).getByText("五条人类硬红线守卫")).toBeTruthy();
    const advSwitch = screen.getByLabelText("启用技术顾问旁路") as HTMLInputElement;
    fireEvent.click(advSwitch);
    expect(advSwitch.checked).toBe(false);

    // Save passes strict server validateWorkflowBlueprint + schema checks
    fireEvent.click(screen.getByRole("button", { name: /保存工作流/ }));
    await waitFor(() => {
      expect(savedWorkflows).not.toBeNull();
      expect(screen.getByRole("button", { name: "保存工作流" })).toBeTruthy();
    });

    expect(savedWorkflows!.default_autonomy).toBe("overnight");
    expect(savedWorkflows!.disabled_stages).toEqual({ advisor: true });
    expect(savedWorkflows!.stage_bindings.advisor).toBeUndefined();

    const stdTpl = savedWorkflows!.templates.find((t) => t.id === "standard_dev")!;
    const lockStep = stdTpl.blueprint.steps.find(
      (s) => s.kind === "agent" && s.stage === "implement" && s.mode === "test_first_lock",
    );
    expect(lockStep && lockStep.kind === "agent" ? lockStep.fresh_context : false).toBe(true);

    const loopStep = stdTpl.blueprint.steps.find((s) => s.kind === "loop");
    expect(loopStep && loopStep.kind === "loop" ? loopStep.parallel_verify : false).toBe(true);
    const implStep =
      loopStep && loopStep.kind === "loop"
        ? loopStep.steps.find(
            (s) => s.kind === "agent" && s.stage === "implement" && s.mode !== "test_first_lock",
          )
        : null;
    expect(implStep && implStep.kind === "agent" ? implStep.fresh_context : false).toBe(true);
    expect(implStep && implStep.kind === "agent" ? implStep.session_continuity : null).toBe("cold");

    // Quick-tier lineup preserves disabled_stages.advisor without resurrecting advisor
    const quickMapped = applyQuickTierLineup(savedWorkflows!, {
      flagship: { provider: "claude", model: "claude-opus-4-6" },
      primary: { provider: "codex", model: "gpt-5.4" },
      fast: { provider: "codex", model: "gpt-5.4" },
    });
    expect(quickMapped.disabled_stages).toEqual({ advisor: true });
    expect(quickMapped.stage_bindings.advisor).toBeUndefined();

    // Re-enable advisor -> restores previous binding & clears disabled_stages
    fireEvent.click(screen.getByLabelText("启用技术顾问旁路"));
    savedWorkflows = null;
    fireEvent.click(screen.getByRole("button", { name: /保存工作流/ }));
    await waitFor(() => {
      expect(savedWorkflows).not.toBeNull();
      expect(screen.getByRole("button", { name: "保存工作流" })).toBeTruthy();
    });
    expect(savedWorkflows!.disabled_stages).toBeUndefined();
    expect(savedWorkflows!.stage_bindings.advisor).toEqual({
      provider: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    });
    const savedStd = savedWorkflows!.templates.find((t) => t.id === "standard_dev")!;
    const savedLoop = savedStd.blueprint.steps.find((s) => s.kind === "loop");
    const savedCustom =
      savedLoop && savedLoop.kind === "loop"
        ? savedLoop.steps.find((s) => s.kind === "agent" && s.id)
        : undefined;
    expect(savedCustom && savedCustom.kind === "agent" ? savedCustom.label : "").toBe("API Check");
    expect(savedCustom && savedCustom.kind === "agent" ? savedCustom.instructions : "").toBe(
      "Line 1\nLine 2",
    );
    // Stale slot guard: opening a loop slot then turning off review loop closes slot inspector cleanly
    fireEvent.click(screen.getByRole("button", { name: "在循环实施区插入写码/自检步骤" }));
    expect(screen.getByRole("button", { name: "确认插入步骤" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "独立审查循环" }));
    expect(screen.queryByRole("button", { name: "确认插入步骤" })).toBeNull();
    expect(container.querySelector('[data-wf-drawer="open"]')).toBeNull();
  });
});

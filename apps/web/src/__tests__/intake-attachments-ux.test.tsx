// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultWorkflowTemplates, buildWorkflowPreset } from "@kiln/protocol/web";
import type {
  BootstrapResponse,
  ChatMessage,
  DraftCardWithBrief,
  TaskAttachment,
} from "../api/types";
import { App } from "../app";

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

function makeIntakeAttachBootstrap(): BootstrapResponse {
  return {
    version: "0.0.11",
    tasks: [],
    pendingDecisions: [],
    drafts: [],
    spaces: {
      demo: {
        schema_version: 1,
        id: "demo",
        name: "Demo",
        repo_path: "/tmp/demo",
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
        provider_id: "agy",
        label: "Antigravity CLI",
        adapter: "acp",
        status: "ready",
        native_quota: null,
        local_window_cost_usd: 0,
      },
    ],
    agents: [
      {
        id: "agy",
        label: "Antigravity CLI",
        capabilities: {
          interactiveChat: true,
          approvals: true,
          mcpInjection: true,
          usageCacheBreakdown: true,
          interrupt: true,
          imageInput: true,
        },
        modes: [],
        models: [{ id: "gemini-pro-orchestrator-neon", thinkingOptions: [] }],
      },
    ],
    settings: {
      limits: null,
      pricing: null,
      workflows: {
        schema_version: 1,
        default_template_id: "standard_dev",
        heterogeneous_review: false,
        default_autonomy: "cruise",
        stage_bindings: {
          intake: { provider: "agy", model: "gemini-pro-orchestrator-neon" },
          implement: { provider: "agy", model: "gemini-pro-orchestrator-neon" },
          review: { provider: "agy", model: "gemini-pro-orchestrator-neon" },
          accept: { provider: "agy", model: "gemini-pro-orchestrator-neon" },
        },
        stage_fallbacks: {},
        allow_full_access_fallback: {},
        verifier_capabilities: ["cli"],
        deliver_mode: "kernel",
        templates: createDefaultWorkflowTemplates(),
      },
    },
  };
}

describe("IntakeView per-turn attachment bubble & pending composer UX", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal("EventSource", MockEventSource);
    window.location.hash = "";
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("moves sent screenshots from composer into sent user message bubble, keeps right draft list, and restores on failure", async () => {
    const boot = makeIntakeAttachBootstrap();
    let draftAtts: TaskAttachment[] = [];
    let history: ChatMessage[] = [];
    let draftCreated = false;
    let uploadSeq = 0;
    let failNextChat = false;

    const currentDraft = (): DraftCardWithBrief => ({
      schema_version: 1,
      id: "d-att-ux",
      title: "",
      priority: "P2",
      space: "demo",
      track: "L2",
      workspace_mode: "git_worktree",
      contract: { scope: [], non_goals: [] },
      depends_on: [],
      open_questions: [],
      workflow: buildWorkflowPreset("quick"),
      intake_open: true,
      attachments: draftAtts,
      created_at: "2026-12-08T01:00:00.000Z",
      updated_at: "2026-12-08T01:00:00.000Z",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/auth/status") {
          return jsonResponse({ ok: true, mode: "local", authenticated: true, device: null });
        }
        if (url === "/api/bootstrap") {
          return jsonResponse({
            ...boot,
            drafts: draftCreated ? [currentDraft()] : [],
          });
        }
        if (url === "/api/drafts" && init?.method === "POST") {
          draftCreated = true;
          return jsonResponse({ ok: true, draft: currentDraft() });
        }
        if (url === "/api/drafts/d-att-ux/attachments" && init?.method === "POST") {
          uploadSeq += 1;
          const att: TaskAttachment = {
            id: `att-${uploadSeq}`,
            filename: `shot-${uploadSeq}.png`,
            mime_type: "image/png",
            size_bytes: 16,
            sha256: `${uploadSeq}`.repeat(64),
            rel_path: `drafts/d-att-ux/attachments/att-${uploadSeq}.png`,
            added_at: new Date().toISOString(),
          };
          draftAtts = [...draftAtts, att];
          return jsonResponse({ ok: true, attachment: att, draft: currentDraft() });
        }
        if (url === "/api/drafts/d-att-ux/chat" && init?.method === "POST") {
          if (failNextChat) {
            return jsonResponse({ ok: false, error: "backend_down", message: "模拟失败" }, 500);
          }
          const body = JSON.parse(String(init.body)) as { message: string };
          const sentIds = new Set(history.flatMap((m) => (m.attachments ?? []).map((a) => a.id)));
          const turnAtts = draftAtts.filter((a) => !sentIds.has(a.id));
          history = [
            ...history,
            {
              id: `u-${history.length + 1}`,
              who: "me",
              text: body.message,
              ...(turnAtts.length > 0 ? { attachments: turnAtts } : {}),
            },
          ];
          const reply: ChatMessage = {
            id: `a-${history.length + 1}`,
            who: "agent",
            name: "intake",
            text: "已收到截图，正在梳理。",
          };
          history = [...history, reply];
          return jsonResponse({ ok: true, messages: history, reply, draft: currentDraft() });
        }
        return jsonResponse({ ok: true });
      }),
    );

    window.location.hash = "#view=intake";
    const { container } = render(<App />);
    await screen.findByPlaceholderText(/描述「Demo」需求/);

    // 1. Upload 1st PNG -> visible in composer "已附图片"
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const png1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2])], "shot-1.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [png1] } });
    await waitFor(() => expect(screen.getByLabelText("已附图片")).toBeTruthy());

    // 2. Send Turn 1 -> composer clears image chip, sent user bubble displays thumbnail + badge, right draft panel shows sent chip
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "请看第一张截图" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("已收到截图，正在梳理。")).toBeTruthy());
    expect(screen.queryByLabelText("已附图片")).toBeNull();
    const sentGroup = container.querySelector('[data-msg-attachments-count="1"]') as HTMLElement;
    expect(sentGroup).not.toBeNull();
    expect(sentGroup.textContent).toContain("已随本轮发送 1 张图");
    expect(
      within(sentGroup).getByRole("button", { name: "查看已发送图片 shot-1.png" }),
    ).toBeTruthy();

    const draftPanel = screen.getByLabelText("草稿截图清单");
    expect(within(draftPanel).getByRole("button", { name: "从草稿移除 shot-1.png" })).toBeTruthy();

    // 3. Send Turn 2 without adding new screenshot -> does not duplicate image onto Turn 2 bubble
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "补充文字需求" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(screen.getAllByText("补充文字需求").length).toBeGreaterThanOrEqual(1),
    );
    expect(container.querySelectorAll("[data-msg-attachments-count]")).toHaveLength(1);

    // 4. Upload 2nd PNG and fail send -> restores 2nd PNG back to composer "已附图片"
    const png2 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3, 4])], "shot-2.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [png2] } });
    await waitFor(() => expect(screen.getByLabelText("已附图片")).toBeTruthy());
    failNextChat = true;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "第二张失败重试测试" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText(/对话请求未完成/)).toBeTruthy());
    expect(screen.getByLabelText("已附图片")).toBeTruthy();
    expect(within(screen.getByLabelText("已附图片")).getByText("shot-2.png")).toBeTruthy();

    // 5. Retry after failure -> succeeds cleanly, moves shot-2.png into Turn 3 bubble, clears composer
    failNextChat = false;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "第二张失败后成功重发" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(screen.getAllByText("第二张失败后成功重发").length).toBeGreaterThanOrEqual(1),
    );
    expect(screen.queryByLabelText("已附图片")).toBeNull();
    expect(container.querySelectorAll("[data-msg-attachments-count]")).toHaveLength(2);
  });
});

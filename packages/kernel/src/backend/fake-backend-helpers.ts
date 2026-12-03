import type { RoleId, SessionRef } from "@kiln/protocol";
import type { BackendAgentDescriptor, BackendModelDescriptor, BackendRunSpec } from "./types.js";

export type FakeScriptStep =
  | { kind: "thinking"; chars?: number; delayMs?: number }
  | { kind: "message"; text: string; delta?: boolean; delayMs?: number }
  | { kind: "tool"; name: string; target?: string; delayMs?: number }
  | { kind: "file_write"; path: string; delayMs?: number }
  | {
      kind: "session_bound";
      providerSessionId: string;
      providerSessionPath?: string;
      delayMs?: number;
    }
  | {
      kind: "approval";
      action: string;
      detail: string;
      onDenyExitReason?: "failed" | "cancelled";
      onDenyDetail?: string;
    }
  | {
      kind: "usage";
      turnId?: string;
      inputTokens: number;
      cachedInputTokens?: number;
      outputTokens: number;
      delayMs?: number;
    }
  | {
      kind: "context_window";
      usedTokens: number;
      contextWindowTokens: number;
      percent?: number;
      delayMs?: number;
    }
  | { kind: "wait_for_cancel" }
  | { kind: "exit"; reason: "completed" | "cancelled" | "failed"; detail?: string };

export type FakeTurnScript = readonly FakeScriptStep[];

export interface FakeTurnMatchContext {
  runSpec: BackendRunSpec;
  sessionRef: SessionRef;
  turnNumber: number;
  message: string;
}

export interface FakeScriptMatcher {
  taskId?: string;
  runId?: string;
  role?: RoleId;
  agent?: string;
  model?: string;
  turnNumber?: number;
  message?: string | RegExp;
}

export type FakeTurnMatcher = FakeScriptMatcher | ((ctx: FakeTurnMatchContext) => boolean);

export const DEFAULT_FAKE_AGENTS: readonly BackendAgentDescriptor[] = [
  {
    id: "codex",
    label: "Codex",
    capabilities: {
      interactiveChat: true,
      approvals: true,
      mcpInjection: true,
      usageCacheBreakdown: true,
      interrupt: true,
    },
    modes: [
      { id: "auto", label: "Default Permissions" },
      { id: "auto-review", label: "Auto-review" },
      { id: "full-access", label: "Full Access", isFullAccess: true },
    ],
    defaultModeId: "auto-review",
  },
  {
    id: "pi",
    label: "Pi",
    capabilities: {
      interactiveChat: true,
      approvals: false,
      mcpInjection: false,
      usageCacheBreakdown: true,
      interrupt: true,
    },
    modes: [],
    defaultModeId: null,
  },
  {
    id: "antigravity-full-only",
    label: "Antigravity (full-access only)",
    capabilities: {
      interactiveChat: true,
      approvals: false,
      mcpInjection: true,
      usageCacheBreakdown: false,
      interrupt: true,
    },
    modes: [{ id: "full-access", label: "Full access", isFullAccess: true }],
    defaultModeId: "full-access",
  },
];

export const DEFAULT_FAKE_MODELS: Record<string, readonly BackendModelDescriptor[]> = {
  codex: [
    {
      id: "gpt-6-luna",
      label: "GPT-6 Luna",
      thinkingOptions: ["low", "medium", "high", "xhigh", "max"],
      defaultThinkingOptionId: "high",
    },
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      thinkingOptions: ["low", "medium", "high", "xhigh"],
      defaultThinkingOptionId: "high",
    },
  ],
  pi: [
    {
      id: "magpie/group/fast",
      label: "Magpie Fast",
      thinkingOptions: ["low"],
      defaultThinkingOptionId: "low",
    },
    {
      id: "magpie/group/work",
      label: "Magpie Work",
      thinkingOptions: ["low", "medium", "high"],
      defaultThinkingOptionId: "high",
    },
  ],
  "antigravity-full-only": [
    {
      id: "gemini-3-pro",
      label: "Gemini 3 Pro",
      thinkingOptions: ["low", "medium", "high"],
      defaultThinkingOptionId: "medium",
    },
  ],
};

export const DEFAULT_FAKE_TURN_SCRIPT: FakeTurnScript = [
  { kind: "thinking" },
  { kind: "message", text: "Completed deterministic turn.", delta: false },
  { kind: "usage", inputTokens: 120, cachedInputTokens: 20, outputTokens: 30 },
  { kind: "exit", reason: "completed" },
];

export function cloneAgent(agent: BackendAgentDescriptor): BackendAgentDescriptor {
  return {
    ...agent,
    capabilities: { ...agent.capabilities },
    modes: agent.modes.map((mode) => ({ ...mode })),
  };
}

export function cloneModel(model: BackendModelDescriptor): BackendModelDescriptor {
  return {
    ...model,
    thinkingOptions: [...model.thinkingOptions],
  };
}

export function cloneRunSpec(spec: BackendRunSpec): BackendRunSpec {
  return {
    ...spec,
    mcpServers: spec.mcpServers?.map((server) => ({
      ...server,
      args: server.args ? [...server.args] : undefined,
      env: server.env ? { ...server.env } : undefined,
    })),
    env: spec.env ? { ...spec.env } : undefined,
  };
}

export function cloneSessionRef(ref: SessionRef): SessionRef {
  return {
    backendId: ref.backendId,
    sessionId: ref.sessionId,
    ...(ref.meta ? { meta: { ...ref.meta } } : {}),
  };
}

export function matchesScript(matcher: FakeTurnMatcher, ctx: FakeTurnMatchContext): boolean {
  if (typeof matcher === "function") {
    return matcher(ctx);
  }
  if (matcher.taskId !== undefined && matcher.taskId !== ctx.runSpec.taskId) {
    return false;
  }
  if (matcher.runId !== undefined && matcher.runId !== ctx.runSpec.runId) {
    return false;
  }
  if (matcher.role !== undefined && matcher.role !== ctx.runSpec.role) {
    return false;
  }
  if (matcher.agent !== undefined && matcher.agent !== ctx.runSpec.agent) {
    return false;
  }
  if (matcher.model !== undefined && matcher.model !== ctx.runSpec.model) {
    return false;
  }
  if (matcher.turnNumber !== undefined && matcher.turnNumber !== ctx.turnNumber) {
    return false;
  }
  if (matcher.message !== undefined) {
    if (typeof matcher.message === "string") {
      if (matcher.message !== ctx.message) {
        return false;
      }
    } else if (!matcher.message.test(ctx.message)) {
      return false;
    }
  }
  return true;
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

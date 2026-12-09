import { randomUUID } from "node:crypto";
import {
  type BackendIsolationMode,
  type ProviderEntry,
  type RunEvent,
  type SessionRef,
} from "@kiln/protocol";
import { buildClaudeUserContent } from "./attachment-input.js";
import { resolveEffectiveIsolationMode } from "./isolation.js";
import type { ProviderHealthTracker } from "./provider-health.js";
import {
  StdioRpcProcess,
  TurnEventQueue,
  buildAgentCliEnv,
  extractRetryAfterSec,
  isRateLimitMessage,
  probeCliBinary,
  resolveCliBinary,
  type ProbeCliBinaryOptions,
  type SpawnProcessFn,
} from "./stdio-rpc.js";
import { DEFAULT_INTERRUPT_TURN_TIMEOUT_MS } from "./turn-interrupt.js";
import {
  SessionResumeUnavailableError,
  assertRoleAgentEligible,
  isReadOnlyRole,
  type ApprovalHandler,
  type BackendAgentDescriptor,
  type BackendModelDescriptor,
  type BackendRunSpec,
  type InterruptTurnResult,
  type ProviderProbeSnapshot,
  type ProviderTelemetryBackend,
  type SessionProbeResult,
} from "./types.js";
import {
  DEFAULT_PROVIDER_USAGE_RULES,
  createProviderUsageNormalizerState,
  normalizeProviderTurnUsage,
  resolveProviderUsageRule,
  type ProviderUsageNormalizerState,
} from "./usage-normalizer.js";

import {
  CLAUDE_DIRECT_CAPABILITIES,
  CLAUDE_MODES,
  DEFAULT_CLAUDE_MODELS,
  buildClaudeCliArgs,
  mergeClaudeCustomModels,
  removeTempClaudeMcpConfig,
  writeTempClaudeMcpConfig,
} from "./claude-direct-args.js";

const DEFAULT_CANCEL_TIMEOUT_MS = 3_000;

export { CLAUDE_DIRECT_CAPABILITIES };

export interface ClaudeDirectBackendOptions {
  provider: ProviderEntry;
  healthTracker?: ProviderHealthTracker;
  cancelTimeoutMs?: number;
  spawnFn?: SpawnProcessFn;
  probeOptions?: ProbeCliBinaryOptions;
}

interface ClaudeTurnState {
  turnId: string;
  queue: TurnEventQueue;
  cancelling: boolean;
  softInterrupting?: boolean;
  cancelTimer: ReturnType<typeof setTimeout> | null;
}

interface ClaudeSessionState {
  sessionId: string;
  providerSessionId: string | null;
  sessionRef: SessionRef;
  proc: StdioRpcProcess;
  runSpec: BackendRunSpec;
  isReadOnly: boolean;
  resolvedCommand: string;
  isolationMode: BackendIsolationMode;
  mcpConfigPath: string | null;
  usageState: ProviderUsageNormalizerState;
  status: "running" | "idle" | "closed";
  turnSeq: number;
  currentTurn: ClaudeTurnState | null;
  pendingResumeHandshake?: {
    resolve: () => void;
    reject: (err: Error) => void;
  } | null;
  boundEmitted?: boolean;
}

/**
 * Fallback direct `claude -p --output-format stream-json --input-format stream-json` adapter
 * when `claude-agent-acp` is not installed (P4 contract).
 */
export class ClaudeDirectBackend implements ProviderTelemetryBackend {
  readonly backendId: string;

  private readonly provider: ProviderEntry;
  private readonly healthTracker: ProviderHealthTracker | undefined;
  private readonly cancelTimeoutMs: number;
  private readonly spawnFn: SpawnProcessFn | undefined;
  private readonly probeOptions: ProbeCliBinaryOptions | undefined;

  private readonly sessions = new Map<string, ClaudeSessionState>();
  private disposed = false;

  constructor(options: ClaudeDirectBackendOptions) {
    this.provider = options.provider;
    this.backendId = options.provider.id;
    this.healthTracker = options.healthTracker;
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
    this.spawnFn = options.spawnFn;
    this.probeOptions = options.probeOptions;
  }

  private getBaseCommand(): string {
    return this.provider.command?.trim() || "claude";
  }

  async probeProvider(): Promise<ProviderProbeSnapshot> {
    this.assertNotDisposed();
    const command = this.getBaseCommand();
    const env = buildAgentCliEnv(this.provider.env);
    const probe = await probeCliBinary(command, {
      env,
      ...(this.probeOptions ?? {}),
    });

    if (!probe.available || !probe.resolvedPath) {
      this.healthTracker?.setAvailability(this.provider.id, {
        available: false,
        version: null,
        detail: probe.detail ?? `Command "${command}" not found`,
      });
      return {
        available: false,
        version: null,
        detail: probe.detail ?? `Command "${command}" not found`,
        capabilities: { ...CLAUDE_DIRECT_CAPABILITIES },
      };
    }

    this.healthTracker?.setAvailability(this.provider.id, {
      available: true,
      version: probe.version,
    });
    const models = mergeClaudeCustomModels(DEFAULT_CLAUDE_MODELS, this.provider.custom_models);
    return {
      available: true,
      version: probe.version,
      modelsCount: models.length,
      capabilities: { ...CLAUDE_DIRECT_CAPABILITIES },
      nativeQuota: null,
    };
  }

  async refreshProviders(): Promise<void> {
    await this.probeProvider();
  }

  async listAgents(): Promise<BackendAgentDescriptor[]> {
    this.assertNotDisposed();
    const probe = await this.probeProvider();
    if (!probe.available) {
      return [];
    }
    return [
      {
        id: this.provider.id,
        label: this.provider.label,
        capabilities: { ...CLAUDE_DIRECT_CAPABILITIES },
        modes: CLAUDE_MODES.map((m) => ({ ...m })),
        defaultModeId: "acceptEdits",
      },
    ];
  }

  async listModels(_agent: string): Promise<BackendModelDescriptor[]> {
    this.assertNotDisposed();
    return mergeClaudeCustomModels(DEFAULT_CLAUDE_MODELS, this.provider.custom_models);
  }

  async capabilities(_agent: string) {
    this.assertNotDisposed();
    return { ...CLAUDE_DIRECT_CAPABILITIES };
  }

  onApproval(_handler: ApprovalHandler): () => void {
    return () => {};
  }

  async answer(approvalId: string): Promise<void> {
    throw new Error(`ClaudeDirectBackend does not support interactive approvals (${approvalId})`);
  }

  private spawnClaudeProcess(
    session: ClaudeSessionState,
    resolvedCommand: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): StdioRpcProcess {
    let proc!: StdioRpcProcess;
    proc = new StdioRpcProcess({
      command: resolvedCommand,
      args,
      cwd: session.runSpec.cwd,
      env,
      ...(this.spawnFn ? { spawnFn: this.spawnFn } : {}),
      onMessage: (msg) => {
        this.handleStreamMessage(session, msg);
      },
      onExit: (info) => {
        const isCurrentProc = session.proc === proc;
        const turn = session.currentTurn;
        if (turn && !turn.queue.isFinished()) {
          if (turn.cancelTimer) {
            clearTimeout(turn.cancelTimer);
            turn.cancelTimer = null;
          }
          if (turn.cancelling) {
            if (turn.softInterrupting && session.providerSessionId) {
              session.status = "idle";
              if (isCurrentProc) {
                removeTempClaudeMcpConfig(session.mcpConfigPath);
                session.mcpConfigPath = null;
              }
              turn.queue.emitExit("cancelled", "Turn interrupted");
              return;
            }
            session.status = "closed";
            if (isCurrentProc) {
              removeTempClaudeMcpConfig(session.mcpConfigPath);
              session.mcpConfigPath = null;
            }
            turn.queue.emitExit("cancelled", "Cancelled");
          } else {
            const detail =
              info.error?.message ??
              `Claude CLI exited before emitting result (code=${info.code ?? "null"}, signal=${info.signal ?? "null"})${info.stderr ? `: ${info.stderr}` : ""}`;
            if (session.pendingResumeHandshake) {
              const hs = session.pendingResumeHandshake;
              session.pendingResumeHandshake = null;
              hs.reject(new SessionResumeUnavailableError(this.provider.id, detail));
            }
            session.status = "closed";
            if (isCurrentProc) {
              removeTempClaudeMcpConfig(session.mcpConfigPath);
              session.mcpConfigPath = null;
            }
            turn.queue.emitExit("failed", detail);
          }
        } else if (isCurrentProc && session.mcpConfigPath) {
          removeTempClaudeMcpConfig(session.mcpConfigPath);
          session.mcpConfigPath = null;
        }
      },
    });
    return proc;
  }

  async start(runSpec: BackendRunSpec): Promise<SessionRef> {
    this.assertNotDisposed();
    assertRoleAgentEligible(runSpec.role, this.provider.id, CLAUDE_DIRECT_CAPABILITIES);

    const isReadOnly = isReadOnlyRole(runSpec.role) || runSpec.readOnly === true;
    const isolationMode = resolveEffectiveIsolationMode({
      providerMode: this.provider.isolation_mode,
      runSpecMode: runSpec.isolationMode,
    });
    const command = this.getBaseCommand();
    const env = buildAgentCliEnv(this.provider.env, runSpec.env);
    const resolvedCommand =
      resolveCliBinary(command, { env, ...(this.probeOptions ?? {}) }) ?? command;

    const mcpConfigPath = writeTempClaudeMcpConfig(runSpec, isolationMode);
    const resumeId = runSpec.resumeSession?.providerSessionId?.trim() || null;
    const sessionId = `claude-${randomUUID()}`;
    const sessionRef: SessionRef = {
      backendId: this.backendId,
      sessionId,
      meta: {
        agent: this.provider.id,
        modeId: isReadOnly ? "plan" : "acceptEdits",
        ...(resumeId ? { providerSessionId: resumeId } : {}),
      },
    };

    const session: ClaudeSessionState = {
      sessionId,
      providerSessionId: resumeId,
      sessionRef,
      proc: null as unknown as StdioRpcProcess,
      runSpec: {
        ...runSpec,
        mcpServers: runSpec.mcpServers?.map((m) => ({
          ...m,
          args: m.args ? [...m.args] : undefined,
          env: m.env ? { ...m.env } : undefined,
        })),
        env: runSpec.env ? { ...runSpec.env } : undefined,
      },
      isReadOnly,
      resolvedCommand,
      isolationMode,
      mcpConfigPath,
      usageState: createProviderUsageNormalizerState(),
      status: "running",
      turnSeq: 0,
      currentTurn: null,
    };

    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      let resumeHandshakePromise: Promise<void> | null = null;
      if (resumeId) {
        resumeHandshakePromise = new Promise<void>((resolve, reject) => {
          session.pendingResumeHandshake = {
            resolve: () => {
              if (resumeTimer) {
                clearTimeout(resumeTimer);
                resumeTimer = null;
              }
              resolve();
            },
            reject: (err) => {
              if (resumeTimer) {
                clearTimeout(resumeTimer);
                resumeTimer = null;
              }
              reject(err);
            },
          };
          resumeTimer = setTimeout(() => {
            if (session.pendingResumeHandshake) {
              const hs = session.pendingResumeHandshake;
              session.pendingResumeHandshake = null;
              hs.reject(
                new SessionResumeUnavailableError(
                  this.provider.id,
                  `Timed out waiting for Claude --resume "${resumeId}" initialization`,
                ),
              );
            }
          }, 15_000);
          resumeTimer.unref?.();
        });
      }

      const args = buildClaudeCliArgs(
        this.provider.args,
        runSpec,
        isReadOnly,
        mcpConfigPath,
        resumeId,
        isolationMode,
      );
      session.proc = this.spawnClaudeProcess(session, resolvedCommand, args, env);
      this.sessions.set(sessionId, session);

      const turn = this.beginTurn(session);
      const initialPrompt = runSpec.systemPrompt
        ? `${runSpec.systemPrompt.trim()}\n\n${runSpec.prompt}`
        : runSpec.prompt;
      session.proc.send({
        type: "user",
        message: {
          role: "user",
          content: buildClaudeUserContent(initialPrompt, runSpec.attachments),
        },
      });
      if (resumeHandshakePromise) {
        await resumeHandshakePromise;
      }
      if (resumeId && !session.boundEmitted) {
        session.boundEmitted = true;
        turn.queue.push({
          kind: "session_bound",
          at: new Date().toISOString(),
          providerSessionId: session.providerSessionId ?? resumeId,
        });
      }
      void turn;
    } catch (err) {
      if (resumeTimer) {
        clearTimeout(resumeTimer);
        resumeTimer = null;
      }
      if (session.pendingResumeHandshake) {
        session.pendingResumeHandshake = null;
      }
      this.sessions.delete(sessionId);
      removeTempClaudeMcpConfig(session.mcpConfigPath ?? mcpConfigPath);
      session.mcpConfigPath = null;
      await session.proc?.close?.().catch(() => {});
      throw err;
    }

    return {
      backendId: sessionRef.backendId,
      sessionId: sessionRef.sessionId,
      meta: sessionRef.meta ? { ...sessionRef.meta } : undefined,
    };
  }

  async send(sessionRef: SessionRef, message: string): Promise<void> {
    this.assertNotDisposed();
    const session = this.requireSession(sessionRef);
    if (session.status === "closed") {
      throw new Error(`Session "${sessionRef.sessionId}" is closed`);
    }
    if (
      session.status === "running" &&
      session.currentTurn &&
      !session.currentTurn.queue.isFinished()
    ) {
      throw new Error(
        `Session "${sessionRef.sessionId}" already has an active turn "${session.currentTurn.turnId}"`,
      );
    }

    const turn = this.beginTurn(session);
    try {
      if (!session.proc.isAlive) {
        const env = buildAgentCliEnv(this.provider.env, session.runSpec.env);
        if (!session.mcpConfigPath) {
          session.mcpConfigPath = writeTempClaudeMcpConfig(session.runSpec, session.isolationMode);
        }
        const args = buildClaudeCliArgs(
          this.provider.args,
          session.runSpec,
          session.isReadOnly,
          session.mcpConfigPath,
          session.providerSessionId,
          session.isolationMode,
        );
        session.proc = this.spawnClaudeProcess(session, session.resolvedCommand, args, env);
      }

      session.proc.send({
        type: "user",
        message: { role: "user", content: message },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      session.status = "idle";
      turn.queue.emitExit("failed", detail);
      throw err;
    }
  }

  events(sessionRef: SessionRef): AsyncIterable<RunEvent> {
    const session = this.requireSession(sessionRef);
    const turn = session.currentTurn;
    if (!turn) {
      return (async function* () {})();
    }
    return turn.queue.iterate();
  }

  async cancel(sessionRef: SessionRef): Promise<void> {
    const session = this.requireSession(sessionRef);
    const turn = session.currentTurn;
    if (!turn || turn.queue.isFinished()) {
      session.status = "closed";
      removeTempClaudeMcpConfig(session.mcpConfigPath);
      session.mcpConfigPath = null;
      await session.proc.close().catch(() => {});
      return;
    }

    turn.cancelling = true;
    await session.proc.close(this.cancelTimeoutMs);
    removeTempClaudeMcpConfig(session.mcpConfigPath);
    session.mcpConfigPath = null;
    if (!turn.queue.isFinished()) {
      turn.queue.emitExit("cancelled", "Cancelled");
    }
    session.status = "closed";
  }

  async interruptTurn(
    sessionRef: SessionRef,
    options?: { timeoutMs?: number },
  ): Promise<InterruptTurnResult> {
    const session = this.requireSession(sessionRef);
    const timeoutMs = options?.timeoutMs ?? DEFAULT_INTERRUPT_TURN_TIMEOUT_MS;
    if (session.status === "closed") {
      return { interrupted: false, sessionReusable: false };
    }
    const turn = session.currentTurn;
    const canResume = Boolean(session.providerSessionId);
    if (!turn || turn.queue.isFinished()) {
      session.status = canResume ? "idle" : "closed";
      return { interrupted: false, sessionReusable: canResume };
    }

    turn.cancelling = true;
    turn.softInterrupting = canResume;
    await session.proc.close(timeoutMs);
    if (canResume) {
      if (!turn.queue.isFinished()) {
        turn.queue.emitExit("cancelled", "Turn interrupted");
      }
      session.status = "idle";
      return { interrupted: true, sessionReusable: true };
    }
    removeTempClaudeMcpConfig(session.mcpConfigPath);
    session.mcpConfigPath = null;
    if (!turn.queue.isFinished()) {
      turn.queue.emitExit("cancelled", "Cancelled");
    }
    session.status = "closed";
    return { interrupted: true, sessionReusable: false };
  }

  async probe(sessionRef: SessionRef): Promise<SessionProbeResult> {
    const session = this.requireSession(sessionRef);
    const activeTurnId =
      session.currentTurn && !session.currentTurn.queue.isFinished()
        ? session.currentTurn.turnId
        : null;
    return {
      alive: session.status !== "closed",
      status: session.status,
      activeTurnId,
    };
  }

  async liveViewUrl(_sessionRef: SessionRef): Promise<string | null> {
    return null;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const allSessions = Array.from(this.sessions.values());
    this.sessions.clear();

    await Promise.allSettled(
      allSessions.map(async (session) => {
        const turn = session.currentTurn;
        if (turn?.cancelTimer) {
          clearTimeout(turn.cancelTimer);
          turn.cancelTimer = null;
        }
        if (session.pendingResumeHandshake) {
          const hs = session.pendingResumeHandshake;
          session.pendingResumeHandshake = null;
          hs.reject(new SessionResumeUnavailableError(this.provider.id, "Backend disposed"));
        }
        if (turn && !turn.queue.isFinished()) {
          turn.cancelling = true;
          turn.queue.emitExit("cancelled", "Backend disposed");
        }
        session.status = "closed";
        removeTempClaudeMcpConfig(session.mcpConfigPath);
        session.mcpConfigPath = null;
        await session.proc.close();
      }),
    );
  }

  private beginTurn(session: ClaudeSessionState): ClaudeTurnState {
    session.turnSeq += 1;
    session.status = "running";
    const turn: ClaudeTurnState = {
      turnId: `${session.sessionId}-turn-${session.turnSeq}`,
      queue: new TurnEventQueue(),
      cancelling: false,
      cancelTimer: null,
    };
    session.currentTurn = turn;
    return turn;
  }

  private handleStreamMessage(session: ClaudeSessionState, msg: Record<string, unknown>): void {
    const turn = session.currentTurn;
    if (!turn || turn.queue.isFinished()) {
      return;
    }

    const type = typeof msg.type === "string" ? msg.type : "";
    const at = new Date().toISOString();

    if (type === "system") {
      if (session.pendingResumeHandshake) {
        const hs = session.pendingResumeHandshake;
        session.pendingResumeHandshake = null;
        hs.resolve();
      }
      const sid = typeof msg.session_id === "string" ? msg.session_id.trim() : "";
      if (sid && sid !== session.providerSessionId) {
        session.providerSessionId = sid;
        session.sessionRef.meta = {
          ...(session.sessionRef.meta ?? {}),
          providerSessionId: sid,
        };
        session.boundEmitted = true;
        turn.queue.push({
          kind: "session_bound",
          at,
          providerSessionId: sid,
        });
      }
      return;
    }

    if (type === "assistant") {
      if (session.pendingResumeHandshake) {
        const hs = session.pendingResumeHandshake;
        session.pendingResumeHandshake = null;
        hs.resolve();
      }
      const message = msg.message as { content?: unknown } | undefined;
      const blocks = Array.isArray(message?.content) ? message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) {
          turn.queue.push({ kind: "message", at, text: b.text, delta: true });
        } else if (b.type === "thinking") {
          const thinkingText =
            typeof b.thinking === "string" ? b.thinking : typeof b.text === "string" ? b.text : "";
          turn.queue.push(
            thinkingText.length > 0
              ? { kind: "thinking", at, chars: thinkingText.length }
              : { kind: "thinking", at },
          );
        } else if (b.type === "tool_use") {
          const name = typeof b.name === "string" ? b.name : "tool";
          const input = (b.input && typeof b.input === "object" ? b.input : {}) as Record<
            string,
            unknown
          >;
          const target =
            typeof input.file_path === "string"
              ? input.file_path
              : typeof input.path === "string"
                ? input.path
                : typeof input.command === "string"
                  ? input.command
                  : undefined;
          turn.queue.push({
            kind: "tool",
            at,
            name,
            ...(target ? { target } : {}),
          });
          if (/^(Write|Edit|MultiEdit)$/i.test(name) && target) {
            turn.queue.push({ kind: "file_write", at, path: target });
          }
        }
      }
      return;
    }

    if (type === "result") {
      const sid = typeof msg.session_id === "string" ? msg.session_id.trim() : "";
      if (sid && sid !== session.providerSessionId) {
        session.providerSessionId = sid;
        session.sessionRef.meta = {
          ...(session.sessionRef.meta ?? {}),
          providerSessionId: sid,
        };
        turn.queue.push({
          kind: "session_bound",
          at,
          providerSessionId: sid,
        });
      }

      const usage = msg.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === "object") {
        const providerCost =
          typeof msg.total_cost_usd === "number" &&
          Number.isFinite(msg.total_cost_usd) &&
          msg.total_cost_usd >= 0
            ? msg.total_cost_usd
            : undefined;
        const rule = resolveProviderUsageRule(
          this.provider.id,
          this.provider.usage_rule ?? DEFAULT_PROVIDER_USAGE_RULES.claude,
        );
        const normalized = normalizeProviderTurnUsage({
          provider: this.provider.id,
          model: session.runSpec.model,
          agentId: this.provider.id,
          raw: {
            inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
            cachedReadTokens:
              typeof usage.cache_read_input_tokens === "number"
                ? usage.cache_read_input_tokens
                : undefined,
            cacheWriteTokens:
              typeof usage.cache_creation_input_tokens === "number"
                ? usage.cache_creation_input_tokens
                : undefined,
            outputTokens: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
            ...(providerCost !== undefined
              ? { providerCostUsd: providerCost, costSource: "provider_reported" as const }
              : {}),
          },
          rule,
          state: session.usageState,
          candidateTurnIds: [turn.turnId],
        });
        if (normalized) {
          turn.queue.push({ kind: "usage", at, ...normalized });
        }
      }

      if (turn.cancelling) {
        session.status = "idle";
        turn.queue.emitExit("cancelled", "Cancelled");
        return;
      }

      const isError = msg.is_error === true || msg.subtype === "error_during_execution";
      if (isError) {
        const errDetail =
          typeof msg.result === "string" && msg.result.trim().length > 0
            ? msg.result.trim()
            : Array.isArray(msg.errors) && msg.errors.length > 0
              ? String(msg.errors[0])
              : "Claude turn failed";
        if (session.pendingResumeHandshake) {
          const hs = session.pendingResumeHandshake;
          session.pendingResumeHandshake = null;
          hs.reject(new SessionResumeUnavailableError(this.provider.id, errDetail));
          return;
        }
        if (isRateLimitMessage(errDetail)) {
          const retryAfterSec = extractRetryAfterSec(errDetail);
          const until = this.healthTracker?.recordRateLimit(this.provider.id, {
            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            detail: errDetail,
          });
          turn.queue.push({
            kind: "rate_limited",
            at,
            provider: this.provider.id,
            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            ...(until !== undefined ? { until } : {}),
            detail: errDetail,
          });
        }
        session.status = "idle";
        turn.queue.emitExit("failed", errDetail);
        return;
      }

      if (session.pendingResumeHandshake) {
        const hs = session.pendingResumeHandshake;
        session.pendingResumeHandshake = null;
        hs.resolve();
      }
      session.status = "idle";
      turn.queue.emitExit("completed");
    }
  }

  private requireSession(sessionRef: SessionRef): ClaudeSessionState {
    if (sessionRef.backendId !== this.backendId) {
      throw new Error(
        `Session backendId mismatch: expected "${this.backendId}", got "${sessionRef.backendId}"`,
      );
    }
    const session = this.sessions.get(sessionRef.sessionId);
    if (!session) {
      throw new Error(`Unknown Claude session "${sessionRef.sessionId}"`);
    }
    return session;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`ClaudeDirectBackend "${this.backendId}" has been disposed`);
    }
  }
}

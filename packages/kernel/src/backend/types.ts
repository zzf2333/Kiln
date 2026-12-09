import type {
  AttachmentMimeType,
  BackendCapabilities,
  BackendIsolationMode,
  ProviderNativeQuota,
  ReasoningEffort,
  RoleId,
  RunEvent,
  SessionRef,
} from "@kiln/protocol";

export interface BackendModeDescriptor {
  id: string;
  label: string;
  description?: string;
  isFullAccess?: boolean;
}

export interface BackendAgentDescriptor {
  id: string;
  label: string;
  capabilities: BackendCapabilities;
  modes: BackendModeDescriptor[];
  defaultModeId?: string | null;
}

export interface BackendModelDescriptor {
  id: string;
  label: string;
  description?: string;
  thinkingOptions: ReasoningEffort[];
  defaultThinkingOptionId?: ReasoningEffort;
}

export interface McpStdioMountSpec {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface RunAttachmentInput {
  path: string;
  mimeType: AttachmentMimeType;
  filename: string;
}

export interface BackendRunSpec {
  runId: string;
  taskId: string;
  role: RoleId;
  agent: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  freshContext: boolean;
  /** When true, persist session transcript under kilnHome even if freshContext is true on Round 1, enabling L2 disk resume on later rounds of the same stage. */
  persistSession?: boolean;
  /** Optional L2 native disk-session resume target from an earlier run of the same (task, stageSlot). */
  resumeSession?: {
    providerSessionId?: string;
    providerSessionPath?: string;
    /** Prior cumulative usage across earlier turns of this resumed session (used as fallback baseline if the backend omits turn-delta breakdown). */
    priorCumulativeUsage?: {
      inputTokens: number;
      cachedReadTokens: number;
      cacheWriteTokens: number;
      outputTokens: number;
      reasoningTokens: number;
    };
  };
  allowFullAccessFallback?: boolean;
  readOnly?: boolean;
  isolationMode?: BackendIsolationMode;
  allowedWriteRoots?: string[];
  mcpServers?: McpStdioMountSpec[];
  attachments?: RunAttachmentInput[];
  env?: Record<string, string>;
}

export const READ_ONLY_ROLES: ReadonlySet<RoleId> = new Set<RoleId>([
  "intake",
  "reviewer",
  "triage",
  "advisor",
  "resolver",
]);

/**
 * Returns true when `role` is restricted from mutating workspace or host files.
 */
export function isReadOnlyRole(role: RoleId): boolean {
  return READ_ONLY_ROLES.has(role);
}

export interface ProviderProbeSnapshot {
  available: boolean;
  authRequired?: boolean;
  version?: string | null;
  detail?: string;
  modelsCount?: number;
  capabilities?: BackendCapabilities;
  nativeQuota?: ProviderNativeQuota | null;
}

export interface ProviderTelemetryBackend extends ExecutionBackend {
  probeProvider?(options?: { forceRefresh?: boolean }): Promise<ProviderProbeSnapshot>;
  readNativeQuota?(): Promise<ProviderNativeQuota | null>;
  listProviderUsage?(): Promise<unknown[]>;
}

export interface ApprovalRequestEvent {
  id: string;
  sessionRef: SessionRef;
  action: string;
  detail: string;
  at: string;
}

export type ApprovalHandler = (request: ApprovalRequestEvent) => void | Promise<void>;

export interface SessionProbeResult {
  alive: boolean;
  status: "running" | "idle" | "closed" | "unknown";
  activeTurnId?: string | null;
  detail?: string;
}

export interface InterruptTurnResult {
  interrupted: boolean;
  sessionReusable: boolean;
}

/**
 * Execution backend abstraction isolating Kiln kernel from underlying agent runners.
 */
export interface ExecutionBackend {
  readonly backendId: string;
  listAgents(): Promise<BackendAgentDescriptor[]>;
  listModels(agent: string): Promise<BackendModelDescriptor[]>;
  refreshProviders?(): Promise<void>;
  capabilities(agent: string): Promise<BackendCapabilities>;
  start(runSpec: BackendRunSpec): Promise<SessionRef>;
  send(sessionRef: SessionRef, message: string): Promise<void>;
  events(sessionRef: SessionRef): AsyncIterable<RunEvent>;
  onApproval(handler: ApprovalHandler): () => void;
  answer(approvalId: string, allow: boolean, message?: string): Promise<void>;
  cancel(sessionRef: SessionRef): Promise<void>;
  interruptTurn?(
    sessionRef: SessionRef,
    options?: { timeoutMs?: number },
  ): Promise<InterruptTurnResult>;
  probe(sessionRef: SessionRef): Promise<SessionProbeResult>;
  liveViewUrl(sessionRef: SessionRef): Promise<string | null>;
  dispose?(): Promise<void>;
}

/**
 * Raised when a provider only exposes full-access modes and unattended fallback is not allowed.
 */
export class FullAccessOnlyProviderError extends Error {
  readonly agent: string;
  readonly modes: readonly BackendModeDescriptor[];

  constructor(agent: string, modes: readonly BackendModeDescriptor[]) {
    const modeIds = modes.map((mode) => mode.id).join(", ");
    super(
      `Provider "${agent}" only exposes full-access modes (${modeIds || "none"}) and cannot be dispatched without allowFullAccessFallback`,
    );
    this.name = "FullAccessOnlyProviderError";
    this.agent = agent;
    this.modes = modes.map((mode) => ({ ...mode }));
  }
}

/**
 * Raised when an agent lacks required capabilities for a given Kiln role (e.g. intake/resolver).
 */
export class IneligibleRoleAgentError extends Error {
  readonly role: RoleId;
  readonly agent: string;
  readonly missingCapabilities: readonly (keyof BackendCapabilities)[];

  constructor(
    role: RoleId,
    agent: string,
    missingCapabilities: readonly (keyof BackendCapabilities)[],
  ) {
    super(
      `Agent "${agent}" is ineligible for role "${role}": missing required capabilities (${missingCapabilities.join(", ")})`,
    );
    this.name = "IneligibleRoleAgentError";
    this.role = role;
    this.agent = agent;
    this.missingCapabilities = [...missingCapabilities];
  }
}

/**
 * Raised when a backendId cannot be resolved in BackendRegistry.
 */
export class UnknownBackendError extends Error {
  readonly backendId: string;

  constructor(backendId: string) {
    super(`Unknown execution backend: "${backendId}"`);
    this.name = "UnknownBackendError";
    this.backendId = backendId;
  }
}

/**
 * Raised when a backend cannot resume a persisted native disk session (missing file,
 * expired thread, or unsupported capability) so callers can cleanly fall back to cold start.
 */
export class SessionResumeUnavailableError extends Error {
  readonly agent: string;

  constructor(agent: string, detail: string) {
    super(`Session resume unavailable for "${agent}": ${detail}`);
    this.name = "SessionResumeUnavailableError";
    this.agent = agent;
  }
}

const FULL_ACCESS_PATTERN = /full[-_\s]?access|bypass/i;
const READ_ONLY_MODE_PATTERN = /^(?:read[-_\s]?only|plan|ask)$/i;

/**
 * Identifies whether a backend permission mode grants unrestricted full-access/bypass execution.
 */
export function isFullAccessMode(mode: BackendModeDescriptor): boolean {
  if (mode.isFullAccess === true) {
    return true;
  }
  return FULL_ACCESS_PATTERN.test(mode.id) || FULL_ACCESS_PATTERN.test(mode.label);
}

/**
 * Identifies whether a backend permission mode restricts workspace file mutations.
 */
export function isReadOnlyMode(mode: BackendModeDescriptor): boolean {
  return (
    READ_ONLY_MODE_PATTERN.test(mode.id.trim()) || READ_ONLY_MODE_PATTERN.test(mode.label.trim())
  );
}

/**
 * Selects the safest non-full-access writable modeId for a provider, aligned with M0 probe findings:
 * - empty modes (e.g. Pi) returns undefined so callers omit modeId completely;
 * - providers with restricted modes filter out read-only/plan modes first, then prefer
 *   "workspace-write", "auto", "default", or first writable non-full-access mode (falling back to safeModes[0]);
 * - full-access-only providers throw FullAccessOnlyProviderError unless allowFullAccessFallback is true.
 */
export function selectSafeModeId(
  agent: string,
  modes: readonly BackendModeDescriptor[],
  options?: { allowFullAccessFallback?: boolean },
): string | undefined {
  if (modes.length === 0) {
    return undefined;
  }

  const safeModes = modes.filter((mode) => !isFullAccessMode(mode));
  if (safeModes.length > 0) {
    const writableModes = safeModes.filter((mode) => !isReadOnlyMode(mode));
    const pool = writableModes.length > 0 ? writableModes : safeModes;
    const preferred =
      pool.find((mode) => mode.id === "workspace-write") ??
      pool.find((mode) => mode.id === "auto") ??
      pool.find((mode) => mode.id === "default") ??
      pool[0];
    return preferred?.id;
  }

  if (options?.allowFullAccessFallback === true) {
    return modes[0]?.id;
  }

  throw new FullAccessOnlyProviderError(agent, modes);
}

const INTERACTIVE_CHAT_ROLES: ReadonlySet<RoleId> = new Set<RoleId>(["intake", "resolver"]);

/**
 * Enforces role-level capability requirements: interactive chat roles (intake, resolver)
 * require `interactiveChat`. Agents lacking `mcpInjection` run with structured patch blocks.
 */
export function assertRoleAgentEligible(
  role: RoleId,
  agent: string,
  caps: BackendCapabilities,
): void {
  if (!INTERACTIVE_CHAT_ROLES.has(role)) {
    return;
  }

  if (!caps.interactiveChat) {
    throw new IneligibleRoleAgentError(role, agent, ["interactiveChat"]);
  }
}

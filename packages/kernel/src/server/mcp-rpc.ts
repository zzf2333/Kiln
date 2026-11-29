import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import {
  DraftCardSchema,
  McpToolNameSchema,
  PendingDecisionSchema,
  RECEIPT_KINDS,
  RoleForbiddenErrorSchema,
  RunMetaSchema,
  TaskCardSchema,
  WbAskDecisionInputSchema,
  WbGetContextInputSchema,
  WbListTasksInputSchema,
  WbPlanInputSchema,
  WbProposeLedgerInputSchema,
  WbReadLedgerInputSchema,
  WbSubmitReceiptInputSchema,
  isAdvisorEligibleDecisionCategory,
  isRoleAllowedForTool,
  normalizeReceiptMarkdown,
  parseAndValidateReceipt,
  type DecisionOption,
  type McpToolName,
  type ReceiptKind,
  type RoleId,
  type RunMeta,
  type RunTokenClaims,
  type SpaceConfig,
  type StageId,
  type TaskAttachment,
  type TaskCard,
} from "@kiln/protocol";
import { InvalidStateTransitionError, TaskStateMachine, canTransition } from "../state/index.js";
import { checkScope, isHostTargetWithinScope, resolveCanonicalHostTarget } from "../gate/index.js";
import {
  KilnStore,
  assertSafeSegment,
  deriveTaskStatus,
  ensureDir,
  isWindowsNamedPipe,
  readYamlOptional,
  type DerivedTaskState,
} from "../store/index.js";
import type { CaffeinateController } from "./caffeinate.js";
import { copyDraftAttachmentsToTask, validateCommitAttachments } from "./attachments.js";
import { resolveStagedHostMapping } from "./orchestrator.js";
import { ServerHttpError, mapDomainError } from "./errors.js";
import {
  createNetHttpServer,
  type IpcTransportMode,
  type NetHttpServerHandle,
} from "./ipc-http.js";
import { collectRelativeFiles } from "./orchestrator-git.js";
import {
  appendLedgerProposal,
  applyPendingDecisionUpdate,
  countRunningLeafTasks,
  isApprovalGatePendingDecision,
  isSafeReworkStage,
  PendingDecisionStore,
  pickSafeReworkStage,
  readOptionalText,
  readTaskCardOptional,
  resolveCardLimits,
  supersedePendingDecisionForRework,
} from "./pending-decisions.js";
import {
  alignDraftWorkspaceAndWorkflow,
  validateCommitContract,
  validateCommitWorkflow,
  validateCommitWorkspace,
} from "./space-inspect.js";
import { commitSplitCards } from "./split-commit.js";
import type { SseHub } from "./sse.js";
import { RunTokenAuthError, verifyRunToken } from "./token.js";

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;

function isReceiptKind(role: string): role is ReceiptKind {
  return (RECEIPT_KINDS as readonly string[]).includes(role);
}

export interface TechnicalDecisionAdvisorRouteInput {
  taskId: string;
  runId: string;
  role: RoleId;
  stage: StageId;
  contractVersion: number;
  category: string;
  reason: string;
  question: string;
  options: DecisionOption[];
}

export type TechnicalDecisionAdvisorRouteResult =
  | { routedToAdvisor: true; state: DerivedTaskState }
  | { routedToAdvisor: false };

export interface McpRpcServerOptions {
  store: KilnStore;
  stateMachine: TaskStateMachine;
  sseHub: SseHub;
  pendingDecisions: PendingDecisionStore;
  caffeinate: CaffeinateController;
  tokenSecret: string | Buffer;
  socketPath?: string;
  transportMode?: IpcTransportMode;
  maxBodyBytes?: number;
  shutdownToken?: string;
  onShutdownRequested?: () => Promise<void> | void;
  onTaskQueued?: (taskId: string) => void;
  onContractUpdated?: (taskId: string) => void;
  onDecisionRequested?: (taskId: string) => void;
  onTechnicalDecisionForAdvisor?: (
    input: TechnicalDecisionAdvisorRouteInput,
  ) => TechnicalDecisionAdvisorRouteResult;
  onSubmitAuxiliaryReceipt?: (input: { claims: RunTokenClaims; rawMarkdown: string }) => boolean;
}

export interface PrepareIpcSocketPathDeps {
  ensureDirFn?: (dirPath: string) => void;
  lstatSyncFn?: (filePath: string) => fs.Stats;
  unlinkSyncFn?: (filePath: string) => void;
  probeActiveFn?: (socketPath: string) => Promise<boolean>;
}

export interface McpRpcHttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string | undefined>;
  rawBody?: string;
}

export interface McpRpcHttpResponse {
  status: number;
  body: unknown;
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufB, bufB);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  onFinished?: () => void,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  if (onFinished) {
    res.end(payload, onFinished);
  } else {
    res.end(payload);
  }
}

async function readRawBody(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        fail(
          new ServerHttpError(413, {
            error: "payload_too_large",
            message: `Request body exceeds ${maxBodyBytes} bytes`,
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      fail(err);
    });
  });
}

function parseRawJsonBody(rawText: string | undefined, maxBodyBytes: number): unknown {
  const text = (rawText ?? "").trim();
  if (Buffer.byteLength(rawText ?? "", "utf8") > maxBodyBytes) {
    throw new ServerHttpError(413, {
      error: "payload_too_large",
      message: `Request body exceeds ${maxBodyBytes} bytes`,
    });
  }
  if (text.length === 0) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ServerHttpError(400, {
      error: "invalid_json",
      message: "Request body must be valid JSON",
    });
  }
}

async function probeUnixSocketActive(socketPath: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const client = net.createConnection(socketPath);
    let settled = false;

    const finish = (active: boolean): void => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(active);
    };

    client.once("connect", () => finish(true));
    client.once("error", () => finish(false));
  });
}

/**
 * Prepares the local IPC endpoint before `server.listen(socketPath)`.
 * On Windows Named Pipes (`\\.\pipe\...`), skips all filesystem operations because
 * named pipes are kernel objects rather than disk files.
 */
export async function prepareIpcSocketPath(
  socketPath: string,
  deps: PrepareIpcSocketPathDeps = {},
): Promise<void> {
  if (isWindowsNamedPipe(socketPath)) {
    return;
  }

  const ensureDirFn = deps.ensureDirFn ?? ensureDir;
  const lstatSyncFn = deps.lstatSyncFn ?? fs.lstatSync;
  const unlinkSyncFn = deps.unlinkSyncFn ?? fs.unlinkSync;
  const probeActiveFn = deps.probeActiveFn ?? probeUnixSocketActive;

  ensureDirFn(path.dirname(socketPath));

  let stat: fs.Stats | null = null;
  try {
    stat = lstatSyncFn(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  if (stat === null) {
    return;
  }

  if (!stat.isSocket()) {
    throw new Error(`Refusing to overwrite non-socket path at "${socketPath}"`);
  }

  const active = await probeActiveFn(socketPath);
  if (active) {
    throw new Error(`Another kilnd instance is already listening at "${socketPath}"`);
  }

  unlinkSyncFn(socketPath);
}

function findRunByRunId(
  store: KilnStore,
  taskId: string,
  runId: string,
): { runDirName: string; runMeta: RunMeta } | null {
  const runsDir = store.paths.runsDir(taskId);
  if (!fs.existsSync(runsDir)) {
    return null;
  }

  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    const runDirName = assertSafeSegment(entry.name, "runDirName");
    const runMeta = readYamlOptional(store.paths.runYaml(taskId, runDirName), RunMetaSchema);
    if (runMeta && runMeta.run_id === runId) {
      return { runDirName, runMeta };
    }
  }
  return null;
}

/**
 * Local IPC RPC server (POSIX Unix Domain Socket `~/.kiln/run/kilnd.sock` mode `0600`
 * or Windows Named Pipe `\\.\pipe\kiln-rpc-<hash>`) authenticating `KILN_RUN_TOKEN`,
 * enforcing the 7-tool `kiln-mcp` role allowlist, and handling token-authenticated graceful shutdown.
 */
export class McpRpcServer {
  readonly socketPath: string;
  private readonly transportMode: IpcTransportMode;
  private readonly store: KilnStore;
  private readonly stateMachine: TaskStateMachine;
  private readonly sseHub: SseHub;
  private readonly pendingDecisions: PendingDecisionStore;
  private readonly caffeinate: CaffeinateController;
  private readonly tokenSecret: string | Buffer;
  private readonly maxBodyBytes: number;
  private readonly onShutdownRequested: (() => Promise<void> | void) | undefined;
  private readonly onTaskQueued: ((taskId: string) => void) | undefined;
  private readonly onContractUpdated: ((taskId: string) => void) | undefined;
  private readonly onDecisionRequested: ((taskId: string) => void) | undefined;
  private readonly onTechnicalDecisionForAdvisor:
    | ((input: TechnicalDecisionAdvisorRouteInput) => TechnicalDecisionAdvisorRouteResult)
    | undefined;
  private readonly onSubmitAuxiliaryReceipt:
    | ((input: { claims: RunTokenClaims; rawMarkdown: string }) => boolean)
    | undefined;

  private shutdownToken: string | undefined;
  private shutdownTriggered = false;
  private server: http.Server | null = null;
  private netHandle: NetHttpServerHandle | null = null;
  private listening = false;

  constructor(options: McpRpcServerOptions) {
    this.store = options.store;
    this.stateMachine = options.stateMachine;
    this.sseHub = options.sseHub;
    this.pendingDecisions = options.pendingDecisions;
    this.caffeinate = options.caffeinate;
    this.tokenSecret = options.tokenSecret;
    this.socketPath = options.socketPath ?? options.store.paths.kilndSock;
    this.transportMode = options.transportMode ?? "auto";
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.shutdownToken = options.shutdownToken;
    this.onShutdownRequested = options.onShutdownRequested;
    this.onTaskQueued = options.onTaskQueued;
    this.onContractUpdated = options.onContractUpdated;
    this.onDecisionRequested = options.onDecisionRequested;
    this.onTechnicalDecisionForAdvisor = options.onTechnicalDecisionForAdvisor;
    this.onSubmitAuxiliaryReceipt = options.onSubmitAuxiliaryReceipt;
  }

  setShutdownToken(token: string | undefined): void {
    this.shutdownToken = token;
    this.shutdownTriggered = false;
  }

  async start(): Promise<string> {
    if ((this.server || this.netHandle) && this.listening) {
      return this.socketPath;
    }

    this.shutdownTriggered = false;
    await prepareIpcSocketPath(this.socketPath);

    const useNetTransport =
      this.transportMode === "net" ||
      (this.transportMode === "auto" && isWindowsNamedPipe(this.socketPath));

    if (useNetTransport) {
      const netHandle = createNetHttpServer({
        maxBodyBytes: this.maxBodyBytes,
        onRequest: (req) => {
          const { response, shouldTriggerShutdown } = this.dispatchHttpRequestInternal(
            {
              method: req.method,
              url: req.url,
              headers: req.headers,
              rawBody: req.rawBody,
            },
            true,
          );
          return {
            status: response.status,
            body: response.body,
            ...(shouldTriggerShutdown
              ? {
                  afterFlush: () => {
                    setImmediate(() => {
                      this.triggerShutdownOnce();
                    });
                  },
                }
              : {}),
          };
        },
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          netHandle.server.removeListener("listening", onListening);
          reject(err);
        };
        const onListening = (): void => {
          netHandle.server.removeListener("error", onError);
          try {
            if (!isWindowsNamedPipe(this.socketPath) && process.platform !== "win32") {
              fs.chmodSync(this.socketPath, 0o600);
            }
            this.listening = true;
            resolve();
          } catch (err) {
            reject(err);
          }
        };

        netHandle.server.once("error", onError);
        netHandle.server.once("listening", onListening);
        netHandle.server.listen(this.socketPath);
      });

      this.netHandle = netHandle;
      return this.socketPath;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        try {
          if (!isWindowsNamedPipe(this.socketPath) && process.platform !== "win32") {
            fs.chmodSync(this.socketPath, 0o600);
          }
          this.listening = true;
          resolve();
        } catch (err) {
          reject(err);
        }
      };

      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    this.server = server;
    return this.socketPath;
  }

  async stop(): Promise<void> {
    const server = this.server;
    const netHandle = this.netHandle;
    this.server = null;
    this.netHandle = null;
    const wasListening = this.listening;
    this.listening = false;

    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }

    if (netHandle) {
      netHandle.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        netHandle.server.close((err) => {
          if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }

    if (wasListening && !isWindowsNamedPipe(this.socketPath)) {
      fs.rmSync(this.socketPath, { force: true });
    }
  }

  private extractBearerToken(headers: Record<string, string | undefined> | undefined): string {
    const rawAuth = headers?.authorization ?? headers?.Authorization;
    if (typeof rawAuth !== "string") {
      throw new ServerHttpError(401, {
        error: "unauthorized",
        message: "Missing Authorization header",
      });
    }
    const match = /^Bearer\s+(\S+)$/i.exec(rawAuth.trim());
    if (!match || !match[1]) {
      throw new ServerHttpError(401, {
        error: "unauthorized",
        message: "Malformed Authorization Bearer token",
      });
    }
    return match[1];
  }

  private authenticateHeaders(
    headers: Record<string, string | undefined> | undefined,
  ): RunTokenClaims {
    const bearer = this.extractBearerToken(headers);

    try {
      return verifyRunToken(bearer, this.tokenSecret);
    } catch (err) {
      if (err instanceof RunTokenAuthError) {
        throw new ServerHttpError(401, {
          error: "unauthorized",
          reason: err.reason,
          message: err.message,
        });
      }
      throw err;
    }
  }

  private triggerShutdownOnce(): void {
    if (this.shutdownTriggered) {
      return;
    }
    this.shutdownTriggered = true;
    void Promise.resolve(this.onShutdownRequested?.()).catch(() => {
      // Shutdown errors are logged/handled by the owning daemon entrypoint.
    });
  }

  private dispatchHttpRequestInternal(
    input: McpRpcHttpRequest,
    deferShutdownCallback: boolean,
  ): { response: McpRpcHttpResponse; shouldTriggerShutdown: boolean } {
    try {
      const url = new URL(input.url, "http://kilnd.local");
      const method = input.method.toUpperCase();

      if (method === "POST" && url.pathname === "/rpc/shutdown") {
        if (!this.shutdownToken || !this.onShutdownRequested) {
          return {
            response: {
              status: 404,
              body: { error: "not_found", message: "Route not found" },
            },
            shouldTriggerShutdown: false,
          };
        }

        const bearer = this.extractBearerToken(input.headers);
        if (!constantTimeEqualUtf8(bearer, this.shutdownToken)) {
          throw new ServerHttpError(401, {
            error: "unauthorized",
            message: "Invalid shutdown control token",
          });
        }

        if (!deferShutdownCallback) {
          setImmediate(() => {
            this.triggerShutdownOnce();
          });
        }
        return {
          response: { status: 200, body: { ok: true, shuttingDown: true } },
          shouldTriggerShutdown: deferShutdownCallback,
        };
      }

      const routeMatch = /^\/rpc\/mcp\/([^/]+)$/.exec(url.pathname);
      if (method !== "POST" || !routeMatch || !routeMatch[1]) {
        return {
          response: {
            status: 404,
            body: { error: "not_found", message: "Route not found" },
          },
          shouldTriggerShutdown: false,
        };
      }

      let toolSegment: string;
      try {
        toolSegment = decodeURIComponent(routeMatch[1]);
      } catch {
        return {
          response: {
            status: 400,
            body: { error: "invalid_tool", message: "Malformed tool path encoding" },
          },
          shouldTriggerShutdown: false,
        };
      }

      const claims = this.authenticateHeaders(input.headers);

      const parsedTool = McpToolNameSchema.safeParse(toolSegment);
      if (!parsedTool.success) {
        return {
          response: {
            status: 404,
            body: {
              error: "unknown_tool",
              tool: toolSegment,
              message: `Unknown MCP tool "${toolSegment}"`,
            },
          },
          shouldTriggerShutdown: false,
        };
      }
      const tool = parsedTool.data;

      if (!isRoleAllowedForTool(claims.role, tool)) {
        const forbidden = RoleForbiddenErrorSchema.parse({
          code: "role_forbidden",
          role: claims.role,
          tool,
          message: `Role "${claims.role}" is not allowed to invoke "${tool}"`,
        });
        return {
          response: { status: 403, body: forbidden },
          shouldTriggerShutdown: false,
        };
      }

      const rawBody = parseRawJsonBody(input.rawBody, this.maxBodyBytes);
      const result = this.dispatchTool(tool, rawBody, claims);
      return {
        response: { status: 200, body: result },
        shouldTriggerShutdown: false,
      };
    } catch (err) {
      const mapped = mapDomainError(err);
      return {
        response: { status: mapped.statusCode, body: mapped.payload },
        shouldTriggerShutdown: false,
      };
    }
  }

  /**
   * Dispatches an MCP RPC HTTP request directly against `McpRpcServer` auth,
   * 7-tool whitelist, and role allowlist rules (shared by live local IPC and in-process tests).
   */
  async dispatchHttpRequest(input: McpRpcHttpRequest): Promise<McpRpcHttpResponse> {
    return this.dispatchHttpRequestInternal(input, false).response;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const rawBody = await readRawBody(req, this.maxBodyBytes);
      const { response, shouldTriggerShutdown } = this.dispatchHttpRequestInternal(
        {
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: {
            authorization:
              typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          },
          rawBody,
        },
        true,
      );
      sendJson(
        res,
        response.status,
        response.body,
        shouldTriggerShutdown
          ? () => {
              setImmediate(() => {
                this.triggerShutdownOnce();
              });
            }
          : undefined,
      );
    } catch (err) {
      if (res.writableEnded) {
        return;
      }
      const mapped = mapDomainError(err);
      sendJson(res, mapped.statusCode, mapped.payload);
    }
  }

  private dispatchTool(
    tool: McpToolName,
    rawBody: unknown,
    claims: RunTokenClaims,
  ): Record<string, unknown> {
    switch (tool) {
      case "wb_get_context":
        return this.handleGetContext(rawBody, claims);
      case "wb_list_tasks":
        return this.handleListTasks(rawBody);
      case "wb_read_ledger":
        return this.handleReadLedger(rawBody);
      case "wb_plan":
        return this.handlePlan(rawBody, claims);
      case "wb_ask_decision":
        return this.handleAskDecision(rawBody, claims);
      case "wb_submit_receipt":
        return this.handleSubmitReceipt(rawBody, claims);
      case "wb_propose_ledger":
        return this.handleProposeLedger(rawBody, claims);
    }
  }

  private requireCard(taskId: string): TaskCard {
    const safeTaskId = assertSafeSegment(taskId, "taskId");
    const card = readTaskCardOptional(this.store, safeTaskId);
    if (!card) {
      throw new ServerHttpError(404, {
        error: "task_not_found",
        taskId: safeTaskId,
        message: `Task "${safeTaskId}" does not exist`,
      });
    }
    return card;
  }

  private resolveEffectiveRunId(claims: RunTokenClaims): string {
    if (!claims.sessionKey) {
      return claims.runId;
    }
    const lease = this.store.getStageLease(claims.taskId);
    if (!lease || lease.state !== "active" || lease.contract_version !== claims.contractVersion) {
      return claims.runId;
    }
    try {
      const leaseSession = JSON.parse(lease.session_ref) as {
        meta?: Record<string, unknown>;
      } | null;
      if (leaseSession?.meta?.kilnSessionKey !== claims.sessionKey) {
        return claims.runId;
      }
    } catch {
      return claims.runId;
    }
    const activeRun = findRunByRunId(this.store, claims.taskId, lease.run_id);
    if (
      !activeRun ||
      activeRun.runMeta.role !== claims.role ||
      activeRun.runMeta.contract_version !== claims.contractVersion
    ) {
      return claims.runId;
    }
    return lease.run_id;
  }

  private handleGetContext(rawBody: unknown, claims: RunTokenClaims): Record<string, unknown> {
    WbGetContextInputSchema.parse(rawBody);
    const effectiveRunId = this.resolveEffectiveRunId(claims);
    const card = this.requireCard(claims.taskId);
    const brief = readOptionalText(this.store.paths.briefMd(claims.taskId)) ?? "";
    const research = readOptionalText(this.store.paths.researchMd(claims.taskId)) ?? "";
    const plan = readOptionalText(this.store.paths.planMd(claims.taskId)) ?? "";
    const stateEvents = this.store.readStateEvents(claims.taskId);
    const derived = deriveTaskStatus(card, stateEvents);
    const taskIndex = this.store.getTaskIndex(claims.taskId);
    const spaceConfig = this.store.readSpace(card.space);
    const matchedRun = findRunByRunId(this.store, claims.taskId, effectiveRunId);
    const activeLease = this.store.getStageLease(claims.taskId);
    const pendingDecision = this.pendingDecisions.get(claims.taskId);

    return {
      ok: true,
      taskId: claims.taskId,
      runId: effectiveRunId,
      role: claims.role,
      tokenContractVersion: claims.contractVersion,
      contract_version: card.contract_version,
      card,
      brief,
      research,
      plan,
      state: {
        ...derived,
        effectivePriority: taskIndex?.effective_priority ?? derived.priority,
      },
      space: spaceConfig,
      run: matchedRun ? { dirName: matchedRun.runDirName, ...matchedRun.runMeta } : null,
      activeLease,
      pendingDecision,
    };
  }

  private handleListTasks(rawBody: unknown): Record<string, unknown> {
    const input = WbListTasksInputSchema.parse(rawBody);
    if (input.space !== undefined) {
      assertSafeSegment(input.space, "space");
    }

    const tasks = this.store.listTasks({
      ...(input.space !== undefined ? { space: input.space } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    });

    const spaces: Record<string, SpaceConfig> = {};
    for (const cfg of this.store.listSpaces()) {
      spaces[cfg.id] = cfg;
    }

    const spaceIds = new Set<string>(tasks.map((t) => t.space));
    if (input.space !== undefined) {
      spaceIds.add(input.space);
    }

    for (const spaceId of spaceIds) {
      if (!spaces[spaceId]) {
        const cfg = this.store.readSpace(spaceId);
        if (cfg) {
          spaces[spaceId] = cfg;
        }
      }
    }

    const spaceConfig = input.space !== undefined ? (spaces[input.space] ?? null) : null;
    return {
      ok: true,
      tasks,
      spaceConfig,
      spaces,
    };
  }

  private handleReadLedger(rawBody: unknown): Record<string, unknown> {
    const input = WbReadLedgerInputSchema.parse(rawBody);
    assertSafeSegment(input.space, "space");
    const ledger = this.store.readLedger(input.space);
    return {
      ok: true,
      space: input.space,
      exists: ledger !== null,
      ledger: ledger ?? {
        schema_version: 1,
        space: input.space,
        entries: [],
      },
    };
  }

  private handlePlan(rawBody: unknown, claims: RunTokenClaims): Record<string, unknown> {
    if (rawBody !== null && typeof rawBody === "object" && "mode" in rawBody) {
      const rawMode = (rawBody as { mode?: unknown }).mode;
      if (
        (rawMode === "upsert_draft" ||
          rawMode === "commit_card" ||
          rawMode === "commit_split_cards") &&
        claims.role !== "intake"
      ) {
        throw new ServerHttpError(403, {
          error: "role_forbidden",
          code: "role_forbidden",
          role: claims.role,
          tool: "wb_plan",
          mode: rawMode,
          message: `Role "${claims.role}" is not allowed to call wb_plan(${rawMode})`,
        });
      }
    }
    const input = WbPlanInputSchema.parse(rawBody);
    const now = new Date().toISOString();

    switch (input.mode) {
      case "upsert_draft": {
        if (claims.role !== "intake") {
          throw new ServerHttpError(403, {
            error: "role_forbidden",
            code: "role_forbidden",
            role: claims.role,
            tool: "wb_plan",
            mode: input.mode,
            message: `Role "${claims.role}" is not allowed to call wb_plan(${input.mode})`,
          });
        }
        assertSafeSegment(input.draft_id, "draft_id");
        if (input.space !== undefined) {
          assertSafeSegment(input.space, "space");
        }
        const existing = this.store.readDraft(input.draft_id);
        const rosterCfg = this.store.readEffectiveRosterConfig();
        const hostStagedRoleIds = new Set(
          Object.entries(rosterCfg.roster)
            .filter(([, entry]) => entry.perm === "host_staged")
            .map(([id]) => id),
        );
        const mergedContract = {
          ...(existing?.contract ?? {}),
          ...(input.contract ?? {}),
        };
        const aligned = alignDraftWorkspaceAndWorkflow({
          ...(existing?.space !== undefined ? { existingSpace: existing.space } : {}),
          ...(input.space !== undefined ? { inputSpace: input.space } : {}),
          ...(existing?.workspace_mode !== undefined
            ? { existingWorkspaceMode: existing.workspace_mode }
            : {}),
          ...(input.workspace_mode !== undefined
            ? { inputWorkspaceMode: input.workspace_mode }
            : {}),
          ...((input.workflow ?? existing?.workflow) !== undefined
            ? { workflow: input.workflow ?? existing?.workflow }
            : {}),
          hasDeliverCmd: mergedContract.deliver?.mode === "run_cmd",
          hostStagedRoleIds,
        });
        const draft = DraftCardSchema.parse({
          schema_version: 1,
          id: input.draft_id,
          title: input.title ?? existing?.title ?? "",
          space: aligned.space,
          priority: input.priority ?? existing?.priority ?? "P2",
          track: input.track ?? existing?.track ?? "L2",
          workspace_mode: aligned.workspaceMode,
          depends_on: input.depends_on ?? existing?.depends_on ?? [],
          ...((input.open_questions ?? existing?.open_questions) !== undefined
            ? { open_questions: input.open_questions ?? existing?.open_questions }
            : {}),
          ...(aligned.workflow !== undefined ? { workflow: aligned.workflow } : {}),
          // Preserve HTTP-managed draft attachments; ignore unvalidated attachments metadata from agent RPC.
          ...(existing?.attachments !== undefined ? { attachments: existing.attachments } : {}),
          contract: mergedContract,
          session_ref: existing?.session_ref ?? null,
          ...(existing?.intake_open !== undefined ? { intake_open: existing.intake_open } : {}),
          created_at: existing?.created_at ?? now,
          updated_at: now,
        });
        this.store.writeDraft(draft);
        if (input.brief_markdown !== undefined) {
          this.store.writeDraftBrief(input.draft_id, input.brief_markdown);
        }
        const storedBrief = this.store.readDraftBrief(input.draft_id);
        this.sseHub.publish({
          type: "intake.progress",
          draftId: input.draft_id,
          kind: "draft_updated",
          toolName: "wb_plan",
          text:
            input.brief_markdown !== undefined && input.brief_markdown.trim().length > 0
              ? "已同步《产品方案》与立项草稿"
              : "已更新立项草稿字段",
          at: now,
        });
        return {
          ok: true,
          mode: "upsert_draft",
          draft,
          ...(storedBrief !== null ? { brief_markdown: storedBrief } : {}),
        };
      }

      case "commit_card": {
        if (claims.role !== "intake") {
          throw new ServerHttpError(403, {
            error: "role_forbidden",
            code: "role_forbidden",
            role: claims.role,
            tool: "wb_plan",
            mode: input.mode,
            message: `Role "${claims.role}" is not allowed to call wb_plan(${input.mode})`,
          });
        }
        assertSafeSegment(input.space, "space");
        if (input.draft_id !== undefined) {
          assertSafeSegment(input.draft_id, "draft_id");
        }
        validateCommitWorkspace(this.store, input.space, input.workspace_mode);
        const roster = this.store.readEffectiveRosterConfig();
        validateCommitWorkflow(input.workspace_mode, input.workflow, roster);

        validateCommitContract(this.store, input.contract);

        let taskId = `t-${randomUUID().slice(0, 8)}`;
        while (
          this.store.getTaskIndex(taskId) !== null ||
          fs.existsSync(this.store.paths.cardYaml(taskId))
        ) {
          taskId = `t-${randomUUID().slice(0, 8)}`;
        }

        let created;
        try {
          let resolvedAttachments: TaskAttachment[] | undefined = input.attachments;
          if (input.draft_id !== undefined) {
            const copied = copyDraftAttachmentsToTask(
              this.store,
              input.draft_id,
              taskId,
              input.attachments,
            );
            if (copied.length > 0) {
              resolvedAttachments = copied;
            }
          }
          if (resolvedAttachments) {
            validateCommitAttachments(resolvedAttachments, taskId);
          }

          const card = TaskCardSchema.parse({
            schema_version: 1,
            id: taskId,
            title: input.title,
            space: input.space,
            priority: input.priority,
            track: input.track,
            workspace_mode: input.workspace_mode,
            parent: input.parent,
            depends_on: input.depends_on,
            ...(input.workflow !== undefined ? { workflow: input.workflow } : {}),
            ...(resolvedAttachments !== undefined ? { attachments: resolvedAttachments } : {}),
            contract_version: 1,
            contract: input.contract,
            limits: resolveCardLimits(this.store, input.limits),
            created_at: now,
            updated_at: now,
          });
          validateCommitContract(this.store, card.contract);

          const draftResearch =
            input.draft_id !== undefined ? this.store.readDraftResearch(input.draft_id) : null;
          created = this.stateMachine.createTask(card, input.brief_markdown);
          if (draftResearch && draftResearch.trim().length > 0) {
            this.store.writeTaskResearch(created.card.id, draftResearch);
          }
        } catch (err) {
          this.store.deleteTaskOnRollback(taskId);
          throw err;
        }
        if (input.draft_id !== undefined) {
          this.store.deleteDraft(input.draft_id);
        }
        if (created.state.status === "waiting") {
          const dec = this.pendingDecisions.ensureUpstreamCancelledDecision(created.card.id);
          if (dec) {
            this.sseHub.publish({
              type: "decision.requested",
              taskId: created.card.id,
              priority: created.card.priority,
              question: dec.question,
            });
          }
        }
        this.sseHub.publish({
          type: "task.updated",
          taskId: created.card.id,
          patch: {
            status: created.state.status,
            priority: created.card.priority,
            effectivePriority: created.effectivePriority,
            contractVersion: created.card.contract_version,
          },
        });
        if (created.state.status === "queued") {
          this.onTaskQueued?.(created.card.id);
        }

        return {
          ok: true,
          mode: "commit_card",
          card: created.card,
          state: {
            ...created.state,
            effectivePriority: created.effectivePriority,
          },
        };
      }

      case "commit_split_cards": {
        if (claims.role !== "intake") {
          throw new ServerHttpError(403, {
            error: "role_forbidden",
            code: "role_forbidden",
            role: claims.role,
            tool: "wb_plan",
            mode: input.mode,
            message: `Role "${claims.role}" is not allowed to call wb_plan(${input.mode})`,
          });
        }
        return {
          ...commitSplitCards(
            {
              store: this.store,
              stateMachine: this.stateMachine,
              pendingDecisions: this.pendingDecisions,
              sseHub: this.sseHub,
              caffeinate: this.caffeinate,
              ...(this.onTaskQueued !== undefined ? { onTaskQueued: this.onTaskQueued } : {}),
            },
            input,
          ),
        };
      }

      case "update_contract": {
        assertSafeSegment(input.task_id, "task_id");
        if (
          (claims.role === "triage" || claims.role === "resolver") &&
          input.task_id !== claims.taskId
        ) {
          throw new ServerHttpError(403, {
            error: "task_scope_forbidden",
            message: `Role "${claims.role}" bound to task "${claims.taskId}" cannot update contract of "${input.task_id}"`,
          });
        }

        const card = this.requireCard(input.task_id);
        const previousStatus = deriveTaskStatus(
          card,
          this.store.readStateEvents(input.task_id),
        ).status;
        const prevPending =
          previousStatus === "waiting" ? this.pendingDecisions.get(input.task_id) : null;
        if (
          input.contract.accept_cmd !== undefined &&
          input.contract.accept_cmd !== card.contract.accept_cmd &&
          (input.contract.accept_files_hash === undefined ||
            input.contract.accept_files_hash === card.contract.accept_files_hash)
        ) {
          throw new ServerHttpError(400, {
            error: "accept_files_hash_required",
            message: `Updating accept_cmd for task "${input.task_id}" requires a new accept_files_hash`,
          });
        }

        const updated = this.stateMachine.updateContract({
          taskId: input.task_id,
          contractPatch: input.contract,
          affectedStages: input.affected_stages,
          ...(input.contract.accept_files_hash !== undefined
            ? { acceptFilesHash: input.contract.accept_files_hash }
            : {}),
          now,
        });

        let finalState = updated.state;
        let decisionSuperseded = false;
        if (updated.state.status === "waiting") {
          const rebound = this.pendingDecisions.rebindContractVersion(
            input.task_id,
            updated.newVersion,
          );
          const pendingTarget = prevPending ?? rebound;
          const reworkStage = pickSafeReworkStage(input.affected_stages);
          if (
            previousStatus === "waiting" &&
            isApprovalGatePendingDecision(pendingTarget) &&
            reworkStage !== null
          ) {
            const superseded = supersedePendingDecisionForRework(
              {
                store: this.store,
                stateMachine: this.stateMachine,
                pendingDecisions: this.pendingDecisions,
                sseHub: this.sseHub,
                caffeinate: this.caffeinate,
              },
              {
                taskId: input.task_id,
                targetStage: reworkStage,
                rationale: input.rationale,
                now,
              },
            );
            if (superseded.resolved) {
              finalState = superseded.state;
              decisionSuperseded = true;
            }
          } else if (previousStatus !== "waiting" && rebound) {
            this.sseHub.publish({
              type: "decision.requested",
              taskId: input.task_id,
              priority: this.store.getTaskIndex(input.task_id)?.priority ?? updated.state.priority,
              question: rebound.question,
            });
          }
        }

        this.caffeinate.syncRunningCount(countRunningLeafTasks(this.store));
        this.sseHub.publish({
          type: "task.updated",
          taskId: input.task_id,
          patch: {
            status: finalState.status,
            ...(finalState.stage !== null ? { stage: finalState.stage } : {}),
            contractVersion: updated.newVersion,
          },
        });
        if (decisionSuperseded && finalState.status === "queued") {
          this.onTaskQueued?.(input.task_id);
        }
        this.onContractUpdated?.(input.task_id);

        return {
          ok: true,
          mode: "update_contract",
          taskId: input.task_id,
          status: finalState.status,
          stage: finalState.stage,
          contractVersion: updated.newVersion,
          archivedReceipts: updated.archivedReceipts,
          rationale: input.rationale,
          decisionResolved: decisionSuperseded,
        };
      }

      case "update_decision": {
        assertSafeSegment(input.task_id, "task_id");
        if (claims.role !== "resolver" && claims.role !== "triage") {
          throw new ServerHttpError(403, {
            error: "role_forbidden",
            role: claims.role,
            mode: "update_decision",
            message: `Role "${claims.role}" is not allowed to update pending decisions`,
          });
        }
        if (input.task_id !== claims.taskId) {
          throw new ServerHttpError(403, {
            error: "task_scope_forbidden",
            message: `Role "${claims.role}" bound to task "${claims.taskId}" cannot update decision of "${input.task_id}"`,
          });
        }

        const card = this.requireCard(input.task_id);
        const derived = deriveTaskStatus(card, this.store.readStateEvents(input.task_id));
        if (derived.status !== "waiting" || !this.pendingDecisions.get(input.task_id)) {
          throw new ServerHttpError(409, {
            error: "no_pending_decision",
            taskId: input.task_id,
            message: `Task "${input.task_id}" has no active pending decision`,
          });
        }

        const updated = applyPendingDecisionUpdate(
          {
            store: this.store,
            pendingDecisions: this.pendingDecisions,
            sseHub: this.sseHub,
          },
          {
            taskId: input.task_id,
            question: input.question,
            options: input.options,
            ...(input.resolution_summary !== undefined
              ? { resolutionSummary: input.resolution_summary }
              : {}),
            ...(input.max_tokens !== undefined ? { maxTokens: input.max_tokens } : {}),
            now,
          },
        );

        let decisionResolved = false;
        let resolvedState: DerivedTaskState | undefined;
        if (input.auto_resume === true) {
          const chosen =
            updated.decision.options.find((opt) => opt.recommended) ?? updated.decision.options[0];
          if (chosen && chosen.action === "resume" && isSafeReworkStage(chosen.target_stage)) {
            const superseded = supersedePendingDecisionForRework(
              {
                store: this.store,
                stateMachine: this.stateMachine,
                pendingDecisions: this.pendingDecisions,
                sseHub: this.sseHub,
                caffeinate: this.caffeinate,
              },
              {
                taskId: input.task_id,
                targetStage: chosen.target_stage,
                rationale: input.resolution_summary?.trim() || chosen.label,
                now,
              },
            );
            if (superseded.resolved) {
              decisionResolved = true;
              resolvedState = superseded.state;
              if (superseded.state.status === "queued") {
                this.onTaskQueued?.(input.task_id);
              }
            }
          }
        }

        return {
          ok: true,
          mode: "update_decision",
          taskId: input.task_id,
          decisionId: updated.decision.id,
          maxTokensUpdated: updated.maxTokensUpdated,
          maxTokens: updated.card.limits.max_tokens,
          decisionResolved,
          ...(resolvedState ? { status: resolvedState.status, stage: resolvedState.stage } : {}),
        };
      }
    }
  }

  private handleAskDecision(rawBody: unknown, claims: RunTokenClaims): Record<string, unknown> {
    const input = WbAskDecisionInputSchema.parse(rawBody);
    if (input.options.some((opt) => opt.action === "return_external")) {
      throw new ServerHttpError(400, {
        error: "invalid_decision_option",
        message:
          'Agent roles cannot propose "return_external" options; use "resume", "finish", or "cancel"',
      });
    }
    const effectiveRunId = this.resolveEffectiveRunId(claims);
    const card = this.requireCard(claims.taskId);

    if (card.contract_version !== claims.contractVersion) {
      throw new ServerHttpError(409, {
        error: "contract_version_mismatch",
        expectedContractVersion: card.contract_version,
        tokenContractVersion: claims.contractVersion,
        message: `Run token contractVersion (${claims.contractVersion}) does not match current card contract_version (${card.contract_version})`,
      });
    }

    const matchedRun = findRunByRunId(this.store, claims.taskId, effectiveRunId);
    if (!matchedRun) {
      throw new ServerHttpError(409, {
        error: "run_not_dispatched",
        taskId: claims.taskId,
        runId: effectiveRunId,
        message: `Run "${effectiveRunId}" has not been dispatched for task "${claims.taskId}"`,
      });
    }
    if (matchedRun.runMeta.contract_version !== claims.contractVersion) {
      throw new ServerHttpError(409, {
        error: "contract_version_mismatch",
        expectedContractVersion: matchedRun.runMeta.contract_version,
        tokenContractVersion: claims.contractVersion,
        message: `Run "${effectiveRunId}" contract_version (${matchedRun.runMeta.contract_version}) does not match token (${claims.contractVersion})`,
      });
    }
    if (matchedRun.runMeta.role !== claims.role) {
      throw new ServerHttpError(409, {
        error: "role_mismatch",
        expectedRole: matchedRun.runMeta.role,
        tokenRole: claims.role,
        message: `Run "${effectiveRunId}" belongs to role "${matchedRun.runMeta.role}", not "${claims.role}"`,
      });
    }

    const lease = this.store.getStageLease(claims.taskId);
    if (lease === null) {
      throw new ServerHttpError(409, {
        error: "no_active_lease",
        taskId: claims.taskId,
        runId: effectiveRunId,
        message: `Task "${claims.taskId}" has no active stage lease for run "${effectiveRunId}"`,
      });
    }
    if (lease.state !== "active") {
      throw new ServerHttpError(409, {
        error: "lease_not_active",
        leaseState: lease.state,
        activeRunId: lease.run_id,
        message: `Stage lease for task "${claims.taskId}" (run "${lease.run_id}") is in state "${lease.state}", not "active"`,
      });
    }
    if (lease.run_id !== effectiveRunId) {
      throw new ServerHttpError(409, {
        error: "lease_mismatch",
        activeRunId: lease.run_id,
        message: `Active stage lease belongs to run "${lease.run_id}", not "${effectiveRunId}"`,
      });
    }
    if (lease.contract_version !== claims.contractVersion) {
      throw new ServerHttpError(409, {
        error: "contract_version_mismatch",
        expectedContractVersion: lease.contract_version,
        tokenContractVersion: claims.contractVersion,
        message: `Active stage lease contract_version (${lease.contract_version}) mismatches token (${claims.contractVersion})`,
      });
    }

    const derived = deriveTaskStatus(card, this.store.readStateEvents(claims.taskId));
    if (derived.status !== "running" || derived.activeRunId !== effectiveRunId) {
      throw new ServerHttpError(409, {
        error: "task_not_running_for_run",
        status: derived.status,
        activeRunId: derived.activeRunId,
        message: `Task "${claims.taskId}" is in status "${derived.status}" (active run "${derived.activeRunId ?? "none"}"), not running under "${effectiveRunId}"`,
      });
    }

    if (!canTransition(derived.status, "waiting")) {
      throw new InvalidStateTransitionError(derived.status, "waiting");
    }

    if (
      (claims.role === "worker" || claims.role === "reviewer") &&
      isAdvisorEligibleDecisionCategory(input.category) &&
      this.onTechnicalDecisionForAdvisor
    ) {
      const advisorRoute = this.onTechnicalDecisionForAdvisor({
        taskId: claims.taskId,
        runId: effectiveRunId,
        role: claims.role,
        stage: matchedRun.runMeta.stage,
        contractVersion: claims.contractVersion,
        category: input.category,
        reason: input.reason,
        question: input.question,
        options: input.options,
      });
      if (advisorRoute.routedToAdvisor) {
        return {
          ok: true,
          routedToAdvisor: true,
          stage: "advise",
          state: advisorRoute.state,
        };
      }
    }

    const now = new Date().toISOString();
    const decision = PendingDecisionSchema.parse({
      id: `dec-${randomUUID().slice(0, 8)}`,
      task_id: claims.taskId,
      run_id: effectiveRunId,
      contract_version: claims.contractVersion,
      reason: input.reason,
      category: input.category,
      question: input.question,
      options: input.options,
      created_at: now,
    });

    this.pendingDecisions.set(decision);
    let nextState;
    try {
      nextState = this.stateMachine.requestDecision(claims.taskId, decision, now);
    } catch (err) {
      this.pendingDecisions.remove(claims.taskId);
      throw err;
    }

    this.caffeinate.syncRunningCount(countRunningLeafTasks(this.store));
    this.sseHub.publish({
      type: "decision.requested",
      taskId: claims.taskId,
      priority: nextState.priority,
      question: decision.question,
    });
    this.sseHub.publish({
      type: "task.updated",
      taskId: claims.taskId,
      patch: {
        status: nextState.status,
        ...(nextState.stage !== null ? { stage: nextState.stage } : {}),
        contractVersion: nextState.contractVersion,
      },
    });
    this.onDecisionRequested?.(claims.taskId);

    return {
      ok: true,
      decision,
      state: nextState,
    };
  }

  private handleSubmitReceipt(rawBody: unknown, claims: RunTokenClaims): Record<string, unknown> {
    const input = WbSubmitReceiptInputSchema.parse(rawBody);
    const effectiveRunId = this.resolveEffectiveRunId(claims);
    const card = this.requireCard(claims.taskId);

    if (!isReceiptKind(claims.role)) {
      throw new ServerHttpError(400, {
        error: "invalid_receipt",
        role: claims.role,
        errors: [`Role "${claims.role}" is not a valid receipt role`],
        message: `Invalid receipt role "${claims.role}"`,
      });
    }

    // Validate schema, required sections, and token identity BEFORE consuming the active lease
    // so an agent can fix formatting errors and resubmit within the same turn.
    const normalizedMarkdown = normalizeReceiptMarkdown(input.markdown);
    const validation = parseAndValidateReceipt(claims.role, normalizedMarkdown);
    const errors: string[] = validation.ok ? [] : [...validation.errors];
    if (validation.ok) {
      if (validation.frontmatter.run_id !== effectiveRunId) {
        errors.push(
          `frontmatter.run_id "${validation.frontmatter.run_id}" does not match run token runId "${effectiveRunId}"`,
        );
      }
      if (validation.frontmatter.contract_version !== claims.contractVersion) {
        errors.push(
          `frontmatter.contract_version (${validation.frontmatter.contract_version}) does not match run token contractVersion (${claims.contractVersion})`,
        );
      }
    }

    if (errors.length > 0) {
      throw new ServerHttpError(400, {
        error: "invalid_receipt",
        role: claims.role,
        errors,
        message: `Invalid ${claims.role} receipt: ${errors.join("; ")}`,
      });
    }

    if (
      this.onSubmitAuxiliaryReceipt?.({
        claims: { ...claims, runId: effectiveRunId },
        rawMarkdown: normalizedMarkdown,
      })
    ) {
      return {
        ok: true,
        accepted: true,
        auxiliary: true,
        run_id: effectiveRunId,
      };
    }

    const matchedRun = findRunByRunId(this.store, claims.taskId, effectiveRunId);
    if (!matchedRun) {
      throw new ServerHttpError(404, {
        error: "run_not_found",
        taskId: claims.taskId,
        runId: effectiveRunId,
        message: `No RUN.yaml found for task "${claims.taskId}" and run "${effectiveRunId}"`,
      });
    }

    if (
      claims.role === "worker" &&
      matchedRun.runMeta.stage === "implement" &&
      validation.ok &&
      "outcome" in validation.frontmatter &&
      validation.frontmatter.outcome === "completed"
    ) {
      const preCheckErrors: string[] = [];
      if (card.workspace_mode === "git_worktree") {
        try {
          const scopeCheck = checkScope(validation.frontmatter.changed_paths, card.contract.scope);
          if (!scopeCheck.ok) {
            preCheckErrors.push(
              `changed_paths outside contract.scope (${scopeCheck.outOfScopePaths.join(", ")}); revert out-of-scope edits or fix changed_paths before resubmitting`,
            );
          }
        } catch (err) {
          preCheckErrors.push(
            `Invalid changed_paths for git_worktree scope: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (card.workspace_mode === "host_scoped") {
        const stagedFiles = collectRelativeFiles(this.store.paths.stagedDir(claims.taskId));
        if (stagedFiles.length > 0) {
          const { specs, unmappedPaths } = resolveStagedHostMapping(
            stagedFiles,
            validation.frontmatter.changed_paths,
            card.contract.scope,
          );
          if (unmappedPaths.length > 0) {
            preCheckErrors.push(
              `Unmapped staged files cannot resolve host targets: ${unmappedPaths.join(", ")}`,
            );
          }
          for (const spec of specs) {
            try {
              const canonical = resolveCanonicalHostTarget(spec.targetPath);
              if (!isHostTargetWithinScope(canonical, card.contract.scope)) {
                preCheckErrors.push(`Staged host target outside contract.scope: ${canonical}`);
              }
            } catch (err) {
              preCheckErrors.push(
                `Invalid staged host target "${spec.targetPath}": ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      }
      if (preCheckErrors.length > 0) {
        throw new ServerHttpError(400, {
          error: "invalid_receipt",
          role: claims.role,
          errors: preCheckErrors,
          message: `Invalid ${claims.role} receipt: ${preCheckErrors.join("; ")}`,
        });
      }
    }

    const submitResult = this.store.submitReceipt({
      taskId: claims.taskId,
      runId: effectiveRunId,
      contractVersion: claims.contractVersion,
      runDirName: matchedRun.runDirName,
      markdown: normalizedMarkdown,
    });

    if (submitResult.accepted) {
      return {
        ok: true,
        accepted: true,
        runDirName: matchedRun.runDirName,
        receiptPath: submitResult.receiptPath,
      };
    }

    return {
      ok: true,
      accepted: false,
      runDirName: matchedRun.runDirName,
      reason: submitResult.reason,
      archivedPath: submitResult.archivedPath,
    };
  }

  private handleProposeLedger(rawBody: unknown, claims: RunTokenClaims): Record<string, unknown> {
    const input = WbProposeLedgerInputSchema.parse(rawBody);
    assertSafeSegment(input.space, "space");
    this.requireCard(claims.taskId);
    const effectiveRunId = this.resolveEffectiveRunId(claims);

    const proposal = appendLedgerProposal(this.store, {
      schema_version: 1,
      id: `lprop-${randomUUID().slice(0, 8)}`,
      task_id: claims.taskId,
      run_id: effectiveRunId,
      role: claims.role,
      space: input.space,
      rule: input.rule,
      rationale: input.rationale,
      status: "pending_confirmation",
      proposed_at: new Date().toISOString(),
    });

    return {
      ok: true,
      status: "proposed",
      proposalId: proposal.id,
      taskId: claims.taskId,
      space: input.space,
      rule: input.rule,
      rationale: input.rationale,
    };
  }
}

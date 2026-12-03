import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";
import {
  DECISION_ACTIONS,
  MCP_TOOL_NAMES,
  McpToolNameSchema,
  PRIORITIES,
  STAGE_IDS,
  TRACKS,
  WORKFLOW_PRESETS,
  WORKSPACE_MODES,
  WorkflowBlueprintSchema,
  WorkflowPresetSchema,
  type McpToolName,
} from "@kiln/protocol";
import {
  KilnRpcError,
  KilnSocketRpcClient,
  MCP_TOOL_INPUT_SCHEMAS,
  resolveKilnSocketPath,
  type KilnRpcTransport,
} from "./client.js";

export interface KilnMcpToolCaller {
  callTool<T extends McpToolName>(tool: T, input: unknown): Promise<unknown>;
}

export interface CreateKilnMcpServerOptions {
  client: KilnMcpToolCaller;
  name?: string;
  version?: string;
}

export interface RunStdioMcpServerOptions {
  socketPath?: string;
  rpcTransport?: KilnRpcTransport;
  mcpTransport?: Transport;
  name?: string;
  version?: string;
}

export interface RunningMcpServer {
  client: KilnSocketRpcClient;
  server: Server;
  transport: Transport;
  close: () => Promise<void>;
}

const TOOL_DESCRIPTIONS: Record<McpToolName, string> = {
  wb_get_context:
    "Read current task contract, contract_version, brief, derived state, space config, active run/lease, and pending decision.",
  wb_list_tasks:
    "Read-only list of tasks and associated space configurations, optionally filtered by space or status.",
  wb_read_ledger: "Read long-term engineering constraint entries from the space ledger.",
  wb_plan:
    "Create or update a task draft (upsert_draft), commit a formal task card (commit_card), commit split dependent cards (commit_split_cards), bump contract_version with affected stages (update_contract), or update a waiting task's pending decision options/instructions (update_decision).",
  wb_ask_decision:
    "Suspend execution into waiting state and submit a structured pending decision with explicit action options.",
  wb_submit_receipt:
    "Submit stage execution receipt or judgment conclusion markdown; kilnd validates active lease and contract_version atomically.",
  wb_propose_ledger:
    "Propose a long-term engineering constraint rule for a space, pending human confirmation before ledger persistence.",
};

type ToolInputSchema = Tool["inputSchema"];

function stripDollarSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema;
  return rest;
}

/**
 * Builds a compact, flat, `$ref`-free and top-level `anyOf`-free JSON Schema for `wb_plan`
 * so OpenAI/Codex, Gemini, Claude, and ACP tool validators accept registration without
 * choking on 32KB discriminated-union `$ref` graphs. Strict per-mode validation still runs
 * inside `WbPlanInputSchema.parse(...)` on every tool call.
 */
function buildWbPlanFlatInputSchema(): ToolInputSchema {
  const contractObjectSchema = {
    type: "object",
    description: "Task contract fields (partial allowed for upsert_draft and update_contract).",
    properties: {
      goal: { type: "string", description: "Core objective of the task." },
      end: { type: "string", description: "Observable completion deliverable." },
      accept_cmd: { type: "string", description: "Deterministic verification command." },
      accept_files_hash: { type: "string", description: "Frozen test files hash or 'pending'." },
      scope: {
        type: "array",
        items: { type: "string" },
        description: "Allowed file/directory glob patterns.",
      },
      non_goals: {
        type: "array",
        items: { type: "string" },
        description: "Explicit out-of-scope items.",
      },
      deliver: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["merge_main", "merge_parent", "open_pr", "run_cmd", "manual"],
          },
          cmd: { type: "string" },
        },
        required: ["mode"],
      },
      human_accept: { type: "boolean" },
      require_review: { type: "boolean" },
    },
  };

  return {
    type: "object",
    required: ["mode"],
    additionalProperties: false,
    properties: {
      mode: {
        type: "string",
        enum: [
          "upsert_draft",
          "commit_card",
          "update_contract",
          "update_decision",
          "commit_split_cards",
        ],
        description:
          "Operation mode. Use 'upsert_draft' during intake to save draft fields and BRIEF.md.",
      },
      draft_id: {
        type: "string",
        minLength: 1,
        description: "Target draft ID (required for upsert_draft).",
      },
      task_id: {
        type: "string",
        minLength: 1,
        description: "Target task ID (required for update_contract and update_decision).",
      },
      title: { type: "string", description: "Task or draft title." },
      space: { type: "string", minLength: 1, description: "Space ID (project ID or 'local')." },
      priority: { type: "string", enum: [...PRIORITIES] },
      track: { type: "string", enum: [...TRACKS] },
      workspace_mode: { type: "string", enum: [...WORKSPACE_MODES] },
      parent: { type: "string", description: "Optional parent task ID." },
      workflow_preset: {
        type: "string",
        enum: [...WORKFLOW_PRESETS],
        description:
          "Preferred preset for upsert_draft (quick, host_op, standard_dev, full_delivery).",
      },
      pm_rationale: {
        type: "string",
        description: "PM rationale explaining blueprint choice and roster assignments.",
      },
      workflow: {
        type: "object",
        description:
          "Optional full WorkflowBlueprint (prefer workflow_preset + pm_rationale unless customizing steps).",
      },
      attachments: {
        type: "array",
        items: { type: "object" },
      },
      depends_on: {
        type: "array",
        items: { type: "string" },
        description: "Upstream task IDs.",
      },
      open_questions: {
        type: "array",
        items: { type: "string" },
        description: "Unresolved intake questions (pass [] once clarified).",
      },
      contract: contractObjectSchema,
      limits: { type: "object" },
      brief_markdown: {
        type: "string",
        description: "Full structured Markdown content for BRIEF.md (《产品方案》).",
      },
      affected_stages: {
        type: "array",
        items: { type: "string", enum: [...STAGE_IDS] },
        description: "Affected stages for update_contract.",
      },
      rationale: {
        type: "string",
        description: "Reason for contract revision in update_contract.",
      },
      question: {
        type: "string",
        description: "Pending decision question for update_decision.",
      },
      options: {
        type: "array",
        description: "Decision options for update_decision.",
        items: {
          type: "object",
          required: ["id", "label", "action"],
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            action: { type: "string", enum: [...DECISION_ACTIONS] },
            target_stage: { type: "string", enum: [...STAGE_IDS] },
            recommended: { type: "boolean" },
            note: { type: "string" },
          },
        },
      },
      resolution_summary: {
        type: "string",
        description: "Concrete execution summary for update_decision.",
      },
      max_tokens: { type: "integer", minimum: 50_000, maximum: 50_000_000 },
      auto_resume: { type: "boolean" },
      cards: {
        type: "array",
        description: "2-12 split cards for commit_split_cards.",
        items: {
          type: "object",
          required: ["temp_id", "title", "space", "workspace_mode", "contract", "brief_markdown"],
          properties: {
            temp_id: { type: "string" },
            title: { type: "string" },
            space: { type: "string" },
            priority: { type: "string", enum: [...PRIORITIES] },
            track: { type: "string", enum: [...TRACKS] },
            workspace_mode: { type: "string", enum: [...WORKSPACE_MODES] },
            depends_on_temp_ids: { type: "array", items: { type: "string" } },
            depends_on: { type: "array", items: { type: "string" } },
            workflow: { type: "object" },
            contract: contractObjectSchema,
            brief_markdown: { type: "string" },
          },
        },
      },
    },
  };
}

function normalizeWbPlanRawArgs(rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return rawArgs;
  }
  const obj = rawArgs as Record<string, unknown>;
  if (obj.mode !== "upsert_draft" || obj.workflow === undefined) {
    return rawArgs;
  }
  if (WorkflowBlueprintSchema.safeParse(obj.workflow).success) {
    return rawArgs;
  }
  // Salvage shorthand workflow `{ preset, pm_rationale }` in upsert_draft so BRIEF.md/contract never drop
  if (obj.workflow && typeof obj.workflow === "object" && !Array.isArray(obj.workflow)) {
    const wfObj = obj.workflow as Record<string, unknown>;
    const parsedPreset = WorkflowPresetSchema.safeParse(wfObj.preset);
    const wfRationale =
      typeof wfObj.pm_rationale === "string" && wfObj.pm_rationale.trim().length > 0
        ? wfObj.pm_rationale.trim()
        : undefined;
    const { workflow: _droppedWf, ...rest } = obj;
    return {
      ...rest,
      ...(rest.workflow_preset === undefined && parsedPreset.success
        ? { workflow_preset: parsedPreset.data }
        : {}),
      ...(rest.pm_rationale === undefined && wfRationale !== undefined
        ? { pm_rationale: wfRationale }
        : {}),
    };
  }
  return rawArgs;
}

function buildToolInputSchema(tool: McpToolName): ToolInputSchema {
  if (tool === "wb_plan") {
    return buildWbPlanFlatInputSchema();
  }

  const converted = stripDollarSchema(
    toJsonSchemaCompat(MCP_TOOL_INPUT_SCHEMAS[tool], {
      strictUnions: true,
      pipeStrategy: "input",
    }),
  );
  return converted as ToolInputSchema;
}

export const KILN_MCP_TOOLS: readonly Tool[] = MCP_TOOL_NAMES.map((name) => ({
  name,
  description: TOOL_DESCRIPTIONS[name],
  inputSchema: buildToolInputSchema(name),
}));

function buildErrorResult(payload: Record<string, unknown>): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function formatToolError(tool: McpToolName, err: unknown): CallToolResult {
  if (err instanceof ZodError) {
    return buildErrorResult({
      error: "validation_error",
      tool,
      message: err.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; "),
      issues: err.issues,
    });
  }

  if (err instanceof KilnRpcError) {
    const basePayload =
      err.payload && typeof err.payload === "object" && !Array.isArray(err.payload)
        ? (err.payload as Record<string, unknown>)
        : { payload: err.payload };
    return buildErrorResult({
      ...basePayload,
      status: err.status,
      code: err.code,
      message: err.message,
    });
  }

  return buildErrorResult({
    error: "rpc_transport_error",
    tool,
    message: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Creates an MCP `Server` exposing strictly the 7 whitelisted `MCP_TOOL_NAMES` tools
 * and delegating execution to `KilnSocketRpcClient`.
 */
export function createKilnMcpServer(options: CreateKilnMcpServerOptions): Server {
  const server = new Server(
    {
      name: options.name ?? "kiln-mcp",
      version: options.version ?? "0.0.10",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...KILN_MCP_TOOLS],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const rawName = request.params.name;
    const parsedTool = McpToolNameSchema.safeParse(rawName);
    if (!parsedTool.success) {
      return buildErrorResult({
        error: "unknown_tool",
        tool: rawName,
        message: `Unknown MCP tool "${rawName}"`,
      });
    }

    const tool = parsedTool.data;
    const rawArgs = request.params.arguments ?? {};
    const sanitizedArgs =
      typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
        ? (({ toolSummary: _toolSummary, ...rest }) => rest)(rawArgs as Record<string, unknown>)
        : rawArgs;

    try {
      const normalizedArgs =
        tool === "wb_plan" ? normalizeWbPlanRawArgs(sanitizedArgs) : sanitizedArgs;
      const validatedArgs = MCP_TOOL_INPUT_SCHEMAS[tool].parse(normalizedArgs);
      const result = await options.client.callTool(tool, validatedArgs);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err) {
      return formatToolError(tool, err);
    }
  });

  return server;
}

/**
 * Validates `KILN_RUN_TOKEN`, creates a `KilnSocketRpcClient`, and attaches the 7-tool
 * MCP server to `StdioServerTransport` (or an injected transport for tests).
 */
export async function runStdioMcpServer(
  env: NodeJS.ProcessEnv = process.env,
  options: RunStdioMcpServerOptions = {},
): Promise<RunningMcpServer> {
  const rawToken = env.KILN_RUN_TOKEN;
  if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
    throw new Error("KILN_RUN_TOKEN environment variable is required and must be non-empty");
  }

  const socketPath = resolveKilnSocketPath(options.socketPath, env);
  const client = new KilnSocketRpcClient({
    token: rawToken,
    socketPath,
    transport: options.rpcTransport,
  });
  const server = createKilnMcpServer({
    client,
    name: options.name,
    version: options.version,
  });
  const transport = options.mcpTransport ?? new StdioServerTransport();
  await server.connect(transport);

  let closed = false;
  return {
    client,
    server,
    transport,
    close: async () => {
      if (closed) return;
      closed = true;
      await server.close();
    },
  };
}

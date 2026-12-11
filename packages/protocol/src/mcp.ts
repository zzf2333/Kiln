import { z } from "zod";
import {
  CardContractSchema,
  DecisionOptionSchema,
  PrioritySchema,
  StageIdSchema,
  TaskAttachmentSchema,
  TaskStatusSchema,
  TrackSchema,
  WorkspaceModeSchema,
} from "./card.js";
import { RoleIdSchema } from "./config.js";
import { WorkflowBlueprintSchema, WorkflowPresetSchema } from "./workflow.js";
import {
  MCP_ROLE_ALLOWLIST,
  MCP_TOOL_NAMES,
  isRoleAllowedForTool,
  type McpToolName,
} from "./constants.js";

export { MCP_ROLE_ALLOWLIST, MCP_TOOL_NAMES, isRoleAllowedForTool, type McpToolName };

export const McpToolNameSchema = z.enum(MCP_TOOL_NAMES);

export const RunTokenClaimsSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  role: RoleIdSchema,
  contractVersion: z.number().int().positive(),
  sessionKey: z.string().min(1).optional(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
});
export type RunTokenClaims = z.infer<typeof RunTokenClaimsSchema>;

export const WbGetContextInputSchema = z.object({});

export const WbListTasksInputSchema = z.object({
  space: z.string().min(1).optional(),
  status: TaskStatusSchema.optional(),
});

export const WbReadLedgerInputSchema = z.object({
  space: z.string().min(1),
});

export const flexibleDraftStringListSchema = z.preprocess(
  (val) => {
    if (val === undefined || val === null) return undefined;
    if (typeof val === "string") {
      return val
        .split(/\r?\n/)
        .map((line) =>
          line
            .trim()
            .replace(/^[-*•]\s+/, "")
            .trim(),
        )
        .filter((line) => line.length > 0);
    }
    if (Array.isArray(val)) {
      return val
        .map((item) => (typeof item === "string" ? item.trim() : item))
        .filter((item) => typeof item !== "string" || item.length > 0);
    }
    return val;
  },
  z.array(z.string().min(1)).optional(),
);

const optionalDraftTrimmedStringSchema = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return val;
}, z.string().min(1).optional());

export const UpsertDraftContractPatchSchema = CardContractSchema.partial().extend({
  goal: optionalDraftTrimmedStringSchema,
  end: optionalDraftTrimmedStringSchema,
  accept_cmd: optionalDraftTrimmedStringSchema,
  accept_files_hash: optionalDraftTrimmedStringSchema,
  scope: flexibleDraftStringListSchema,
  non_goals: flexibleDraftStringListSchema,
});

export const DecisionOptionWithNoteSchema = DecisionOptionSchema.extend({
  note: z.string().optional(),
}).transform(({ note, ...rest }) => {
  const hasCostNote = typeof rest.cost_note === "string" && rest.cost_note.trim().length > 0;
  if (!hasCostNote && typeof note === "string" && note.trim().length > 0) {
    return { ...rest, cost_note: note.trim() };
  }
  return rest;
});

export const WbPlanInputSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("upsert_draft"),
    draft_id: z.string().min(1),
    title: z.string().optional(),
    space: z.string().min(1).optional(),
    priority: PrioritySchema.optional(),
    track: TrackSchema.optional(),
    workspace_mode: WorkspaceModeSchema.optional(),
    workflow_preset: WorkflowPresetSchema.optional(),
    pm_rationale: z.string().trim().min(1).optional(),
    depends_on: flexibleDraftStringListSchema,
    open_questions: flexibleDraftStringListSchema,
    workflow: WorkflowBlueprintSchema.optional(),
    attachments: z.array(TaskAttachmentSchema).optional(),
    contract: UpsertDraftContractPatchSchema.optional(),
    brief_markdown: z.string().optional(),
  }),
  z.object({
    mode: z.literal("update_contract"),
    task_id: z.string().min(1),
    contract: CardContractSchema.partial(),
    affected_stages: z.array(StageIdSchema).min(1),
    rationale: z.string().min(1),
  }),
  z.object({
    mode: z.literal("update_decision"),
    task_id: z.string().min(1),
    question: z
      .string()
      .min(1)
      .describe(
        "Plain-language Markdown summary for the human operator explaining what happened (cause), why it is blocked, consequences, and what exact action/command to run.",
      ),
    options: z
      .array(DecisionOptionWithNoteSchema)
      .min(1)
      .describe(
        "Actionable options with clear Chinese labels and detailed cost_note (or note alias) explaining what happens and any side effects when chosen.",
      ),
    resolution_summary: z
      .string()
      .min(1)
      .optional()
      .describe("Concrete execution summary passed forward once the human confirms."),
    max_tokens: z.number().int().min(50_000).max(50_000_000).optional(),
  }),
]);

export const WbAskDecisionInputSchema = z.object({
  category: z
    .string()
    .min(1)
    .describe("Short classification tag (e.g. scope_clarification, external_action)."),
  reason: z
    .string()
    .min(1)
    .describe("Short <=24-char Chinese reason label (do NOT put long analysis or raw logs here)."),
  question: z
    .string()
    .min(1)
    .describe(
      "Plain-language, detailed Markdown explanation for a human: (1) what happened (cause), (2) why it is blocked, (3) consequences of ignoring/wrong choice, (4) exact next step or terminal command with expected success output.",
    ),
  options: z
    .array(DecisionOptionSchema)
    .min(1)
    .describe(
      "Clear Chinese action options; each option should include cost_note explaining exact execution steps, affected files, and expected outcome.",
    ),
});

export const WbSubmitReceiptInputSchema = z.object({
  markdown: z.string().min(1),
});

export const WbProposeLedgerInputSchema = z.object({
  space: z.string().min(1),
  rule: z.string().min(1),
  rationale: z.string().min(1),
});

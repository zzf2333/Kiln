import { z } from "zod";
import {
  CardContractSchema,
  CardLimitsSchema,
  DecisionOptionSchema,
  PrioritySchema,
  StageIdSchema,
  TaskAttachmentSchema,
  TaskStatusSchema,
  TrackSchema,
  WorkspaceModeSchema,
} from "./card.js";
import { RoleIdSchema } from "./config.js";
import {
  WorkflowBlueprintSchema,
  WorkflowPresetSchema,
  validateSplitCardsDag,
} from "./workflow.js";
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

export const SplitCardPlanItemSchema = z.object({
  temp_id: z.string().min(1),
  title: z.string().min(1),
  space: z.string().min(1),
  priority: PrioritySchema.default("P2"),
  track: TrackSchema.default("L2"),
  workspace_mode: WorkspaceModeSchema,
  depends_on_temp_ids: z.array(z.string().min(1)).default([]),
  depends_on: z.array(z.string().min(1)).default([]),
  workflow: WorkflowBlueprintSchema.optional(),
  attachments: z.array(TaskAttachmentSchema).optional(),
  contract: CardContractSchema,
  limits: CardLimitsSchema.optional(),
  brief_markdown: z.string().min(1),
});
export type SplitCardPlanItem = z.infer<typeof SplitCardPlanItemSchema>;

export const WbSplitCardsPlanInputSchema = z.object({
  mode: z.literal("commit_split_cards"),
  draft_id: z.string().min(1).optional(),
  cards: z
    .array(SplitCardPlanItemSchema)
    .min(2)
    .max(12)
    .superRefine((cards, ctx) => {
      const dag = validateSplitCardsDag(cards);
      if (!dag.ok) {
        for (const err of dag.errors) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err,
          });
        }
      }
    }),
});
export type WbSplitCardsPlanInput = z.infer<typeof WbSplitCardsPlanInputSchema>;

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

const WbPlanBaseUnionSchema = z.discriminatedUnion("mode", [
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
    mode: z.literal("commit_card"),
    draft_id: z.string().min(1).optional(),
    title: z.string().min(1),
    space: z.string().min(1),
    priority: PrioritySchema.default("P2"),
    track: TrackSchema.default("L2"),
    workspace_mode: WorkspaceModeSchema,
    parent: z.string().min(1).nullable().default(null),
    depends_on: z.array(z.string().min(1)).default([]),
    workflow: WorkflowBlueprintSchema.optional(),
    attachments: z.array(TaskAttachmentSchema).optional(),
    contract: CardContractSchema,
    limits: CardLimitsSchema.optional(),
    brief_markdown: z.string().min(1),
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
    question: z.string().min(1),
    options: z.array(DecisionOptionSchema).min(1),
    resolution_summary: z.string().min(1).optional(),
    max_tokens: z.number().int().min(50_000).max(50_000_000).optional(),
    auto_resume: z
      .boolean()
      .optional()
      .describe(
        "仅当用户在讨论中已明确拍板退回 implement | plan | research 重做时设为 true；对 deliver / finish / cancel 无效。",
      ),
  }),
  z.object({
    mode: z.literal("commit_split_cards"),
    draft_id: z.string().min(1).optional(),
    cards: z.array(SplitCardPlanItemSchema).min(2).max(12),
  }),
]);

export const WbPlanInputSchema = WbPlanBaseUnionSchema.superRefine((val, ctx) => {
  if (val.mode === "commit_split_cards") {
    const dag = validateSplitCardsDag(val.cards);
    if (!dag.ok) {
      for (const err of dag.errors) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err,
        });
      }
    }
  }
});

export const WbAskDecisionInputSchema = z.object({
  category: z.string().min(1),
  reason: z.string().min(1),
  question: z.string().min(1),
  options: z.array(DecisionOptionSchema).min(1),
});

export const WbSubmitReceiptInputSchema = z.object({
  markdown: z.string().min(1),
});

export const WbProposeLedgerInputSchema = z.object({
  space: z.string().min(1),
  rule: z.string().min(1),
  rationale: z.string().min(1),
});

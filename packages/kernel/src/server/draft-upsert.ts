import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DraftCardSchema,
  PrioritySchema,
  UpsertDraftContractPatchSchema,
  WorkflowBlueprintSchema,
  WorkflowPresetSchema,
  WorkspaceModeSchema,
  buildWorkflowPreset,
  extractWorkflowToggles,
  flexibleDraftStringListSchema,
  validateBlueprintAgainstRoster,
  type DraftCard,
  type WorkflowBlueprint,
} from "@kiln/protocol";
import { assertSafeSegment, type KilnStore } from "../store/index.js";
import {
  extractFallbackBriefFromIntakeReply,
  extractFallbackDraftPatchFromProse,
} from "./brief-fallback.js";
import { alignDraftWorkspaceAndWorkflow } from "./space-inspect.js";
import type { SseHub } from "./sse.js";

export { extractFallbackBriefFromIntakeReply } from "./brief-fallback.js";

const optionalTrimmedString = z.preprocess((val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return val;
}, z.string().min(1).optional());

const lenientWorkflowInputSchema = z.preprocess((val) => {
  if (!val || typeof val !== "object" || Array.isArray(val)) return val;
  if (WorkflowBlueprintSchema.safeParse(val).success) return val;
  return undefined;
}, WorkflowBlueprintSchema.optional());

export const AgentDraftPatchSchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const obj = { ...(raw as Record<string, unknown>) };
    if (
      obj.workflow &&
      typeof obj.workflow === "object" &&
      !Array.isArray(obj.workflow) &&
      !WorkflowBlueprintSchema.safeParse(obj.workflow).success
    ) {
      const wfObj = obj.workflow as Record<string, unknown>;
      const parsedPreset = WorkflowPresetSchema.safeParse(wfObj.preset);
      if (obj.workflow_preset === undefined && parsedPreset.success) {
        obj.workflow_preset = parsedPreset.data;
      }
      if (
        obj.pm_rationale === undefined &&
        typeof wfObj.pm_rationale === "string" &&
        wfObj.pm_rationale.trim().length > 0
      ) {
        obj.pm_rationale = wfObj.pm_rationale.trim();
      }
      delete obj.workflow;
    }
    return obj;
  },
  z.object({
    title: optionalTrimmedString,
    space: optionalTrimmedString,
    priority: PrioritySchema.optional(),
    track: z.enum(["L1", "L2", "L3"]).optional(),
    workspace_mode: WorkspaceModeSchema.optional(),
    workflow_preset: WorkflowPresetSchema.optional(),
    workflow: lenientWorkflowInputSchema,
    pm_rationale: optionalTrimmedString,
    depends_on: flexibleDraftStringListSchema,
    open_questions: flexibleDraftStringListSchema,
    brief_markdown: z.string().optional(),
    contract: UpsertDraftContractPatchSchema.optional(),
  }),
);

export type AgentDraftPatchInput = z.infer<typeof AgentDraftPatchSchema>;

export interface UpsertDraftFromAgentParams {
  store: KilnStore;
  sseHub?: SseHub;
  draftId: string;
  fallbackDraft?: DraftCard;
  patch: AgentDraftPatchInput;
  allowSpaceInput?: boolean;
  toolName: "wb_plan" | "draft_patch" | "brief_auto_sync";
  now?: string;
}

export interface UpsertDraftFromAgentResult {
  draft: DraftCard;
  storedBrief: string | null;
  updatedFields: string[];
  workflowValidation?: {
    ok: false;
    errors: string[];
    hint: string;
  };
}

/**
 * Single source of truth for merging agent-emitted draft updates (from `wb_plan(upsert_draft)`,
 * `kiln-draft-patch`, or deterministic `BRIEF.md` fallback extraction) into disk & SSE.
 */
export function upsertDraftFromAgentPatch(
  params: UpsertDraftFromAgentParams,
): UpsertDraftFromAgentResult {
  const { store, sseHub, draftId, fallbackDraft, patch, toolName } = params;
  const now = params.now ?? new Date().toISOString();
  assertSafeSegment(draftId, "draft_id");
  if (params.allowSpaceInput && patch.space !== undefined) {
    assertSafeSegment(patch.space, "space");
  }

  const existing = store.readDraft(draftId) ?? fallbackDraft;
  const updatedFields: string[] = [];

  const mergedContract: Record<string, unknown> = { ...(existing?.contract ?? {}) };
  if (patch.contract) {
    for (const [k, v] of Object.entries(patch.contract)) {
      if (v !== undefined) {
        mergedContract[k] = v;
        updatedFields.push(`contract.${k}`);
      }
    }
  }

  const hasDeliverCmd =
    Boolean(mergedContract.deliver) &&
    typeof mergedContract.deliver === "object" &&
    (mergedContract.deliver as { mode?: unknown }).mode === "run_cmd";

  let candidateWorkflow: WorkflowBlueprint | undefined = existing?.workflow;
  if (patch.workflow !== undefined) {
    candidateWorkflow = patch.workflow;
    updatedFields.push("workflow");
  } else if (patch.workflow_preset !== undefined && patch.workflow_preset !== "custom") {
    candidateWorkflow = buildWorkflowPreset(patch.workflow_preset, { hasDeliverCmd });
    updatedFields.push("workflow");
  }

  const rosterCfg = store.readEffectiveRosterConfig();
  const hostStagedRoleIds = new Set(
    Object.entries(rosterCfg.roster)
      .filter(([, entry]) => entry.perm === "host_staged")
      .map(([id]) => id),
  );

  const effectiveInputSpace = params.allowSpaceInput ? patch.space : undefined;
  const requestedWorkspaceMode =
    patch.workspace_mode !== undefined
      ? patch.workspace_mode
      : existing?.space === "local" && patch.workflow_preset === "host_op"
        ? "host_scoped"
        : undefined;

  const aligned = alignDraftWorkspaceAndWorkflow({
    ...(existing?.space !== undefined ? { existingSpace: existing.space } : {}),
    ...(effectiveInputSpace !== undefined ? { inputSpace: effectiveInputSpace } : {}),
    ...(existing?.workspace_mode !== undefined
      ? { existingWorkspaceMode: existing.workspace_mode }
      : {}),
    ...(requestedWorkspaceMode !== undefined ? { inputWorkspaceMode: requestedWorkspaceMode } : {}),
    ...(candidateWorkflow !== undefined ? { workflow: candidateWorkflow } : {}),
    hasDeliverCmd,
    hostStagedRoleIds,
  });

  if (existing && aligned.workspaceMode !== existing.workspace_mode) {
    updatedFields.push("workspace_mode");
  }
  let nextWorkflow = aligned.workflow;
  if (nextWorkflow !== candidateWorkflow && !updatedFields.includes("workflow")) {
    updatedFields.push("workflow");
  }
  if (patch.pm_rationale !== undefined) {
    const baseWf =
      nextWorkflow ??
      buildWorkflowPreset(
        aligned.space === "local" && aligned.workspaceMode === "host_scoped"
          ? "host_op"
          : aligned.space === "local"
            ? "quick"
            : "standard_dev",
        { hasDeliverCmd },
      );
    nextWorkflow = {
      ...baseWf,
      pm_rationale: patch.pm_rationale,
    };
    if (!updatedFields.includes("workflow")) updatedFields.push("workflow");
  }

  let nextTrack = patch.track ?? existing?.track ?? "L2";
  if (
    patch.track === undefined &&
    (patch.workflow_preset !== undefined || patch.workflow !== undefined)
  ) {
    const effectivePreset = nextWorkflow?.preset ?? patch.workflow_preset;
    if (effectivePreset === "quick" || effectivePreset === "host_op") {
      nextTrack = "L1";
    } else if (nextWorkflow) {
      nextTrack = extractWorkflowToggles(nextWorkflow).includeReview ? "L2" : "L1";
    }
  }

  if (patch.title !== undefined) updatedFields.push("title");
  if (patch.priority !== undefined) updatedFields.push("priority");
  if (patch.track !== undefined || (existing && nextTrack !== existing.track)) {
    updatedFields.push("track");
  }
  if (patch.depends_on !== undefined) updatedFields.push("depends_on");
  if (patch.open_questions !== undefined) updatedFields.push("open_questions");

  const draft = DraftCardSchema.parse({
    schema_version: 1,
    id: draftId,
    title: patch.title ?? existing?.title ?? "",
    space: aligned.space,
    priority: patch.priority ?? existing?.priority ?? "P2",
    track: nextTrack,
    workspace_mode: aligned.workspaceMode,
    depends_on: patch.depends_on ?? existing?.depends_on ?? [],
    ...((patch.open_questions ?? existing?.open_questions) !== undefined
      ? { open_questions: patch.open_questions ?? existing?.open_questions }
      : {}),
    ...(nextWorkflow !== undefined ? { workflow: nextWorkflow } : {}),
    ...(existing?.attachments !== undefined ? { attachments: existing.attachments } : {}),
    contract: mergedContract,
    session_ref: existing?.session_ref ?? null,
    ...(existing?.intake_open !== undefined ? { intake_open: existing.intake_open } : {}),
    created_at: existing?.created_at ?? now,
    updated_at: now,
  });
  store.writeDraft(draft);

  if (patch.brief_markdown !== undefined) {
    store.writeDraftBrief(draftId, patch.brief_markdown);
    updatedFields.push("brief_markdown");
  }
  const storedBrief = store.readDraftBrief(draftId);

  sseHub?.publish({
    type: "intake.progress",
    draftId,
    kind: "draft_updated",
    toolName,
    text:
      patch.brief_markdown !== undefined && patch.brief_markdown.trim().length > 0
        ? "已同步《产品方案》与立项草稿"
        : "已更新立项草稿字段",
    draft,
    ...(storedBrief !== null && storedBrief.trim().length > 0
      ? { brief_markdown: storedBrief }
      : {}),
    at: now,
  });

  const workflowCheck = draft.workflow
    ? validateBlueprintAgainstRoster(draft.workflow, rosterCfg.roster, {
        workspaceMode: draft.workspace_mode,
      })
    : { ok: true as const };
  const workflowValidation = workflowCheck.ok
    ? undefined
    : {
        ok: false as const,
        errors: workflowCheck.errors,
        hint: "Human create button will stay disabled until workflow/roster errors are fixed. Fix or omit roster_role and call wb_plan(upsert_draft) again.",
      };

  return {
    draft,
    storedBrief,
    updatedFields,
    ...(workflowValidation ? { workflowValidation } : {}),
  };
}

export function normalizeResearchMarkdown(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let inFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      out.push(rawLine);
      continue;
    }
    if (inFence) {
      out.push(rawLine);
      continue;
    }
    const expanded = rawLine.replace(/([。！？.!?:：；;）)])[ \t]*(#{1,6}\s+)/g, "$1\n\n$2");
    for (const part of expanded.split("\n")) {
      if (
        /^\s{0,3}#{1,6}\s+\S/.test(part) &&
        out.length > 0 &&
        out[out.length - 1]!.trim().length > 0 &&
        !/^\s{0,3}#{1,6}\s+/.test(out[out.length - 1]!)
      ) {
        out.push("");
      }
      out.push(part);
    }
  }

  return out.join("\n").trim();
}

export function extractLabeledJsonPatchBlock(
  rawText: string,
  label: string,
): { displayText: string; rawJson: string | null } {
  const anchoredPattern = new RegExp(
    "(^|\\r?\\n)[ \\t]*```" +
      label +
      "[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n[ \\t]*```[ \\t]*(?=\\r?\\n|$)",
    "gi",
  );
  const anchoredMatches = Array.from(rawText.matchAll(anchoredPattern));
  if (anchoredMatches.length > 0) {
    const rawJson = (anchoredMatches[anchoredMatches.length - 1]?.[2] ?? "").trim();
    const displayText = rawText
      .replace(anchoredPattern, "$1")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { displayText, rawJson };
  }

  const fallbackPattern = new RegExp("```" + label + "[ \\t]*\\r?\\n?([\\s\\S]*?)```", "gi");
  const fallbackMatches = Array.from(rawText.matchAll(fallbackPattern));
  if (fallbackMatches.length === 0) {
    return { displayText: rawText, rawJson: null };
  }
  const rawJson = (fallbackMatches[fallbackMatches.length - 1]?.[1] ?? "").trim();
  const displayText = rawText
    .replace(fallbackPattern, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { displayText, rawJson };
}

export interface IntakeToolTraceItem {
  id: string;
  role: "tool";
  who: "tool";
  name: "intake";
  toolName: string;
  text: string;
  at: string;
}

export function finalizeIntakeTurnReply(params: {
  store: KilnStore;
  sseHub?: SseHub;
  safeDraftId: string;
  fallbackDraft: DraftCard;
  briefBefore: string | null;
  rawReplyText: string;
}): { replyText: string; extraToolMessages: IntakeToolTraceItem[] } {
  const { store, sseHub, safeDraftId, fallbackDraft, briefBefore } = params;
  const extraToolMessages: IntakeToolTraceItem[] = [];

  const extracted = extractLabeledJsonPatchBlock(params.rawReplyText, "kiln-draft-patch");
  let replyText = extracted.displayText;

  if (extracted.rawJson !== null) {
    try {
      const parsedJson = JSON.parse(extracted.rawJson) as unknown;
      const patch = AgentDraftPatchSchema.parse(parsedJson);
      const { updatedFields } = upsertDraftFromAgentPatch({
        store,
        ...(sseHub ? { sseHub } : {}),
        draftId: safeDraftId,
        fallbackDraft: store.readDraft(safeDraftId) ?? fallbackDraft,
        patch,
        toolName: "draft_patch",
      });
      extraToolMessages.push({
        id: `msg-${randomUUID().slice(0, 8)}`,
        role: "tool",
        who: "tool",
        name: "intake",
        toolName: "draft_patch",
        text:
          updatedFields.length > 0
            ? `draft_patch · 已更新草稿字段：${updatedFields.join(", ")}`
            : "draft_patch · 已同步立项单草稿",
        at: new Date().toISOString(),
      });
      if (!replyText) {
        replyText = "已更新右侧立项单草稿。";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const detailSuffix = msg ? `（${msg.replace(/\s+/g, " ").trim().slice(0, 160)}）` : "";
      extraToolMessages.push({
        id: `msg-${randomUUID().slice(0, 8)}`,
        role: "tool",
        who: "tool",
        name: "intake",
        toolName: "draft_patch",
        text: `draft_patch · 自动回填格式校验失败${detailSuffix}，请直接在右侧核对填写`,
        at: new Date().toISOString(),
      });
      if (!replyText) {
        replyText = "已回复（自动回填格式未识别，请直接在右侧核对立项字段）。";
      }
    }
  }

  const fallbackBrief = extractFallbackBriefFromIntakeReply(replyText);
  replyText =
    fallbackBrief.cleanedReplyText ||
    (fallbackBrief.briefMarkdown !== null
      ? "已生成并同步《产品方案 (BRIEF.md)》，请在右侧面板核对确认。"
      : replyText);
  const briefAfterPatch = store.readDraftBrief(safeDraftId);
  if (
    briefAfterPatch === briefBefore &&
    fallbackBrief.briefMarkdown !== null &&
    fallbackBrief.briefMarkdown.trim() !== (briefBefore ?? "").trim()
  ) {
    const curDraft = store.readDraft(safeDraftId) ?? fallbackDraft;
    const spaceCfg = store.readSpace(curDraft.space);
    const prosePatch = extractFallbackDraftPatchFromProse({
      rawText: params.rawReplyText,
      briefMarkdown: fallbackBrief.briefMarkdown,
      existingDraft: curDraft,
      ...(spaceCfg?.default_accept_cmd !== undefined
        ? { defaultAcceptCmd: spaceCfg.default_accept_cmd }
        : {}),
    });
    upsertDraftFromAgentPatch({
      store,
      ...(sseHub ? { sseHub } : {}),
      draftId: safeDraftId,
      fallbackDraft: curDraft,
      patch: {
        ...prosePatch,
        brief_markdown: fallbackBrief.briefMarkdown,
      },
      toolName: "brief_auto_sync",
    });
    extraToolMessages.push({
      id: `msg-${randomUUID().slice(0, 8)}`,
      role: "tool",
      who: "tool",
      name: "intake",
      toolName: "brief_auto_sync",
      text: "brief_auto_sync · 已自动提取并同步《产品方案 (BRIEF.md)》至右侧确认面板",
      at: new Date().toISOString(),
    });
  }

  return { replyText, extraToolMessages };
}

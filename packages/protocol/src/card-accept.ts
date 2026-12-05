import { z } from "zod";
import { ACCEPT_ENTRY_KINDS, STAGE_IDS, VERIFIER_ENTRY_MODES } from "./constants.js";

export const ACCEPT_VISUAL_SOURCES = ["browser", "desktop", "tui_or_render"] as const;
export type AcceptVisualSource = (typeof ACCEPT_VISUAL_SOURCES)[number];

export const AcceptEvidencePolicySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("none"),
  }),
  z.object({
    kind: z.literal("artifacts"),
    min_files: z.number().int().min(1).max(20).default(1),
  }),
  z.object({
    kind: z.literal("visual"),
    min_images: z.number().int().min(1).max(20).default(1),
    source: z.enum(ACCEPT_VISUAL_SOURCES).default("tui_or_render"),
  }),
]);
export type AcceptEvidencePolicy = z.infer<typeof AcceptEvidencePolicySchema>;

export const AcceptServiceStatusSchema = z.object({
  name: z.string().min(1),
  status: z.enum(["ready", "failed", "crashed", "stopped"]),
  port: z.number().int().positive().optional(),
  proxy_port: z.number().int().positive().optional(),
  url: z.string().min(1).optional(),
  exit_code: z.number().int().nullable().optional(),
  log_file: z.string().min(1).optional(),
  tail_log: z.string().optional(),
});
export type AcceptServiceStatus = z.infer<typeof AcceptServiceStatusSchema>;

export const AcceptTrafficErrorResponseSchema = z.object({
  method: z.string().min(1),
  path: z.string().min(1),
  status: z.number().int(),
  service: z.string().min(1),
});
export type AcceptTrafficErrorResponse = z.infer<typeof AcceptTrafficErrorResponseSchema>;

export const AcceptTrafficSummarySchema = z.object({
  observed: z.boolean(),
  total_requests: z.number().int().nonnegative(),
  unique_paths: z.array(z.string()),
  error_responses: z.array(AcceptTrafficErrorResponseSchema),
});
export type AcceptTrafficSummary = z.infer<typeof AcceptTrafficSummarySchema>;

export const AcceptEvidenceFileCheckSchema = z.object({
  rel_path: z.string().min(1),
  kind: z.enum(["image", "file"]),
  size_bytes: z.number().int().nonnegative(),
  mime_type: z.string().min(1).optional(),
  valid: z.boolean(),
  error: z.string().min(1).optional(),
});
export type AcceptEvidenceFileCheck = z.infer<typeof AcceptEvidenceFileCheckSchema>;

export const GateProbeResultSchema = z.object({
  name: z.string().min(1),
  exit_code: z.number().int(),
  duration_ms: z.number().int().nonnegative(),
  timed_out: z.boolean(),
  output: z.string().optional(),
});
export type GateProbeResult = z.infer<typeof GateProbeResultSchema>;

export const AcceptScenarioOutcomeSchema = z.object({
  name: z.string().min(1),
  status: z.enum(["pass", "fail", "skipped"]),
  note: z.string().optional(),
  evidence_files: z.array(z.string().min(1)).optional(),
});
export type AcceptScenarioOutcome = z.infer<typeof AcceptScenarioOutcomeSchema>;

export const AcceptVerificationReportSchema = z.object({
  schema_version: z.literal(1).default(1),
  run_id: z.string().min(1),
  contract_version: z.number().int().positive(),
  checked_at: z.string().min(1),
  entry_kind: z.enum(ACCEPT_ENTRY_KINDS),
  entry_mode: z.enum(VERIFIER_ENTRY_MODES).optional(),
  evidence_policy: AcceptEvidencePolicySchema.optional(),
  verdict: z.enum(["pass", "fail", "blocked"]),
  gate_ok: z.boolean(),
  rejection_reasons: z.array(z.string()).default([]),
  services: z.array(AcceptServiceStatusSchema).default([]),
  traffic: AcceptTrafficSummarySchema.default({
    observed: false,
    total_requests: 0,
    unique_paths: [],
    error_responses: [],
  }),
  evidence_files: z.array(AcceptEvidenceFileCheckSchema).default([]),
  scenarios: z.array(AcceptScenarioOutcomeSchema).default([]),
  console_errors_count: z.number().int().nonnegative().optional(),
  prepare_error: z.string().optional(),
  command_error: z
    .object({
      command: z.string().min(1),
      exit_code: z.number().int().nullable(),
      detail: z.string(),
    })
    .optional(),
});
export type AcceptVerificationReport = z.infer<typeof AcceptVerificationReportSchema>;

export const CheckpointRecordSchema = z.object({
  schema_version: z.literal(1).default(1),
  run_id: z.string().min(1),
  task_id: z.string().min(1),
  stage: z.enum(STAGE_IDS),
  round: z.number().int().positive(),
  ref: z
    .string()
    .min(1)
    .refine((r) => r.startsWith("refs/kiln/checkpoints/"), {
      message: 'checkpoint ref must start with "refs/kiln/checkpoints/"',
    }),
  commit_sha: z.string().regex(/^[a-f0-9]{7,64}$/, "commit_sha must be a valid hex SHA"),
  created_at: z.string().min(1),
});
export type CheckpointRecord = z.infer<typeof CheckpointRecordSchema>;

export const RunAntiDriftSummarySchema = z.object({
  input: z.string().min(1),
  alignment_points: z.array(z.string().min(1)).max(5),
  output: z.string().min(1),
  gate_proof: z.object({
    schema_ok: z.boolean(),
    scope_ok: z.boolean(),
    frozen_ok: z.boolean(),
    accept_ok: z.boolean(),
  }),
});
export type RunAntiDriftSummary = z.infer<typeof RunAntiDriftSummarySchema>;

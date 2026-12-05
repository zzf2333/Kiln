import { z } from "zod";
import {
  IMPROVEMENT_TARGET_KINDS,
  RetroAttributionSchema,
  type RetroAttribution,
  type TaskRetroReport,
} from "@kiln/protocol";
import { assertProposalNotCheating, type CandidateProposalInput } from "./improvements.js";

const AiProposalCandidateSchema = z.object({
  target_kind: z.enum(IMPROVEMENT_TARGET_KINDS),
  space: z.string().trim().min(1).optional(),
  roster_role: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1),
  rationale: z.string().trim().min(1).optional(),
  expected_impact: z.string().trim().min(1).optional(),
  evidence_task_ids: z.array(z.string()).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

function cleanRetroText(raw: string, maxLen: number): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function sanitizeAiProposalPayload(
  targetKind: CandidateProposalInput["target_kind"],
  payload: Record<string, unknown>,
): Record<string, unknown> | null {
  const next: Record<string, unknown> = { ...payload };
  if (Array.isArray(next.scenarios)) {
    next.scenarios = next.scenarios
      .filter((s): s is string => typeof s === "string")
      .map((s) => cleanRetroText(s, 80))
      .filter(Boolean);
  }
  if (typeof next.scenario === "string") {
    const cleaned = cleanRetroText(next.scenario, 80);
    if (cleaned) next.scenario = cleaned;
    else delete next.scenario;
  }
  if (Array.isArray(next.items)) {
    next.items = next.items
      .filter((s): s is string => typeof s === "string")
      .map((s) => cleanRetroText(s, 120))
      .filter(Boolean);
  }
  for (const k of ["item", "rule", "instruction", "prevention_rule"] as const) {
    if (typeof next[k] === "string") {
      const cleaned = cleanRetroText(next[k] as string, 240);
      if (cleaned) next[k] = cleaned;
      else delete next[k];
    }
  }
  if (targetKind === "space_accept_scenario") {
    const hasPlural = Array.isArray(next.scenarios) && next.scenarios.length > 0;
    const hasSingular = typeof next.scenario === "string" && next.scenario.length > 0;
    if (!hasPlural && !hasSingular) return null;
  }
  return next;
}

export function renderRetroMarkdown(report: TaskRetroReport): string {
  const m = report.metrics;
  const lines = [
    `# 任务复盘报告 · ${report.task_id}`,
    ``,
    `- **终态**: ${report.terminal_status} (${report.mode === "ai_enriched" ? "0-Token 扫描 + AI 深度归因" : "0-Token 事实提取"})`,
    `- **高信号判定**: ${report.high_signal ? `是 (${report.signals.join(", ")})` : "否（顺滑通过）"}`,
    `- **关键指标**: 执行轮次=${m.total_runs} · 返工=${m.rework_rounds} · 门禁重试=${m.retries_count} · 审查打回=${m.review_rejections} · 验收失败=${m.accept_failures} · 升档=${m.escalations_count} · 派发阻断=${m.dispatch_failures ?? 0} · 人工拍板=${m.human_decisions ?? 0} · Steer=${m.steer_count} · 缓存命中=${(m.cache_hit_rate * 100).toFixed(1)}% · 费用=$${m.total_cost_usd.toFixed(4)}`,
    ``,
    `## 核心结论`,
    report.summary,
    ``,
  ];

  if (report.attributions.length > 0) {
    lines.push(`## 5 维根因归因`);
    for (const attr of report.attributions) {
      lines.push(
        `- **[${attr.category}]** (最早可在 \`${attr.earliest_preventable_stage}\` 拦截)：${attr.summary} — 证据：${attr.evidence}`,
      );
    }
    lines.push(``);
  }

  if (report.proposal_ids.length > 0) {
    lines.push(`## 关联改进提案 (${report.proposal_ids.length})`);
    lines.push(`- 已入提案收件箱等待审批：${report.proposal_ids.join(", ")}`);
    lines.push(``);
  }

  return lines.join("\n");
}

export function parseRetroJsonBlock(replyText: string): {
  summary?: string;
  attributions?: RetroAttribution[];
  proposals?: CandidateProposalInput[];
} | null {
  const match = /```kiln-retro-json\s*([\s\S]*?)```/i.exec(replyText);
  if (!match || !match[1]) {
    return null;
  }
  try {
    const raw = JSON.parse(match[1]) as {
      summary?: unknown;
      attributions?: unknown[];
      proposals?: unknown[];
    };
    const attributions: RetroAttribution[] = [];
    if (Array.isArray(raw.attributions)) {
      for (const item of raw.attributions) {
        const parsed = RetroAttributionSchema.safeParse(item);
        if (parsed.success) attributions.push(parsed.data);
      }
    }
    const proposals: CandidateProposalInput[] = [];
    if (Array.isArray(raw.proposals)) {
      for (const item of raw.proposals) {
        const parsedProp = AiProposalCandidateSchema.safeParse(item);
        if (!parsedProp.success) continue;
        const d = parsedProp.data;
        const cleanTitle = cleanRetroText(d.title, 120);
        if (!cleanTitle) continue;
        const cleanPayload = sanitizeAiProposalPayload(d.target_kind, d.payload ?? {});
        if (!cleanPayload) continue;
        const cleanEvidenceIds = (d.evidence_task_ids ?? []).map((id) => id.trim()).filter(Boolean);
        const cand: CandidateProposalInput = {
          source: "retro",
          target_kind: d.target_kind,
          ...(d.space !== undefined ? { space: d.space } : {}),
          ...(d.roster_role !== undefined ? { roster_role: d.roster_role } : {}),
          title: cleanTitle,
          rationale: cleanRetroText(d.rationale ?? cleanTitle, 400) || cleanTitle,
          expected_impact:
            cleanRetroText(d.expected_impact ?? "降低未来返工与成本", 200) || "降低未来返工与成本",
          evidence_task_ids: cleanEvidenceIds,
          payload: cleanPayload,
        };
        try {
          assertProposalNotCheating(cand);
          proposals.push(cand);
        } catch {
          // Skip cheating proposals fail-closed
        }
      }
    }
    return {
      ...(typeof raw.summary === "string" && raw.summary.trim().length > 0
        ? { summary: raw.summary.trim() }
        : {}),
      ...(attributions.length > 0 ? { attributions } : {}),
      ...(proposals.length > 0 ? { proposals } : {}),
    };
  } catch {
    return null;
  }
}

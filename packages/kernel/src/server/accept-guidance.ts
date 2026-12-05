import fs from "node:fs";
import path from "node:path";
import {
  SpaceConfigSchema,
  parseAndValidateReceipt,
  serializeFrontmatterMarkdown,
  type AcceptEntryKind,
  type AcceptEvidencePolicy,
  type AcceptVerificationReport,
  type SpaceConfig,
  type TaskCard,
  type UpsertSpaceRequest,
  type VerifierCapability,
  type VerifierEntryMode,
} from "@kiln/protocol";
import type { RunAttachmentInput } from "../backend/index.js";
import type { KilnStore } from "../store/index.js";
import {
  detectImageMagic,
  normalizeDeclaredEvidenceRelPath,
  resolveEffectiveEvidencePolicy,
} from "./accept-evidence.js";
import { readOptionalText } from "./pending-decisions.js";

/**
 * Resolves the verifier entry mode and evidence policy for HANDOFF guidance.
 */
export function resolveHandoffVerifierPolicy(input: {
  card: TaskCard;
  space: SpaceConfig | null;
  acceptEnvContext?: {
    entryKind: AcceptEntryKind;
    requiredCapability?: VerifierCapability;
  } | null;
}): {
  verifierEntryMode: VerifierEntryMode;
  evidencePolicy: AcceptEvidencePolicy;
} {
  const { card, space, acceptEnvContext } = input;
  const effectiveAcceptCfg = card.contract.accept_entry ?? space?.accept_entry;
  const effectiveEntryKind = effectiveAcceptCfg?.kind ?? acceptEnvContext?.entryKind;
  const effectiveReqCap =
    effectiveAcceptCfg && "required_capability" in effectiveAcceptCfg
      ? effectiveAcceptCfg.required_capability
      : acceptEnvContext?.requiredCapability;

  const verifierEntryMode: VerifierEntryMode =
    effectiveEntryKind === "desktop_app" || effectiveReqCap === "desktop_gui"
      ? "desktop_gui"
      : (effectiveEntryKind === "http_server" && effectiveReqCap === "browser") ||
          effectiveReqCap === "browser"
        ? "browser"
        : "cli";

  const evidencePolicy = resolveEffectiveEvidencePolicy({
    ...(card.contract.evidence_policy !== undefined
      ? { cardPolicy: card.contract.evidence_policy }
      : {}),
    ...(space?.evidence_policy !== undefined ? { spacePolicy: space.evidence_policy } : {}),
    acceptEntry: effectiveAcceptCfg ?? { kind: effectiveEntryKind ?? "none" },
    receiptEntryMode: verifierEntryMode,
  });

  return { verifierEntryMode, evidencePolicy };
}

/**
 * Builds the `verifier` RECEIPT template and field guidance aligned with `evidencePolicy`.
 */
export function buildVerifierReceiptTemplate(input: {
  workspaceMode: TaskCard["workspace_mode"];
  verifierEntryMode: VerifierEntryMode;
  evidencePolicy: AcceptEvidencePolicy;
}): { templateMarkdown: string; fieldNotes: string[] } {
  const { workspaceMode, verifierEntryMode, evidencePolicy } = input;
  const staticRunIdPlaceholder = "<REPLACE_WITH_RUN_ID>";
  const staticInputRefPlaceholder = workspaceMode === "git_worktree" ? "HEAD" : workspaceMode;

  const sampleEvidence =
    evidencePolicy.kind === "visual"
      ? ["evidence/scenario-1.png"]
      : evidencePolicy.kind === "artifacts"
        ? ["evidence/accept-output.log"]
        : [];

  const templateMarkdown = serializeFrontmatterMarkdown(
    {
      run_id: staticRunIdPlaceholder,
      contract_version: 1,
      verified_ref: staticInputRefPlaceholder,
      verdict: "pass",
      entry_mode: verifierEntryMode,
      passed_scenarios: 1,
      failed_scenarios: 0,
      console_errors_count: 0,
      evidence_files: [...sampleEvidence],
      scenarios: [
        {
          name: "主流程真实操作验收",
          status: "pass",
          note:
            evidencePolicy.kind === "visual"
              ? "<简述实际触发的动作、视觉观测与界面/渲染图特征>"
              : "<记录真实执行的终端命令、退出码与关键输出摘要>",
          evidence_files: [...sampleEvidence],
        },
      ],
    },
    [
      "## 验收场景明细",
      "- 场景 1：<逐项记录真实输入、动作、观测到的状态变更与视觉/终端结果>",
      "",
    ].join("\n"),
  );

  const evidenceNote =
    evidencePolicy.kind === "visual"
      ? evidencePolicy.source === "tui_or_render"
        ? `- \`evidence_files\` / \`scenarios\`: 本任务要求视觉渲染截图（至少 ${evidencePolicy.min_images} 张有效 PNG/JPEG/WebP），请将真实渲染截图（如从 Kitty/iTerm2 协议流解码的原图或终端 ANSI 渲染截帧）落盘于本轮 \`evidence/\` 目录并填写相对路径；未落盘有效图片将被防假门禁拦截`
        : `- \`evidence_files\` / \`scenarios\`: 当前任务需真实界面截图（至少 ${evidencePolicy.min_images} 张），请将非空截图落盘于本轮 \`evidence/\` 目录并列出相对路径；严禁引用未生成的文件`
      : evidencePolicy.kind === "artifacts"
        ? `- \`evidence_files\` / \`scenarios\`: 本任务要求客观产物证据（至少 ${evidencePolicy.min_files} 份非空文件，如日志或报告），请落盘于本轮 \`evidence/\` 目录并填写相对路径`
        : "- `evidence_files` / `scenarios`: 默认无需强制截图，请保持 `evidence_files: []`；仅当确有真实非空日志或渲染截图写入本轮 `evidence/` 目录时才填写对应相对路径，严禁引用不存在的文件";

  const fieldNotes = [
    "- `run_id` / `contract_version`: 提交时务必替换为末尾「本轮执行指令」给出的真实值",
    "- `verdict`: 仅允许 `pass` | `fail`（与 `failed_scenarios > 0` 或任意失败场景互斥）",
    "- `entry_mode`: 推荐明确声明 `browser` | `desktop_gui` | `cli` | `artifact`",
    "- `passed_scenarios`、`failed_scenarios`: 必须为非负整数",
    evidenceNote,
    "- `verified_ref`: 被验收对象引用（非空字符串）",
  ];

  return { templateMarkdown, fieldNotes };
}

function extractBodySection(markdownBody: string, heading: string): string {
  const pattern = new RegExp(`^#{1,3}[ \\t]+${heading}(?:[ \\t:(（][^\\r\\n]*)?(?=\\r?\\n|$)`, "m");
  const match = pattern.exec(markdownBody);
  if (!match) return "";
  const after = markdownBody.slice(match.index + match[0].length);
  const next = /^#{1,3}[ \t]+/m.exec(after);
  return (next ? after.slice(0, next.index) : after).trim();
}

/**
 * Formats the latest failed/blocked `ACCEPT_REPORT.yaml` summary and collects valid image evidence paths.
 */
export function buildAcceptFailureDeltaSummary(input: {
  store: KilnStore;
  taskId: string;
  runDirName: string;
  runId: string;
  hasReceipt: boolean;
  acceptReport: AcceptVerificationReport;
  outImagePaths: RunAttachmentInput[];
}): string {
  const { store, taskId, runDirName, runId, hasReceipt, acceptReport, outImagePaths } = input;
  const lines: string[] = [
    `- 验收 Run: ${runId} (verdict=${acceptReport.verdict}, gate_ok=${acceptReport.gate_ok})`,
  ];
  if (acceptReport.rejection_reasons.length > 0) {
    lines.push(`- 拦截/失败原因: ${acceptReport.rejection_reasons.join(", ")}`);
  }
  if (acceptReport.prepare_error) {
    lines.push(`- 环境准备失败: ${acceptReport.prepare_error.slice(0, 800)}`);
  }
  if (acceptReport.command_error) {
    lines.push(
      `- 命令执行错误: \`${acceptReport.command_error.command}\` (exit=${String(acceptReport.command_error.exit_code)}) — ${acceptReport.command_error.detail.slice(0, 400)}`,
    );
  }

  const policyHint =
    acceptReport.evidence_policy?.kind === "visual"
      ? `当前策略要求至少 ${acceptReport.evidence_policy.min_images} 张有效视觉截图`
      : acceptReport.evidence_policy?.kind === "artifacts"
        ? `当前策略要求至少 ${acceptReport.evidence_policy.min_files} 份有效产物文件`
        : "无需截图时请设 evidence_files: []，勿引用未生成文件";

  const invalidEvidence = acceptReport.evidence_files.filter((ev) => !ev.valid);
  if (invalidEvidence.length > 0) {
    lines.push(
      `- 缺失或无效证据路径（${policyHint}）: ${invalidEvidence
        .map((ev) => `${ev.rel_path}${ev.error ? ` (${ev.error})` : ""}`)
        .join(", ")}`,
    );
  } else if (
    acceptReport.rejection_reasons.includes("missing_visual_evidence") ||
    acceptReport.rejection_reasons.includes("missing_evidence_artifacts")
  ) {
    lines.push(`- 证据数量未达要求（${policyHint}）`);
  }

  const failedScenarios = acceptReport.scenarios.filter((s) => s.status === "fail");
  if (failedScenarios.length > 0) {
    lines.push(
      `- 失败场景:\n${failedScenarios
        .map((s) => `  - ${s.name}${s.note ? `: ${s.note}` : ""}`)
        .join("\n")}`,
    );
  }
  for (const svc of acceptReport.services) {
    if (svc.status === "crashed" || svc.status === "failed") {
      lines.push(`- 被测服务异常 [${svc.name}] (${svc.status}, exit=${String(svc.exit_code)}):`);
      if (svc.tail_log) {
        lines.push("```\n" + svc.tail_log.slice(-1000) + "\n```");
      }
    }
  }
  if (acceptReport.traffic.error_responses.length > 0) {
    lines.push(
      `- 代理观测到的异常响应: ${acceptReport.traffic.error_responses
        .slice(0, 8)
        .map((e) => `${e.service} ${e.method} ${e.path} -> ${e.status}`)
        .join("; ")}`,
    );
  }

  const rawReceipt = hasReceipt
    ? readOptionalText(store.paths.receiptMd(taskId, runDirName))
    : null;
  if (rawReceipt) {
    const parsedVerifier = parseAndValidateReceipt("verifier", rawReceipt);
    if (parsedVerifier.ok) {
      const detail = extractBodySection(parsedVerifier.body, "验收场景明细");
      if (detail) {
        lines.push(`- 验收说明:\n${detail.trim().slice(0, 1200)}`);
      }
    }
  }

  const evidenceDir = store.paths.runEvidenceDir(taskId, runDirName);
  for (const ev of acceptReport.evidence_files) {
    if (!ev.valid || ev.kind !== "image" || outImagePaths.length >= 4) {
      continue;
    }
    const normRel = normalizeDeclaredEvidenceRelPath(ev.rel_path);
    if (!normRel) continue;
    const absImg = path.resolve(evidenceDir, normRel);
    if (fs.existsSync(absImg)) {
      const magic = ev.mime_type ?? detectImageMagic(fs.readFileSync(absImg));
      if (magic === "image/png" || magic === "image/jpeg" || magic === "image/webp") {
        outImagePaths.push({
          path: absImg,
          mimeType: magic,
          filename: path.basename(absImg),
        });
      }
    }
  }
  if (outImagePaths.length > 0) {
    lines.push(`- 失败视觉证据文件: ${outImagePaths.map((a) => a.path).join(", ")}`);
  }

  return lines.join("\n");
}

/**
 * Merges server-managed SpaceConfig fields (`evidence_policy`, `accept_entry` if omitted, checklists)
 * with an `UpsertSpaceRequest` payload so Modal saves or pin toggles never wipe them silently.
 */
export function buildUpsertedSpaceConfig(
  spaceId: string,
  repoPath: string,
  body: UpsertSpaceRequest,
  existing: SpaceConfig | null,
): SpaceConfig {
  const definedBody = Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined),
  );
  return SpaceConfigSchema.parse({
    ...(existing?.accept_entry !== undefined ? { accept_entry: existing.accept_entry } : {}),
    ...(existing?.evidence_policy !== undefined
      ? { evidence_policy: existing.evidence_policy }
      : {}),
    ...(existing?.verifier_playbook_path !== undefined
      ? { verifier_playbook_path: existing.verifier_playbook_path }
      : {}),
    ...(existing?.intake_checklist !== undefined
      ? { intake_checklist: existing.intake_checklist }
      : {}),
    ...(existing?.accept_scenarios !== undefined
      ? { accept_scenarios: existing.accept_scenarios }
      : {}),
    ...(existing?.default_workflow_preset !== undefined
      ? { default_workflow_preset: existing.default_workflow_preset }
      : {}),
    ...definedBody,
    schema_version: 1,
    id: spaceId,
    repo_path: repoPath,
  });
}

/**
 * Formats operator-facing escalation question and option guidance when verifier evidence fails gate checks.
 */
export function buildAcceptMissingEvidenceEscalation(input: {
  title: string;
  reason: string;
  missingPaths: readonly string[];
  evidencePolicy?: AcceptEvidencePolicy;
}): { question: string; optionLabel: string; costNote: string } {
  const { title, reason, missingPaths, evidencePolicy } = input;
  const pathStr = missingPaths.join("、");
  if (evidencePolicy?.kind === "visual") {
    return {
      question: `任务 "${title}" 在「真实验收」阶段未满足视觉取证要求（要求至少 ${evidencePolicy.min_images} 张有效截图；问题路径：${pathStr}），被门禁拦截（${reason}）。请确认重试「真实验收」并落盘真实渲染截图。`,
      optionLabel: "补齐真实视觉截图后重试「真实验收」",
      costNote: `无效或缺失证据路径：${pathStr}（当前策略要求至少 ${evidencePolicy.min_images} 张有效 PNG/JPEG/WebP）`,
    };
  }
  if (evidencePolicy?.kind === "artifacts") {
    return {
      question: `任务 "${title}" 在「真实验收」阶段未满足产物取证要求（要求至少 ${evidencePolicy.min_files} 份非空验证文件；问题路径：${pathStr}），被门禁拦截（${reason}）。请确认重试「真实验收」并落盘有效证据文件。`,
      optionLabel: "补齐验证产物后重试「真实验收」",
      costNote: `无效或缺失证据路径：${pathStr}（当前策略要求至少 ${evidencePolicy.min_files} 份非空文件）`,
    };
  }
  return {
    question: `任务 "${title}" 在「真实验收」阶段声明的证据文件不存在或无效（缺失相对路径：${pathStr}），被门禁拦截（${reason}）。请补齐证据文件，或清理无效截图引用后再重试「真实验收」。`,
    optionLabel: "补齐证据或清理无效引用后重试「真实验收」",
    costNote: `缺失或无效相对路径：${pathStr}（无需截图时请设 evidence_files: []）`,
  };
}

import fs from "node:fs";
import path from "node:path";
import {
  AcceptVerificationReportSchema,
  SpaceConfigSchema,
  parseAndValidateReceipt,
  serializeFrontmatterMarkdown,
  type AcceptEntryKind,
  type AcceptEvidencePolicy,
  type AcceptVerificationReport,
  type GateReport,
  type RunMeta,
  type SpaceConfig,
  type StageId,
  type TaskCard,
  type UpsertSpaceRequest,
  type VerifierCapability,
  type VerifierEntryMode,
} from "@kiln/protocol";
import type { RunAttachmentInput } from "../backend/index.js";
import type { KilnStore } from "../store/index.js";
import { readYamlOptional } from "../store/fs-atomic.js";
import {
  detectImageMagic,
  normalizeDeclaredEvidenceRelPath,
  resolveEffectiveEvidencePolicy,
} from "./accept-evidence.js";
import { readOptionalText } from "./pending-decisions.js";
import { sanitizeSchemaErrorLine } from "./convergence-guards.js";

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
    "- `probe_files` (可选，仅失败回执): 若判定 `verdict: fail`，强烈建议将可零依赖复现本次核心缺陷的最小脚本（`.mjs`/`.js`/`.cjs`/`.sh`）落盘于本轮 `evidence/` 并填写相对路径；内核将校验证书哈希后冻结至确定性门禁（`GATE.yaml`），让 Worker 本地秒级跑通后再出关",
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
  const pathClause = pathStr.length > 0 ? `；问题路径：${pathStr}` : "";
  if (evidencePolicy?.kind === "visual") {
    return {
      question: `任务 "${title}" 在「真实验收」阶段未满足视觉取证要求（要求至少 ${evidencePolicy.min_images} 张有效截图${pathClause}），被门禁拦截（${reason}）。请确认重试「真实验收」并落盘真实渲染截图。`,
      optionLabel: "补齐真实视觉截图后重试「真实验收」",
      costNote: `${pathStr.length > 0 ? `无效或缺失证据路径：${pathStr}（` : "（"}当前策略要求至少 ${evidencePolicy.min_images} 张有效 PNG/JPEG/WebP）`,
    };
  }
  if (evidencePolicy?.kind === "artifacts") {
    return {
      question: `任务 "${title}" 在「真实验收」阶段未满足产物取证要求（要求至少 ${evidencePolicy.min_files} 份非空验证文件${pathClause}），被门禁拦截（${reason}）。请确认重试「真实验收」并落盘有效证据文件。`,
      optionLabel: "补齐验证产物后重试「真实验收」",
      costNote: `${pathStr.length > 0 ? `无效或缺失证据路径：${pathStr}（` : "（"}当前策略要求至少 ${evidencePolicy.min_files} 份非空文件）`,
    };
  }
  return {
    question: `任务 "${title}" 在「真实验收」阶段声明的证据文件不存在或无效（${pathStr.length > 0 ? `缺失相对路径：${pathStr}` : `原因：${reason}`}），被门禁拦截。请补齐证据文件，或清理无效截图引用后再重试「真实验收」。`,
    optionLabel: "补齐证据或清理无效引用后重试「真实验收」",
    costNote: `${pathStr.length > 0 ? `缺失或无效相对路径：${pathStr}（` : "（"}无需截图时请设 evidence_files: []）`,
  };
}

/**
 * Formats the latest failed `GATE.yaml` summary for implement rework, including frozen probe failures.
 */
export function buildGateFailureDeltaSummary(input: {
  store: KilnStore;
  taskId: string;
  runDirName: string;
  runMeta: RunMeta;
  gate: GateReport;
}): string {
  const { runMeta, gate } = input;
  const lines = [
    `- 来源 Run: ${runMeta.run_id} (${runMeta.stage} · round ${runMeta.round})`,
    `- schema_ok=${gate.schema_ok}, scope_ok=${gate.scope_ok}, artifacts_ok=${gate.artifacts_ok !== false}, probes_ok=${gate.probes_ok !== false}, invariants_ok=${gate.invariants_ok !== false}, accept_exit_code=${gate.accept_exit_code}`,
  ];
  if (!gate.schema_ok) {
    const schemaErrors = (gate.schema_errors ?? [])
      .map(sanitizeSchemaErrorLine)
      .filter((err) => err.length > 0);
    if (schemaErrors.length > 0) {
      lines.push("- 回执格式校验失败明细（门禁提前短路，尚未执行 scope/accept_cmd）:");
      for (const err of schemaErrors.slice(0, 12)) {
        lines.push(`  - ${err}`);
      }
    }
    lines.push(
      "- 注意：仅回执格式未通过，工作区代码改动可能已完成；请先用 `git status` / `git diff --stat` 核查，补齐缺失字段或必需章节后重提回执，勿无故重写已完成代码。",
    );
  }
  if (gate.out_of_scope_paths.length > 0) {
    lines.push(`- 越界文件: ${gate.out_of_scope_paths.join(", ")}`);
    lines.push(
      `- ⚠️ 工作区复用于续跑：上述越界文件（${gate.out_of_scope_paths.join(", ")}）仍残留在工作区中，本轮提交回执前必须先删除未跟踪残留或用 \`git checkout HEAD -- <path>\` 恢复被修改的越界文件，否则范围门禁将继续拦截！`,
    );
    if (gate.accept_exit_code === 0 && gate.probes_ok !== false && gate.invariants_ok !== false) {
      lines.push(
        `- 注意：上一轮确定性验收命令本身已通过 (accept_exit_code=0)，请勿重复折腾已通过的契约内文件；清理越界问题后，严格把新回执写入工作区外指定绝对路径即可。`,
      );
    }
  }
  if (gate.frozen_files_changed.length > 0) {
    lines.push(`- 冻结文件变动: ${gate.frozen_files_changed.join(", ")}`);
  }
  if (
    gate.invariants_ok === false &&
    gate.invariant_failures &&
    gate.invariant_failures.length > 0
  ) {
    lines.push("- 契约不变量未通过（0-Token 静态门禁拦截，必须先消除违例）:");
    for (const invFail of gate.invariant_failures) {
      lines.push(`  - ${invFail}`);
    }
  }
  if (gate.probes_ok === false && gate.probe_results && gate.probe_results.length > 0) {
    const failedProbes = gate.probe_results.filter((p) => p.exit_code !== 0 || p.timed_out);
    if (failedProbes.length > 0) {
      lines.push("- 冻结验收探针未通过（来自过往真实 accept 失败沉淀，必须在本轮修通）:");
      for (const p of failedProbes) {
        lines.push(
          `  - ${p.name} (exit=${p.exit_code}${p.timed_out ? ", timed_out=true" : ""})${p.output ? `: ${p.output.slice(0, 400)}` : ""}`,
        );
      }
    }
  }
  return lines.join("\n");
}

/**
 * Counts consecutive failed `accept` runs in the current contract window since the last passing accept or advisor/triage boundary.
 */
export function countConsecutiveAcceptFailures(
  store: KilnStore,
  taskId: string,
  runs: readonly { dirName: string; meta: { stage: StageId } }[],
): number {
  let streak = 0;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i]!;
    if (r.meta.stage === "advise" || r.meta.stage === "triage" || r.meta.stage === "plan") {
      break;
    }
    if (r.meta.stage !== "accept") {
      continue;
    }
    const report = readYamlOptional(
      store.paths.runAcceptReportYaml(taskId, r.dirName),
      AcceptVerificationReportSchema,
    );
    if (!report) {
      break;
    }
    if (report.verdict === "pass" && report.gate_ok) {
      break;
    }
    streak += 1;
  }
  return streak;
}

/**
 * Forces a fresh cold session for `implement` after consecutive gate/accept rework failures
 * or deep rework rounds (`round >= 4`) to prevent long-session context fatigue.
 */
export function shouldForceColdImplementSession(input: {
  round: number;
  hasConsecutiveGateFailure: boolean;
  consecutiveAcceptFailures: number;
}): boolean {
  return (
    input.hasConsecutiveGateFailure || input.consecutiveAcceptFailures >= 2 || input.round >= 4
  );
}

/**
 * Formats operator escalation prompt when subtask-barrier integration verify fails.
 */
export function buildIntegrationVerifyFailureQuestion(input: {
  scopeOk: boolean;
  outOfScopePaths: readonly string[];
  acceptExitCode: number;
  probesOk?: boolean;
  invariantsOk?: boolean;
  tailSnippet: string;
}): string {
  const scopePart =
    input.outOfScopePaths.length > 0 ? `, out_of_scope=${input.outOfScopePaths.join(", ")}` : "";
  const probePart = input.probesOk === false ? ", probes_ok=false" : "";
  const invPart = input.invariantsOk === false ? ", invariants_ok=false" : "";
  const tailPart = input.tailSnippet ? `\n输出摘要:\n\`\`\`\n${input.tailSnippet}\n\`\`\`` : "";
  return `子卡全部合流后，父卡总集成 verify 未通过（scope_ok=${input.scopeOk}, accept_exit_code=${input.acceptExitCode}${probePart}${invPart}${scopePart}）。${tailPart}`;
}

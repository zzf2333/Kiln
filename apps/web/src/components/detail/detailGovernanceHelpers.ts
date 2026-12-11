import type { StageId } from "@kiln/protocol/web";
import type { RosterConfig, TaskDetailResponse } from "../../api/types";
import type { AntiDriftGateBadge } from "./DetailAcceptBarSection";
import { isGatePassed, type NormalizedRun } from "./detailHelpers";

export interface FastForwardSummary {
  latestFastForward:
    | Extract<
        NonNullable<TaskDetailResponse["stateEvents"]>[number],
        { type: "stage_fast_forwarded" }
      >
    | undefined;
  reviewSkippedByFastForward: boolean;
  acceptSkippedByFastForward: boolean;
}

export function formatFastForwardReasonLabel(
  reason: "docs_only" | "tests_only" | "all_slices_reviewed",
): string {
  switch (reason) {
    case "docs_only":
      return "纯文档变更";
    case "tests_only":
      return "纯测试变更";
    case "all_slices_reviewed":
      return "全部子切片已通过审查";
  }
}

export function formatFastForwardSkippedLabel(
  reason: "docs_only" | "tests_only" | "all_slices_reviewed",
): string {
  switch (reason) {
    case "docs_only":
      return "已跳过：独立审查 + 真实验收";
    case "tests_only":
      return "已跳过：真实验收";
    case "all_slices_reviewed":
      return "已跳过：父卡重复审查";
  }
}

export function deriveActiveFastForwards(
  detail: TaskDetailResponse | undefined,
): FastForwardSummary {
  if (!detail) {
    return {
      latestFastForward: undefined,
      reviewSkippedByFastForward: false,
      acceptSkippedByFastForward: false,
    };
  }
  const stateEventsList = detail.stateEvents ?? [];
  const activeFastForwards: Array<
    Extract<(typeof stateEventsList)[number], { type: "stage_fast_forwarded" }>
  > = [];
  for (let i = stateEventsList.length - 1; i >= 0; i -= 1) {
    const ev = stateEventsList[i]!;
    if (ev.type === "contract_updated" || (ev.type === "running" && ev.stage === "implement")) {
      break;
    }
    if (
      ev.type === "stage_fast_forwarded" &&
      (ev.contract_version === undefined || ev.contract_version === detail.card.contract_version)
    ) {
      activeFastForwards.push(ev);
    }
  }
  return {
    latestFastForward: activeFastForwards[0],
    reviewSkippedByFastForward: activeFastForwards.some(
      (ev) => ev.skipped_stage === "review" || ev.reason === "docs_only",
    ),
    acceptSkippedByFastForward: activeFastForwards.some(
      (ev) =>
        ev.skipped_stage === "accept" ||
        (ev.to_stage === "deliver" && (ev.reason === "docs_only" || ev.reason === "tests_only")),
    ),
  };
}

export function deriveAntiDriftGates(params: {
  detail: TaskDetailResponse;
  normalizedRuns: NormalizedRun[];
  pipelineStages: StageId[];
  reviewSkippedByFastForward: boolean;
  roster: RosterConfig;
}): AntiDriftGateBadge[] {
  const { detail, normalizedRuns, pipelineStages, reviewSkippedByFastForward, roster } = params;
  const { card } = detail;

  let latestGate: NonNullable<TaskDetailResponse["runs"][number]["gate"]> | null = null;
  for (let i = detail.runs.length - 1; i >= 0; i -= 1) {
    if (detail.runs[i]!.gate) {
      latestGate = detail.runs[i]!.gate!;
      break;
    }
  }
  let latestImplMeta: TaskDetailResponse["runs"][number]["meta"] | null = null;
  for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
    if (normalizedRuns[i]!.stage === "implement" && normalizedRuns[i]!.raw.meta) {
      latestImplMeta = normalizedRuns[i]!.raw.meta!;
      break;
    }
  }
  let latestReviewMeta: TaskDetailResponse["runs"][number]["meta"] | null = null;
  for (let i = normalizedRuns.length - 1; i >= 0; i -= 1) {
    if (normalizedRuns[i]!.stage === "review" && normalizedRuns[i]!.raw.meta) {
      latestReviewMeta = normalizedRuns[i]!.raw.meta!;
      break;
    }
  }

  return [
    latestGate
      ? {
          label: "范围门禁",
          text: latestGate.scope_ok ? "0 越界" : `${latestGate.out_of_scope_paths.length} 越界`,
          tone: latestGate.scope_ok ? "ok" : "bad",
        }
      : card.workspace_mode === "scratch_dir"
        ? { label: "沙盒隔离", text: "仅 scratch_dir", tone: "ok" }
        : { label: "范围门禁", text: `已锁 ${card.contract.scope.length} 项`, tone: "ok" },
    latestGate
      ? {
          label: "冻结测试",
          text:
            latestGate.frozen_files_changed.length === 0
              ? "SHA256 一致"
              : `${latestGate.frozen_files_changed.length} 处改动`,
          tone: latestGate.frozen_files_changed.length === 0 ? "ok" : "bad",
        }
      : {
          label: "冻结测试",
          text: card.contract.accept_files_hash === "pending" ? "待锁定" : "SHA256 就绪",
          tone: card.contract.accept_files_hash === "pending" ? "warn" : "ok",
        },
    latestImplMeta && latestReviewMeta
      ? {
          label: "异构审查",
          text: `${latestImplMeta.agent} ${
            latestImplMeta.agent === latestReviewMeta.agent &&
            latestImplMeta.model === latestReviewMeta.model
              ? "="
              : "≠"
          } ${latestReviewMeta.agent}`,
          tone:
            latestImplMeta.agent === latestReviewMeta.agent &&
            latestImplMeta.model === latestReviewMeta.model
              ? "bad"
              : "ok",
        }
      : reviewSkippedByFastForward
        ? { label: "异构审查", text: "快进已跳过", tone: "ok" }
        : !pipelineStages.includes("review")
          ? { label: "流程模式", text: "直出短链", tone: "ok" }
          : {
              label: "异构审查",
              text: roster.heterogeneous_review ? "异构开启" : "同家族允许",
              tone: roster.heterogeneous_review ? "ok" : "warn",
            },
    latestGate
      ? {
          label: "验收门禁",
          text: isGatePassed(latestGate)
            ? `exit ${latestGate.accept_exit_code}`
            : `未通过 (exit ${latestGate.accept_exit_code})`,
          tone: isGatePassed(latestGate) ? "ok" : "bad",
        }
      : { label: "验收门禁", text: "待运行", tone: "warn" },
  ];
}

export function deriveAlignHeadline(
  detail: TaskDetailResponse,
  normalizedRuns: NormalizedRun[],
): string {
  return (
    normalizedRuns[normalizedRuns.length - 1]?.raw.antiDriftSummary?.output ??
    detail.card.workflow?.pm_rationale ??
    detail.card.contract.goal
  );
}

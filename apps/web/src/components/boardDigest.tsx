import type { DoneCardEvidenceDigest } from "@kiln/protocol/web";
import type { PeriodFilter } from "../state/store";
import type { RolledUpRequirement } from "../state/task-rollup";

export interface BoardColumnSpec {
  key: "waiting" | "active" | "external" | "done";
  name: string;
  hint: string;
  color: string;
  items: RolledUpRequirement[];
}

export function buildBoardColumns(cols: {
  waitingCol: RolledUpRequirement[];
  activeCol: RolledUpRequirement[];
  externalCol: RolledUpRequirement[];
  doneCol: RolledUpRequirement[];
}): BoardColumnSpec[] {
  return [
    {
      key: "waiting",
      name: "等你决定",
      hint: "拍板后自动继续",
      color: "var(--ask)",
      items: cols.waitingCol,
    },
    {
      key: "active",
      name: "进行中",
      hint: "运行中 · 排队 · 手动暂停",
      color: "var(--ember-2)",
      items: cols.activeCol,
    },
    {
      key: "external",
      name: "外部等待",
      hint: "上游有回应时唤醒",
      color: "var(--s-intake)",
      items: cols.externalCol,
    },
    {
      key: "done",
      name: "已完成",
      hint: "已到达交付终点",
      color: "var(--ok)",
      items: cols.doneCol,
    },
  ];
}

export const PERIOD_OPTIONS: ReadonlyArray<[PeriodFilter, string]> = [
  ["week", "本周"],
  ["month", "本月"],
  ["year", "今年"],
  ["all", "全部"],
];

export function isInPeriod(iso: string, period: PeriodFilter): boolean {
  if (period === "all") return true;
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return true;
  const diffDays = (Date.now() - ts) / 86_400_000;
  if (period === "week") return diffDays <= 7;
  if (period === "month") return diffDays <= 31;
  return diffDays <= 366;
}

export function waitingCategoryLabel(categoryOrReason: string | undefined): string {
  switch (categoryOrReason) {
    case "budget_exceeded":
      return "预算熔断";
    case "deliver_merge_conflict":
    case "merge_conflict":
      return "合并冲突";
    case "deliver_merge_blocked":
    case "main_repo_not_ready_for_merge":
    case "worktree_dirty_before_merge":
    case "refinery_accept_failed":
      return "合并受阻";
    case "host_scoped_apply":
    case "host_scoped_apply_error":
    case "host_scoped_restore":
      return "本机写盘审批";
    case "plan_review":
    case "copilot_plan_review":
      return "方案确认";
    case "deliver_overnight_hold":
      return "待合入主干";
    case "deliver_approval":
    case "external_deliver_pr":
    case "external_deliver_cmd":
      return "交付审批";
    case "review_escalation":
    case "gate_failure_escalation":
    case "stage_failure_escalation":
    case "frozen_test_escalation":
      return "异常升级";
    case "read_only_guardrail_escalation":
      return "只读拦截";
    case "accept_command_error":
    case "accept_env_startup_failed":
      return "验收异常";
    default:
      return "等待决定";
  }
}

export function formatBoardRef(ref: string): string {
  const trimmed = ref.trim();
  if (/^[0-9a-f]{16,40}$/i.test(trimmed)) {
    return trimmed.slice(0, 8);
  }
  return trimmed;
}

export function DoneCardDigestRow({ digest }: { digest?: DoneCardEvidenceDigest }) {
  if (!digest) return null;
  return (
    <div className="card-done-digest" data-done-digest="true">
      <span className="card-done-digest-badge">
        {digest.gate_passed ? "✓ 门禁通过" : "门禁未过"}
      </span>
      {digest.evidence_count > 0 ? <span>· 验收截图 {digest.evidence_count} 张</span> : null}
      {digest.cache_saved_pct !== undefined && digest.cache_saved_pct >= 5 ? (
        <span className="mono">· 省 {digest.cache_saved_pct}% 缓存</span>
      ) : null}
    </div>
  );
}

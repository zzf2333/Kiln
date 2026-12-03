import type { AutonomyMode, Priority, Track, WorkflowPreset } from "@kiln/protocol/web";
import { WORKFLOW_PRESET_LABEL } from "../state/format";

export const INTAKE_PRIORITY_TABS: Array<[Priority, string]> = [
  ["P0", "P0 紧急"],
  ["P1", "P1 重要"],
  ["P2", "P2 普通"],
  ["P3", "P3 有空"],
];

export const INTAKE_TRACK_TABS: Array<[Exclude<Track, "L3">, string]> = [
  ["L1", "L1 快车道"],
  ["L2", "L2 标准交付"],
];

export const INTAKE_PRESET_TABS: Array<[Exclude<WorkflowPreset, "custom">, string]> = [
  ["quick", WORKFLOW_PRESET_LABEL.quick],
  ["host_op", WORKFLOW_PRESET_LABEL.host_op],
  ["standard_dev", WORKFLOW_PRESET_LABEL.standard_dev],
  ["full_delivery", WORKFLOW_PRESET_LABEL.full_delivery],
];

export const INTAKE_LOOP_ROUNDS_OPTIONS = [1, 2, 3, 5] as const;

const AUTONOMY_META: ReadonlyArray<{
  mode: AutonomyMode;
  label: string;
  hint: string;
}> = [
  { mode: "copilot", label: "领航", hint: "PLAN.md 定稿后与交付前暂停确认" },
  { mode: "cruise", label: "巡航", hint: "常规自动推进，高风险必停问人" },
  { mode: "overnight", label: "夜航", hint: "低风险超时保守代决，绝不无人直合 main" },
];

export interface AutonomyModeCapsuleProps {
  value: AutonomyMode;
  onChange: (mode: AutonomyMode) => void;
  ariaLabel?: string;
  disabled?: boolean;
  compact?: boolean;
}

export function AutonomyModeCapsule({
  value,
  onChange,
  ariaLabel = "执行巡航档位",
  disabled = false,
  compact = false,
}: AutonomyModeCapsuleProps) {
  return (
    <div
      className="seg autonomy-capsule"
      role="radiogroup"
      aria-label={ariaLabel}
      data-autonomy-capsule="true"
    >
      {AUTONOMY_META.map((item) => {
        const active = value === item.mode;
        return (
          <button
            key={item.mode}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            data-autonomy-mode={item.mode}
            className={active ? "on" : ""}
            style={compact ? { padding: "0 8px", height: "24px", fontSize: "11.5px" } : undefined}
            title={item.hint}
            onClick={() => onChange(item.mode)}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

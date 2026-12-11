import { useEffect, useState } from "react";
import {
  DEFAULT_MAX_CARD_TOKENS,
  DEFAULT_SLICE_REVIEW_POLICY,
  type SliceReviewPolicy,
} from "@kiln/protocol/web";
import { DEFAULT_LIMITS } from "../../state/defaults";
import { useKilnStore } from "../../state/store";
import { KilnSelect } from "../KilnSelect";

const MIN_CARD_TOKENS = 50_000;

const SLICE_REVIEW_POLICY_OPTIONS: ReadonlyArray<{ value: SliceReviewPolicy; label: string }> = [
  { value: "final_only", label: "仅最终统一审查（默认）" },
  { value: "tiered_dedup", label: "分层去重（底座审 + 叶子合审）" },
  { value: "every_slice", label: "每片必审（干净合入免父审）" },
];

export function WorkflowTokenLimitControl() {
  const { store, state } = useKilnStore();
  const { limits, workflows } = state;
  const enabled = Boolean(limits.enforce_card_token_limit);
  const currentCap = limits.max_card_tokens ?? DEFAULT_MAX_CARD_TOKENS;
  const sliceReviewPolicy: SliceReviewPolicy =
    workflows.slice_review_policy ?? DEFAULT_SLICE_REVIEW_POLICY;

  const [inputText, setInputText] = useState<string>(String(currentCap));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setInputText(String(limits.max_card_tokens ?? DEFAULT_MAX_CARD_TOKENS));
  }, [limits.max_card_tokens]);

  const parsedVal = Number(inputText.trim());
  const isValidVal = Number.isFinite(parsedVal) && Math.trunc(parsedVal) >= MIN_CARD_TOKENS;
  const hasNumericDiff = isValidVal && Math.trunc(parsedVal) !== currentCap;

  const handleSliceReviewPolicyChange = async (nextVal: string): Promise<void> => {
    if (saving) return;
    const nextPolicy = nextVal as SliceReviewPolicy;
    if (nextPolicy === sliceReviewPolicy) return;
    setSaving(true);
    try {
      await store.saveSettingsSection("workflows", {
        ...state.workflows,
        slice_review_policy: nextPolicy,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (nextEnabled: boolean): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const nextCap = isValidVal ? Math.trunc(parsedVal) : currentCap;
      await store.saveSettingsSection("limits", {
        ...DEFAULT_LIMITS,
        ...state.limits,
        enforce_card_token_limit: nextEnabled,
        max_card_tokens: nextCap,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleApplyCap = async (): Promise<void> => {
    if (saving || !isValidVal) return;
    setSaving(true);
    try {
      const nextCap = Math.trunc(parsedVal);
      await store.saveSettingsSection("limits", {
        ...DEFAULT_LIMITS,
        ...state.limits,
        enforce_card_token_limit: true,
        max_card_tokens: nextCap,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className="wf-v7-token-limit-strip"
      aria-label="单卡 Token 软上限"
      data-wf-token-limit-control="true"
    >
      <div className="wf-v7-token-limit-left">
        <label className="switch">
          <input
            type="checkbox"
            aria-label="启用单卡 Token 软上限"
            checked={enabled}
            disabled={saving}
            onChange={(e) => void handleToggle((e.currentTarget as HTMLInputElement).checked)}
          />
          <span />
        </label>
        <span className="wf-v7-token-limit-title">单卡 Token 软上限</span>
        <span className="wf-v7-token-limit-hint">
          {enabled
            ? "新建任务与切片子卡均继承此上限；超限时暂停确认并自动补足额度"
            : "默认不限，避免切片子卡与多轮审查/顾问被预算提前中断"}
        </span>
      </div>

      <div className="wf-v7-token-limit-right">
        <span className="wf-v7-token-limit-title">切片审查</span>
        <KilnSelect
          className="select select-sm"
          ariaLabel="切片审查策略"
          disabled={saving}
          value={sliceReviewPolicy}
          options={SLICE_REVIEW_POLICY_OPTIONS}
          onChange={(val) => void handleSliceReviewPolicyChange(val)}
        />
        {enabled ? (
          <>
            <input
              type="number"
              className="input input-sm mono wf-v7-token-limit-input"
              aria-label="单卡 Token 软上限数值"
              min={MIN_CARD_TOKENS}
              step={500_000}
              value={inputText}
              disabled={saving}
              onChange={(e) => setInputText((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && hasNumericDiff) {
                  void handleApplyCap();
                }
              }}
            />
            <span className="wf-v7-token-limit-unit">tokens</span>
            {hasNumericDiff ? (
              <button
                type="button"
                className="btn btn-sm btn-light"
                disabled={saving || !isValidVal}
                onClick={() => void handleApplyCap()}
              >
                {saving ? "保存中…" : "应用"}
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}

import { DEFAULT_MAX_CARD_TOKENS, type LimitsConfig } from "@kiln/protocol/web";

export interface SettingsLimitsSectionProps {
  limitsDraft: LimitsConfig;
  onChangeDraft: (next: LimitsConfig) => void;
  onSave: () => void;
}

export function SettingsLimitsSection({
  limitsDraft,
  onChangeDraft,
  onSave,
}: SettingsLimitsSectionProps) {
  const numFields: Array<{
    key:
      | "max_concurrent_slots"
      | "max_waiting_wip"
      | "retries_per_stage"
      | "review_rounds"
      | "advisor_calls";
    label: string;
    desc: string;
    min: number;
  }> = [
    {
      key: "max_concurrent_slots",
      label: "同时运行的执行者槽位",
      desc: "超出的任务排队等待",
      min: 1,
    },
    {
      key: "max_waiting_wip",
      label: "等你决定的上限（注意力闸门）",
      desc: "达到上限时暂停拉起低优先级新任务；手动暂停不计入此上限",
      min: 1,
    },
    {
      key: "retries_per_stage",
      label: "单阶段自动重试次数（L0）",
      desc: "超过后唤醒异常研判 triage",
      min: 0,
    },
    {
      key: "review_rounds",
      label: "独立审查自动返工轮数（L1）",
      desc: "超过后先由异常研判核查事实，属技术取舍再唤起顾问",
      min: 0,
    },
    {
      key: "advisor_calls",
      label: "每张卡技术顾问调用上限（L2）",
      desc: "顾问仍无解就进入等你决定",
      min: 0,
    },
  ];

  const tokenLimitEnabled = Boolean(limitsDraft.enforce_card_token_limit);

  return (
    <>
      <div className="v7-settings-card">
        {numFields.map((f) => (
          <div key={f.key} className="setting-row">
            <div>
              <span>{f.label}</span>
              <p>{f.desc}</p>
            </div>
            <input
              type="number"
              className="input mono"
              aria-label={f.label}
              min={f.min}
              value={limitsDraft[f.key]}
              onChange={(e) => {
                const raw = Number((e.currentTarget as HTMLInputElement).value);
                if (Number.isFinite(raw)) {
                  onChangeDraft({
                    ...limitsDraft,
                    [f.key]: Math.max(f.min, Math.trunc(raw)),
                  });
                }
              }}
            />
          </div>
        ))}

        <div className="setting-row">
          <div>
            <span>启用单卡累计 Token 软上限</span>
            <p>
              默认关闭（不限制），避免切片子卡与多轮审查/顾问被软上限提前中断；也可在「工作流」顶部随时开关
            </p>
          </div>
          <label className="switch setting-chip-end">
            <input
              type="checkbox"
              aria-label="启用单卡累计 Token 软上限"
              checked={tokenLimitEnabled}
              onChange={(e) =>
                onChangeDraft({
                  ...limitsDraft,
                  enforce_card_token_limit: (e.currentTarget as HTMLInputElement).checked,
                })
              }
            />
            <span />
          </label>
        </div>

        {tokenLimitEnabled ? (
          <div className="setting-row">
            <div>
              <span>单卡累计 Token 软上限</span>
              <p>超过后触发软熔断进入等你决定；切片子卡继承同等单卡上限，不再按切片数均分缩水</p>
            </div>
            <input
              type="number"
              className="input mono"
              aria-label="单卡累计 Token 软上限"
              min={50_000}
              step={500_000}
              value={limitsDraft.max_card_tokens ?? DEFAULT_MAX_CARD_TOKENS}
              onChange={(e) => {
                const raw = Number((e.currentTarget as HTMLInputElement).value);
                if (Number.isFinite(raw)) {
                  onChangeDraft({
                    ...limitsDraft,
                    max_card_tokens: Math.max(50_000, Math.trunc(raw)),
                  });
                }
              }}
            />
          </div>
        ) : null}

        <div className="setting-row">
          <div>
            <span>P0 紧急任务允许临时多占 1 个执行槽</span>
            <p>插到队首立即启动，但不强杀正在运行的他卡阶段</p>
          </div>
          <label className="switch setting-chip-end">
            <input
              type="checkbox"
              aria-label="P0 紧急任务允许临时多占 1 个执行槽"
              checked={limitsDraft.p0_extra_slot}
              onChange={(e) =>
                onChangeDraft({
                  ...limitsDraft,
                  p0_extra_slot: (e.currentTarget as HTMLInputElement).checked,
                })
              }
            />
            <span />
          </label>
        </div>

        <div className="setting-row">
          <div>
            <span>高信号终态自动 AI 归因复盘</span>
            <p>
              默认关闭；0-Token
              确定性复盘始终自动落盘。开启后仅对失败、取消或发生返工/升级/验收打回的高信号任务自动唤起冷只读复盘分析
            </p>
          </div>
          <label className="switch setting-chip-end">
            <input
              type="checkbox"
              aria-label="高信号终态自动 AI 归因复盘"
              checked={Boolean(limitsDraft.auto_retro_high_signal)}
              onChange={(e) =>
                onChangeDraft({
                  ...limitsDraft,
                  auto_retro_high_signal: (e.currentTarget as HTMLInputElement).checked,
                })
              }
            />
            <span />
          </label>
        </div>
      </div>

      <h3 className="v7-section-head">USD 金额级预算熔断</h3>

      <div className="v7-settings-card">
        {(
          [
            {
              key: "max_card_cost_usd",
              label: "单卡默认 USD 消费上限",
              desc: "单张新任务默认继承的美元软/硬熔断阈值；留空不限",
            },
            {
              key: "daily_budget_usd",
              label: "全局每日 USD 预算上限",
              desc: "按本地自然日 00:00 起算；触顶后拦截新派发并等待审批追加",
            },
            {
              key: "monthly_budget_usd",
              label: "全局每月 USD 预算上限",
              desc: "按本地自然月 1 日起算；触顶后拦截新派发并等待审批追加",
            },
          ] as const
        ).map((bf) => (
          <div key={bf.key} className="setting-row">
            <div>
              <span>{bf.label}</span>
              <p>{bf.desc}</p>
            </div>
            <input
              type="number"
              step="0.01"
              min={0.01}
              placeholder="不限制"
              className="input mono"
              aria-label={bf.label}
              value={limitsDraft[bf.key] ?? ""}
              onChange={(e) => {
                const rawStr = (e.currentTarget as HTMLInputElement).value.trim();
                const next = { ...limitsDraft };
                if (!rawStr) {
                  delete next[bf.key];
                } else {
                  const val = Number(rawStr);
                  if (Number.isFinite(val) && val > 0) {
                    next[bf.key] = val;
                  }
                }
                onChangeDraft(next);
              }}
            />
          </div>
        ))}

        <div className="setting-row">
          <div>
            <span>预算软预警触发比例（%）</span>
            <p>达到阈值（默认 80%）时按日/月/卡去重推送提醒，不中断当前运行</p>
          </div>
          <input
            type="number"
            min={10}
            max={99}
            step={1}
            className="input mono"
            aria-label="预算软预警触发比例"
            value={Math.round((limitsDraft.budget_soft_warning_ratio ?? 0.8) * 100)}
            onChange={(e) => {
              const raw = Number((e.currentTarget as HTMLInputElement).value);
              if (Number.isFinite(raw)) {
                const clamped = Math.min(99, Math.max(10, Math.round(raw)));
                onChangeDraft({
                  ...limitsDraft,
                  budget_soft_warning_ratio: Number((clamped / 100).toFixed(2)),
                });
              }
            }}
          />
        </div>

        <div className="setting-row">
          <div>
            <span>包月订阅 Provider 不计入 USD 硬熔断</span>
            <p>开启后仅按量 API Provider 计入金额预算，避免包月 CLI 估算费用误触发硬停</p>
          </div>
          <label className="switch setting-chip-end">
            <input
              type="checkbox"
              aria-label="包月订阅 Provider 不计入 USD 硬熔断"
              checked={Boolean(limitsDraft.budget_exclude_subscription_providers)}
              onChange={(e) =>
                onChangeDraft({
                  ...limitsDraft,
                  budget_exclude_subscription_providers: (e.currentTarget as HTMLInputElement)
                    .checked,
                })
              }
            />
            <span />
          </label>
        </div>
      </div>

      <h3 className="v7-section-head">无人值守看门狗（Witness）</h3>

      <div className="v7-settings-card">
        <div className="setting-row">
          <div>
            <span>Run 心跳停滞静默阈值（秒）</span>
            <p>
              当运行中任务超过阈值无新事件时触发一次软告警与探活；若进程已退出或静默达 2
              倍阈值，将自动中止并按阶段重入/转顾问；设为 0 可关闭巡检（默认 600 秒）
            </p>
          </div>
          <input
            type="number"
            min={0}
            max={86400}
            step={10}
            placeholder="600"
            className="input mono"
            aria-label="Run 心跳停滞静默阈值（秒）"
            value={limitsDraft.stall_timeout_sec ?? 600}
            onChange={(e) => {
              const rawStr = (e.currentTarget as HTMLInputElement).value.trim();
              const next = { ...limitsDraft };
              if (!rawStr) {
                delete next.stall_timeout_sec;
              } else {
                const val = Math.round(Number(rawStr));
                if (Number.isFinite(val) && val >= 0 && val <= 86400) {
                  next.stall_timeout_sec = val;
                }
              }
              onChangeDraft(next);
            }}
          />
        </div>
      </div>

      <div className="v7-settings-actions">
        <button type="button" className="btn btn-light" onClick={onSave}>
          保存
        </button>
      </div>
    </>
  );
}

import type { WorkflowsConfig } from "@kiln/protocol/web";
import type { AgentDescriptorInfo, ProviderRuntimeStatus, ProvidersConfig } from "../../api/types";
import { CpuIcon } from "../Icons";
import { ProviderAvatar } from "../ProviderAvatar";
import { STAGE_META } from "../workflowMeta";
import { fmtUsd } from "../../state/format";
import { planSingleProviderWorkflowInit } from "../../state/readiness";

export interface WorkflowPoolStripProps {
  visibleProviders: readonly ProviderRuntimeStatus[];
  quotaBudgetByProvider: Map<string, number>;
  draft: WorkflowsConfig;
  agents: readonly AgentDescriptorInfo[];
  customModelsByProvider: Map<string, string[]>;
  providersConfig: ProvidersConfig | null;
  providerStatuses: readonly ProviderRuntimeStatus[];
  authMode: "local" | "remote";
  batchPreviewOpen: boolean;
  batchSaveBusy: boolean;
  saveBusy: boolean;
  onToggleBatchPreview: () => void;
  onCloseBatchPreview: () => void;
  onSaveBatchPlan: (nextWorkflows: WorkflowsConfig) => Promise<void>;
  onManageProviders: () => void;
}

export function WorkflowPoolStrip({
  visibleProviders,
  quotaBudgetByProvider,
  draft,
  agents,
  customModelsByProvider,
  providersConfig,
  providerStatuses,
  authMode,
  batchPreviewOpen,
  batchSaveBusy,
  saveBusy,
  onToggleBatchPreview,
  onCloseBatchPreview,
  onSaveBatchPlan,
  onManageProviders,
}: WorkflowPoolStripProps) {
  const readyProviders = visibleProviders.filter((p) => p.status === "ready");
  const readyCount = readyProviders.length;
  const singleReadyProvider = readyProviders.length === 1 ? readyProviders[0]! : null;
  const batchPlan = singleReadyProvider
    ? planSingleProviderWorkflowInit({
        providerId: singleReadyProvider.provider_id,
        workflows: draft,
        agents,
        customModels: customModelsByProvider.get(singleReadyProvider.provider_id) ?? [],
        providersConfig,
        providerStatuses,
      })
    : null;
  const batchActionCount = batchPlan
    ? batchPlan.bindableKeys.length + batchPlan.repairedKeys.length
    : 0;
  const hasBatchActions = Boolean(
    batchPlan && (batchActionCount > 0 || batchPlan.hasSingleProviderCollision),
  );

  return (
    <div className="wf-pool-bar wf-v7-pool-strip">
      <div className="wf-pool-meta wf-v7-pool-meta">
        <CpuIcon />
        <span>
          {readyCount === 0
            ? visibleProviders.length > 0
              ? `订阅池 (0 个可用 · 共 ${visibleProviders.length} 项)`
              : "订阅池 (0 个可用)"
            : `订阅池 (${readyCount} 个可用)`}
        </span>
        {singleReadyProvider && batchPlan && hasBatchActions ? (
          <button
            type="button"
            className="btn btn-sm btn-light"
            data-batch-bind-btn="true"
            onClick={onToggleBatchPreview}
          >
            {batchPlan.repairedKeys.length > 0 && batchPlan.bindableKeys.length === 0
              ? `一键修复失效绑定 (${batchPlan.repairedKeys.length})`
              : batchActionCount > 0
                ? `一键补齐/修复核心阶段 (${batchActionCount})`
                : "一键消除单底座审查撞车"}
          </button>
        ) : null}
        {authMode === "local" ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={onManageProviders}>
            管理 Providers
          </button>
        ) : null}
      </div>

      {visibleProviders.length === 0 ? (
        <div className="wf-v7-pool-empty">
          暂无可用本机订阅，请到「设置 → Providers 订阅底座」检查 CLI。
        </div>
      ) : (
        <div className="wf-pool-tiles wf-v7-pool-tiles">
          {visibleProviders.map((p) => {
            const isCooldown = p.status === "cooldown";
            const isDown = p.status === "unavailable" || p.status === "auth_required";
            const softBudget = quotaBudgetByProvider.get(p.provider_id);
            const localCost = p.local_window_cost_usd ?? 0;

            let labelRight = "无官方余额接口";
            let barCls = "acc";
            let pct = 0;

            if (isCooldown) {
              labelRight = p.cooldown_until ? `429 冷却至 ${p.cooldown_until}` : "429 冷却中";
              barCls = "bad";
              pct = 100;
            } else if (isDown) {
              labelRight = p.status === "auth_required" ? "需登录认证" : "未就绪";
              barCls = "bad";
            } else if (p.native_quota) {
              pct = Math.max(0, Math.min(100, Math.round(p.native_quota.used_percent)));
              barCls = pct >= 85 ? "bad" : pct >= 60 ? "warn" : "acc";
              labelRight = `官方窗口 ${pct}%`;
            } else if (softBudget && softBudget > 0) {
              pct = Math.min(100, Math.round((localCost / softBudget) * 100));
              barCls = pct >= 85 ? "bad" : pct >= 60 ? "warn" : "acc";
              labelRight = `今日折算 ${fmtUsd(localCost)}`;
            }

            const diagSummary =
              p.status === "ready"
                ? "就绪"
                : p.status === "auth_required"
                  ? "需登录"
                  : p.status === "cooldown"
                    ? "429 冷却"
                    : p.version
                      ? "未就绪"
                      : "CLI 未装";

            return (
              <div
                key={p.provider_id}
                data-provider-tile={p.provider_id}
                className={`wf-ptile wf-v7-ptile ${isCooldown ? "limited" : ""}`}
                title={`${p.label} · ${labelRight}`}
              >
                <ProviderAvatar providerId={p.provider_id} />
                <div className="wf-ptile-info wf-v7-ptile-info">
                  <div className="wf-ptile-top wf-v7-ptile-top">
                    <b>{p.label}</b>
                    <span className={isCooldown || isDown ? "bad-txt" : "wf-v7-ptile-stat"}>
                      {labelRight}
                    </span>
                    <span className="wf-v7-ptile-diag" data-provider-diag={p.provider_id}>
                      {diagSummary}
                    </span>
                  </div>
                  <div className="meter wf-v7-meter">
                    <i className={barCls} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {batchPreviewOpen && singleReadyProvider && batchPlan && hasBatchActions ? (
        <div className="wf-v7-batch-preview" data-batch-bind-preview="true">
          <div className="wf-v7-batch-copy">
            <b>
              预览批量绑定（使用唯一就绪订阅：{singleReadyProvider.label} /{" "}
              <span className="mono">{batchPlan.model}</span>）
            </b>
            <div className="wf-v7-batch-sub">
              {batchActionCount > 0
                ? `${
                    batchPlan.bindableKeys.length > 0
                      ? `补齐 ${batchPlan.bindableKeys.length} 个未绑定阶段（${batchPlan.bindableKeys.map((k) => STAGE_META[k].title).join("、")}）`
                      : ""
                  }${
                    batchPlan.bindableKeys.length > 0 && batchPlan.repairedKeys.length > 0
                      ? "，"
                      : ""
                  }${
                    batchPlan.repairedKeys.length > 0
                      ? `修复 ${batchPlan.repairedKeys.length} 个失效默认绑定（${batchPlan.repairedKeys.map((k) => STAGE_META[k].title).join("、")}）`
                      : ""
                  }（有效自定义绑定保持不变）。`
                : "全部兼容阶段均已有有效绑定（将保留现有自定义绑定）。"}
            </div>
            {batchPlan.skippedStages.length > 0 ? (
              <div className="wf-v7-batch-sub" data-batch-bind-skipped="true">
                以下阶段因底座能力限制跳过绑定：
                {batchPlan.skippedStages
                  .map((item) => `${STAGE_META[item.key].title}（${item.reason}）`)
                  .join("；")}
              </div>
            ) : null}
            {batchPlan.willDisableHeteroReview ? (
              <div className="wf-v7-batch-sub" data-batch-bind-hetero="true">
                将同步关闭「异构审查强制避让」，避免单底座在实施与审查阶段撞模型。
              </div>
            ) : null}
          </div>
          <div className="wf-v7-batch-actions">
            <button
              type="button"
              className="btn btn-sm btn-light"
              disabled={batchSaveBusy || saveBusy}
              onClick={() => void onSaveBatchPlan(batchPlan.nextWorkflows)}
            >
              {batchSaveBusy ? "绑定并保存中…" : "确认绑定并保存"}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={batchSaveBusy}
              onClick={onCloseBatchPreview}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

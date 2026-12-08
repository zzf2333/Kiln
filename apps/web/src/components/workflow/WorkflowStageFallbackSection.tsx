import type { WorkflowBindingKey, WorkflowsConfig } from "@kiln/protocol/web";
import type { AgentDescriptorInfo, ProviderRuntimeStatus } from "../../api/types";
import { ArrowUpIcon, CloseIcon, PlusIcon } from "../Icons";
import { KilnSelect } from "../KilnSelect";
import { ProviderAvatar } from "../ProviderAvatar";
import { STAGE_META, modelsForProvider } from "../workflowMeta";

export function WorkflowStageFallbackSection({
  bindingKey,
  draft,
  agents,
  providerChoices,
  statusByProvider,
  customModelsByProvider,
  modelDisabled,
  sharedScopeNote,
  fbAddProvider,
  fbAddModel,
  pendingConfirmFullAccessKey,
  onSetFbAddProvider,
  onSetFbAddModel,
  onSetPendingConfirmFullAccessKey,
  onMutateDraft,
}: {
  bindingKey: WorkflowBindingKey;
  draft: WorkflowsConfig;
  agents: readonly AgentDescriptorInfo[];
  providerChoices: ReadonlyArray<{
    id: string;
    label: string;
    status: ProviderRuntimeStatus["status"];
  }>;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  customModelsByProvider: Map<string, string[]>;
  modelDisabled: boolean;
  sharedScopeNote?: string;
  fbAddProvider: string;
  fbAddModel: string;
  pendingConfirmFullAccessKey: WorkflowBindingKey | null;
  onSetFbAddProvider: (val: string) => void;
  onSetFbAddModel: (val: string) => void;
  onSetPendingConfirmFullAccessKey: (key: WorkflowBindingKey | null) => void;
  onMutateDraft: (updater: (prev: WorkflowsConfig) => WorkflowsConfig) => void;
}) {
  const key = bindingKey;
  const meta = STAGE_META[key];
  const fallbacks = draft.stage_fallbacks[key] ?? [];
  const activeFbProvider = fbAddProvider || providerChoices[0]?.id || "codex";
  const fbModels = modelsForProvider(activeFbProvider, agents, customModelsByProvider);
  const activeFbModel =
    fbAddModel && fbModels.includes(fbAddModel) ? fbAddModel : (fbModels[0] ?? "");
  const allowFullAccess = Boolean(draft.allow_full_access_fallback[key]);

  return (
    <div className="wf-v7-insp-quiet">
      {sharedScopeNote ? (
        <div className="insp-sec">
          <p className="wf-v7-insp-note">{sharedScopeNote}</p>
        </div>
      ) : null}
      <div className="insp-sec">
        <div className="insp-h">
          <span>备选接棒（限流或避让时切换）</span>
          <span className="sp" />
          <span className="mono">{fallbacks.length} 级</span>
        </div>
        {fallbacks.length > 0 ? (
          <div className="chain">
            {fallbacks.map((fb, idx) => (
              <div key={`${fb.provider}-${fb.model}-${idx}`} className="chain-item">
                <span className="chain-ord">{idx + 1}</span>
                <ProviderAvatar providerId={fb.provider} />
                <span className="chain-prov">
                  {statusByProvider.get(fb.provider)?.label ?? fb.provider}
                </span>
                <span className="mono">{fb.model}</span>
                <span className="sp" />
                {idx > 0 ? (
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={modelDisabled}
                    aria-label={`上移备选 ${fb.model}`}
                    onClick={() => {
                      const next = [...fallbacks];
                      const [item] = next.splice(idx, 1);
                      next.splice(idx - 1, 0, item!);
                      onMutateDraft((prev) => ({
                        ...prev,
                        stage_fallbacks: { ...prev.stage_fallbacks, [key]: next },
                      }));
                    }}
                  >
                    <ArrowUpIcon />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="icon-btn"
                  disabled={modelDisabled}
                  aria-label={`移除备选 ${fb.model}`}
                  onClick={() =>
                    onMutateDraft((prev) => ({
                      ...prev,
                      stage_fallbacks: {
                        ...prev.stage_fallbacks,
                        [key]: fallbacks.filter((_, i) => i !== idx),
                      },
                    }))
                  }
                >
                  <CloseIcon />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="wf-v7-insp-note">
            当前未添加备选（仅在 429 限流或异构避让时按顺序接棒）
          </div>
        )}
        <div className="chain-add">
          <KilnSelect
            className="select select-sm"
            ariaLabel="备选 Provider"
            disabled={modelDisabled}
            value={activeFbProvider}
            options={providerChoices.map((p) => ({ value: p.id, label: p.label }))}
            onChange={(p) => {
              onSetFbAddProvider(p);
              const ms = modelsForProvider(p, agents, customModelsByProvider);
              onSetFbAddModel(ms[0] ?? "");
            }}
          />
          <KilnSelect
            className="select select-sm mono"
            ariaLabel="备选模型"
            disabled={modelDisabled}
            value={activeFbModel}
            options={fbModels.map((m) => ({ value: m, label: m }))}
            onChange={onSetFbAddModel}
          />
          <button
            type="button"
            className="btn btn-sm wf-v7-icon-square-btn"
            aria-label="添加备选"
            disabled={modelDisabled || !activeFbProvider || !activeFbModel}
            onClick={() =>
              onMutateDraft((prev) => ({
                ...prev,
                stage_fallbacks: {
                  ...prev.stage_fallbacks,
                  [key]: [
                    ...fallbacks,
                    { provider: activeFbProvider, model: activeFbModel, effort: "medium" },
                  ],
                },
              }))
            }
          >
            <PlusIcon />
          </button>
        </div>
      </div>

      <div className="insp-sec">
        <div className="wf-v7-switch-row">
          <div>
            <div className="wf-v7-sub-heading">允许全权兜底</div>
            <div className="wf-v7-insp-note">仅当 Provider 仅暴露 full-access 时显式放行</div>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              aria-label="允许全权兜底"
              disabled={modelDisabled}
              checked={allowFullAccess}
              onChange={(e) => {
                if (modelDisabled) return;
                const checked = (e.currentTarget as HTMLInputElement).checked;
                if (checked) {
                  onSetPendingConfirmFullAccessKey(key);
                } else {
                  onSetPendingConfirmFullAccessKey(null);
                  onMutateDraft((prev) => ({
                    ...prev,
                    allow_full_access_fallback: {
                      ...prev.allow_full_access_fallback,
                      [key]: false,
                    },
                  }));
                }
              }}
            />
            <span />
          </label>
        </div>
        {pendingConfirmFullAccessKey === key && !modelDisabled ? (
          <div className="confirm-bar" role="alertdialog" aria-label="确认开启全权兜底">
            <p>仅为「{meta.title}」启用 full-access 兜底？</p>
            <div className="wf-v7-btn-row">
              <button
                type="button"
                className="btn btn-light btn-sm"
                onClick={() => {
                  onMutateDraft((prev) => ({
                    ...prev,
                    allow_full_access_fallback: {
                      ...prev.allow_full_access_fallback,
                      [key]: true,
                    },
                  }));
                  onSetPendingConfirmFullAccessKey(null);
                }}
              >
                确认开启
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onSetPendingConfirmFullAccessKey(null)}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

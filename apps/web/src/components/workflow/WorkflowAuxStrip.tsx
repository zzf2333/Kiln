import type { WorkflowBindingKey, WorkflowNodeBinding, WorkflowsConfig } from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../../api/types";
import { STAGE_META, type SelectedTarget } from "../workflowMeta";
import { WorkflowBindingChip } from "./WorkflowBindingChip";

export function WorkflowAdvisorOverhead({
  advisorDisabled,
  advisorBinding,
  selected,
  statusByProvider,
  onSelectAdvisor,
}: {
  advisorDisabled: boolean;
  advisorBinding: WorkflowNodeBinding | undefined;
  selected: SelectedTarget | null;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  onSelectAdvisor: () => void;
}) {
  return (
    <div className="wf-v7-advisor-band">
      <div className="wf-v7-advisor-slot">
        <button
          type="button"
          data-wf-node="advisor"
          data-stage-node="advisor"
          className={`wf-dock-card wf-v7-advisor-node ${selected?.kind === "stage" && selected.key === "advisor" ? "on" : ""} ${advisorDisabled ? "is-disabled" : ""}`}
          onClick={onSelectAdvisor}
        >
          <div className="wf-node-head wf-v7-node-head">
            <span className={`wf-v7-adv-dot ${advisorDisabled ? "is-off" : "is-on"}`} />
            <span className="wf-node-title">技术顾问</span>
            <span className="wf-badge ask">顾问</span>
            <span className="wf-perm-pill ro">只读</span>
            {advisorDisabled ? <span className="wf-v7-meta-tag">已停用</span> : null}
          </div>
          <div className="wf-node-body wf-v7-adv-body">
            {advisorDisabled ? (
              <span className="wf-v7-node-empty">已停用 · 技术分歧直接升级人类确认</span>
            ) : (
              <WorkflowBindingChip
                binding={advisorBinding}
                fallbackText="未配置顾问模型"
                statusByProvider={statusByProvider}
              />
            )}
          </div>
        </button>

        <div className="wf-advisor-bridge wf-v7-advisor-bridge" aria-hidden="true">
          <svg className="wf-advisor-bridge-svg" viewBox="0 0 36 28">
            <line x1="18" y1="2" x2="18" y2="26" className="wf-advisor-rail" />
            <line x1="18" y1="2" x2="18" y2="26" className="wf-advisor-stream" />
            <line x1="18" y1="2" x2="18" y2="26" pathLength={100} className="wf-advisor-pulse" />
            <circle cx="18" cy="3" r="2.6" className="wf-advisor-dot" />
            <circle cx="18" cy="25" r="2.6" className="wf-advisor-dot" />
          </svg>
          <span className="wf-advisor-tag">随时介入</span>
        </div>
      </div>

      <span className="wf-v7-redline-hint mono">五条人类硬红线守卫 · 常规分歧顾问自决</span>
    </div>
  );
}

export function WorkflowAuxStrip({
  draft,
  selected,
  statusByProvider,
  getEffectiveStageBinding,
  onSelect,
}: {
  draft: WorkflowsConfig;
  selected: SelectedTarget | null;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  getEffectiveStageBinding: (key: WorkflowBindingKey) => {
    binding: WorkflowNodeBinding | undefined;
    inheritedFrom: WorkflowBindingKey | null;
  };
  onSelect: (target: SelectedTarget) => void;
}) {
  return (
    <section className="wf-v7-aux-strip" aria-label="低频辅助继承台账">
      <div className="wf-v7-aux-head">
        <span className="wf-v7-aux-title">低频辅助（自动继承技术顾问）</span>
        <span className="mono wf-v7-aux-count">3 项 · 点按覆盖单步模型</span>
      </div>
      <div className="wf-v7-aux-grid">
        {(["triage", "resolver", "retro"] as const).map((k) => {
          const info = STAGE_META[k];
          const res = getEffectiveStageBinding(k);
          const isSel = selected?.kind === "stage" && selected.key === k;
          const provLabel = res.binding
            ? (statusByProvider.get(res.binding.provider)?.label ?? res.binding.provider)
            : null;
          return (
            <button
              key={k}
              type="button"
              data-wf-node={k}
              data-stage-node={k}
              className={`wf-aux-row wf-v7-aux-cell ${isSel ? "on" : ""}`}
              onClick={() => onSelect({ kind: "stage", key: k })}
            >
              <div className="wf-aux-top">
                <b>{info.title}</b>
                <span className="wf-perm-pill ro">{info.permLabel}</span>
              </div>
              <div className="wf-aux-sub">
                {!draft.stage_bindings[k] && res.inheritedFrom ? (
                  <span className="wf-aux-inherit wf-v7-aux-inherit">
                    自动继承 {STAGE_META[res.inheritedFrom].title}
                    {res.binding ? ` · ${res.binding.model}` : ""}
                  </span>
                ) : res.binding ? (
                  <span className="mono wf-v7-aux-model" title={res.binding.model}>
                    {provLabel} / {res.binding.model}
                  </span>
                ) : (
                  <span className="wf-v7-node-empty">待绑定</span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

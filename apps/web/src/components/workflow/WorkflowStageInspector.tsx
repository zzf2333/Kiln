import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type WorkflowAtomicNode,
  type WorkflowBindingKey,
  type WorkflowBlueprint,
  type WorkflowLoopNode,
  type WorkflowNodeBinding,
  type WorkflowsConfig,
} from "@kiln/protocol/web";
import type { AgentDescriptorInfo, ProviderRuntimeStatus } from "../../api/types";
import { CloseIcon, CpuIcon, ShieldIcon } from "../Icons";
import { KilnSelect } from "../KilnSelect";
import {
  INHERITED_KEYS,
  STAGE_META,
  isFullAccessOnlyAgent,
  modelsForProvider,
  withStageBindingUpdated,
  type SelectedTarget,
} from "../workflowMeta";
import { WorkflowCustomNodeSection, type CustomNodeLocInfo } from "./WorkflowCustomNodeSection";
import { WorkflowStageFallbackSection } from "./WorkflowStageFallbackSection";
import { WorkflowStageStrategySection } from "./WorkflowStageStrategySection";

export interface WorkflowStageInspectorProps {
  bindingKey: WorkflowBindingKey;
  customNodeInfo?: CustomNodeLocInfo;
  draft: WorkflowsConfig;
  displayBlueprint: WorkflowBlueprint;
  loopNode: WorkflowLoopNode | null;
  agents: readonly AgentDescriptorInfo[];
  providerChoices: ReadonlyArray<{
    id: string;
    label: string;
    status: ProviderRuntimeStatus["status"];
  }>;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  customModelsByProvider: Map<string, string[]>;
  defaultProviderId: string;
  reviewStatus: {
    warning?: string;
  };
  customModelDraft: string;
  fbAddProvider: string;
  fbAddModel: string;
  pendingConfirmFullAccessKey: WorkflowBindingKey | null;
  getEffectiveStageBinding: (key: WorkflowBindingKey) => {
    binding: WorkflowNodeBinding | undefined;
    inheritedFrom: WorkflowBindingKey | null;
  };
  onSetCustomModelDraft: (val: string) => void;
  onSetFbAddProvider: (val: string) => void;
  onSetFbAddModel: (val: string) => void;
  onSetPendingConfirmFullAccessKey: (key: WorkflowBindingKey | null) => void;
  onMutateDraft: (updater: (prev: WorkflowsConfig) => WorkflowsConfig) => void;
  onMutateActiveTemplate: (updater: (bp: WorkflowBlueprint) => WorkflowBlueprint) => void;
  onToggleAdvisorEnabled: (enabled: boolean) => void;
  onSelect: (target: SelectedTarget | null) => void;
  onClose: () => void;
}

export function WorkflowStageInspector({
  bindingKey,
  customNodeInfo,
  draft,
  displayBlueprint,
  loopNode,
  agents,
  providerChoices,
  statusByProvider,
  customModelsByProvider,
  defaultProviderId,
  reviewStatus,
  customModelDraft,
  fbAddProvider,
  fbAddModel,
  pendingConfirmFullAccessKey,
  getEffectiveStageBinding,
  onSetCustomModelDraft,
  onSetFbAddProvider,
  onSetFbAddModel,
  onSetPendingConfirmFullAccessKey,
  onMutateDraft,
  onMutateActiveTemplate,
  onToggleAdvisorEnabled,
  onSelect,
  onClose,
}: WorkflowStageInspectorProps) {
  const key = bindingKey;
  const meta = STAGE_META[key];
  const customNode = customNodeInfo?.node;
  const isCustom = Boolean(customNode);
  const { binding: directOrInherited, inheritedFrom } = getEffectiveStageBinding(key);

  const activeBinding: WorkflowNodeBinding | undefined = isCustom
    ? customNode!.binding
    : draft.stage_bindings[key];
  const displayBinding = activeBinding ?? directOrInherited;
  const currentProvider = displayBinding?.provider ?? defaultProviderId;
  const currentModel = displayBinding?.model ?? "";
  const currentEffort = displayBinding?.effort ?? "medium";

  const candidateChoices = meta.interactive
    ? providerChoices.filter((p) => {
        const ag = agents.find((a) => a.id === p.id || a.backendId === p.id);
        return !ag || ag.capabilities.interactiveChat;
      })
    : providerChoices;

  const currentAgentObj = agents.find(
    (a) => a.id === currentProvider || a.backendId === currentProvider,
  );
  const currentModels = modelsForProvider(
    currentProvider,
    agents,
    customModelsByProvider,
    currentModel ? [currentModel] : [],
  );

  const isNonMcpInteractive =
    Boolean(meta.interactive) &&
    Boolean(currentAgentObj) &&
    currentAgentObj!.capabilities.interactiveChat &&
    !currentAgentObj!.capabilities.mcpInjection;
  const fullAccessOnly = isFullAccessOnlyAgent(currentAgentObj);
  const allowFullAccess = Boolean(draft.allow_full_access_fallback[key]);
  const advisorEnabled = draft.disabled_stages?.advisor !== true;
  const modelDisabled = key === "advisor" && !isCustom && !advisorEnabled;

  const updateBinding = (patch: Partial<WorkflowNodeBinding>): void => {
    if (isCustom && customNodeInfo) {
      const nextBinding: WorkflowNodeBinding = {
        provider: customNode!.binding?.provider ?? currentProvider,
        model: customNode!.binding?.model ?? (currentModel || "default"),
        effort: customNode!.binding?.effort ?? currentEffort,
        ...patch,
      };
      onMutateActiveTemplate((bp) => {
        const updateNode = (s: WorkflowAtomicNode): WorkflowAtomicNode =>
          s.kind === "agent" ? { ...s, binding: nextBinding } : s;
        const targetLoc = customNodeInfo.loc;
        if (targetLoc.scope === "top") {
          return {
            ...bp,
            steps: bp.steps.map((s, idx) =>
              idx === targetLoc.index && s.kind !== "loop" ? updateNode(s) : s,
            ),
          };
        }
        return {
          ...bp,
          steps: bp.steps.map((s, idx) => {
            if (idx !== targetLoc.loopIndex || s.kind !== "loop") return s;
            return {
              ...s,
              steps: s.steps.map((inner, ii) =>
                ii === targetLoc.innerIndex ? updateNode(inner) : inner,
              ),
            };
          }),
        };
      });
      return;
    }

    const nextBinding: WorkflowNodeBinding = {
      provider: activeBinding?.provider ?? currentProvider,
      model: activeBinding?.model ?? (currentModels[0] || "default"),
      effort: activeBinding?.effort ?? currentEffort,
      ...patch,
    };
    onMutateDraft((prev) => withStageBindingUpdated(prev, key, nextBinding));
  };

  const canInherit = INHERITED_KEYS.has(key) && !isCustom;
  const isInheritedNow = canInherit && !activeBinding && Boolean(inheritedFrom);

  return (
    <aside className="inspector wf-v7-inspector" aria-label="步骤检查器">
      <div className="insp-sec">
        <div className="role-head">
          <span className={`wf-perm-pill ${meta.permTone}`}>
            {isCustom
              ? customNode!.stage === "implement"
                ? "工作区可写"
                : "只读"
              : meta.permLabel}
          </span>
          <h2 className="wf-v7-insp-title">
            {isCustom ? customNode!.label || "自定义步骤" : meta.title}
          </h2>
          <span className="sp" />
          <span className="mono wf-v7-insp-key">{isCustom ? customNode!.stage : key}</span>
          <button
            type="button"
            className="icon-btn wf-v7-drawer-close"
            aria-label="关闭编辑面板"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
        <p className="wf-v7-insp-desc">
          {isCustom ? "插入到主工作流中的独立节点（每步可自由复用相同或不同模型）" : meta.subtitle}
        </p>

        {isInheritedNow ? (
          <div className="kernel-box">
            当前自动继承「{STAGE_META[inheritedFrom!].title}」的模型；调整下方即单独覆写
          </div>
        ) : canInherit && activeBinding ? (
          <div className="wf-v7-row-end">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() =>
                onMutateDraft((prev) => {
                  const next = { ...prev.stage_bindings };
                  delete next[key];
                  return { ...prev, stage_bindings: next };
                })
              }
            >
              恢复继承技术顾问
            </button>
          </div>
        ) : null}

        {isNonMcpInteractive ? (
          <div className="wf-v7-insp-note">无 MCP 模式：自动通过结构化补丁同步草稿/契约</div>
        ) : null}

        {fullAccessOnly && !allowFullAccess ? (
          <div className="warn-line wf-v7-insp-alert" role="alert">
            仅暴露 full-access，默认拦截派发，需先开启下方「允许全权兜底」
          </div>
        ) : null}
      </div>

      {key === "advisor" && !isCustom ? (
        <div className="insp-sec">
          <div className="insp-h">
            <ShieldIcon />
            <span>技术顾问旁路主权</span>
          </div>
          <label className="rule wf-v7-switch-row">
            <span>启用技术顾问旁路</span>
            <span className="switch">
              <input
                type="checkbox"
                aria-label="启用技术顾问旁路"
                checked={advisorEnabled}
                onChange={(e) =>
                  onToggleAdvisorEnabled((e.currentTarget as HTMLInputElement).checked)
                }
              />
              <span />
            </span>
          </label>
          <p className="wf-v7-insp-note">
            {advisorEnabled
              ? "遇技术分歧、门禁反复失败或环路阻塞时只读裁决；低频辅助阶段默认继承顾问模型。"
              : "已停用技术顾问：常规技术分歧将不再自动会诊，直接升级人类确认。"}
          </p>
        </div>
      ) : null}

      {isCustom && customNodeInfo ? (
        <WorkflowCustomNodeSection
          customNodeInfo={customNodeInfo}
          displayBlueprint={displayBlueprint}
          onMutateActiveTemplate={onMutateActiveTemplate}
          onSelect={onSelect}
        />
      ) : null}

      <div className={`insp-sec ${modelDisabled ? "is-dimmed" : ""}`}>
        <div className="insp-h">
          <CpuIcon />
          <span>主订阅与模型</span>
        </div>
        <div className="primary-grid">
          <KilnSelect
            className="select select-sm"
            ariaLabel="主订阅 Provider"
            disabled={modelDisabled}
            value={currentProvider}
            options={[
              ...candidateChoices.map((p) => ({ value: p.id, label: p.label })),
              ...(!candidateChoices.some((p) => p.id === currentProvider)
                ? [{ value: currentProvider, label: `${currentProvider}（当前）` }]
                : []),
            ]}
            onChange={(nextProv) => {
              const nextModels = modelsForProvider(nextProv, agents, customModelsByProvider);
              updateBinding({
                provider: nextProv,
                model: nextModels[0] ?? "default",
                effort: currentEffort,
              });
            }}
          />
          <KilnSelect
            className="select select-sm"
            ariaLabel="推理档位"
            disabled={modelDisabled}
            value={currentEffort}
            options={REASONING_EFFORTS.map((eff) => ({ value: eff, label: eff }))}
            onChange={(nextEffort) => updateBinding({ effort: nextEffort as ReasoningEffort })}
          />
          <KilnSelect
            className="select select-sm mono wf-v7-span-all"
            ariaLabel="主模型"
            disabled={modelDisabled}
            value={currentModel}
            options={
              currentModels.length === 0
                ? [{ value: currentModel || "", label: currentModel || "请选择模型" }]
                : [
                    ...(!currentModel ? [{ value: "", label: "请选择模型" }] : []),
                    ...currentModels.map((m) => ({ value: m, label: m })),
                  ]
            }
            onChange={(nextModel) => updateBinding({ model: nextModel })}
          />
          <div className="wf-v7-custom-model-row">
            <input
              className="input input-sm mono"
              aria-label="手动指定模型 ID"
              disabled={modelDisabled}
              placeholder="或输入自定义模型 ID 回车应用"
              value={customModelDraft}
              onChange={(e) => onSetCustomModelDraft((e.currentTarget as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && customModelDraft.trim()) {
                  e.preventDefault();
                  updateBinding({ model: customModelDraft.trim() });
                  onSetCustomModelDraft("");
                }
              }}
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={modelDisabled || !customModelDraft.trim()}
              onClick={() => {
                if (!customModelDraft.trim()) return;
                updateBinding({ model: customModelDraft.trim() });
                onSetCustomModelDraft("");
              }}
            >
              应用
            </button>
          </div>
        </div>

        {currentProvider === "pi" &&
        (key === "research" || key === "plan" || key === "review" || key === "advisor") ? (
          <p className="wf-v7-insp-note" data-pi-readonly-hint="true">
            Pi 只读阶段将按文本回执兜底协议运行（由内核从最终回复中校验并落盘
            RECEIPT.md）；若模型未输出合规 YAML frontmatter 导致失败，建议切换至支持 MCP
            写入的底座。
          </p>
        ) : null}
      </div>

      {!isCustom ? (
        <WorkflowStageStrategySection
          bindingKey={key}
          draft={draft}
          displayBlueprint={displayBlueprint}
          loopNode={loopNode}
          reviewWarning={reviewStatus.warning}
          onMutateDraft={onMutateDraft}
          onMutateActiveTemplate={onMutateActiveTemplate}
        />
      ) : null}

      {!isCustom || fullAccessOnly ? (
        <WorkflowStageFallbackSection
          bindingKey={key}
          draft={draft}
          agents={agents}
          providerChoices={providerChoices}
          statusByProvider={statusByProvider}
          customModelsByProvider={customModelsByProvider}
          modelDisabled={modelDisabled}
          sharedScopeNote={
            isCustom ? `以下备选与全权兜底策略作用于「${meta.title}」所属阶段的全部步骤` : undefined
          }
          fbAddProvider={fbAddProvider}
          fbAddModel={fbAddModel}
          pendingConfirmFullAccessKey={pendingConfirmFullAccessKey}
          onSetFbAddProvider={onSetFbAddProvider}
          onSetFbAddModel={onSetFbAddModel}
          onSetPendingConfirmFullAccessKey={onSetPendingConfirmFullAccessKey}
          onMutateDraft={onMutateDraft}
        />
      ) : null}
    </aside>
  );
}

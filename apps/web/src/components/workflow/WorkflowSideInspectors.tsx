import { Dialog } from "radix-ui";
import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type WorkflowNodeBinding,
  type WorkflowNodeOnFail,
  type WorkflowTemplate,
  type WorkflowsConfig,
} from "@kiln/protocol/web";
import type { AgentDescriptorInfo, ProviderRuntimeStatus } from "../../api/types";
import { BoltIcon, CloseIcon, CpuIcon, PlusIcon, SparkleIcon } from "../Icons";
import { KilnSelect } from "../KilnSelect";
import { getSlotPresets, modelsForProvider, type SlotSpec } from "../workflowMeta";

export interface WorkflowSlotInspectorProps {
  slot: SlotSpec;
  slotLabel: string;
  slotPerm: "read_only" | "workspace_write";
  slotStage: "research" | "plan" | "implement" | "review";
  slotProvider: string;
  slotModel: string;
  slotEffort: ReasoningEffort;
  slotInstructions: string;
  slotOnFail: WorkflowNodeOnFail;
  slotError: string | null;
  disallowResearch?: boolean;
  defaultProviderId: string;
  providerChoices: ReadonlyArray<{
    id: string;
    label: string;
    status: ProviderRuntimeStatus["status"];
  }>;
  agents: readonly AgentDescriptorInfo[];
  customModelsByProvider: Map<string, string[]>;
  onSetSlotLabel: (val: string) => void;
  onSetSlotPerm: (val: "read_only" | "workspace_write") => void;
  onSetSlotStage: (val: "research" | "plan" | "implement" | "review") => void;
  onSetSlotProvider: (val: string) => void;
  onSetSlotModel: (val: string) => void;
  onSetSlotEffort: (val: ReasoningEffort) => void;
  onSetSlotInstructions: (val: string) => void;
  onSetSlotOnFail: (val: WorkflowNodeOnFail) => void;
  onClearSlotError: () => void;
  onConfirmInsert: (slot: SlotSpec) => void;
  onCancel: () => void;
}

export function WorkflowSlotInspector({
  slot,
  slotLabel,
  slotPerm,
  slotStage,
  slotProvider,
  slotModel,
  slotEffort,
  slotInstructions,
  slotOnFail,
  slotError,
  disallowResearch = false,
  defaultProviderId,
  providerChoices,
  agents,
  customModelsByProvider,
  onSetSlotLabel,
  onSetSlotPerm,
  onSetSlotStage,
  onSetSlotProvider,
  onSetSlotModel,
  onSetSlotEffort,
  onSetSlotInstructions,
  onSetSlotOnFail,
  onClearSlotError,
  onConfirmInsert,
  onCancel,
}: WorkflowSlotInspectorProps) {
  const presets = getSlotPresets(slot.zone).filter(
    (p) => !disallowResearch || p.stage !== "research",
  );
  const slotModels = modelsForProvider(
    slotProvider || defaultProviderId,
    agents,
    customModelsByProvider,
    slotModel ? [slotModel] : [],
  );

  return (
    <aside className="inspector wf-v7-inspector" aria-label="插入自定义步骤">
      <div className="insp-sec">
        <div className="role-head">
          <span
            className={`wf-perm-pill ${slotPerm === "workspace_write" ? "rw" : "ro"}`}
            data-slot-perm={slotPerm}
          >
            {slotPerm === "workspace_write" ? "工作区可写" : "只读"}
          </span>
          <h2 className="wf-v7-insp-title">插入自定义步骤</h2>
          <span className="sp" />
          <button
            type="button"
            className="icon-btn wf-v7-drawer-close"
            aria-label="关闭编辑面板"
            title="关闭 (Esc)"
            onClick={onCancel}
          >
            <CloseIcon />
          </button>
        </div>
        <p className="wf-v7-insp-desc">{slot.title}：按所处位置自动锁定安全权限，严禁并行分叉。</p>
      </div>

      <div className="insp-sec">
        <div className="insp-h">
          <SparkleIcon />
          <span>快速预设</span>
        </div>
        <div className="wf-v7-btn-row">
          {presets.map((p) => (
            <button
              key={p.label}
              type="button"
              className={`btn btn-sm ${slotLabel === p.label ? "btn-light" : ""}`}
              onClick={() => {
                onSetSlotLabel(p.label);
                onSetSlotStage(p.stage);
                onSetSlotPerm(p.perm);
                onSetSlotInstructions(p.instructions);
                if (p.onFail) onSetSlotOnFail(p.onFail);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="insp-sec">
        <label className="modal-field wf-v7-field">
          <span className="wf-v7-field-label">步骤名称</span>
          <input
            className="input input-sm"
            aria-label="自定义步骤名称"
            placeholder="如 安全审计 / 架构侦察 / 规范复核"
            value={slotLabel}
            onChange={(e) => {
              onSetSlotLabel((e.currentTarget as HTMLInputElement).value);
              onClearSlotError();
            }}
          />
        </label>

        {slot.zone === "in_implement" || slot.zone === "post_loop" ? (
          <div className="wf-v7-slot-block">
            <div className="wf-v7-field-label">权限类型</div>
            <div className="seg" role="group" aria-label="步骤权限类型">
              <button
                type="button"
                className={slotPerm === "read_only" ? "on" : ""}
                onClick={() => {
                  onSetSlotPerm("read_only");
                  onSetSlotStage("review");
                  onSetSlotOnFail("continue");
                }}
              >
                只读检查
              </button>
              <button
                type="button"
                className={slotPerm === "workspace_write" ? "on" : ""}
                onClick={() => {
                  onSetSlotPerm("workspace_write");
                  onSetSlotStage("implement");
                }}
              >
                工作区可写（自动加 verify 门禁）
              </button>
            </div>
          </div>
        ) : (
          <div className="kernel-box">
            当前位置强制锁定为 <b>只读 ({slotPerm})</b>，确保上游准备与独立审查不越权改代码。
          </div>
        )}

        {slot.zone === "in_review" || (slot.zone === "post_loop" && slotStage === "review") ? (
          <div className="wf-v7-slot-block">
            <div className="wf-v7-field-label">审查未通过处理</div>
            <div className="seg" role="group" aria-label="审查未通过处理">
              <button
                type="button"
                className={slotOnFail === "loop_back" ? "on" : ""}
                onClick={() => onSetSlotOnFail("loop_back")}
              >
                退回实施修复
              </button>
              <button
                type="button"
                className={slotOnFail === "continue" ? "on" : ""}
                onClick={() => onSetSlotOnFail("continue")}
              >
                仅记录继续
              </button>
            </div>
          </div>
        ) : null}

        <div className="primary-grid">
          <KilnSelect
            className="select select-sm"
            ariaLabel="插槽 Provider"
            value={slotProvider || defaultProviderId}
            options={providerChoices.map((p) => ({ value: p.id, label: p.label }))}
            onChange={(p) => {
              onSetSlotProvider(p);
              const ms = modelsForProvider(p, agents, customModelsByProvider);
              onSetSlotModel(ms[0] ?? "default");
            }}
          />
          <KilnSelect
            className="select select-sm"
            ariaLabel="插槽推理档位"
            value={slotEffort}
            options={REASONING_EFFORTS.map((e) => ({ value: e, label: e }))}
            onChange={(e) => onSetSlotEffort(e as ReasoningEffort)}
          />
          <KilnSelect
            className="select select-sm mono wf-v7-span-all"
            ariaLabel="插槽模型"
            value={slotModel}
            options={
              slotModels.length === 0
                ? [{ value: slotModel || "default", label: slotModel || "default" }]
                : slotModels.map((m) => ({ value: m, label: m }))
            }
            onChange={onSetSlotModel}
          />
        </div>

        <textarea
          className="role-trait-in wf-v7-textarea"
          aria-label="插槽步骤提示词"
          placeholder="可选：说明这个插入步骤要重点做什么"
          value={slotInstructions}
          onChange={(e) => onSetSlotInstructions((e.currentTarget as HTMLTextAreaElement).value)}
        />

        {slotError ? (
          <p className="warn-line" role="alert">
            {slotError}
          </p>
        ) : null}

        <div className="wf-v7-btn-row">
          <button
            type="button"
            className="btn btn-light btn-sm"
            onClick={() => onConfirmInsert(slot)}
          >
            <PlusIcon />
            <span>确认插入步骤</span>
          </button>
          <button type="button" className="btn btn-sm" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </aside>
  );
}

export interface WorkflowDeliverInspectorProps {
  draft: WorkflowsConfig;
  defaultProviderId: string;
  providerChoices: ReadonlyArray<{
    id: string;
    label: string;
    status: ProviderRuntimeStatus["status"];
  }>;
  agents: readonly AgentDescriptorInfo[];
  customModelsByProvider: Map<string, string[]>;
  pickDefaultBinding: (preferredProvider?: string) => WorkflowNodeBinding;
  onMutateDraft: (updater: (prev: WorkflowsConfig) => WorkflowsConfig) => void;
  onClose: () => void;
}

export function WorkflowDeliverInspector({
  draft,
  defaultProviderId,
  providerChoices,
  agents,
  customModelsByProvider,
  pickDefaultBinding,
  onMutateDraft,
  onClose,
}: WorkflowDeliverInspectorProps) {
  const mode = draft.deliver_mode;
  const binding = draft.deliver_binding;
  const currentProvider = binding?.provider ?? defaultProviderId;
  const currentModel = binding?.model ?? "";
  const models = modelsForProvider(
    currentProvider,
    agents,
    customModelsByProvider,
    currentModel ? [currentModel] : [],
  );

  return (
    <aside className="inspector wf-v7-inspector" aria-label="合并交付设置">
      <div className="insp-sec">
        <div className="role-head">
          <span className="wf-perm-pill kernel">
            {mode === "kernel"
              ? "0 Token 内核"
              : mode === "on_conflict"
                ? "冲突按需"
                : "Agent 合并"}
          </span>
          <h2 className="wf-v7-insp-title">合并交付</h2>
          <span className="sp" />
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
        <p className="wf-v7-insp-desc">决定任务通过审查与真实验收后如何合回目标分支。</p>
      </div>

      <div className="insp-sec">
        <div className="insp-h">
          <BoltIcon />
          <span>合并执行方式</span>
        </div>
        <div className="seg" role="group" aria-label="合并执行方式">
          <button
            type="button"
            className={mode === "kernel" ? "on" : ""}
            onClick={() => onMutateDraft((prev) => ({ ...prev, deliver_mode: "kernel" }))}
          >
            内核
          </button>
          <button
            type="button"
            className={mode === "on_conflict" ? "on" : ""}
            onClick={() =>
              onMutateDraft((prev) => ({
                ...prev,
                deliver_mode: "on_conflict",
                deliver_binding: prev.deliver_binding ?? pickDefaultBinding(),
              }))
            }
          >
            冲突按需
          </button>
          <button
            type="button"
            className={mode === "agent" ? "on" : ""}
            onClick={() =>
              onMutateDraft((prev) => ({
                ...prev,
                deliver_mode: "agent",
                deliver_binding: prev.deliver_binding ?? pickDefaultBinding(),
              }))
            }
          >
            Agent
          </button>
        </div>
        <div className="kernel-box">
          {mode === "kernel"
            ? "默认由确定性内核 0 Token 执行 merge_main，不额外消耗订阅额度。"
            : mode === "on_conflict"
              ? "平时 0 Token 内核合并；仅遇 git 合并冲突时唤起绑定模型在隔离工作树解冲突，并强制重过 verify 门禁。"
              : "交由绑定模型生成合并提交与交付总结，合并后仍经过工作区与分支检查。"}
        </div>
      </div>

      {mode !== "kernel" ? (
        <div className="insp-sec">
          <div className="insp-h">
            <CpuIcon />
            <span>解冲突 / 交付模型</span>
          </div>
          <div className="primary-grid">
            <KilnSelect
              className="select select-sm"
              ariaLabel="主订阅 Provider"
              value={currentProvider}
              options={providerChoices.map((p) => ({ value: p.id, label: p.label }))}
              onChange={(nextProv) => {
                const ms = modelsForProvider(nextProv, agents, customModelsByProvider);
                onMutateDraft((prev) => ({
                  ...prev,
                  deliver_binding: {
                    provider: nextProv,
                    model: ms[0] ?? "default",
                    effort: prev.deliver_binding?.effort ?? "medium",
                  },
                }));
              }}
            />
            <KilnSelect
              className="select select-sm"
              ariaLabel="推理档位"
              value={binding?.effort ?? "medium"}
              options={REASONING_EFFORTS.map((e) => ({ value: e, label: e }))}
              onChange={(e) =>
                onMutateDraft((prev) => ({
                  ...prev,
                  deliver_binding: {
                    provider: currentProvider,
                    model: currentModel || models[0] || "default",
                    effort: e as ReasoningEffort,
                  },
                }))
              }
            />
            <KilnSelect
              className="select select-sm mono wf-v7-span-all"
              ariaLabel="主模型"
              value={currentModel}
              options={
                models.length === 0
                  ? [{ value: currentModel || "", label: currentModel || "请选择模型" }]
                  : models.map((m) => ({ value: m, label: m }))
              }
              onChange={(m) =>
                onMutateDraft((prev) => ({
                  ...prev,
                  deliver_binding: {
                    provider: currentProvider,
                    model: m,
                    effort: prev.deliver_binding?.effort ?? "medium",
                  },
                }))
              }
            />
          </div>
        </div>
      ) : null}
    </aside>
  );
}

export interface WorkflowNewTemplateModalProps {
  open: boolean;
  templates: readonly WorkflowTemplate[];
  name: string;
  desc: string;
  baseId: string;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onSetName: (val: string) => void;
  onSetDesc: (val: string) => void;
  onSetBaseId: (val: string) => void;
  onClearError: () => void;
  onCreate: () => void;
}

export function WorkflowNewTemplateModal({
  open,
  templates,
  name,
  desc,
  baseId,
  error,
  onOpenChange,
  onSetName,
  onSetDesc,
  onSetBaseId,
  onClearError,
  onCreate,
}: WorkflowNewTemplateModalProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="palette-mask open centered"
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenChange(false);
          }}
        >
          <Dialog.Content
            className="modal-card"
            aria-label="新建工作流模板"
            aria-describedby={undefined}
          >
            <div className="modal-head">
              <Dialog.Title asChild>
                <h2>新建工作流模板</h2>
              </Dialog.Title>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onOpenChange(false)}
              >
                关闭
              </button>
            </div>
            <div className="modal-body">
              <label className="modal-field">
                <span>模板名称</span>
                <input
                  className="input"
                  aria-label="新模板名称"
                  placeholder="如 安全强化流 / 前端精细流"
                  value={name}
                  onChange={(e) => {
                    onSetName((e.currentTarget as HTMLInputElement).value);
                    onClearError();
                  }}
                />
              </label>
              <label className="modal-field">
                <span>基于模板</span>
                <KilnSelect
                  className="select"
                  ariaLabel="新模板基础"
                  value={baseId}
                  options={templates.map((t) => ({ value: t.id, label: t.name }))}
                  onChange={onSetBaseId}
                />
              </label>
              <label className="modal-field">
                <span>说明（可选）</span>
                <input
                  className="input"
                  aria-label="新模板说明"
                  placeholder="简单描述适用任务类型"
                  value={desc}
                  onChange={(e) => onSetDesc((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
              {error ? (
                <p className="warn-line" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => onOpenChange(false)}>
                取消
              </button>
              <button type="button" className="btn btn-light" onClick={onCreate}>
                创建模板
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

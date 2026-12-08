import type {
  WorkflowAtomicNode,
  WorkflowBindingKey,
  WorkflowNodeBinding,
  WorkflowsConfig,
} from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../../api/types";
import { CheckCircleIcon, PlusIcon } from "../Icons";
import {
  STAGE_META,
  VERIFIER_CAPABILITY_LABELS,
  mapStageToBindingKey,
  type SelectedTarget,
  type SlotSpec,
} from "../workflowMeta";
import { WorkflowBindingChip, formatStepNum } from "./WorkflowBindingChip";

export function FlowConnector({
  slot,
  selected,
  compact,
  hideSlot,
  onSelect,
}: {
  slot: SlotSpec;
  selected: boolean;
  compact?: boolean;
  hideSlot?: boolean;
  onSelect: (slot: SlotSpec) => void;
}) {
  const w = compact ? 28 : 34;
  const lineEnd = w - 5;
  return (
    <div
      className={`wf-conn wf-v7-conn ${compact ? "is-compact" : ""} ${selected ? "is-selected" : ""}`}
    >
      <svg className="wf-conn-svg" viewBox={`0 0 ${w} 28`} aria-hidden="true">
        <line x1="0" y1="14" x2={lineEnd} y2="14" className="wf-conn-rail" />
        <line x1="0" y1="14" x2={lineEnd} y2="14" className="wf-conn-stream" />
        <line x1="0" y1="14" x2={lineEnd} y2="14" pathLength={100} className="wf-conn-pulse" />
        <path d={`M${lineEnd - 4} 10 L${w - 1} 14 L${lineEnd - 4} 18`} className="wf-conn-arrow" />
      </svg>
      {!hideSlot ? (
        <button
          type="button"
          className={`wf-slot-btn ${selected ? "on" : ""}`}
          data-wf-slot={slot.id}
          aria-label={slot.title}
          title={slot.title}
          onClick={() => onSelect(slot)}
        >
          <PlusIcon />
        </button>
      ) : null}
    </div>
  );
}

export interface WorkflowAtomicFlowNodeProps {
  node: WorkflowAtomicNode;
  stepNumber: number | null;
  draft: WorkflowsConfig;
  selected: SelectedTarget | null;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
  reviewStatus: {
    effective: WorkflowNodeBinding | null;
    clash: boolean;
  };
  getEffectiveStageBinding: (key: WorkflowBindingKey) => {
    binding: WorkflowNodeBinding | undefined;
    inheritedFrom: WorkflowBindingKey | null;
  };
  onSelect: (target: SelectedTarget) => void;
}

export function WorkflowAtomicFlowNode({
  node,
  stepNumber,
  draft,
  selected,
  statusByProvider,
  reviewStatus,
  getEffectiveStageBinding,
  onSelect,
}: WorkflowAtomicFlowNodeProps) {
  if (node.kind === "gate") {
    return (
      <div
        className="wf-node is-gate wf-v7-node wf-v7-gate-node"
        data-wf-node="verify"
        data-stage-accent="verify"
      >
        <div className="wf-v7-gate-top">
          <span className="wf-badge kernel">门禁</span>
          <span className="wf-node-title wf-v7-gate-name">verify</span>
        </div>
        <div className="wf-v7-gate-sub">范围 / 构建 / 测试</div>
        <div className="wf-v7-gate-foot mono">0 Token 内核</div>
      </div>
    );
  }

  if (node.kind !== "agent") return null;

  const isCustom = Boolean(node.id);
  const bindingKey = mapStageToBindingKey(node.stage);
  const meta = STAGE_META[bindingKey];
  const resolved = getEffectiveStageBinding(bindingKey);
  const effectiveBinding = node.binding ?? resolved.binding;
  const inheritedLabel =
    !node.binding && resolved.inheritedFrom
      ? `继承 ${STAGE_META[resolved.inheritedFrom].title}`
      : undefined;

  const isSelected = isCustom
    ? selected?.kind === "blueprint_node" && selected.nodeId === node.id
    : selected?.kind === "stage" && selected.key === bindingKey;

  const isReviewNode = bindingKey === "review" && !isCustom;
  const isAcceptNode = bindingKey === "accept" && !isCustom;
  const isPlanNode = node.stage === "plan";
  const isTestFirstLockNode =
    !isCustom && node.stage === "implement" && node.mode === "test_first_lock";
  const isImplNode = bindingKey === "implement" && !isCustom && !isTestFirstLockNode;
  const isCollision = isReviewNode && reviewStatus.clash;

  const permText = node.stage === "implement" ? "工作区可写" : meta.permLabel;
  const permTone = node.stage === "implement" ? "rw" : meta.permTone;
  const activeAcceptCaps = draft.verifier_capabilities ?? ["cli"];

  return (
    <button
      type="button"
      data-wf-node={node.id ?? (isTestFirstLockNode ? "implement_test_first_lock" : bindingKey)}
      data-stage-node={node.stage}
      data-stage-accent={bindingKey}
      className={`wf-node wf-v7-node ${isCustom ? "is-custom" : ""} ${isAcceptNode ? "is-accept" : ""} ${isSelected ? "on" : ""} ${isCollision ? "is-warn" : ""}`}
      onClick={() => {
        if (isCustom && node.id) {
          onSelect({ kind: "blueprint_node", nodeId: node.id });
        } else {
          onSelect({ kind: "stage", key: bindingKey });
        }
      }}
    >
      <div className="wf-node-head wf-v7-node-head">
        {stepNumber !== null ? (
          <span className="wf-step-num" data-step-num={formatStepNum(stepNumber)}>
            {formatStepNum(stepNumber)}
          </span>
        ) : null}
        <span className="wf-node-title">
          {node.label || (isTestFirstLockNode ? "红绿锁卷" : meta.title)}
        </span>
        <span className="sp" />
        {isCustom ? <span className="wf-badge custom">自定义</span> : null}
        <span className={`wf-perm-pill ${permTone}`} data-node-perm={permTone}>
          {permText}
        </span>
      </div>

      <div className="wf-node-body wf-v7-node-body">
        <WorkflowBindingChip
          binding={effectiveBinding}
          fallbackText={inheritedLabel ?? "未配置模型（点此绑定）"}
          statusByProvider={statusByProvider}
        />
      </div>

      {isTestFirstLockNode ? (
        <div className="wf-node-foot wf-v7-node-foot">
          <span className="wf-v7-meta-tag is-teal">先写红灯测试</span>
        </div>
      ) : null}

      {isPlanNode && node.plan_mode === "dual_synthesis" ? (
        <div className="wf-node-foot wf-v7-node-foot">
          <span className="wf-v7-meta-tag">双脑博弈 E2</span>
        </div>
      ) : null}

      {isImplNode && node.session_continuity ? (
        <div className="wf-node-foot wf-v7-node-foot">
          <span className="wf-v7-meta-tag">
            {node.session_continuity === "persistent" ? "持久热复用" : "冷启动"}
          </span>
        </div>
      ) : null}

      {isAcceptNode ? (
        <div className="wf-node-foot wf-v7-node-foot">
          <span className="wf-accept-caps">
            {activeAcceptCaps.map((cap) => (
              <span key={cap} className="wf-cap-tag">
                {VERIFIER_CAPABILITY_LABELS[cap]}
              </span>
            ))}
          </span>
          <span className="wf-v7-foot-hint">失败回炉</span>
        </div>
      ) : null}

      {isReviewNode &&
      (isCollision ||
        (reviewStatus.effective &&
          draft.heterogeneous_review &&
          draft.stage_bindings.implement)) ? (
        <div className="wf-node-foot wf-v7-node-foot">
          {isCollision ? <span className="chip chip-bad">撞模型</span> : null}
          {!isCollision &&
          reviewStatus.effective &&
          draft.heterogeneous_review &&
          draft.stage_bindings.implement ? (
            <span className="wf-hetero-ok">
              <CheckCircleIcon />
              <span>
                主力 {draft.stage_bindings.implement.model} ≠ 审查 {reviewStatus.effective.model}
              </span>
            </span>
          ) : null}
        </div>
      ) : null}

      {node.stage === "review" && node.on_fail === "continue" ? (
        <div className="wf-node-foot wf-v7-node-foot">
          <span className="wf-v7-meta-tag">不阻断放行</span>
        </div>
      ) : null}
    </button>
  );
}

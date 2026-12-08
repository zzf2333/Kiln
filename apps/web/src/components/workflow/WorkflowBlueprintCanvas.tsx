import type {
  WorkflowAtomicNode,
  WorkflowBindingKey,
  WorkflowLoopNode,
  WorkflowNodeBinding,
  WorkflowsConfig,
} from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../../api/types";
import {
  AUTONOMY_BLUEPRINT_COPY,
  STAGE_META,
  type SelectedTarget,
  type SlotSpec,
} from "../workflowMeta";
import { WorkflowAdvisorOverhead, WorkflowAuxStrip } from "./WorkflowAuxStrip";
import { WorkflowBindingChip, formatStepNum } from "./WorkflowBindingChip";
import { FlowConnector, WorkflowAtomicFlowNode } from "./WorkflowBlueprintNode";
import { WorkflowLoopBand } from "./WorkflowLoopBand";

export interface WorkflowBlueprintCanvasProps {
  draft: WorkflowsConfig;
  loopIndex: number;
  loopNode: WorkflowLoopNode | null;
  loopHasAccept: boolean;
  topPreItems: Array<{ step: WorkflowAtomicNode; index: number }>;
  topCoreItems: Array<{ step: WorkflowAtomicNode; index: number }>;
  topPostItems: Array<{ step: WorkflowAtomicNode; index: number }>;
  hasResearch: boolean;
  hasPlan: boolean;
  hasReviewLoop: boolean;
  intakeNum: number;
  preStepNums: Array<number | null>;
  loopStepNums: Array<number | null>;
  coreStepNums: Array<number | null>;
  postStepNums: Array<number | null>;
  deliverNum: number;
  deliverInsertIdx: number;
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
  onOpenSlot: (slot: SlotSpec) => void;
  onToggleOptionalStage: (stage: "research" | "plan") => void;
  onToggleReviewLoop: () => void;
  onCloseDrawer: () => void;
}

export function WorkflowBlueprintCanvas({
  draft,
  loopIndex,
  loopNode,
  loopHasAccept,
  topPreItems,
  topCoreItems,
  topPostItems,
  hasResearch,
  hasPlan,
  hasReviewLoop,
  intakeNum,
  preStepNums,
  loopStepNums,
  coreStepNums,
  postStepNums,
  deliverNum,
  deliverInsertIdx,
  selected,
  statusByProvider,
  reviewStatus,
  getEffectiveStageBinding,
  onSelect,
  onOpenSlot,
  onToggleOptionalStage,
  onToggleReviewLoop,
  onCloseDrawer,
}: WorkflowBlueprintCanvasProps) {
  const autonomy = draft.default_autonomy ?? "cruise";
  const autonomyCopy = AUTONOMY_BLUEPRINT_COPY[autonomy];
  const advisorDisabled = draft.disabled_stages?.advisor === true;
  const advisorResolved = getEffectiveStageBinding("advisor");

  return (
    <div
      className="wf-canvas-main wf-v7-canvas-main"
      onClick={(e) => {
        if (!selected) return;
        const target = e.target as HTMLElement | null;
        if (
          target?.closest("button, input, textarea, select, a, [role='button'], [role='combobox']")
        ) {
          return;
        }
        onCloseDrawer();
      }}
    >
      <section className="wf-v7-blueprint-card" aria-label="工作流 2D 蓝图">
        <div className="wf-canvas-toolbar wf-v7-card-head">
          <div className="wf-v7-head-left">
            <span className="wf-v7-beacon" data-mode={autonomy} aria-hidden="true" />
            <div className="wf-v7-head-copy">
              <span className="wf-v7-head-title">{autonomyCopy.summary}</span>
              <span className="wf-v7-head-sub">
                点击任意节点或连接线「+」在右侧滑出编辑 · 单线推进 · 独立验收按模板与任务开关启用
              </span>
            </div>
          </div>

          <div className="wf-v7-head-right">
            {draft.heterogeneous_review && reviewStatus.clash ? (
              <span className="chip chip-bad">审查与实施撞模型</span>
            ) : null}
            <div
              className="wf-stage-toggles wf-v7-stage-toggles"
              role="group"
              aria-label="可选阶段开关"
            >
              <button
                type="button"
                className={`chip-tab wf-v7-toggle ${hasResearch ? "on" : ""}`}
                aria-pressed={hasResearch}
                onClick={() => onToggleOptionalStage("research")}
              >
                前置调研
              </button>
              <button
                type="button"
                className={`chip-tab wf-v7-toggle ${hasPlan ? "on" : ""}`}
                aria-pressed={hasPlan}
                onClick={() => onToggleOptionalStage("plan")}
              >
                方案设计
              </button>
              <button
                type="button"
                className={`chip-tab wf-v7-toggle ${hasReviewLoop ? "on" : ""}`}
                aria-pressed={hasReviewLoop}
                onClick={onToggleReviewLoop}
              >
                独立审查循环
              </button>
            </div>
          </div>
        </div>

        <div className="wf-v7-cad-surface">
          <div className="wf-v7-cad-stage">
            <WorkflowAdvisorOverhead
              advisorDisabled={advisorDisabled}
              advisorBinding={advisorResolved.binding}
              selected={selected}
              statusByProvider={statusByProvider}
              onSelectAdvisor={() => onSelect({ kind: "stage", key: "advisor" })}
            />

            <div className="wf-v7-main-row" aria-label="工作流主流程图">
              <button
                type="button"
                data-wf-node="intake"
                data-stage-node="intake"
                data-stage-accent="intake"
                className={`wf-node wf-v7-node is-anchor ${selected?.kind === "stage" && selected.key === "intake" ? "on" : ""}`}
                onClick={() => onSelect({ kind: "stage", key: "intake" })}
              >
                <div className="wf-node-head wf-v7-node-head">
                  <span className="wf-step-num" data-step-num={formatStepNum(intakeNum)}>
                    {formatStepNum(intakeNum)}
                  </span>
                  <span className="wf-node-title">{STAGE_META.intake.title}</span>
                  <span className="sp" />
                  <span className="wf-perm-pill ro">{STAGE_META.intake.permLabel}</span>
                </div>
                <div className="wf-node-body wf-v7-node-body">
                  <WorkflowBindingChip
                    binding={draft.stage_bindings.intake}
                    fallbackText="未绑定模型"
                    statusByProvider={statusByProvider}
                  />
                </div>
              </button>

              <FlowConnector
                slot={{
                  id: "after_intake",
                  title: "在「立项与讨论」后插入只读准备步骤",
                  zone: "pre_implement",
                  insertTarget: { scope: "top", index: 0 },
                }}
                selected={selected?.kind === "slot" && selected.slot.id === "after_intake"}
                onSelect={onOpenSlot}
              />

              {topPreItems.map(({ step, index }, posIdx) => (
                <div
                  key={`pre-${step.kind === "agent" ? (step.id ?? `${step.stage}-${index}`) : `${step.stage}-${index}`}`}
                  className="wf-chain-unit wf-v7-chain-unit"
                >
                  <WorkflowAtomicFlowNode
                    node={step}
                    stepNumber={preStepNums[posIdx] ?? null}
                    draft={draft}
                    selected={selected}
                    statusByProvider={statusByProvider}
                    reviewStatus={reviewStatus}
                    getEffectiveStageBinding={getEffectiveStageBinding}
                    onSelect={onSelect}
                  />
                  <FlowConnector
                    compact={step.kind === "agent" && step.mode === "test_first_lock"}
                    hideSlot={step.kind === "agent" && step.mode === "test_first_lock"}
                    slot={{
                      id: `after_top_${index}`,
                      title: "在此处插入只读准备步骤",
                      zone: "pre_implement",
                      insertTarget: { scope: "top", index: index + 1 },
                    }}
                    selected={
                      selected?.kind === "slot" && selected.slot.id === `after_top_${index}`
                    }
                    onSelect={onOpenSlot}
                  />
                </div>
              ))}

              {loopNode ? (
                <WorkflowLoopBand
                  draft={draft}
                  loopIndex={loopIndex}
                  loopNode={loopNode}
                  loopHasAccept={loopHasAccept}
                  loopStepNums={loopStepNums}
                  selected={selected}
                  statusByProvider={statusByProvider}
                  reviewStatus={reviewStatus}
                  getEffectiveStageBinding={getEffectiveStageBinding}
                  onSelect={onSelect}
                  onOpenSlot={onOpenSlot}
                />
              ) : (
                topCoreItems.map(({ step, index }, posIdx) => (
                  <div
                    key={`core-${step.kind === "agent" ? (step.id ?? `${step.stage}-${index}`) : `${step.stage}-${index}`}`}
                    className="wf-chain-unit wf-v7-chain-unit"
                  >
                    <WorkflowAtomicFlowNode
                      node={step}
                      stepNumber={coreStepNums[posIdx] ?? null}
                      draft={draft}
                      selected={selected}
                      statusByProvider={statusByProvider}
                      reviewStatus={reviewStatus}
                      getEffectiveStageBinding={getEffectiveStageBinding}
                      onSelect={onSelect}
                    />
                    <FlowConnector
                      compact
                      slot={{
                        id: `after_core_${index}`,
                        title:
                          step.stage === "implement"
                            ? "在门禁前插入写码/自检步骤"
                            : "在主流程后插入步骤",
                        zone: step.stage === "implement" ? "in_implement" : "post_loop",
                        insertTarget: { scope: "top", index: index + 1 },
                      }}
                      selected={
                        selected?.kind === "slot" && selected.slot.id === `after_core_${index}`
                      }
                      onSelect={onOpenSlot}
                    />
                  </div>
                ))
              )}

              {loopNode ? (
                <FlowConnector
                  slot={{
                    id: "after_loop",
                    title: loopHasAccept
                      ? "在自动纠偏闭环后插入交付前步骤"
                      : "在审查闭环后插入验收前步骤",
                    zone: "post_loop",
                    insertTarget: { scope: "top", index: loopIndex + 1 },
                  }}
                  selected={selected?.kind === "slot" && selected.slot.id === "after_loop"}
                  onSelect={onOpenSlot}
                />
              ) : null}

              {topPostItems.map(({ step, index }, posIdx) => (
                <div
                  key={`post-${step.kind === "agent" ? (step.id ?? `${step.stage}-${index}`) : `${step.stage}-${index}`}`}
                  className="wf-chain-unit wf-v7-chain-unit"
                >
                  <WorkflowAtomicFlowNode
                    node={step}
                    stepNumber={postStepNums[posIdx] ?? null}
                    draft={draft}
                    selected={selected}
                    statusByProvider={statusByProvider}
                    reviewStatus={reviewStatus}
                    getEffectiveStageBinding={getEffectiveStageBinding}
                    onSelect={onSelect}
                  />
                  <FlowConnector
                    slot={{
                      id: `after_post_${index}`,
                      title: "在合并交付前插入步骤",
                      zone: "post_loop",
                      insertTarget: { scope: "top", index: index + 1 },
                    }}
                    selected={
                      selected?.kind === "slot" && selected.slot.id === `after_post_${index}`
                    }
                    onSelect={onOpenSlot}
                  />
                </div>
              ))}

              {topPostItems.length === 0 && !loopNode && topCoreItems.length === 0 ? (
                <FlowConnector
                  slot={{
                    id: "before_deliver",
                    title: "在合并交付前插入步骤",
                    zone: "post_loop",
                    insertTarget: { scope: "top", index: deliverInsertIdx },
                  }}
                  selected={selected?.kind === "slot" && selected.slot.id === "before_deliver"}
                  onSelect={onOpenSlot}
                />
              ) : null}

              <button
                type="button"
                data-wf-node="deliver"
                data-stage-node="deliver"
                data-stage-accent="deliver"
                className={`wf-node wf-v7-node is-anchor ${selected?.kind === "deliver" ? "on" : ""}`}
                onClick={() => onSelect({ kind: "deliver" })}
              >
                <div className="wf-node-head wf-v7-node-head">
                  <span className="wf-step-num" data-step-num={formatStepNum(deliverNum)}>
                    {formatStepNum(deliverNum)}
                  </span>
                  <span className="wf-node-title">合并交付</span>
                  <span className="sp" />
                  <span className="wf-perm-pill kernel">
                    {draft.deliver_mode === "kernel"
                      ? "内核 0 Token"
                      : draft.deliver_mode === "on_conflict"
                        ? "冲突按需"
                        : "Agent 合并"}
                  </span>
                </div>
                <div className="wf-node-body wf-v7-node-body">
                  {draft.deliver_mode === "kernel" ? (
                    <span className="wf-v7-node-empty">
                      确定性内核执行 merge_main，零额外 Token
                    </span>
                  ) : (
                    <WorkflowBindingChip
                      binding={draft.deliver_binding}
                      fallbackText="未绑定解冲突模型"
                      statusByProvider={statusByProvider}
                    />
                  )}
                </div>
                {autonomy === "copilot" ? (
                  <div className="wf-node-foot wf-v7-node-foot">
                    <span className="wf-v7-meta-tag is-ask">领航：交付前停下确认</span>
                  </div>
                ) : null}
              </button>
            </div>
          </div>
        </div>
      </section>

      <WorkflowAuxStrip
        draft={draft}
        selected={selected}
        statusByProvider={statusByProvider}
        getEffectiveStageBinding={getEffectiveStageBinding}
        onSelect={onSelect}
      />
    </div>
  );
}

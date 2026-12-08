import type {
  WorkflowAtomicNode,
  WorkflowBindingKey,
  WorkflowLoopNode,
  WorkflowNodeBinding,
  WorkflowsConfig,
} from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../../api/types";
import { PlusIcon } from "../Icons";
import type { SelectedTarget, SlotSpec, SlotZone } from "../workflowMeta";
import { FlowConnector, WorkflowAtomicFlowNode } from "./WorkflowBlueprintNode";

export interface WorkflowLoopBandProps {
  draft: WorkflowsConfig;
  loopIndex: number;
  loopNode: WorkflowLoopNode;
  loopHasAccept: boolean;
  loopStepNums: Array<number | null>;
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
}

export function WorkflowLoopBand({
  draft,
  loopIndex,
  loopNode,
  loopHasAccept,
  loopStepNums,
  selected,
  statusByProvider,
  reviewStatus,
  getEffectiveStageBinding,
  onSelect,
  onOpenSlot,
}: WorkflowLoopBandProps) {
  const verifyIdx = loopNode.steps.findIndex((s) => s.kind === "gate");

  return (
    <section
      className="wf-loop-box wf-v7-loop-box"
      aria-label={loopHasAccept ? "实施、验收与审查循环" : "实施与审查循环"}
    >
      <div className="wf-loop-head">
        <span className="wf-loop-title">
          {loopHasAccept
            ? "实施 ↔ 门禁 ↔ 真实验收 ↔ 独立审查 · 自动纠偏闭环"
            : "实施 ↔ 门禁 ↔ 审查 · 自动纠偏闭环"}
        </span>
        <div className="wf-v7-loop-badges">
          {loopNode.parallel_verify ? (
            <span className="wf-v7-meta-tag is-teal">并行门禁</span>
          ) : null}
          <span className="chip">上限 {loopNode.max_rounds} 轮</span>
        </div>
      </div>

      <div className="wf-v7-loop-body">
        <div className="wf-loop-steps wf-v7-loop-steps">
          {loopNode.steps.map((inner: WorkflowAtomicNode, innerIdx: number) => {
            const slotZone: SlotZone =
              verifyIdx >= 0 && innerIdx < verifyIdx ? "in_implement" : "in_review";
            const slotId = `loop_${loopIndex}_after_${innerIdx}`;
            const isLastInner = innerIdx === loopNode.steps.length - 1;
            return (
              <div
                key={`loop-${inner.kind === "agent" ? (inner.id ?? `${inner.stage}-${innerIdx}`) : `${inner.stage}-${innerIdx}`}`}
                className="wf-chain-unit wf-v7-chain-unit"
              >
                <WorkflowAtomicFlowNode
                  node={inner}
                  stepNumber={loopStepNums[innerIdx] ?? null}
                  draft={draft}
                  selected={selected}
                  statusByProvider={statusByProvider}
                  reviewStatus={reviewStatus}
                  getEffectiveStageBinding={getEffectiveStageBinding}
                  onSelect={onSelect}
                />
                {!isLastInner ? (
                  <FlowConnector
                    compact
                    slot={{
                      id: slotId,
                      title:
                        slotZone === "in_implement"
                          ? "在循环实施区插入写码/自检步骤"
                          : "在循环审查区插入只读审查步骤",
                      zone: slotZone,
                      insertTarget: {
                        scope: "loop",
                        loopIndex,
                        innerIndex: innerIdx + 1,
                      },
                    }}
                    selected={selected?.kind === "slot" && selected.slot.id === slotId}
                    onSelect={onOpenSlot}
                  />
                ) : null}
              </div>
            );
          })}
        </div>

        <div className="wf-v7-loop-return" aria-hidden="true">
          <svg className="wf-loop-return-cap" width="32" height="24" viewBox="0 0 32 24">
            <path d="M 32 14 L 18 14 Q 10 14, 10 6 L 10 1" className="wf-loop-rail" />
            <path d="M 32 14 L 18 14 Q 10 14, 10 6 L 10 1" className="wf-loop-stream" />
            <path d="M 6 6 L 10 1 L 14 6" className="wf-loop-arrow-head" />
          </svg>
          <svg className="wf-loop-return-mid" viewBox="0 0 100 24" preserveAspectRatio="none">
            <line
              x1="100"
              y1="14"
              x2="0"
              y2="14"
              className="wf-loop-rail"
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1="100"
              y1="14"
              x2="0"
              y2="14"
              className="wf-loop-stream"
              vectorEffect="non-scaling-stroke"
            />
            <line
              x1="100"
              y1="14"
              x2="0"
              y2="14"
              pathLength={100}
              className="wf-loop-pulse"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <svg className="wf-loop-return-cap" width="32" height="24" viewBox="0 0 32 24">
            <path d="M 22 0 L 22 6 Q 22 14, 14 14 L 0 14" className="wf-loop-rail" />
            <path d="M 22 0 L 22 6 Q 22 14, 14 14 L 0 14" className="wf-loop-stream" />
          </svg>
          <span className="wf-loop-return-tag">↺ 退回修复</span>
        </div>
      </div>

      <div className="wf-loop-foot">
        <span className="wf-v7-foot-copy">
          {loopHasAccept ? "验收与审查均通过后向下进入交付" : "审查通过后向下进入真实验收"}
        </span>
        <button
          type="button"
          className={`wf-loop-tail-btn ${selected?.kind === "slot" && selected.slot.id === "loop_after_review" ? "on" : ""}`}
          data-wf-slot="loop_after_review"
          onClick={() =>
            onOpenSlot({
              id: "loop_after_review",
              title: "在独立审查后追加只读审查步骤",
              zone: "in_review",
              insertTarget: {
                scope: "loop",
                loopIndex,
                innerIndex: loopNode.steps.length,
              },
            })
          }
        >
          <PlusIcon />
          <span>在审查后追加只读步骤</span>
        </button>
      </div>
    </section>
  );
}

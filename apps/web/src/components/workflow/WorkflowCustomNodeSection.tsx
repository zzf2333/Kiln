import type { WorkflowAgentNode, WorkflowBlueprint } from "@kiln/protocol/web";
import { ArrowUpIcon, SparkleIcon, TrashIcon } from "../Icons";
import type { SelectedTarget } from "../workflowMeta";
import {
  canMoveCustomNode,
  moveCustomNodeInBlueprint,
  type CustomNodeLocation,
} from "./workflowLayout";

export interface CustomNodeLocInfo {
  node: WorkflowAgentNode;
  loc: CustomNodeLocation;
}

export function WorkflowCustomNodeSection({
  customNodeInfo,
  displayBlueprint,
  onMutateActiveTemplate,
  onSelect,
}: {
  customNodeInfo: CustomNodeLocInfo;
  displayBlueprint: WorkflowBlueprint;
  onMutateActiveTemplate: (updater: (bp: WorkflowBlueprint) => WorkflowBlueprint) => void;
  onSelect: (target: SelectedTarget | null) => void;
}) {
  const customNode = customNodeInfo.node;
  const loc = customNodeInfo.loc;

  const canMovePrev = canMoveCustomNode(displayBlueprint, loc, -1);
  const canMoveNext = canMoveCustomNode(displayBlueprint, loc, 1);

  const patchCustomNode = (patch: Partial<WorkflowAgentNode>): void => {
    onMutateActiveTemplate((bp) => {
      const applyPatch = (n: WorkflowAgentNode): WorkflowAgentNode => {
        const next: WorkflowAgentNode = { ...n, ...patch };
        if ("instructions" in patch && patch.instructions === "") {
          delete next.instructions;
        }
        return next;
      };
      if (loc.scope === "top") {
        return {
          ...bp,
          steps: bp.steps.map((s, idx) =>
            idx === loc.index && s.kind === "agent" ? applyPatch(s) : s,
          ),
        };
      }
      return {
        ...bp,
        steps: bp.steps.map((s, idx) =>
          idx === loc.loopIndex && s.kind === "loop"
            ? {
                ...s,
                steps: s.steps.map((inner, ii) =>
                  ii === loc.innerIndex && inner.kind === "agent" ? applyPatch(inner) : inner,
                ),
              }
            : s,
        ),
      };
    });
  };

  const commitTrimmedFields = (): void => {
    const trimmedLabel = (customNode.label ?? "").trim();
    const trimmedInstructions = (customNode.instructions ?? "").trim();
    const nextLabel = trimmedLabel || "自定义步骤";
    const needLabelFix = customNode.label !== nextLabel;
    const needInstrFix =
      customNode.instructions !== undefined && customNode.instructions !== trimmedInstructions;
    if (!needLabelFix && !needInstrFix) return;
    patchCustomNode({
      ...(needLabelFix ? { label: nextLabel } : {}),
      ...(needInstrFix ? { instructions: trimmedInstructions } : {}),
    });
  };

  const moveCustomNode = (delta: -1 | 1): void => {
    onMutateActiveTemplate((bp) => moveCustomNodeInBlueprint(bp, loc, delta) ?? bp);
  };

  const deleteCustomNode = (): void => {
    onMutateActiveTemplate((bp) => {
      if (loc.scope === "top") {
        return { ...bp, steps: bp.steps.filter((_, idx) => idx !== loc.index) };
      }
      return {
        ...bp,
        steps: bp.steps.map((s, idx) =>
          idx === loc.loopIndex && s.kind === "loop"
            ? { ...s, steps: s.steps.filter((_, i) => i !== loc.innerIndex) }
            : s,
        ),
      };
    });
    onSelect(null);
  };

  return (
    <div className="insp-sec">
      <div className="insp-h">
        <SparkleIcon />
        <span>自定义步骤设置</span>
      </div>
      <label className="modal-field wf-v7-field">
        <span className="wf-v7-field-label">步骤名称</span>
        <input
          className="input input-sm"
          aria-label="自定义步骤名称"
          value={customNode.label ?? ""}
          onChange={(e) => patchCustomNode({ label: (e.currentTarget as HTMLInputElement).value })}
          onBlur={commitTrimmedFields}
        />
      </label>
      <label className="modal-field wf-v7-field">
        <span className="wf-v7-field-label">步骤专属提示词</span>
        <textarea
          className="role-trait-in wf-v7-textarea"
          aria-label="自定义步骤说明"
          value={customNode.instructions ?? ""}
          placeholder="写清该步骤要重点核查或处理的事项"
          onChange={(e) =>
            patchCustomNode({ instructions: (e.currentTarget as HTMLTextAreaElement).value })
          }
          onBlur={commitTrimmedFields}
        />
      </label>
      {customNode.stage === "review" ? (
        <div className="seg" role="group" aria-label="不通过时动作">
          <button
            type="button"
            className={(customNode.on_fail ?? "loop_back") === "loop_back" ? "on" : ""}
            onClick={() => patchCustomNode({ on_fail: "loop_back" })}
          >
            退回实施修复
          </button>
          <button
            type="button"
            className={customNode.on_fail === "continue" ? "on" : ""}
            onClick={() => patchCustomNode({ on_fail: "continue" })}
          >
            仅记录继续
          </button>
        </div>
      ) : null}
      {customNode.stage === "plan" ? (
        <div className="seg seg-wrap" role="group" aria-label="方案博弈模式">
          <button
            type="button"
            className={(customNode.plan_mode ?? "single") === "single" ? "on" : ""}
            onClick={() => patchCustomNode({ plan_mode: "single" })}
          >
            单脑规划
          </button>
          <button
            type="button"
            className={customNode.plan_mode === "dual_synthesis" ? "on" : ""}
            onClick={() => patchCustomNode({ plan_mode: "dual_synthesis" })}
          >
            双脑博弈合成 (E2)
          </button>
        </div>
      ) : null}
      <div className="wf-v7-btn-row">
        <button
          type="button"
          className="btn btn-sm"
          disabled={!canMovePrev}
          aria-label="上移步骤"
          onClick={() => moveCustomNode(-1)}
        >
          <ArrowUpIcon />
          <span>前移</span>
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!canMoveNext}
          aria-label="下移步骤"
          onClick={() => moveCustomNode(1)}
        >
          <span>后移</span>
        </button>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          aria-label="删除自定义步骤"
          onClick={deleteCustomNode}
        >
          <TrashIcon />
          <span>删除步骤</span>
        </button>
      </div>
    </div>
  );
}

import {
  VERIFIER_CAPABILITIES,
  type WorkflowAgentNode,
  type WorkflowAtomicNode,
  type WorkflowBindingKey,
  type WorkflowBlueprint,
  type WorkflowLoopNode,
  type WorkflowStep,
  type WorkflowsConfig,
} from "@kiln/protocol/web";
import { ShieldIcon, SparkleIcon } from "../Icons";
import {
  ADVISOR_FIVE_REDLINES,
  LOOP_ROUNDS_OPTIONS,
  VERIFIER_CAPABILITY_LABELS,
  canUseParallelVerify,
  findBuiltinStageNode,
  hasTestFirstLockStep,
  toggleTestFirstLockInBlueprint,
  updateBuiltinStageNode,
} from "../workflowMeta";

function findNormalBuiltinImplementNode(bp: WorkflowBlueprint): WorkflowAgentNode | null {
  for (const step of bp.steps) {
    if (
      step.kind === "agent" &&
      !step.id &&
      step.stage === "implement" &&
      step.mode !== "test_first_lock"
    ) {
      return step;
    }
    if (step.kind === "loop") {
      for (const inner of step.steps) {
        if (
          inner.kind === "agent" &&
          !inner.id &&
          inner.stage === "implement" &&
          inner.mode !== "test_first_lock"
        ) {
          return inner;
        }
      }
    }
  }
  return null;
}

function updateNormalBuiltinImplementNode(
  bp: WorkflowBlueprint,
  updater: (node: WorkflowAgentNode) => WorkflowAgentNode,
): WorkflowBlueprint {
  const mapAtomic = (node: WorkflowAtomicNode): WorkflowAtomicNode =>
    node.kind === "agent" &&
    !node.id &&
    node.stage === "implement" &&
    node.mode !== "test_first_lock"
      ? updater(node)
      : node;
  return {
    ...bp,
    steps: bp.steps.map((step): WorkflowStep =>
      step.kind === "loop" ? { ...step, steps: step.steps.map(mapAtomic) } : mapAtomic(step),
    ),
  };
}

export function WorkflowStageStrategySection({
  bindingKey,
  draft,
  displayBlueprint,
  loopNode,
  reviewWarning,
  onMutateDraft,
  onMutateActiveTemplate,
}: {
  bindingKey: WorkflowBindingKey;
  draft: WorkflowsConfig;
  displayBlueprint: WorkflowBlueprint;
  loopNode: WorkflowLoopNode | null;
  reviewWarning?: string;
  onMutateDraft: (updater: (prev: WorkflowsConfig) => WorkflowsConfig) => void;
  onMutateActiveTemplate: (updater: (bp: WorkflowBlueprint) => WorkflowBlueprint) => void;
}) {
  const builtinPlanNode =
    bindingKey === "plan" ? findBuiltinStageNode(displayBlueprint, "plan") : null;
  const builtinImplNode =
    bindingKey === "implement" ? findNormalBuiltinImplementNode(displayBlueprint) : null;

  if (bindingKey === "plan" && builtinPlanNode) {
    return (
      <div className="insp-sec">
        <div className="insp-h">
          <SparkleIcon />
          <span>方案规划策略</span>
        </div>
        <div className="seg seg-wrap" role="group" aria-label="方案博弈模式">
          <button
            type="button"
            className={(builtinPlanNode.plan_mode ?? "single") === "single" ? "on" : ""}
            onClick={() =>
              onMutateActiveTemplate((bp) =>
                updateBuiltinStageNode(bp, "plan", (n) => ({ ...n, plan_mode: "single" })),
              )
            }
          >
            单脑规划
          </button>
          <button
            type="button"
            className={builtinPlanNode.plan_mode === "dual_synthesis" ? "on" : ""}
            onClick={() =>
              onMutateActiveTemplate((bp) =>
                updateBuiltinStageNode(bp, "plan", (n) => ({
                  ...n,
                  plan_mode: "dual_synthesis",
                })),
              )
            }
          >
            双脑博弈合成 (E2)
          </button>
        </div>
        <p className="wf-v7-insp-note">
          双脑模式会在立项后由规划模型与顾问/架构席位交叉评审并合成最终 PLAN.md。
        </p>
      </div>
    );
  }

  if (bindingKey === "implement" && builtinImplNode) {
    const testFirstEnabled = hasTestFirstLockStep(displayBlueprint);
    const isDryRunHost = builtinImplNode.mode === "dry_run_only";

    return (
      <div className="insp-sec">
        <div className="insp-h">
          <SparkleIcon />
          <span>实施与会话策略</span>
        </div>
        <div>
          <div className="wf-v7-field-label">执行模式</div>
          <div className="seg seg-wrap" role="group" aria-label="实施执行模式">
            <button
              type="button"
              className={!testFirstEnabled ? "on" : ""}
              disabled={isDryRunHost}
              onClick={() =>
                onMutateActiveTemplate((bp) => toggleTestFirstLockInBlueprint(bp, false))
              }
            >
              标准实施
            </button>
            <button
              type="button"
              className={testFirstEnabled ? "on" : ""}
              disabled={isDryRunHost}
              onClick={() =>
                onMutateActiveTemplate((bp) => toggleTestFirstLockInBlueprint(bp, true))
              }
            >
              红绿锁卷
            </button>
          </div>
        </div>
        <div>
          <div className="wf-v7-field-label">主实施会话延续</div>
          <div className="seg seg-wrap" role="group" aria-label="会话延续策略">
            <button
              type="button"
              className={
                !builtinImplNode.session_continuity && !builtinImplNode.fresh_context ? "on" : ""
              }
              onClick={() =>
                onMutateActiveTemplate((bp) =>
                  updateNormalBuiltinImplementNode(
                    bp,
                    ({ session_continuity: _omit, ...rest }) => ({
                      ...rest,
                      fresh_context: false,
                    }),
                  ),
                )
              }
            >
              默认热复用
            </button>
            <button
              type="button"
              className={builtinImplNode.session_continuity === "persistent" ? "on" : ""}
              onClick={() =>
                onMutateActiveTemplate((bp) =>
                  updateNormalBuiltinImplementNode(bp, (n) => ({
                    ...n,
                    fresh_context: false,
                    session_continuity: "persistent",
                  })),
                )
              }
            >
              持久热复用
            </button>
            <button
              type="button"
              className={builtinImplNode.session_continuity === "cold" ? "on" : ""}
              onClick={() =>
                onMutateActiveTemplate((bp) =>
                  updateNormalBuiltinImplementNode(bp, (n) => ({
                    ...n,
                    fresh_context: true,
                    session_continuity: "cold",
                  })),
                )
              }
            >
              每次冷启动
            </button>
          </div>
        </div>
        <p className="wf-v7-insp-note">
          红绿锁卷会在主实施前插入冷隔离「先写红灯失败测试」节点；回炉第 3
          轮或高风险升级时内核自动切冷会话。
        </p>
      </div>
    );
  }

  if (bindingKey === "review") {
    const parallelEligible = canUseParallelVerify(loopNode);

    return (
      <div className="insp-sec">
        <div className="insp-h">
          <ShieldIcon />
          <span>审查与循环策略</span>
        </div>
        <p className="wf-v7-insp-note">
          0-Token
          快进规则：默认仅改动文档时跳过「独立审查」与「真实验收」，仅改动测试时跳过「真实验收」；在立项页勾选「必经独立内容审查」或启用「人工最终验收」可强制保留对应阶段。
        </p>
        <label className="rule wf-v7-switch-row">
          <span>审查避开实施所用模型</span>
          <span className="switch">
            <input
              type="checkbox"
              aria-label="审查避开实施所用模型"
              checked={draft.heterogeneous_review}
              onChange={(e) => {
                const checked = (e.currentTarget as HTMLInputElement).checked;
                onMutateDraft((prev) => ({ ...prev, heterogeneous_review: checked }));
              }}
            />
            <span />
          </span>
        </label>
        {reviewWarning ? (
          <p className="warn-line wf-v7-insp-alert" role="alert">
            {reviewWarning}
          </p>
        ) : null}
        {loopNode ? (
          <>
            <label className="rule wf-v7-switch-row">
              <span>并行门禁校验</span>
              <span className="switch">
                <input
                  type="checkbox"
                  aria-label="并行门禁校验"
                  disabled={!parallelEligible}
                  checked={parallelEligible && Boolean(loopNode.parallel_verify)}
                  onChange={(e) => {
                    if (!parallelEligible) return;
                    const checked = (e.currentTarget as HTMLInputElement).checked;
                    onMutateActiveTemplate((bp) => ({
                      ...bp,
                      steps: bp.steps.map((s) =>
                        s.kind === "loop" ? { ...s, parallel_verify: checked } : s,
                      ),
                    }));
                  }}
                />
                <span />
              </span>
            </label>
            {!parallelEligible ? (
              <p className="wf-v7-insp-note">
                需闭环内「真实验收」与「独立审查」紧邻且无自定义步骤阻隔，才可启用并行门禁校验。
              </p>
            ) : null}
            <div>
              <div className="wf-v7-field-label">最大循环退回轮数</div>
              <div className="seg" role="radiogroup" aria-label="最大循环退回轮数">
                {LOOP_ROUNDS_OPTIONS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    role="radio"
                    aria-checked={loopNode.max_rounds === n}
                    className={loopNode.max_rounds === n ? "on" : ""}
                    onClick={() =>
                      onMutateActiveTemplate((bp) => ({
                        ...bp,
                        steps: bp.steps.map((s) =>
                          s.kind === "loop" ? { ...s, max_rounds: n } : s,
                        ),
                      }))
                    }
                  >
                    {n} 轮
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : null}
      </div>
    );
  }

  if (bindingKey === "accept") {
    return (
      <div className="insp-sec">
        <div className="insp-h">
          <ShieldIcon />
          <span>验收能力声明</span>
        </div>
        <div className="verifier-cap-row" role="group" aria-label="验收能力声明">
          {VERIFIER_CAPABILITIES.map((cap) => {
            const declared = draft.verifier_capabilities ?? ["cli"];
            const active = declared.includes(cap);
            return (
              <button
                key={cap}
                type="button"
                aria-pressed={active}
                className={`verifier-cap-btn ${active ? "on" : ""}`}
                onClick={() => {
                  const next = active ? declared.filter((c) => c !== cap) : [...declared, cap];
                  if (next.length === 0) return;
                  onMutateDraft((prev) => ({ ...prev, verifier_capabilities: next }));
                }}
              >
                {VERIFIER_CAPABILITY_LABELS[cap]}
              </button>
            );
          })}
        </div>
        <p className="wf-v7-insp-note">
          真实验收通过真实入口与产物核查，失败将自动回炉实施修复；此处仅声明所绑 Agent
          自身具备的能力（Kiln 不内置浏览器驱动）。
        </p>
      </div>
    );
  }

  if (bindingKey === "advisor") {
    return (
      <div className="insp-sec">
        <div className="insp-h">
          <ShieldIcon />
          <span>五条人类硬红线守卫</span>
        </div>
        <ul className="wf-v7-redline-list">
          {ADVISOR_FIVE_REDLINES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </div>
    );
  }

  return null;
}

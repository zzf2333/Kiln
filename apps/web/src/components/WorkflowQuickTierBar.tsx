import { useEffect, useState } from "react";
import type {
  ReasoningEffort,
  WorkflowAtomicNode,
  WorkflowBindingKey,
  WorkflowNodeBinding,
  WorkflowStep,
  WorkflowsConfig,
} from "@kiln/protocol/web";
import type { AgentDescriptorInfo, ProviderRuntimeStatus } from "../api/types";
import { SparkleIcon } from "./Icons";
import { KilnSelect, type KilnSelectOption } from "./KilnSelect";
import { modelsForProvider } from "./workflowMeta";

export interface QuickTierChoice {
  provider: string;
  model: string;
  effort?: ReasoningEffort;
}

export interface QuickTierSlots {
  flagship: QuickTierChoice;
  primary: QuickTierChoice;
  fast: QuickTierChoice;
}

function samePair(a: QuickTierChoice, b: QuickTierChoice): boolean {
  return a.provider === b.provider && a.model === b.model;
}

function clearBuiltinNodeBinding(node: WorkflowAtomicNode): WorkflowAtomicNode {
  if (node.kind === "agent" && !node.id && node.binding) {
    const rest = { ...node };
    delete rest.binding;
    return rest;
  }
  return node;
}

/**
 * Purely maps Flagship / Primary / Fast three-tier selections into `stage_bindings`
 * while preserving custom workflow templates and allowing fine-grained node overrides afterward.
 */
export function applyQuickTierLineup(
  draft: WorkflowsConfig,
  slots: QuickTierSlots,
): WorkflowsConfig {
  const flagship: WorkflowNodeBinding = {
    provider: slots.flagship.provider,
    model: slots.flagship.model,
    effort: slots.flagship.effort ?? "high",
  };
  const primary: WorkflowNodeBinding = {
    provider: slots.primary.provider,
    model: slots.primary.model,
    effort: slots.primary.effort ?? "medium",
  };
  const fast: WorkflowNodeBinding = {
    provider: slots.fast.provider,
    model: slots.fast.model,
    effort: slots.fast.effort ?? "low",
  };

  const advisorDisabled = draft.disabled_stages?.advisor === true;
  const nextBindings: WorkflowsConfig["stage_bindings"] = {
    ...draft.stage_bindings,
    intake: { ...flagship },
    plan: { ...flagship },
    ...(advisorDisabled ? {} : { advisor: { ...flagship } }),
    resolver: { ...flagship },
    review: { ...flagship },
    implement: { ...primary },
    accept: { ...primary },
    research: { ...fast },
    triage: { ...fast },
    retro: { ...fast },
  };

  const nextFallbacks: WorkflowsConfig["stage_fallbacks"] = {
    ...draft.stage_fallbacks,
  };
  if (
    draft.heterogeneous_review &&
    samePair(slots.flagship, slots.primary) &&
    !samePair(slots.fast, slots.primary)
  ) {
    const existing = nextFallbacks.review ?? [];
    const deduped = existing.filter(
      (fb) => !(fb.provider === fast.provider && fb.model === fast.model),
    );
    nextFallbacks.review = [
      { provider: fast.provider, model: fast.model, effort: "high" },
      ...deduped,
    ];
  }

  const nextTemplates = draft.templates.map((tpl) => {
    if (!tpl.builtin) {
      return tpl;
    }
    return {
      ...tpl,
      blueprint: {
        ...tpl.blueprint,
        steps: tpl.blueprint.steps.map((step): WorkflowStep => {
          if (step.kind === "loop") {
            return {
              ...step,
              steps: step.steps.map(clearBuiltinNodeBinding),
            };
          }
          return clearBuiltinNodeBinding(step);
        }),
      },
    };
  });

  const nextDeliverBinding =
    draft.deliver_mode && draft.deliver_mode !== "kernel" ? { ...primary } : draft.deliver_binding;

  const clearedFullAccess = { ...(draft.allow_full_access_fallback ?? {}) };
  for (const key of [
    "intake",
    "plan",
    "advisor",
    "resolver",
    "review",
    "implement",
    "accept",
    "research",
    "triage",
    "retro",
  ] satisfies WorkflowBindingKey[]) {
    if (key in clearedFullAccess) {
      delete clearedFullAccess[key];
    }
  }

  return {
    ...draft,
    stage_bindings: nextBindings,
    stage_fallbacks: nextFallbacks,
    allow_full_access_fallback: clearedFullAccess,
    ...(nextDeliverBinding ? { deliver_binding: nextDeliverBinding } : {}),
    templates: nextTemplates,
  };
}

function encodePair(provider: string, model: string): string {
  return `${provider}:::${model}`;
}

function decodePair(encoded: string): QuickTierChoice | null {
  const sep = encoded.indexOf(":::");
  if (sep <= 0) return null;
  const provider = encoded.slice(0, sep);
  const model = encoded.slice(sep + 3);
  if (!provider || !model) return null;
  return { provider, model };
}

function pickInitialValue(
  binding: WorkflowNodeBinding | undefined,
  options: readonly KilnSelectOption[],
  fallbackIndex = 0,
): string {
  if (binding) {
    const candidate = encodePair(binding.provider, binding.model);
    if (options.some((o) => o.value === candidate)) {
      return candidate;
    }
  }
  return options[Math.min(fallbackIndex, Math.max(0, options.length - 1))]?.value ?? "";
}

export interface WorkflowQuickTierBarProps {
  draft: WorkflowsConfig;
  providerChoices: ReadonlyArray<{
    id: string;
    label: string;
    status: ProviderRuntimeStatus["status"];
  }>;
  agents: readonly AgentDescriptorInfo[];
  customModelsByProvider: Map<string, string[]>;
  onApplyLineup: (nextDraft: WorkflowsConfig) => void;
}

export function WorkflowQuickTierBar({
  draft,
  providerChoices,
  agents,
  customModelsByProvider,
  onApplyLineup,
}: WorkflowQuickTierBarProps) {
  const pairOptions: KilnSelectOption[] = [];
  const seen = new Set<string>();

  for (const prov of providerChoices) {
    const models = modelsForProvider(prov.id, agents, customModelsByProvider);
    const resolvedModels = models.length > 0 ? models : ["default"];
    for (const model of resolvedModels) {
      const value = encodePair(prov.id, model);
      if (seen.has(value)) continue;
      seen.add(value);
      pairOptions.push({
        value,
        label: `${prov.label} / ${model}`,
      });
    }
  }

  for (const key of ["plan", "advisor", "review", "implement", "research"] as const) {
    const b = draft.stage_bindings[key];
    if (!b) continue;
    const value = encodePair(b.provider, b.model);
    if (!seen.has(value)) {
      seen.add(value);
      pairOptions.push({
        value,
        label: `${b.provider} / ${b.model}`,
      });
    }
  }

  const [flagshipVal, setFlagshipVal] = useState<string>(() =>
    pickInitialValue(
      draft.stage_bindings.plan ?? draft.stage_bindings.advisor ?? draft.stage_bindings.review,
      pairOptions,
      0,
    ),
  );
  const [primaryVal, setPrimaryVal] = useState<string>(() =>
    pickInitialValue(
      draft.stage_bindings.implement ?? draft.stage_bindings.accept,
      pairOptions,
      pairOptions.length > 1 ? 1 : 0,
    ),
  );
  const [fastVal, setFastVal] = useState<string>(() =>
    pickInitialValue(
      draft.stage_bindings.research ?? draft.stage_bindings.triage,
      pairOptions,
      pairOptions.length > 2 ? 2 : 0,
    ),
  );

  useEffect(() => {
    if (pairOptions.length === 0) return;
    if (!flagshipVal || !pairOptions.some((o) => o.value === flagshipVal)) {
      setFlagshipVal(
        pickInitialValue(
          draft.stage_bindings.plan ?? draft.stage_bindings.advisor ?? draft.stage_bindings.review,
          pairOptions,
          0,
        ),
      );
    }
    if (!primaryVal || !pairOptions.some((o) => o.value === primaryVal)) {
      setPrimaryVal(
        pickInitialValue(
          draft.stage_bindings.implement ?? draft.stage_bindings.accept,
          pairOptions,
          pairOptions.length > 1 ? 1 : 0,
        ),
      );
    }
    if (!fastVal || !pairOptions.some((o) => o.value === fastVal)) {
      setFastVal(
        pickInitialValue(
          draft.stage_bindings.research ?? draft.stage_bindings.triage,
          pairOptions,
          pairOptions.length > 2 ? 2 : 0,
        ),
      );
    }
  }, [
    pairOptions.length,
    draft.stage_bindings.plan?.provider,
    draft.stage_bindings.plan?.model,
    draft.stage_bindings.implement?.provider,
    draft.stage_bindings.implement?.model,
    draft.stage_bindings.research?.provider,
    draft.stage_bindings.research?.model,
  ]);

  const canApply = pairOptions.length > 0 && flagshipVal && primaryVal && fastVal;

  const handleApply = (): void => {
    const f = decodePair(flagshipVal);
    const p = decodePair(primaryVal);
    const s = decodePair(fastVal);
    if (!f || !p || !s) return;
    onApplyLineup(
      applyQuickTierLineup(draft, {
        flagship: { ...f, effort: "high" },
        primary: { ...p, effort: "medium" },
        fast: { ...s, effort: "low" },
      }),
    );
  };

  return (
    <section
      className="wf-quick-tier-bar wf-v7-tier-strip"
      aria-label="三档快速配流"
      data-wf-quick-tier-bar="true"
    >
      <div className="wf-quick-tier-head">
        <SparkleIcon />
        <span>快速配流</span>
      </div>

      <div className="wf-quick-tier-slots">
        <div className="wf-quick-tier-slot">
          <span>旗舰脑</span>
          <KilnSelect
            className="select select-sm mono"
            ariaLabel="旗舰脑模型"
            disabled={pairOptions.length === 0}
            placeholder="请先接入订阅"
            value={flagshipVal}
            options={pairOptions}
            onChange={setFlagshipVal}
          />
        </div>

        <div className="wf-quick-tier-slot">
          <span>主力手</span>
          <KilnSelect
            className="select select-sm mono"
            ariaLabel="主力手模型"
            disabled={pairOptions.length === 0}
            placeholder="请先接入订阅"
            value={primaryVal}
            options={pairOptions}
            onChange={setPrimaryVal}
          />
        </div>

        <div className="wf-quick-tier-slot">
          <span>快手</span>
          <KilnSelect
            className="select select-sm mono"
            ariaLabel="快手模型"
            disabled={pairOptions.length === 0}
            placeholder="请先接入订阅"
            value={fastVal}
            options={pairOptions}
            onChange={setFastVal}
          />
        </div>
      </div>

      <div className="wf-quick-tier-actions">
        <button
          type="button"
          className="btn btn-sm btn-light"
          data-wf-quick-fill-btn="true"
          disabled={!canApply}
          onClick={handleApply}
        >
          一键填满流程
        </button>
      </div>
    </section>
  );
}

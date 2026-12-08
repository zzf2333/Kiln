import { useEffect, useRef, useState } from "react";
import {
  DERIVED_ROSTER_INHERITANCE,
  buildWorkflowPreset,
  createDefaultWorkflowTemplates,
  ensureWorkflowAcceptStep,
  resolveInheritedStageBindingSource,
  type ReasoningEffort,
  type WorkflowAgentNode,
  type WorkflowBindingKey,
  type WorkflowBlueprint,
  type WorkflowNodeBinding,
  type WorkflowNodeOnFail,
  type WorkflowTemplate,
  type WorkflowsConfig,
  validateWorkflowBlueprint,
} from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../api/types";
import { AutonomyModeCapsule } from "../components/AutonomyModeCapsule";
import { PlusIcon, RefreshIcon } from "../components/Icons";
import { KilnSelect } from "../components/KilnSelect";
import { ViewFrame } from "../components/ViewFrame";
import { WorkflowQuickTierBar } from "../components/WorkflowQuickTierBar";
import { WorkflowBlueprintCanvas } from "../components/workflow/WorkflowBlueprintCanvas";
import { WorkflowInspectorDrawer } from "../components/workflow/WorkflowInspectorDrawer";
import { WorkflowPoolStrip } from "../components/workflow/WorkflowPoolStrip";
import { WorkflowNewTemplateModal } from "../components/workflow/WorkflowSideInspectors";
import {
  deriveWorkflowCanvasLayout,
  findCustomNodeById,
  insertCustomNodeWithLocation,
  preservedPresetForTemplate,
  resolveReviewCollisionInfo,
  toggleOptionalStageInConfig,
  toggleReviewLoopInBlueprint,
} from "../components/workflow/workflowLayout";
import {
  cloneBlueprint,
  cloneWorkflowsConfig,
  defaultRoleForStage,
  getSlotPresets,
  modelsForProvider,
  normalizeBlueprintSafetyOnly,
  sanitizeBlueprintForSave,
  withAdvisorEnabledToggled,
  type SelectedTarget,
  type SlotSpec,
} from "../components/workflowMeta";
import { useKilnStore } from "../state/store";

export function WorkflowView() {
  const { store, state } = useKilnStore();
  const { workflows, providerStatuses, providersConfig, agents, authMode } = state;

  const [draft, setDraft] = useState<WorkflowsConfig>(() => cloneWorkflowsConfig(workflows));
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const draftVersionRef = useRef(0);

  const lastAdvisorBindingRef = useRef<WorkflowNodeBinding | undefined>(
    workflows.stage_bindings.advisor,
  );
  if (draft.stage_bindings.advisor) {
    lastAdvisorBindingRef.current = draft.stage_bindings.advisor;
  }

  const [activeTemplateId, setActiveTemplateId] = useState<string>(
    () => workflows.default_template_id || workflows.templates[0]?.id || "standard_dev",
  );
  const [selected, setSelected] = useState<SelectedTarget | null>(null);

  const [refreshBusy, setRefreshBusy] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [batchPreviewOpen, setBatchPreviewOpen] = useState(false);
  const [batchSaveBusy, setBatchSaveBusy] = useState(false);

  const [customModelDraft, setCustomModelDraft] = useState("");
  const [fbAddProvider, setFbAddProvider] = useState("");
  const [fbAddModel, setFbAddModel] = useState("");
  const [pendingConfirmFullAccessKey, setPendingConfirmFullAccessKey] =
    useState<WorkflowBindingKey | null>(null);

  const [newTplOpen, setNewTplOpen] = useState(false);
  const [newTplName, setNewTplName] = useState("");
  const [newTplDesc, setNewTplDesc] = useState("");
  const [newTplBaseId, setNewTplBaseId] = useState("standard_dev");
  const [newTplError, setNewTplError] = useState<string | null>(null);

  const [slotLabel, setSlotLabel] = useState("");
  const [slotPerm, setSlotPerm] = useState<"read_only" | "workspace_write">("read_only");
  const [slotStage, setSlotStage] = useState<"research" | "plan" | "implement" | "review">(
    "research",
  );
  const [slotProvider, setSlotProvider] = useState("");
  const [slotModel, setSlotModel] = useState("");
  const [slotEffort, setSlotEffort] = useState<ReasoningEffort>("medium");
  const [slotInstructions, setSlotInstructions] = useState("");
  const [slotOnFail, setSlotOnFail] = useState<WorkflowNodeOnFail>("loop_back");
  const [slotError, setSlotError] = useState<string | null>(null);

  useEffect(() => {
    if (dirtyRef.current) return;
    const cloned = cloneWorkflowsConfig(workflows);
    setDraft(cloned);
    if (cloned.stage_bindings.advisor) {
      lastAdvisorBindingRef.current = cloned.stage_bindings.advisor;
    }
    if (!cloned.templates.some((t) => t.id === activeTemplateId)) {
      setActiveTemplateId(cloned.default_template_id || cloned.templates[0]?.id || "standard_dev");
    }
  }, [workflows]);

  const activeTemplate: WorkflowTemplate =
    draft.templates.find((t) => t.id === activeTemplateId) ??
    draft.templates[0] ??
    createDefaultWorkflowTemplates()[0]!;

  const statusByProvider = new Map<string, ProviderRuntimeStatus>(
    providerStatuses.map((p) => [p.provider_id, p]),
  );
  const disabledProviderIds = new Set(
    (providersConfig?.providers ?? []).filter((p) => !p.enabled).map((p) => p.id),
  );
  const isProviderVisible = (providerId: string): boolean =>
    !disabledProviderIds.has(providerId) &&
    statusByProvider.get(providerId)?.status !== "unavailable";

  const visibleProviders = providerStatuses.filter((p) => isProviderVisible(p.provider_id));
  const customModelsByProvider = new Map<string, string[]>();
  const quotaBudgetByProvider = new Map<string, number>();
  if (providersConfig) {
    for (const p of providersConfig.providers) {
      customModelsByProvider.set(p.id, p.custom_models ?? []);
      if (p.quota?.soft_daily_usd) quotaBudgetByProvider.set(p.id, p.quota.soft_daily_usd);
    }
  }

  const providerChoices = Array.from(
    new Map<string, { id: string; label: string; status: ProviderRuntimeStatus["status"] }>([
      ...visibleProviders.map(
        (p): [string, { id: string; label: string; status: ProviderRuntimeStatus["status"] }] => [
          p.provider_id,
          { id: p.provider_id, label: p.label, status: p.status },
        ],
      ),
      ...agents
        .filter((a) => isProviderVisible(a.id))
        .map(
          (a): [string, { id: string; label: string; status: ProviderRuntimeStatus["status"] }] => [
            a.id,
            {
              id: a.id,
              label: a.label ?? a.id,
              status: statusByProvider.get(a.id)?.status ?? "ready",
            },
          ],
        ),
    ]).values(),
  );

  const defaultProviderId =
    providerChoices.find((p) => p.status === "ready")?.id ?? providerChoices[0]?.id ?? "codex";

  const pickDefaultBinding = (preferredProvider?: string): WorkflowNodeBinding => {
    const pid = preferredProvider || defaultProviderId;
    return {
      provider: pid,
      model: modelsForProvider(pid, agents, customModelsByProvider)[0] ?? "default",
      effort: "medium",
    };
  };

  const mutateDraft = (updater: (prev: WorkflowsConfig) => WorkflowsConfig): void => {
    draftVersionRef.current += 1;
    setDraft((prev) => updater(prev));
    setDirty(true);
  };

  const mutateActiveTemplate = (updater: (bp: WorkflowBlueprint) => WorkflowBlueprint): void => {
    mutateDraft((prev) => ({
      ...prev,
      templates: prev.templates.map((tpl) => {
        if (tpl.id !== activeTemplate.id) return tpl;
        const cleaned = normalizeBlueprintSafetyOnly(updater(cloneBlueprint(tpl.blueprint)));
        const preservedPreset = preservedPresetForTemplate(tpl);
        return {
          ...tpl,
          blueprint:
            cleaned.preset === preservedPreset ? cleaned : { ...cleaned, preset: preservedPreset },
        };
      }),
    }));
  };

  const getEffectiveStageBinding = (
    key: WorkflowBindingKey,
  ): { binding: WorkflowNodeBinding | undefined; inheritedFrom: WorkflowBindingKey | null } => {
    const direct = draft.stage_bindings[key];
    if (direct) return { binding: direct, inheritedFrom: null };
    const anc = resolveInheritedStageBindingSource(
      key,
      draft.stage_bindings,
      DERIVED_ROSTER_INHERITANCE,
      draft.disabled_stages,
    );
    return anc && draft.stage_bindings[anc]
      ? { binding: draft.stage_bindings[anc], inheritedFrom: anc }
      : { binding: undefined, inheritedFrom: null };
  };

  const reviewStatus = resolveReviewCollisionInfo({
    draft,
    statusByProvider,
    planBinding: getEffectiveStageBinding("plan").binding,
  });

  const slotDisallowsResearch = (slot: SlotSpec): boolean => {
    if (slot.zone !== "pre_implement" || slot.insertTarget.scope !== "top") return false;
    return activeTemplate.blueprint.steps
      .slice(0, slot.insertTarget.index)
      .some((s) => s.kind === "agent" && s.stage === "plan");
  };

  const openSlotInspector = (slot: SlotSpec): void => {
    const disallowResearch = slotDisallowsResearch(slot);
    const presets = getSlotPresets(slot.zone).filter(
      (p) => !disallowResearch || p.stage !== "research",
    );
    const first = presets[0] ?? getSlotPresets(slot.zone)[0]!;
    const defBinding = pickDefaultBinding();
    setSlotLabel("");
    setSlotPerm(first.perm);
    setSlotStage(first.stage);
    setSlotProvider(defBinding.provider);
    setSlotModel(defBinding.model);
    setSlotEffort(defBinding.effort ?? "medium");
    setSlotInstructions("");
    setSlotOnFail(first.onFail ?? "loop_back");
    setSlotError(null);
    setSelected({ kind: "slot", slot });
  };

  const handleInsertCustomNode = (slot: SlotSpec): void => {
    const label = slotLabel.trim();
    if (!label) {
      setSlotError("请填写步骤名称");
      return;
    }
    const id = `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const node: WorkflowAgentNode = {
      kind: "agent",
      id,
      label,
      stage: slotStage,
      role: defaultRoleForStage(slotStage),
      fresh_context: true,
      binding: {
        provider: slotProvider || defaultProviderId,
        model: slotModel.trim() || "default",
        effort: slotEffort,
      },
      ...(slotInstructions.trim() ? { instructions: slotInstructions.trim() } : {}),
      ...(slotStage === "review" ? { on_fail: slotOnFail } : {}),
    };
    const { blueprint: finalBp, located } = insertCustomNodeWithLocation(
      activeTemplate.blueprint,
      slot,
      node,
      preservedPresetForTemplate(activeTemplate),
    );
    if (!located) {
      setSlotError("当前插槽位置已失效，请重新选择连接线「+」");
      return;
    }
    const validation = validateWorkflowBlueprint(sanitizeBlueprintForSave(finalBp));
    if (!validation.ok) {
      setSlotError(validation.errors[0] ?? "当前插槽顺序不符合流程约束");
      return;
    }
    mutateActiveTemplate(() => finalBp);
    setSelected(located);
    store.showToast(`已插入步骤「${label}」`);
  };

  const handleRefresh = async (): Promise<void> => {
    if (refreshBusy) return;
    setRefreshBusy(true);
    try {
      await Promise.all([
        store.refreshProviders(),
        store.refreshAgents(true),
        ...(authMode === "local" ? [store.refreshProvidersConfig()] : []),
      ]);
    } finally {
      setRefreshBusy(false);
    }
  };

  const normalizeWorkflowsForSave = (cfg: WorkflowsConfig): WorkflowsConfig => ({
    ...cfg,
    templates: cfg.templates.map((tpl) => {
      const cleaned = sanitizeBlueprintForSave(tpl.blueprint);
      const preservedPreset = preservedPresetForTemplate(tpl);
      return {
        ...tpl,
        blueprint:
          cleaned.preset === preservedPreset ? cleaned : { ...cleaned, preset: preservedPreset },
      };
    }),
  });

  const handleSave = async (): Promise<void> => {
    if (saveBusy || batchSaveBusy) return;
    setSaveBusy(true);
    const saveStartVersion = draftVersionRef.current;
    try {
      const normalizedDraft = normalizeWorkflowsForSave(draft);
      const ok = await store.saveSettingsSection("workflows", normalizedDraft);
      if (ok && draftVersionRef.current === saveStartVersion) {
        setDraft(cloneWorkflowsConfig(normalizedDraft));
        setDirty(false);
      }
    } finally {
      setSaveBusy(false);
    }
  };

  const handleCreateTemplate = (): void => {
    const name = newTplName.trim();
    if (!name) {
      setNewTplError("请填写模板名称");
      return;
    }
    const baseTpl = draft.templates.find((t) => t.id === newTplBaseId) ?? draft.templates[0];
    const baseBp = baseTpl
      ? cloneBlueprint(baseTpl.blueprint)
      : buildWorkflowPreset("standard_dev");
    const newId = `tpl_${Date.now().toString(36)}`;
    const nextTpl: WorkflowTemplate = {
      id: newId,
      name,
      ...(newTplDesc.trim() ? { description: newTplDesc.trim() } : {}),
      builtin: false,
      blueprint: sanitizeBlueprintForSave(
        ensureWorkflowAcceptStep({ ...baseBp, preset: "custom" }),
      ),
    };
    mutateDraft((prev) => ({ ...prev, templates: [...prev.templates, nextTpl] }));
    setActiveTemplateId(newId);
    setNewTplOpen(false);
    store.showToast(`已新建模板「${name}」，记得点击保存工作流`);
  };

  const handleDuplicateTemplate = (): void => {
    const copyId = `tpl_${Date.now().toString(36)}`;
    const copyName = `${activeTemplate.name} (副本)`;
    const nextTpl: WorkflowTemplate = {
      id: copyId,
      name: copyName,
      ...(activeTemplate.description ? { description: activeTemplate.description } : {}),
      builtin: false,
      blueprint: { ...cloneBlueprint(activeTemplate.blueprint), preset: "custom" },
    };
    mutateDraft((prev) => ({ ...prev, templates: [...prev.templates, nextTpl] }));
    setActiveTemplateId(copyId);
    store.showToast(`已复制模板「${copyName}」`);
  };

  const handleDeleteTemplate = (): void => {
    if (activeTemplate.builtin) return;
    const deletedName = activeTemplate.name;
    const remaining = draft.templates.filter((t) => t.id !== activeTemplate.id);
    const fallbackTpl = remaining[0] ?? createDefaultWorkflowTemplates()[0]!;
    mutateDraft((prev) => ({
      ...prev,
      default_template_id:
        prev.default_template_id === activeTemplate.id ? fallbackTpl.id : prev.default_template_id,
      templates: remaining,
    }));
    setActiveTemplateId(fallbackTpl.id);
    setSelected(null);
    store.showToast(`已删除模板「${deletedName}」`);
  };

  const layout = deriveWorkflowCanvasLayout(activeTemplate.blueprint);

  return (
    <ViewFrame
      left={
        <>
          <h1 className="tb-title">工作流</h1>
          <div className="wf-tpl-controls">
            <KilnSelect
              className="select select-sm"
              ariaLabel="当前工作流模板"
              value={activeTemplate.id}
              options={draft.templates.map((t) => ({
                value: t.id,
                label: t.id === draft.default_template_id ? `${t.name}（默认）` : t.name,
              }))}
              onChange={(tplId) => {
                setActiveTemplateId(tplId);
                setSelected(null);
              }}
            />
            {draft.default_template_id !== activeTemplate.id ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() =>
                  mutateDraft((prev) => ({ ...prev, default_template_id: activeTemplate.id }))
                }
              >
                设为默认
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setNewTplName("");
                setNewTplDesc("");
                setNewTplBaseId(activeTemplate.id);
                setNewTplError(null);
                setNewTplOpen(true);
              }}
            >
              <PlusIcon />
              <span>新建模板</span>
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={handleDuplicateTemplate}
            >
              复制
            </button>
            {!activeTemplate.builtin ? (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                aria-label="删除模板"
                onClick={handleDeleteTemplate}
              >
                删除模板
              </button>
            ) : null}
          </div>
        </>
      }
      right={
        <>
          <AutonomyModeCapsule
            compact
            value={draft.default_autonomy ?? "cruise"}
            onChange={(default_autonomy) => mutateDraft((prev) => ({ ...prev, default_autonomy }))}
          />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={refreshBusy}
            onClick={() => void handleRefresh()}
          >
            <RefreshIcon />
            <span>{refreshBusy ? "刷新中…" : "重新读取"}</span>
          </button>
          <button
            type="button"
            className={`btn btn-sm ${dirty ? "btn-light" : ""}`}
            disabled={saveBusy || batchSaveBusy}
            onClick={() => void handleSave()}
          >
            {saveBusy ? "保存中…" : dirty ? "保存工作流 *" : "保存工作流"}
          </button>
        </>
      }
    >
      <div className="wf-v7-ribbon">
        <WorkflowPoolStrip
          visibleProviders={visibleProviders}
          quotaBudgetByProvider={quotaBudgetByProvider}
          draft={draft}
          agents={agents}
          customModelsByProvider={customModelsByProvider}
          providersConfig={providersConfig}
          providerStatuses={providerStatuses}
          authMode={authMode}
          batchPreviewOpen={batchPreviewOpen}
          batchSaveBusy={batchSaveBusy}
          saveBusy={saveBusy}
          onToggleBatchPreview={() => setBatchPreviewOpen((p) => !p)}
          onCloseBatchPreview={() => setBatchPreviewOpen(false)}
          onSaveBatchPlan={async (nextWorkflows) => {
            if (batchSaveBusy || saveBusy) return;
            setBatchSaveBusy(true);
            const saveStartVersion = draftVersionRef.current;
            try {
              const normalizedBatch = normalizeWorkflowsForSave(nextWorkflows);
              const ok = await store.saveSettingsSection("workflows", normalizedBatch);
              if (ok && draftVersionRef.current === saveStartVersion) {
                setDraft(cloneWorkflowsConfig(normalizedBatch));
                setDirty(false);
                setBatchPreviewOpen(false);
              }
            } finally {
              setBatchSaveBusy(false);
            }
          }}
          onManageProviders={() => store.go("settings", { settingsTab: "providers" })}
        />

        <WorkflowQuickTierBar
          draft={draft}
          providerChoices={providerChoices}
          agents={agents}
          customModelsByProvider={customModelsByProvider}
          onApplyLineup={(nextDraft) => {
            mutateDraft(() => nextDraft);
            store.showToast("已按三档配流填满流程节点");
          }}
        />
      </div>

      <div className="wf-split wf-v7-split">
        <WorkflowBlueprintCanvas
          draft={draft}
          loopIndex={layout.loopIndex}
          loopNode={layout.loopNode}
          loopHasAccept={layout.loopHasAccept}
          topPreItems={layout.topPreItems}
          topCoreItems={layout.topCoreItems}
          topPostItems={layout.topPostItems}
          hasResearch={layout.hasResearch}
          hasPlan={layout.hasPlan}
          hasReviewLoop={layout.hasReviewLoop}
          intakeNum={layout.intakeNum}
          preStepNums={layout.preStepNums}
          loopStepNums={layout.loopStepNums}
          coreStepNums={layout.coreStepNums}
          postStepNums={layout.postStepNums}
          deliverNum={layout.deliverNum}
          deliverInsertIdx={layout.deliverInsertIdx}
          selected={selected}
          statusByProvider={statusByProvider}
          reviewStatus={reviewStatus}
          getEffectiveStageBinding={getEffectiveStageBinding}
          onSelect={setSelected}
          onOpenSlot={openSlotInspector}
          onCloseDrawer={() => setSelected(null)}
          onToggleOptionalStage={(stage) => {
            const nextDraft = toggleOptionalStageInConfig({
              prev: draft,
              activeTemplateId: activeTemplate.id,
              stage,
              fallbackDefaultBinding: pickDefaultBinding(),
            });
            mutateDraft(() => nextDraft);
            if (!selected) return;
            if (selected.kind === "slot") {
              setSelected(null);
            } else if (selected.kind === "blueprint_node") {
              const updatedTpl = nextDraft.templates.find((t) => t.id === activeTemplate.id);
              if (updatedTpl && !findCustomNodeById(updatedTpl.blueprint, selected.nodeId)) {
                setSelected(null);
              }
            } else if (selected.kind === "stage" && selected.key === stage) {
              const updatedTpl = nextDraft.templates.find((t) => t.id === activeTemplate.id);
              const stillHas = updatedTpl?.blueprint.steps.some(
                (s) => s.kind === "agent" && s.stage === stage,
              );
              if (!stillHas) setSelected(null);
            }
          }}
          onToggleReviewLoop={() => {
            const nextBp = toggleReviewLoopInBlueprint(
              activeTemplate.blueprint,
              preservedPresetForTemplate(activeTemplate),
            );
            mutateActiveTemplate(() => nextBp);
            if (
              selected &&
              (selected.kind === "slot" ||
                (selected.kind === "stage" && selected.key === "review") ||
                (selected.kind === "blueprint_node" &&
                  !findCustomNodeById(nextBp, selected.nodeId)))
            ) {
              setSelected(null);
            }
          }}
        />
        <WorkflowInspectorDrawer
          selected={selected}
          draft={draft}
          displayBlueprint={layout.displayBlueprint}
          loopNode={layout.loopNode}
          agents={agents}
          providerChoices={providerChoices}
          statusByProvider={statusByProvider}
          customModelsByProvider={customModelsByProvider}
          defaultProviderId={defaultProviderId}
          reviewStatus={reviewStatus}
          slotLabel={slotLabel}
          slotPerm={slotPerm}
          slotStage={slotStage}
          slotProvider={slotProvider}
          slotModel={slotModel}
          slotEffort={slotEffort}
          slotInstructions={slotInstructions}
          slotOnFail={slotOnFail}
          slotError={slotError}
          slotDisallowsResearch={slotDisallowsResearch}
          onSetSlotLabel={setSlotLabel}
          onSetSlotPerm={setSlotPerm}
          onSetSlotStage={setSlotStage}
          onSetSlotProvider={setSlotProvider}
          onSetSlotModel={setSlotModel}
          onSetSlotEffort={setSlotEffort}
          onSetSlotInstructions={setSlotInstructions}
          onSetSlotOnFail={setSlotOnFail}
          onClearSlotError={() => setSlotError(null)}
          onConfirmInsert={handleInsertCustomNode}
          customModelDraft={customModelDraft}
          fbAddProvider={fbAddProvider}
          fbAddModel={fbAddModel}
          pendingConfirmFullAccessKey={pendingConfirmFullAccessKey}
          getEffectiveStageBinding={getEffectiveStageBinding}
          pickDefaultBinding={pickDefaultBinding}
          onSetCustomModelDraft={setCustomModelDraft}
          onSetFbAddProvider={setFbAddProvider}
          onSetFbAddModel={setFbAddModel}
          onSetPendingConfirmFullAccessKey={setPendingConfirmFullAccessKey}
          onMutateDraft={mutateDraft}
          onMutateActiveTemplate={mutateActiveTemplate}
          onToggleAdvisorEnabled={(enabled) => {
            if (!enabled && draft.stage_bindings.advisor) {
              lastAdvisorBindingRef.current = draft.stage_bindings.advisor;
            }
            mutateDraft((prev) =>
              withAdvisorEnabledToggled(prev, enabled, lastAdvisorBindingRef.current),
            );
          }}
          onSelect={setSelected}
          onClose={() => setSelected(null)}
        />
      </div>

      <WorkflowNewTemplateModal
        open={newTplOpen}
        templates={draft.templates}
        name={newTplName}
        desc={newTplDesc}
        baseId={newTplBaseId}
        error={newTplError}
        onOpenChange={setNewTplOpen}
        onSetName={setNewTplName}
        onSetDesc={setNewTplDesc}
        onSetBaseId={setNewTplBaseId}
        onClearError={() => setNewTplError(null)}
        onCreate={handleCreateTemplate}
      />
    </ViewFrame>
  );
}

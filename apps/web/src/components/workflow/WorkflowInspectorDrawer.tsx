import { useEffect, type ReactNode } from "react";
import type {
  ReasoningEffort,
  WorkflowAgentNode,
  WorkflowBindingKey,
  WorkflowBlueprint,
  WorkflowLoopNode,
  WorkflowNodeBinding,
  WorkflowNodeOnFail,
  WorkflowsConfig,
} from "@kiln/protocol/web";
import type { AgentDescriptorInfo, ProviderRuntimeStatus } from "../../api/types";
import { mapStageToBindingKey, type SelectedTarget, type SlotSpec } from "../workflowMeta";
import { WorkflowDeliverInspector, WorkflowSlotInspector } from "./WorkflowSideInspectors";
import { WorkflowStageInspector } from "./WorkflowStageInspector";
import { findCustomNodeById, type CustomNodeLocation } from "./workflowLayout";

export interface WorkflowInspectorDrawerProps {
  selected: SelectedTarget | null;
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
  reviewStatus: { warning?: string };
  slotLabel: string;
  slotPerm: "read_only" | "workspace_write";
  slotStage: "research" | "plan" | "implement" | "review";
  slotProvider: string;
  slotModel: string;
  slotEffort: ReasoningEffort;
  slotInstructions: string;
  slotOnFail: WorkflowNodeOnFail;
  slotError: string | null;
  slotDisallowsResearch: (slot: SlotSpec) => boolean;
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
  customModelDraft: string;
  fbAddProvider: string;
  fbAddModel: string;
  pendingConfirmFullAccessKey: WorkflowBindingKey | null;
  getEffectiveStageBinding: (key: WorkflowBindingKey) => {
    binding: WorkflowNodeBinding | undefined;
    inheritedFrom: WorkflowBindingKey | null;
  };
  pickDefaultBinding: (preferredProvider?: string) => WorkflowNodeBinding;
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

export function WorkflowInspectorDrawer(props: WorkflowInspectorDrawerProps) {
  const { selected, onClose } = props;

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="listbox"], [role="dialog"], [role="alertdialog"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected, onClose]);

  if (!selected) return null;

  let content: ReactNode = null;
  if (selected.kind === "slot") {
    content = (
      <WorkflowSlotInspector
        slot={selected.slot}
        slotLabel={props.slotLabel}
        slotPerm={props.slotPerm}
        slotStage={props.slotStage}
        slotProvider={props.slotProvider}
        slotModel={props.slotModel}
        slotEffort={props.slotEffort}
        slotInstructions={props.slotInstructions}
        slotOnFail={props.slotOnFail}
        slotError={props.slotError}
        disallowResearch={props.slotDisallowsResearch(selected.slot)}
        defaultProviderId={props.defaultProviderId}
        providerChoices={props.providerChoices}
        agents={props.agents}
        customModelsByProvider={props.customModelsByProvider}
        onSetSlotLabel={props.onSetSlotLabel}
        onSetSlotPerm={props.onSetSlotPerm}
        onSetSlotStage={props.onSetSlotStage}
        onSetSlotProvider={props.onSetSlotProvider}
        onSetSlotModel={props.onSetSlotModel}
        onSetSlotEffort={props.onSetSlotEffort}
        onSetSlotInstructions={props.onSetSlotInstructions}
        onSetSlotOnFail={props.onSetSlotOnFail}
        onClearSlotError={props.onClearSlotError}
        onConfirmInsert={props.onConfirmInsert}
        onCancel={onClose}
      />
    );
  } else if (selected.kind === "deliver") {
    content = (
      <WorkflowDeliverInspector
        draft={props.draft}
        defaultProviderId={props.defaultProviderId}
        providerChoices={props.providerChoices}
        agents={props.agents}
        customModelsByProvider={props.customModelsByProvider}
        pickDefaultBinding={props.pickDefaultBinding}
        onMutateDraft={props.onMutateDraft}
        onClose={onClose}
      />
    );
  } else {
    let stageKey: WorkflowBindingKey | null = selected.kind === "stage" ? selected.key : null;
    let customNodeInfo: { node: WorkflowAgentNode; loc: CustomNodeLocation } | undefined;

    if (selected.kind === "blueprint_node") {
      const found = findCustomNodeById(props.displayBlueprint, selected.nodeId);
      if (found) {
        stageKey = mapStageToBindingKey(found.node.stage);
        customNodeInfo = found;
      }
    }

    if (stageKey) {
      content = (
        <WorkflowStageInspector
          bindingKey={stageKey}
          customNodeInfo={customNodeInfo}
          draft={props.draft}
          displayBlueprint={props.displayBlueprint}
          loopNode={props.loopNode}
          agents={props.agents}
          providerChoices={props.providerChoices}
          statusByProvider={props.statusByProvider}
          customModelsByProvider={props.customModelsByProvider}
          defaultProviderId={props.defaultProviderId}
          reviewStatus={props.reviewStatus}
          customModelDraft={props.customModelDraft}
          fbAddProvider={props.fbAddProvider}
          fbAddModel={props.fbAddModel}
          pendingConfirmFullAccessKey={props.pendingConfirmFullAccessKey}
          getEffectiveStageBinding={props.getEffectiveStageBinding}
          onSetCustomModelDraft={props.onSetCustomModelDraft}
          onSetFbAddProvider={props.onSetFbAddProvider}
          onSetFbAddModel={props.onSetFbAddModel}
          onSetPendingConfirmFullAccessKey={props.onSetPendingConfirmFullAccessKey}
          onMutateDraft={props.onMutateDraft}
          onMutateActiveTemplate={props.onMutateActiveTemplate}
          onToggleAdvisorEnabled={props.onToggleAdvisorEnabled}
          onSelect={props.onSelect}
          onClose={onClose}
        />
      );
    }
  }

  if (!content) return null;

  return (
    <div className="wf-v7-drawer-shell" data-wf-drawer="open">
      <button
        type="button"
        className="wf-v7-drawer-backdrop"
        tabIndex={-1}
        aria-label="收起编辑面板遮罩"
        onClick={onClose}
      />
      <div className="wf-v7-drawer-panel">{content}</div>
    </div>
  );
}

import type { StageId } from "@kiln/protocol/web";
import type { BootstrapTask } from "../../api/types";
import type { computeStationStatus, NormalizedRun } from "./detailHelpers";

export type StationCls = ReturnType<typeof computeStationStatus>["cls"];
export type ConduitState = "idle" | "done" | "active";
export type ConduitTone = "copper" | "teal" | "amber" | "crimson";
export type ConduitRouteKind =
  | "linear"
  | "fork_up"
  | "fork_down"
  | "merge_up"
  | "merge_down"
  | "adv_up"
  | "adv_down"
  | "rework_bus"
  | "rework_bus_upper";

export interface KineticConduitSpec {
  id: string;
  from: string;
  to: string;
  kind: ConduitRouteKind;
  state: ConduitState;
  tone: ConduitTone;
}

export interface KineticStageNode {
  id: StageId;
  label: string;
  badgeText: string;
  isGate: boolean;
  cls: StationCls;
  sub: string;
  runIdx: number;
  run: NormalizedRun | null;
  agentDisplay: string;
  durText: string;
  stepText: string;
  active: boolean;
}

export interface KineticAdvisorNode {
  visible: boolean;
  code: string;
  label: string;
  cls: StationCls;
  sub: string;
  runIdx: number;
  agentDisplay: string;
  durText: string;
  stepText: string;
}

export interface KineticSyncGate {
  visible: boolean;
  cls: "live" | "done" | "blocked" | "todo";
  label: string;
}

export interface KineticReworkBus {
  visible: boolean;
  active: boolean;
  hasHistory: boolean;
  rounds: number;
  returnedCount: number;
  badgeText: string;
  sourceId: string | null;
  targetId: string | null;
}

export interface KineticSubtaskItem {
  task: BootstrapTask;
  dependsOnIds: string[];
  waitingOnWaveNumbers: number[];
  cls: StationCls;
  stageLabel: string;
}

export interface KineticSubtaskWave {
  waveNumber: number;
  mode: "parallel" | "serial";
  status: StationCls;
  items: KineticSubtaskItem[];
}

export interface KineticImplementSubmodule {
  topologyMode: "parallel" | "serial" | "mixed" | "single";
  modeBadge: string;
  waves: KineticSubtaskWave[];
  doneCount: number;
  totalCount: number;
  aggregateCls: StationCls;
  aggregateSub: string;
  activeWaveNumber: number | null;
  runningItems: KineticSubtaskItem[];
  waitingItems: KineticSubtaskItem[];
  summaryText: string;
}

export interface KineticCircuitModel {
  isParallelVerify: boolean;
  preForkStages: StageId[];
  forkPair: [StageId, StageId] | null;
  postForkStages: StageId[];
  linearStages: StageId[];
  gridTemplateColumns: string;
  stageMinWidthPx: number;
  advColStart: number;
  redlineColStart: number;
  hasRightRedlineSlot: boolean;
  nodes: Record<string, KineticStageNode>;
  implementSubmodule: KineticImplementSubmodule | null;
  advisor: KineticAdvisorNode;
  syncGate: KineticSyncGate;
  reworkBus: KineticReworkBus;
  conduits: KineticConduitSpec[];
  spotlightNodeIds: Array<{ id: string; tone: "copper" | "amber" | "teal" }>;
  headline: string;
  subline: string;
  headerStatText: string;
  isFlowActive: boolean;
  dockTicker: {
    badge: string;
    text: string;
    tone: "live" | "blocked" | "done" | "returned" | "idle";
  };
}

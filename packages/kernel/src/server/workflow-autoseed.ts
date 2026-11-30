import {
  createDefaultWorkflowsConfig,
  deriveLegacyRolesConfigFromRoster,
  flattenWorkflowSteps,
  projectWorkflowsConfigToRoster,
  type RolesConfig,
  type RosterConfig,
  type WorkflowNodeBinding,
  type WorkflowsConfig,
} from "@kiln/protocol";
import {
  CompositeBackend,
  isFullAccessMode,
  type BackendAgentDescriptor,
  type BackendRegistry,
} from "../backend/index.js";
import type { KilnStore } from "../store/index.js";

const DEFAULT_QUERY_TIMEOUT_MS = 5_000;

export interface AutoSeedWorkflowResult {
  seeded: boolean;
  workflows?: WorkflowsConfig;
  roster?: RosterConfig;
  roles?: RolesConfig;
}

interface CandidateAgentEntry {
  agent: BackendAgentDescriptor;
  model: string;
}

async function withOptionalTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) {
    return await promise;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("query timed out")), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Returns `true` only when `workflows.yaml`, `roster.yaml`, and `roles.yaml` contain
 * zero configured stage/role bindings, so user-customized setups are never overwritten.
 */
export function isWorkflowStoreUnconfigured(store: KilnStore): boolean {
  try {
    const workflows = store.readConfig("workflows");
    if (workflows !== null) {
      const hasTemplateStepBinding = workflows.templates.some((tpl) =>
        flattenWorkflowSteps(tpl.blueprint).some(
          (node) => node.kind === "agent" && node.binding !== undefined,
        ),
      );
      if (
        Object.keys(workflows.stage_bindings).length > 0 ||
        workflows.deliver_binding !== undefined ||
        hasTemplateStepBinding
      ) {
        return false;
      }
    }

    const roster = store.readConfig("roster");
    if (
      roster !== null &&
      Object.values(roster.roster).some(
        (entry) => entry.enabled && entry.mode === "agent" && entry.primary !== undefined,
      )
    ) {
      return false;
    }

    const roles = store.readConfig("roles");
    if (roles !== null && Object.keys(roles.roles).length > 0) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function scoreCandidate(agent: BackendAgentDescriptor): number {
  if (agent.capabilities.interactiveChat && agent.capabilities.mcpInjection) return 0;
  if (agent.capabilities.interactiveChat) return 1;
  if (agent.capabilities.mcpInjection) return 2;
  return 3;
}

function toNodeBinding(entry: CandidateAgentEntry): WorkflowNodeBinding {
  return {
    provider: entry.agent.id,
    model: entry.model,
  };
}

/**
 * Seeds default core stage bindings (`intake`, `implement`, `review`, `accept`, `advisor`)
 * from ready non-full-access `CompositeBackend` providers when no role/workflow bindings exist yet.
 */
export async function maybeSeedDefaultWorkflowBindings(params: {
  store: KilnStore;
  backendRegistry: BackendRegistry;
  queryTimeoutMs?: number;
}): Promise<AutoSeedWorkflowResult> {
  const { store, backendRegistry } = params;
  const timeoutMs = params.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;

  if (!isWorkflowStoreUnconfigured(store)) {
    return { seeded: false };
  }

  const compositeBackends = backendRegistry
    .list()
    .filter((backend): backend is CompositeBackend => backend instanceof CompositeBackend);
  if (compositeBackends.length === 0) {
    return { seeded: false };
  }

  const seenAgentIds = new Set<string>();
  const candidates: CandidateAgentEntry[] = [];
  const providersCfg = store.readEffectiveProvidersConfig().providers;

  for (const backend of compositeBackends) {
    let listed: BackendAgentDescriptor[];
    try {
      listed = await withOptionalTimeout(backend.listAgents(), timeoutMs);
    } catch {
      continue;
    }

    for (const agent of listed) {
      if (seenAgentIds.has(agent.id)) {
        continue;
      }
      const isFullAccessOnly =
        agent.modes.length > 0 && agent.modes.every((mode) => isFullAccessMode(mode));
      if (isFullAccessOnly) {
        continue;
      }
      seenAgentIds.add(agent.id);

      const providerEntry = providersCfg.find((p) => p.id === agent.id);
      const customFirst = providerEntry?.custom_models
        ?.map((m) => m.trim())
        .find((m) => m.length > 0);
      let model: string | null = null;
      try {
        const models = await withOptionalTimeout(backend.listModels(agent.id), timeoutMs);
        const firstId = models.map((m) => m.id?.trim()).find((id): id is string => Boolean(id));
        if (firstId) {
          model = firstId;
        } else if (customFirst) {
          model = customFirst;
        }
      } catch {
        if (customFirst) {
          model = customFirst;
        }
      }

      if (!model) {
        if (
          providerEntry?.adapter === "pi_rpc" ||
          providerEntry?.adapter === "codex_app_server" ||
          agent.id === "pi" ||
          agent.id === "codex"
        ) {
          continue;
        }
        model = "default";
      }
      candidates.push({ agent, model });
    }
  }

  if (candidates.length === 0) {
    return { seeded: false };
  }

  candidates.sort((a, b) => {
    const scoreDiff = scoreCandidate(a.agent) - scoreCandidate(b.agent);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    return a.agent.id.localeCompare(b.agent.id);
  });

  const implCandidate = candidates[0]!;
  const intakeCandidate = candidates.find((c) => c.agent.capabilities.interactiveChat) ?? null;
  const secondCandidate = candidates.find((c) => c.agent.id !== implCandidate.agent.id) ?? null;
  const reviewCandidate = secondCandidate ?? implCandidate;
  const advisorCandidate = intakeCandidate ?? implCandidate;
  const advisorFallbacks = candidates
    .filter((c) => c.agent.id !== advisorCandidate.agent.id)
    .slice(0, 2)
    .map(toNodeBinding);

  // Re-verify right before synchronous writes so concurrent settings saves during async probes are never overwritten.
  if (!isWorkflowStoreUnconfigured(store)) {
    return { seeded: false };
  }

  const existingWorkflows = store.readConfig("workflows");
  const baseWorkflows = existingWorkflows ?? createDefaultWorkflowsConfig(null);
  const seededWorkflows: WorkflowsConfig = {
    ...baseWorkflows,
    heterogeneous_review: secondCandidate !== null,
    stage_bindings: {
      ...(intakeCandidate ? { intake: toNodeBinding(intakeCandidate) } : {}),
      implement: toNodeBinding(implCandidate),
      review: toNodeBinding(reviewCandidate),
      accept: toNodeBinding(implCandidate),
      advisor: toNodeBinding(advisorCandidate),
    },
    ...(advisorFallbacks.length > 0
      ? {
          stage_fallbacks: {
            ...baseWorkflows.stage_fallbacks,
            advisor: advisorFallbacks,
          },
        }
      : {}),
  };

  store.writeConfig("workflows", seededWorkflows);
  const projectedRoster = projectWorkflowsConfigToRoster(
    seededWorkflows,
    store.readEffectiveRosterConfig(),
  );
  store.writeConfig("roster", projectedRoster);
  const legacyRoles = deriveLegacyRolesConfigFromRoster(projectedRoster);
  store.writeConfig("roles", legacyRoles);

  return {
    seeded: true,
    workflows: seededWorkflows,
    roster: projectedRoster,
    roles: legacyRoles,
  };
}

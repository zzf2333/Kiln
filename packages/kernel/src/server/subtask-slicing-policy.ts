import { validateSplitCardsDag, type MidFlightSubtaskSpec } from "@kiln/protocol";
import { isChildScopeSubsetOfParent } from "../gate/scope.js";
import { scopesOverlap } from "../scheduler/locks.js";

export interface SubtaskScopeConflict {
  tempIdA: string;
  tempIdB: string;
  scopeA: string[];
  scopeB: string[];
}

export interface SubtaskSerialOverlap {
  upstreamTempId: string;
  downstreamTempId: string;
}

export interface SubtaskExecutionWave {
  waveIndex: number;
  mode: "parallel" | "serial";
  tempIds: string[];
}

export interface ValidateSubtaskScopePartitionResult {
  ok: boolean;
  errors: string[];
  topologicalOrder: string[];
  outOfParentScopeTempIds: string[];
  concurrentScopeConflicts: SubtaskScopeConflict[];
  serialOverlaps: SubtaskSerialOverlap[];
  waves: SubtaskExecutionWave[];
}

function safeScopesOverlap(scopeA: readonly string[], scopeB: readonly string[]): boolean {
  try {
    return scopesOverlap(scopeA, scopeB);
  } catch {
    // Fail closed on unparseable/malformed glob patterns so concurrent writers never collide.
    return true;
  }
}

function normalizeDependencies(deps: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of deps ?? []) {
    const dep = raw.trim();
    if (dep.length > 0 && !seen.has(dep)) {
      seen.add(dep);
      normalized.push(dep);
    }
  }
  return normalized;
}

function buildTransitiveAncestors(
  topologicalOrder: readonly string[],
  specByTempId: ReadonlyMap<string, MidFlightSubtaskSpec>,
): Map<string, Set<string>> {
  const ancestors = new Map<string, Set<string>>();
  for (const id of topologicalOrder) {
    const anc = new Set<string>();
    const spec = specByTempId.get(id);
    for (const dep of normalizeDependencies(spec?.depends_on_temp_ids)) {
      anc.add(dep);
      const depAnc = ancestors.get(dep);
      if (depAnc) {
        for (const grand of depAnc) {
          anc.add(grand);
        }
      }
    }
    ancestors.set(id, anc);
  }
  return ancestors;
}

function computeWavesFromValidDag(
  subtasks: readonly MidFlightSubtaskSpec[],
  topologicalOrder: readonly string[],
  specByTempId: ReadonlyMap<string, MidFlightSubtaskSpec>,
): SubtaskExecutionWave[] {
  if (subtasks.length === 0) {
    return [];
  }

  const inputOrderIndex = new Map<string, number>();
  subtasks.forEach((s, idx) => {
    inputOrderIndex.set(s.temp_id.trim(), idx);
  });

  // Compute earliest topological depth: depth(v) = max(depth(dep) + 1), or 0 if no dependencies.
  const depthById = new Map<string, number>();
  let maxDepth = 0;
  for (const id of topologicalOrder) {
    const deps = normalizeDependencies(specByTempId.get(id)?.depends_on_temp_ids);
    let depth = 0;
    for (const dep of deps) {
      const depDepth = depthById.get(dep) ?? 0;
      if (depDepth + 1 > depth) {
        depth = depDepth + 1;
      }
    }
    depthById.set(id, depth);
    if (depth > maxDepth) {
      maxDepth = depth;
    }
  }

  const levels: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const id of topologicalOrder) {
    levels[depthById.get(id) ?? 0]!.push(id);
  }

  const waves: SubtaskExecutionWave[] = [];
  for (const levelIds of levels) {
    levelIds.sort((a, b) => (inputOrderIndex.get(a) ?? 0) - (inputOrderIndex.get(b) ?? 0));

    // Pack same-level subtasks into pairwise disjoint sub-waves so no parallel wave can ever
    // contain overlapping scopes (even if called directly without pre-validation).
    const buckets: string[][] = [];
    for (const id of levelIds) {
      const scope = specByTempId.get(id)?.contract.scope ?? [];
      let placed = false;
      for (const bucket of buckets) {
        const conflictsWithBucket = bucket.some((existingId) =>
          safeScopesOverlap(scope, specByTempId.get(existingId)?.contract.scope ?? []),
        );
        if (!conflictsWithBucket) {
          bucket.push(id);
          placed = true;
          break;
        }
      }
      if (!placed) {
        buckets.push([id]);
      }
    }

    for (const bucket of buckets) {
      waves.push({
        waveIndex: waves.length,
        mode: bucket.length > 1 ? "parallel" : "serial",
        tempIds: bucket,
      });
    }
  }

  return waves;
}

/**
 * Validates mid-flight subtask slicing against parent scope, DAG acyclicity, and concurrency safety:
 * - Every subtask `contract.scope` must be a structural subset of `parentScope`.
 * - `depends_on_temp_ids` must form a valid acyclic DAG (no duplicates, unknown refs, self-loops, or cycles).
 * - Two subtasks MAY have overlapping scopes IF AND ONLY IF one transitively depends on the other
 *   (strictly serialized via `depends_on_temp_ids`).
 * - Concurrent siblings (neither transitively depends on the other) MUST have strictly disjoint scopes.
 */
export function validateSubtaskScopePartition(
  subtasks: readonly MidFlightSubtaskSpec[],
  parentScope: readonly string[],
): ValidateSubtaskScopePartitionResult {
  if (subtasks.length === 0) {
    return {
      ok: false,
      errors: ["Subtask list must contain at least one subtask"],
      topologicalOrder: [],
      outOfParentScopeTempIds: [],
      concurrentScopeConflicts: [],
      serialOverlaps: [],
      waves: [],
    };
  }

  const errors: string[] = [];
  const outOfParentScopeTempIds: string[] = [];

  for (const subtask of subtasks) {
    const id = subtask.temp_id.trim();
    if (!isChildScopeSubsetOfParent(subtask.contract.scope, parentScope)) {
      outOfParentScopeTempIds.push(id || subtask.temp_id);
      errors.push(
        `Subtask "${id || subtask.temp_id}" scope [${subtask.contract.scope.join(", ")}] is not a subset of parent scope [${parentScope.join(", ")}]`,
      );
    }
  }

  const dag = validateSplitCardsDag(
    subtasks.map((s) => ({
      temp_id: s.temp_id,
      depends_on_temp_ids: s.depends_on_temp_ids,
    })),
  );
  if (!dag.ok) {
    errors.push(...dag.errors);
    return {
      ok: false,
      errors,
      topologicalOrder: [],
      outOfParentScopeTempIds,
      concurrentScopeConflicts: [],
      serialOverlaps: [],
      waves: [],
    };
  }

  const specByTempId = new Map<string, MidFlightSubtaskSpec>();
  for (const subtask of subtasks) {
    specByTempId.set(subtask.temp_id.trim(), subtask);
  }

  const ancestors = buildTransitiveAncestors(dag.order, specByTempId);
  const concurrentScopeConflicts: SubtaskScopeConflict[] = [];
  const serialOverlaps: SubtaskSerialOverlap[] = [];

  for (let i = 0; i < subtasks.length; i += 1) {
    const a = subtasks[i]!;
    const idA = a.temp_id.trim();
    for (let j = i + 1; j < subtasks.length; j += 1) {
      const b = subtasks[j]!;
      const idB = b.temp_id.trim();
      if (!safeScopesOverlap(a.contract.scope, b.contract.scope)) {
        continue;
      }

      const bDependsOnA = ancestors.get(idB)?.has(idA) ?? false;
      const aDependsOnB = ancestors.get(idA)?.has(idB) ?? false;
      if (bDependsOnA) {
        serialOverlaps.push({ upstreamTempId: idA, downstreamTempId: idB });
      } else if (aDependsOnB) {
        serialOverlaps.push({ upstreamTempId: idB, downstreamTempId: idA });
      } else {
        concurrentScopeConflicts.push({
          tempIdA: idA,
          tempIdB: idB,
          scopeA: [...a.contract.scope],
          scopeB: [...b.contract.scope],
        });
        errors.push(
          `Concurrent sibling subtasks "${idA}" and "${idB}" have overlapping scopes without a transitive depends_on_temp_ids ordering`,
        );
      }
    }
  }

  const waves = computeWavesFromValidDag(subtasks, dag.order, specByTempId);

  return {
    ok: errors.length === 0,
    errors,
    topologicalOrder: dag.order,
    outOfParentScopeTempIds,
    concurrentScopeConflicts,
    serialOverlaps,
    waves,
  };
}

/**
 * Computes ordered topological execution waves for a subtask DAG.
 * - Independent subtasks with disjoint scopes are grouped into `mode: "parallel"` waves.
 * - Single-node layers or scope-conflicting nodes are isolated into `mode: "serial"` waves.
 * Throws if the dependency graph is invalid (duplicate IDs, unknown refs, self-loops, or cycles).
 */
export function computeSubtaskExecutionWaves(
  subtasks: readonly MidFlightSubtaskSpec[],
): SubtaskExecutionWave[] {
  if (subtasks.length === 0) {
    return [];
  }

  const dag = validateSplitCardsDag(
    subtasks.map((s) => ({
      temp_id: s.temp_id,
      depends_on_temp_ids: s.depends_on_temp_ids,
    })),
  );
  if (!dag.ok) {
    throw new Error(`Invalid subtask DAG: ${dag.errors.join("; ")}`);
  }

  const specByTempId = new Map<string, MidFlightSubtaskSpec>();
  for (const subtask of subtasks) {
    specByTempId.set(subtask.temp_id.trim(), subtask);
  }

  return computeWavesFromValidDag(subtasks, dag.order, specByTempId);
}

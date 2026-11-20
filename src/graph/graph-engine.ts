import type {
  DependencyRelationshipType,
} from "../contracts/raw-extraction.js";
import type {
  TaskReferenceTarget,
  CanonicalGraphEdge,
  InformationalRelationship,
  GraphValidationIssue,
  DependencyGraphResult,
} from "./types.js";
import { resolveTaskReference } from "./reference-resolver.js";

/**
 * Input declaration for a dependency stated on a task.
 */
export interface TaskDependencyDeclaration {
  declaringTaskId: string;
  rawReference: string;
  relationshipType: DependencyRelationshipType;
  evidenceQuote: string;
}

/**
 * Deterministic Dependency Graph Engine.
 *
 * Implements:
 * 1. Task identity uniqueness validation (permanent IDs and temporary IDs).
 * 2. Task reference resolution (tempId, title, alias, exact matching).
 * 3. Canonical edge construction (prerequisiteTaskId -> dependentTaskId).
 * 4. Normalization of equivalent DEPENDS_ON and BLOCKS statements.
 * 5. Deduplication of duplicate edges while aggregating evidence.
 * 6. Isolation of RELATED_TO informational links (no execution constraints).
 * 7. Tarjan's Strongly Connected Components (SCC) algorithm for O(V + E) cycle detection.
 * 8. Cycle path reconstruction without falsely implicating unrelated nodes.
 * 9. Kahn's deterministic topological sorting with priority queue ordering.
 * 10. Separation of structural acyclicity (isStructurallyAcyclic) from approval readiness (isApprovalReady).
 * 11. Full normalization ensuring output is invariant to input task or edge declaration ordering.
 */
export function buildAndValidateDependencyGraph(
  tasks: TaskReferenceTarget[],
  declarations: TaskDependencyDeclaration[]
): DependencyGraphResult {
  const issues: GraphValidationIssue[] = [];

  // 1. Task Identity Uniqueness Validation
  const seenPermanentIds = new Set<string>();
  const seenTempIds = new Map<string, string>(); // tempId -> firstTaskId

  for (const task of tasks) {
    // Unique permanent ID
    if (seenPermanentIds.has(task.id)) {
      issues.push({
        type: "DUPLICATE_TASK_ID",
        severity: "ERROR",
        message: `Duplicate permanent task ID detected: '${task.id}'`,
        taskIds: [task.id],
      });
    }
    seenPermanentIds.add(task.id);

    // Unique temporary ID (if provided)
    if (task.tempId && task.tempId.trim() !== "") {
      const normalizedTempId = task.tempId.trim().toLowerCase();
      if (seenTempIds.has(normalizedTempId)) {
        const existingTaskId = seenTempIds.get(normalizedTempId)!;
        issues.push({
          type: "DUPLICATE_TEMP_ID",
          severity: "ERROR",
          message: `Duplicate temporary task ID detected: '${task.tempId}' shared by '${existingTaskId}' and '${task.id}'`,
          taskIds: [existingTaskId, task.id],
        });
      } else {
        seenTempIds.set(normalizedTempId, task.id);
      }
    }
  }

  // Canonical normalized task IDs list (sorted for strict determinism)
  const taskIdsList = Array.from(new Set(tasks.map((t) => t.id))).sort();
  const taskIdsSet = new Set(taskIdsList);

  // Adjacency representations for canonical execution edges:
  // adj: prerequisiteTaskId -> Set<dependentTaskId>
  // revAdj: dependentTaskId -> Set<prerequisiteTaskId>
  const adj = new Map<string, Set<string>>();
  const revAdj = new Map<string, Set<string>>();
  for (const id of taskIdsList) {
    adj.set(id, new Set());
    revAdj.set(id, new Set());
  }

  const canonicalEdgesMap = new Map<string, CanonicalGraphEdge>();
  const informationalRelationships: InformationalRelationship[] = [];

  // Sort declarations for input-order independence
  const sortedDeclarations = [...declarations].sort((a, b) => {
    const keyA = `${a.declaringTaskId}:${a.relationshipType}:${a.rawReference}:${a.evidenceQuote}`;
    const keyB = `${b.declaringTaskId}:${b.relationshipType}:${b.rawReference}:${b.evidenceQuote}`;
    return keyA.localeCompare(keyB);
  });

  // 2. Resolve every dependency declaration and construct canonical edges
  for (const decl of sortedDeclarations) {
    if (!taskIdsSet.has(decl.declaringTaskId)) {
      issues.push({
        type: "DANGLING_REFERENCE",
        severity: "ERROR",
        message: `Declaring task '${decl.declaringTaskId}' is not in the supplied task batch`,
        taskIds: [decl.declaringTaskId],
      });
      continue;
    }

    const resolution = resolveTaskReference(
      decl.declaringTaskId,
      decl.rawReference,
      decl.relationshipType,
      decl.evidenceQuote,
      tasks
    );

    if (resolution.resolutionStatus === "UNRESOLVED") {
      issues.push({
        type: "UNRESOLVED_REFERENCE",
        severity: "ERROR",
        message: `Task '${decl.declaringTaskId}' has unresolved reference: '${decl.rawReference}'`,
        taskIds: [decl.declaringTaskId],
      });
      continue;
    }

    if (resolution.resolutionStatus === "AMBIGUOUS") {
      issues.push({
        type: "AMBIGUOUS_REFERENCE",
        severity: "ERROR",
        message: `Task '${decl.declaringTaskId}' has ambiguous reference '${decl.rawReference}' matching candidates: [${resolution.candidateTaskIds.join(", ")}]`,
        taskIds: [decl.declaringTaskId, ...resolution.candidateTaskIds],
      });
      continue;
    }

    // Self-dependency check
    if (
      resolution.isSelfReference ||
      resolution.targetTaskId === decl.declaringTaskId
    ) {
      issues.push({
        type: "SELF_DEPENDENCY",
        severity: "ERROR",
        message: `Self-dependency detected: Task '${decl.declaringTaskId}' depends on or blocks itself`,
        taskIds: [decl.declaringTaskId],
      });
      continue;
    }

    const targetId = resolution.targetTaskId!;
    if (!taskIdsSet.has(targetId)) {
      issues.push({
        type: "DANGLING_REFERENCE",
        severity: "ERROR",
        message: `Dangling reference: Task '${decl.declaringTaskId}' references '${targetId}' which does not exist in batch`,
        taskIds: [decl.declaringTaskId],
      });
      continue;
    }

    // Informational relationships (RELATED_TO)
    if (decl.relationshipType === "RELATED_TO") {
      informationalRelationships.push({
        sourceTaskId: decl.declaringTaskId,
        targetTaskId: targetId,
        evidenceQuote: decl.evidenceQuote,
      });
      continue;
    }

    // Canonical execution edge orientation:
    // prerequisiteTaskId -> dependentTaskId
    let prereq: string;
    let dependent: string;

    if (decl.relationshipType === "DEPENDS_ON") {
      prereq = targetId;
      dependent = decl.declaringTaskId;
    } else {
      prereq = decl.declaringTaskId;
      dependent = targetId;
    }

    const edgeKey = `${prereq}->${dependent}`;
    const existingEdge = canonicalEdgesMap.get(edgeKey);

    if (existingEdge) {
      existingEdge.declarations.push({
        declaredByTaskId: decl.declaringTaskId,
        relationshipType: decl.relationshipType as "DEPENDS_ON" | "BLOCKS",
        evidenceQuote: decl.evidenceQuote,
      });

      issues.push({
        type: "DUPLICATE_EDGE",
        severity: "WARNING",
        message: `Duplicate execution edge between '${prereq}' and '${dependent}' declared by task '${decl.declaringTaskId}'`,
        taskIds: [prereq, dependent],
      });
    } else {
      canonicalEdgesMap.set(edgeKey, {
        prerequisiteTaskId: prereq,
        dependentTaskId: dependent,
        declarations: [
          {
            declaredByTaskId: decl.declaringTaskId,
            relationshipType: decl.relationshipType as "DEPENDS_ON" | "BLOCKS",
            evidenceQuote: decl.evidenceQuote,
          },
        ],
      });

      adj.get(prereq)!.add(dependent);
      revAdj.get(dependent)!.add(prereq);
    }
  }

  // 3. Tarjan's Strongly Connected Components (SCC) Cycle Detection Algorithm
  // Strictly O(V + E) time and space
  let tarjanIndex = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Map<string, boolean>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(u: string): void {
    indices.set(u, tarjanIndex);
    lowlinks.set(u, tarjanIndex);
    tarjanIndex++;
    stack.push(u);
    onStack.set(u, true);

    const neighbors = Array.from(adj.get(u) ?? []).sort();
    for (const v of neighbors) {
      if (!indices.has(v)) {
        strongConnect(v);
        lowlinks.set(u, Math.min(lowlinks.get(u)!, lowlinks.get(v)!));
      } else if (onStack.get(v)) {
        lowlinks.set(u, Math.min(lowlinks.get(u)!, indices.get(v)!));
      }
    }

    if (lowlinks.get(u) === indices.get(u)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.set(w, false);
        scc.push(w);
      } while (w !== u);
      sccs.push(scc);
    }
  }

  for (const id of taskIdsList) {
    if (!indices.has(id)) {
      strongConnect(id);
    }
  }

  // Filter cyclic SCCs:
  // - Any SCC with > 1 node is a cycle.
  // - An SCC with 1 node is a cycle ONLY IF it has a self-loop (adj.get(u)!.has(u)).
  const cycleTaskIdsSet = new Set<string>();
  const cyclePaths: string[][] = [];

  for (const scc of sccs) {
    if (scc.length > 1) {
      for (const nodeId of scc) {
        cycleTaskIdsSet.add(nodeId);
      }
      const sccSet = new Set(scc);
      const sortedScc = [...scc].sort();
      const startNode = sortedScc[0];
      const cyclePath = findCyclePathInScc(startNode, sccSet, adj);
      if (cyclePath) {
        cyclePaths.push(cyclePath);
        issues.push({
          type: "CYCLE",
          severity: "ERROR",
          message: `Dependency cycle detected: ${cyclePath.join(" -> ")}`,
          taskIds: sortedScc,
        });
      }
    } else if (scc.length === 1) {
      const singleNode = scc[0];
      if (adj.get(singleNode)?.has(singleNode)) {
        cycleTaskIdsSet.add(singleNode);
        const selfCycle = [singleNode, singleNode];
        cyclePaths.push(selfCycle);
        issues.push({
          type: "CYCLE",
          severity: "ERROR",
          message: `Self-cycle detected: ${singleNode} -> ${singleNode}`,
          taskIds: [singleNode],
        });
      }
    }
  }

  // Self-dependency issues also count as structural execution cycles
  const hasSelfDependencies = issues.some((i) => i.type === "SELF_DEPENDENCY");
  const hasCycles = cycleTaskIdsSet.size > 0 || hasSelfDependencies;

  // Structural acyclicity: true only when no execution cycles or self-loops exist
  const isStructurallyAcyclic = !hasCycles;

  // 4. Deterministic Topological Sort (Kahn's Algorithm)
  // If graph contains cycles or self-dependencies, refuse to return a misleading topological order.
  let topologicalOrder: string[] | null = null;

  if (isStructurallyAcyclic) {
    const inDegree = new Map<string, number>();
    for (const id of taskIdsList) {
      inDegree.set(id, revAdj.get(id)!.size);
    }

    // Zero in-degree queue sorted alphabetically for determinism
    const zeroInDegreeQueue = taskIdsList
      .filter((id) => inDegree.get(id) === 0)
      .sort();

    const order: string[] = [];

    while (zeroInDegreeQueue.length > 0) {
      // Pick smallest ID for deterministic tie-breaking
      const current = zeroInDegreeQueue.shift()!;
      order.push(current);

      const dependents = Array.from(adj.get(current) ?? []).sort();
      for (const depId of dependents) {
        const newDegree = inDegree.get(depId)! - 1;
        inDegree.set(depId, newDegree);
        if (newDegree === 0) {
          zeroInDegreeQueue.push(depId);
          zeroInDegreeQueue.sort(); // maintains sorted priority order
        }
      }
    }

    if (order.length === taskIdsList.length) {
      topologicalOrder = order;
    } else {
      topologicalOrder = null;
    }
  }

  // 5. Isolated tasks: tasks with in-degree == 0 and out-degree == 0
  const isolatedTaskIds = taskIdsList
    .filter(
      (id) =>
        (adj.get(id)?.size ?? 0) === 0 && (revAdj.get(id)?.size ?? 0) === 0
    )
    .sort();

  // 6. Approval Readiness vs Structural Validity
  // Approval readiness requires:
  // - Graph is structurally acyclic
  // - No unresolved or ambiguous references
  // - No self-dependencies
  // - No duplicate IDs
  // - No dangling references
  const hasBlockingErrors = issues.some((issue) => issue.severity === "ERROR");
  const isApprovalReady = isStructurallyAcyclic && !hasBlockingErrors;
  const isValid = isApprovalReady;

  // Normalize all output collections for 100% input-order independence
  const normalizedEdges = Array.from(canonicalEdgesMap.values())
    .map((edge) => ({
      ...edge,
      declarations: [...edge.declarations].sort((a, b) =>
        `${a.declaredByTaskId}:${a.relationshipType}:${a.evidenceQuote}`.localeCompare(
          `${b.declaredByTaskId}:${b.relationshipType}:${b.evidenceQuote}`
        )
      ),
    }))
    .sort((a, b) =>
      `${a.prerequisiteTaskId}->${a.dependentTaskId}`.localeCompare(
        `${b.prerequisiteTaskId}->${b.dependentTaskId}`
      )
    );

  const normalizedInformational = [...informationalRelationships].sort((a, b) =>
    `${a.sourceTaskId}->${a.targetTaskId}:${a.evidenceQuote}`.localeCompare(
      `${b.sourceTaskId}->${b.targetTaskId}:${b.evidenceQuote}`
    )
  );

  const normalizedIssues = [...issues].sort((a, b) =>
    `${a.severity}:${a.type}:${a.taskIds.join(",")}:${a.message}`.localeCompare(
      `${b.severity}:${b.type}:${b.taskIds.join(",")}:${b.message}`
    )
  );

  const normalizedCyclePaths = [...cyclePaths].sort((a, b) =>
    a.join("->").localeCompare(b.join("->"))
  );

  return {
    tasks: taskIdsList,
    edges: normalizedEdges,
    informationalRelationships: normalizedInformational,
    isStructurallyAcyclic,
    isApprovalReady,
    isValid,
    hasCycles,
    cycleTaskIds: Array.from(cycleTaskIdsSet).sort(),
    cyclePaths: normalizedCyclePaths,
    topologicalOrder,
    isolatedTaskIds,
    issues: normalizedIssues,
  };
}

/**
 * Reconstructs a closed cycle path within an SCC using DFS.
 * Runs in O(V_SCC + E_SCC) using a pathSet for O(1) membership lookup.
 */
function findCyclePathInScc(
  startNode: string,
  sccSet: Set<string>,
  adj: Map<string, Set<string>>
): string[] | null {
  const visited = new Set<string>();
  const path: string[] = [];
  const pathSet = new Set<string>();

  function dfs(u: string): string[] | null {
    visited.add(u);
    path.push(u);
    pathSet.add(u);

    const neighbors = Array.from(adj.get(u) ?? [])
      .filter((v) => sccSet.has(v))
      .sort();

    for (const v of neighbors) {
      if (pathSet.has(v)) {
        // O(1) cycle detection
        const cycleStartIndex = path.indexOf(v);
        return [...path.slice(cycleStartIndex), v];
      }
      if (!visited.has(v)) {
        const found = dfs(v);
        if (found) return found;
      }
    }

    path.pop();
    pathSet.delete(u);
    return null;
  }

  return dfs(startNode);
}

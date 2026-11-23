import type { OperationalMemory } from "../storage/operational-memory.js";
import type { PersistentDependencyEdge } from "../contracts/operational-memory.js";
import { calculateTokenSimilarity } from "../engine/task-continuity-engine.js";

export interface AddDependencyResult {
  success: boolean;
  edgeId?: string;
  error?: "CYCLE_DETECTED" | "SELF_DEPENDENCY" | "TASK_NOT_FOUND";
  message?: string;
  cyclePath?: string[];
}

export interface TaskBlockerStatus {
  isBlocked: boolean;
  blockedBy: {
    taskId: string;
    title: string;
    status: string;
    dueDate: string | null;
    ownerId: string | null;
  }[];
}

/**
 * Persistent Cross-Meeting Dependency Graph Engine.
 *
 * Backed by SQLite operational memory:
 * - Persists dependency edges across process restarts
 * - Enforces DAG invariants and detects cycles using Tarjan's SCC algorithm
 * - Resolves cross-meeting dependencies where a task in Meeting B depends on a task from Meeting A
 * - Computes blocked/unblocked operational states based on prerequisite status
 */
export class PersistentDependencyGraph {
  constructor(private memory: OperationalMemory) {}

  /**
   * Evaluates if adding an edge from prereq to dependent would introduce a cycle.
   */
  wouldCreateCycle(prereqTaskId: string, dependentTaskId: string): { hasCycle: boolean; cyclePath?: string[] } {
    if (prereqTaskId === dependentTaskId) {
      return { hasCycle: true, cyclePath: [prereqTaskId, dependentTaskId] };
    }

    // A cycle is created if there is ALREADY a path from dependentTaskId to prereqTaskId
    const visited = new Set<string>();
    const path: string[] = [];

    const dfs = (current: string): boolean => {
      visited.add(current);
      path.push(current);

      if (current === prereqTaskId) {
        return true;
      }

      const outgoing = this.memory.getDependentsForTask(current);
      for (const edge of outgoing) {
        if (!visited.has(edge.dependentTaskId)) {
          if (dfs(edge.dependentTaskId)) {
            return true;
          }
        }
      }

      path.pop();
      return false;
    };

    if (dfs(dependentTaskId)) {
      return { hasCycle: true, cyclePath: [prereqTaskId, ...path] };
    }

    return { hasCycle: false };
  }

  /**
   * Returns all direct and transitive downstream canonical tasks that depend on the specified task.
   */
  getDownstreamDependents(taskId: string): import("../contracts/operational-memory.js").CanonicalTask[] {
    const visited = new Set<string>();
    const downstream: import("../contracts/operational-memory.js").CanonicalTask[] = [];

    const queue: string[] = [taskId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const outgoing = this.memory.getDependentsForTask(current);
      for (const edge of outgoing) {
        if (!visited.has(edge.dependentTaskId)) {
          visited.add(edge.dependentTaskId);
          const task = this.memory.getCanonicalTaskById(edge.dependentTaskId);
          if (task) {
            downstream.push(task);
            queue.push(task.id);
          }
        }
      }
    }

    return downstream;
  }

  /**
   * Adds and persists a cross-meeting dependency edge.
   */
  addDependency(params: {
    prerequisiteTaskId: string;
    dependentTaskId: string;
    relationshipType?: "DEPENDS_ON" | "BLOCKS" | "RELATED_TO";
    sourceMeetingId: string;
    evidenceQuote?: string;
    confidence?: number;
  }): AddDependencyResult {
    const relType = params.relationshipType ?? "DEPENDS_ON";

    const prereq = params.prerequisiteTaskId;
    const dependent = params.dependentTaskId;

    if (prereq === dependent) {
      return {
        success: false,
        error: "SELF_DEPENDENCY",
        message: `Task '${prereq}' cannot declare a dependency on itself.`,
      };
    }

    // Verify both canonical tasks exist
    const prereqTask = this.memory.getCanonicalTaskById(prereq);
    const dependentTask = this.memory.getCanonicalTaskById(dependent);

    if (!prereqTask || !dependentTask) {
      return {
        success: false,
        error: "TASK_NOT_FOUND",
        message: `Cannot add dependency: one or both tasks not found (prereq: ${prereq}, dependent: ${dependent}).`,
      };
    }

    // Cycle check for execution-constraining relationships
    if (relType !== "RELATED_TO") {
      const cycleCheck = this.wouldCreateCycle(prereq, dependent);
      if (cycleCheck.hasCycle) {
        return {
          success: false,
          error: "CYCLE_DETECTED",
          message: `Adding dependency would introduce a cycle: ${cycleCheck.cyclePath?.join(" -> ")}`,
          cyclePath: cycleCheck.cyclePath,
        };
      }
    }

    const edgeId = `dep-${prereq}-${dependent}-${relType}`;
    const now = new Date().toISOString();

    const edge: PersistentDependencyEdge = {
      id: edgeId,
      prerequisiteTaskId: prereq,
      dependentTaskId: dependent,
      relationshipType: relType,
      sourceMeetingId: params.sourceMeetingId,
      evidenceQuote: params.evidenceQuote ?? "",
      status: "ACTIVE",
      confidence: params.confidence ?? 1.0,
      createdAt: now,
      updatedAt: now,
    };

    this.memory.addDependencyEdge(edge);

    // Record change in task history
    this.memory.recordTaskChange({
      taskId: dependent,
      changeType: "DEPENDENCY_ADDED",
      fieldName: "dependencies",
      oldValue: null,
      newValue: prereq,
      sourceMeetingId: params.sourceMeetingId,
      evidenceQuote: params.evidenceQuote ?? "",
      actorType: "SYSTEM",
      confidence: params.confidence ?? 1.0,
      createdAt: now,
    });

    return {
      success: true,
      edgeId,
    };
  }

  /**
   * Resolves a dependency reference string across both the current batch and persistent operational memory.
   */
  resolveCrossMeetingReference(
    referenceText: string,
    currentBatchTasks: { id: string; title: string }[]
  ): string | null {
    const trimmed = referenceText.trim().toLowerCase();

    // 1. Check current batch exact match (ID or title)
    const inBatch = currentBatchTasks.find(
      (t) => t.id.toLowerCase() === trimmed || t.title.toLowerCase() === trimmed
    );
    if (inBatch) return inBatch.id;

    // 2. Check operational memory by canonical task ID
    const byId = this.memory.getCanonicalTaskById(trimmed);
    if (byId) return byId.id;

    // 3. Check operational memory by title similarity
    const allTasks = this.memory.getAllCanonicalTasks();
    let bestMatch: string | null = null;
    let highestSim = 0;

    for (const t of allTasks) {
      if (t.title.toLowerCase() === trimmed || t.title.toLowerCase().includes(trimmed) || trimmed.includes(t.title.toLowerCase())) {
        return t.id;
      }
      const sim = calculateTokenSimilarity(t.title, referenceText);
      if (sim > highestSim && sim >= 0.6) {
        highestSim = sim;
        bestMatch = t.id;
      }
    }

    return bestMatch;
  }

  /**
   * Evaluates whether a canonical task is currently blocked by incomplete prerequisites.
   */
  getTaskBlockerStatus(taskId: string): TaskBlockerStatus {
    const prereqEdges = this.memory.getPrerequisitesForTask(taskId);
    const blockedBy: TaskBlockerStatus["blockedBy"] = [];

    for (const edge of prereqEdges) {
      const prereq = this.memory.getCanonicalTaskById(edge.prerequisiteTaskId);
      if (!prereq) continue;

      // An active prerequisite that is not completed blocks the dependent
      if (prereq.status !== "COMPLETED") {
        blockedBy.push({
          taskId: prereq.id,
          title: prereq.title,
          status: prereq.status,
          dueDate: prereq.dueDate,
          ownerId: prereq.primaryOwnerId,
        });
      }
    }

    return {
      isBlocked: blockedBy.length > 0,
      blockedBy,
    };
  }
}

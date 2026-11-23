import type { OperationalMemory } from "../storage/operational-memory.js";
import type {
  CanonicalTask,
  OperationalDecision,
  TaskChangeRecord,
} from "../contracts/operational-memory.js";
import { PersistentDependencyGraph } from "../graph/persistent-dependency-graph.js";

export interface ProjectProgressSummary {
  projectId: string;
  projectName: string;
  totalTasks: number;
  completedTasks: number;
  inProgressTasks: number;
  blockedTasks: number;
  proposedTasks: number;
  percentComplete: number;
}

export interface TaskStatusExplanation {
  taskId: string;
  taskTitle: string;
  currentStatus: string;
  reviewStatus: string;
  latestChange: TaskChangeRecord | null;
  blockedBy: {
    prerequisiteTaskId: string;
    prerequisiteTitle: string;
    prerequisiteStatus: string;
    ownerName: string | null;
  }[];
  explanation: string;
}

/**
 * Operational Context Query Service.
 *
 * Provides a clean, typed query API over persistent operational memory for
 * risk detection, decision auditing, teammate briefings, and project reporting.
 */
export class OperationalContextService {
  private depGraph: PersistentDependencyGraph;

  constructor(private memory: OperationalMemory) {
    this.depGraph = new PersistentDependencyGraph(memory);
  }

  /**
   * 1. Returns current tasks assigned to a specific person.
   */
  getTasksForPerson(personId: string, options?: { statusFilter?: string[] }): CanonicalTask[] {
    const all = this.memory.getAllCanonicalTasks();
    return all.filter((t) => {
      const isOwner = t.primaryOwnerId === personId || t.coOwnerIds.includes(personId);
      if (!isOwner) return false;
      if (options?.statusFilter && options.statusFilter.length > 0) {
        return options.statusFilter.includes(t.status);
      }
      return true;
    });
  }

  /**
   * 2. Returns current tasks for a specific project.
   */
  getTasksForProject(projectId: string): CanonicalTask[] {
    const all = this.memory.getAllCanonicalTasks();
    return all.filter((t) => t.projectId === projectId);
  }

  /**
   * 3. Returns all currently blocked tasks across the organization.
   */
  getBlockedTasks(): CanonicalTask[] {
    const all = this.memory.getAllCanonicalTasks();
    return all.filter((t) => {
      if (t.status === "BLOCKED") return true;
      const blockerStatus = this.depGraph.getTaskBlockerStatus(t.id);
      return blockerStatus.isBlocked && t.status !== "COMPLETED" && t.status !== "CANCELLED";
    });
  }

  /**
   * 4. Returns tasks with deadlines occurring within the next N days.
   */
  getTasksDueSoon(withinDays: number, asOfDate?: string): CanonicalTask[] {
    const baseTime = asOfDate ? new Date(asOfDate).getTime() : Date.now();
    const thresholdTime = baseTime + withinDays * 24 * 60 * 60 * 1000;

    const all = this.memory.getAllCanonicalTasks();
    return all.filter((t) => {
      if (!t.dueDate || t.status === "COMPLETED" || t.status === "CANCELLED") return false;
      const taskTime = new Date(t.dueDate).getTime();
      return taskTime >= baseTime && taskTime <= thresholdTime;
    });
  }

  /**
   * 5. Returns active tasks whose due date is in the past.
   */
  getOverdueTasks(asOfDate?: string): CanonicalTask[] {
    const baseTime = asOfDate ? new Date(asOfDate).getTime() : Date.now();

    const all = this.memory.getAllCanonicalTasks();
    return all.filter((t) => {
      if (!t.dueDate || t.status === "COMPLETED" || t.status === "CANCELLED") return false;
      const taskTime = new Date(t.dueDate).getTime();
      return taskTime < baseTime;
    });
  }

  /**
   * 6. Returns tasks currently waiting on unfinished prerequisite dependencies.
   */
  getTasksWaitingOnDependencies(): { task: CanonicalTask; waitingOn: CanonicalTask[] }[] {
    const all = this.memory.getAllCanonicalTasks();
    const results: { task: CanonicalTask; waitingOn: CanonicalTask[] }[] = [];

    for (const task of all) {
      if (task.status === "COMPLETED" || task.status === "CANCELLED") continue;
      const blockerStatus = this.depGraph.getTaskBlockerStatus(task.id);
      if (blockerStatus.isBlocked) {
        const prerequisites = blockerStatus.blockedBy
          .map((b) => this.memory.getCanonicalTaskById(b.taskId))
          .filter((t): t is CanonicalTask => t !== null);

        results.push({
          task,
          waitingOn: prerequisites,
        });
      }
    }

    return results;
  }

  /**
   * 7. Returns the complete change history for a canonical task.
   */
  getTaskHistory(taskId: string): TaskChangeRecord[] {
    return this.memory.getTaskHistory(taskId);
  }

  /**
   * 8. Returns active organizational decisions.
   */
  getOpenDecisions(projectId?: string): OperationalDecision[] {
    const all = this.memory.getAllDecisions();
    return all.filter((d) => {
      if (d.status !== "ACTIVE") return false;
      if (projectId && d.projectId !== projectId) return false;
      return true;
    });
  }

  /**
   * 9. Returns decisions that have detected conflicts or contradictions.
   */
  getConflictingDecisions(): OperationalDecision[] {
    const all = this.memory.getAllDecisions();
    return all.filter((d) => d.conflictWithId !== null || d.status === "CONTRADICTED");
  }

  /**
   * 10. Computes operational progress statistics for a project.
   */
  getProjectProgress(projectId: string): ProjectProgressSummary {
    const project = this.memory.getProjectById(projectId);
    const tasks = this.getTasksForProject(projectId);

    const total = tasks.length;
    const completed = tasks.filter((t) => t.status === "COMPLETED").length;
    const inProgress = tasks.filter((t) => t.status === "IN_PROGRESS" || t.status === "ACTIVE").length;
    const blocked = tasks.filter((t) => t.status === "BLOCKED").length;
    const proposed = tasks.filter((t) => t.status === "PROPOSED" || t.status === "READY_FOR_APPROVAL").length;

    const percentComplete = total > 0 ? Math.round((completed / total) * 100) : 0;

    return {
      projectId,
      projectName: project?.name ?? projectId,
      totalTasks: total,
      completedTasks: completed,
      inProgressTasks: inProgress,
      blockedTasks: blocked,
      proposedTasks: proposed,
      percentComplete,
    };
  }

  /**
   * 11. Returns meeting history associated with a canonical task.
   */
  getMeetingHistoryForTask(taskId: string): { meetingId: string; matchType: string; recordedAt: string }[] {
    const links = this.memory.getProposalsForCanonicalTask(taskId);
    return links.map((l) => ({
      meetingId: l.meetingId,
      matchType: l.matchType,
      recordedAt: l.createdAt,
    }));
  }

  /**
   * 12. Returns all changes and observations that occurred since a given meeting.
   */
  getChangesSinceMeeting(meetingId: string): TaskChangeRecord[] {
    const allTasks = this.memory.getAllCanonicalTasks();
    const changes: TaskChangeRecord[] = [];

    for (const t of allTasks) {
      const history = this.memory.getTaskHistory(t.id);
      const meetingIdx = history.findIndex((h) => h.sourceMeetingId === meetingId);
      if (meetingIdx !== -1) {
        changes.push(...history.slice(meetingIdx + 1));
      }
    }

    return changes;
  }

  /**
   * 13. Explains why a task has its current status.
   */
  getWhyTaskHasStatus(taskId: string): TaskStatusExplanation {
    const task = this.memory.getCanonicalTaskById(taskId);
    if (!task) {
      throw new Error(`Task '${taskId}' not found in operational memory.`);
    }

    const history = this.memory.getTaskHistory(taskId);
    const latestChange = history.length > 0 ? history[history.length - 1] : null;

    const blockerStatus = this.depGraph.getTaskBlockerStatus(taskId);
    const blockedBy = blockerStatus.blockedBy.map((b) => {
      const owner = b.ownerId ? this.memory.getPersonById(b.ownerId) : null;
      return {
        prerequisiteTaskId: b.taskId,
        prerequisiteTitle: b.title,
        prerequisiteStatus: b.status,
        ownerName: owner?.displayName ?? b.ownerId,
      };
    });

    let explanation = `Task '${task.title}' is currently ${task.status}.`;
    if (task.status === "BLOCKED" || blockedBy.length > 0) {
      const prereqNames = blockedBy.map((b) => `'${b.prerequisiteTitle}' (${b.prerequisiteStatus}, owner: ${b.ownerName ?? "unassigned"})`).join(", ");
      explanation += ` It is blocked by prerequisite tasks: ${prereqNames}.`;
    } else if (latestChange) {
      explanation += ` Last updated via ${latestChange.changeType} in meeting '${latestChange.sourceMeetingId ?? "unknown"}'. Evidence: "${latestChange.evidenceQuote ?? ""}".`;
    }

    return {
      taskId: task.id,
      taskTitle: task.title,
      currentStatus: task.status,
      reviewStatus: task.reviewStatus,
      latestChange,
      blockedBy,
      explanation,
    };
  }

  /**
   * 14. Identifies the person who owns an active blocker for a blocked task.
   */
  getBlockerOwner(taskId: string): { blockerTaskId: string; owner: { id: string; name: string } | null }[] {
    const blockerStatus = this.depGraph.getTaskBlockerStatus(taskId);
    return blockerStatus.blockedBy.map((b) => {
      const owner = b.ownerId ? this.memory.getPersonById(b.ownerId) : null;
      return {
        blockerTaskId: b.taskId,
        owner: owner ? { id: owner.id, name: owner.displayName } : null,
      };
    });
  }

  /**
   * 15. Returns downstream tasks that depend on the specified task.
   */
  getTasksDependentOn(taskId: string): CanonicalTask[] {
    const dependentEdges = this.memory.getDependentsForTask(taskId);
    return dependentEdges
      .map((e) => this.memory.getCanonicalTaskById(e.dependentTaskId))
      .filter((t): t is CanonicalTask => t !== null);
  }
}

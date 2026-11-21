import type { LiveTaskRecord } from "../integrations/notion/task-reader.js";

/**
 * Reasoned task in the Needs Attention partition.
 */
export interface NeedsAttentionTask {
  task: LiveTaskRecord;
  reasons: string[];
}

/**
 * Prerequisite information for a task in the Blocked / Waiting partition.
 */
export interface BlockingPrerequisiteInfo {
  prerequisiteId: string;
  prerequisiteTitle: string | null;
  assigneeName: string | null;
  executionStatus: string | null;
  dueDate: string | null;
  isMissingPage: boolean;
  reason: string;
}

/**
 * Task in the Blocked / Waiting partition.
 */
export interface BlockedTask {
  task: LiveTaskRecord;
  blockingPrerequisites: BlockingPrerequisiteInfo[];
}

/**
 * Actionable task ranked in Today's Focus.
 */
export interface RankedActionableTask {
  task: LiveTaskRecord;
  rank: number;
  reasons: string[];
  unfinishedDependentsCount: number;
  dueCategory: "OVERDUE" | "TODAY" | "UPCOMING" | "UNSCHEDULED";
  daysUntilDue: number | null;
}

/**
 * Risk classification for active tasks approaching or past their deadlines.
 */
export interface AtRiskTask {
  task: LiveTaskRecord;
  riskCategory: "OVERDUE" | "DUE_TODAY" | "APPROACHING_DEADLINE";
  daysDifference: number; // Negative = overdue, 0 = today, positive = days remaining
  reason: string;
}

/**
 * Task in a terminal or non-actionable status (e.g. Rejected, Superseded).
 */
export interface NonActionableTask {
  task: LiveTaskRecord;
  reason: string;
}

/**
 * Comprehensive result of the Operations Priority Engine evaluation.
 */
export interface DailyOperationsBriefResult {
  referenceDate: string; // YYYY-MM-DD in reporting timezone
  timezone: string;
  summary: {
    totalTasks: number;
    needsAttentionCount: number;
    todaysFocusCount: number;
    blockedWaitingCount: number;
    atRiskCount: number;
    completedCount: number;
    nonActionableCount: number;
  };
  needsAttention: NeedsAttentionTask[];
  todaysFocus: RankedActionableTask[];
  blockedWaiting: BlockedTask[];
  atRisk: AtRiskTask[];
  completed: LiveTaskRecord[];
  nonActionable: NonActionableTask[];
}

export interface PriorityEngineOptions {
  timezone?: string;
  referenceDate?: string | Date; // YYYY-MM-DD string or Date object
}

const DEFAULT_TIMEZONE = "Asia/Kolkata";

/**
 * Converts a Date object or ISO string to a YYYY-MM-DD calendar date in the target timezone.
 */
export function getCalendarDateInTimezone(
  dateInput: Date | string = new Date(),
  timezone: string = DEFAULT_TIMEZONE
): string {
  const dateObj = typeof dateInput === "string" ? new Date(dateInput) : dateInput;
  if (isNaN(dateObj.getTime())) {
    throw new Error(`Invalid date provided: ${dateInput}`);
  }
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(dateObj);
}

/**
 * Calculates calendar day difference between dateStr (YYYY-MM-DD) and referenceDateStr (YYYY-MM-DD).
 * Returns dateStr - referenceDateStr:
 *  - Negative: dateStr is in the past (overdue)
 *  - 0: dateStr is today
 *  - Positive: dateStr is in the future
 */
export function diffCalendarDays(dateStr: string, referenceDateStr: string): number {
  const [y1, m1, d1] = dateStr.split("-").map((v) => parseInt(v, 10));
  const [y2, m2, d2] = referenceDateStr.split("-").map((v) => parseInt(v, 10));

  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);

  const MS_PER_DAY = 86400000;
  return Math.round((utc1 - utc2) / MS_PER_DAY);
}

function cleanId(id: string): string {
  return id.replace(/-/g, "").toLowerCase();
}

function isCompletedStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const s = status.toLowerCase().trim();
  return s === "done" || s === "complete" || s === "completed";
}

function isInProgressStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  const s = status.toLowerCase().trim();
  return s === "in progress" || s === "in-progress" || s === "active";
}

function isApprovedStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return status.toLowerCase().trim() === "approved";
}

/**
 * Pure deterministic Operations Priority Engine for Ops Brain.
 *
 * Implements strict partitioning and ranking:
 * 1. Needs Attention (clarifications, pending review, conflicts, missing properties)
 * 2. Today's Focus (approved, unblocked, executable work ranked lexicographically)
 * 3. Blocked / Waiting (approved work waiting on unfinished or missing prerequisites)
 * 4. At Risk (overdue or approaching deadlines within 3 calendar days)
 * 5. Completed (done tasks)
 */
export class OperationsPriorityEngine {
  /**
   * Evaluates all live task records and generates a deterministic daily briefing.
   */
  static evaluate(
    tasks: LiveTaskRecord[],
    options: PriorityEngineOptions = {}
  ): DailyOperationsBriefResult {
    const timezone = options.timezone ?? DEFAULT_TIMEZONE;
    const referenceDate = options.referenceDate
      ? typeof options.referenceDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(options.referenceDate)
        ? options.referenceDate
        : getCalendarDateInTimezone(options.referenceDate, timezone)
      : getCalendarDateInTimezone(new Date(), timezone);

    // Build lookup map for fast O(1) task resolution
    const taskMap = new Map<string, LiveTaskRecord>();
    for (const t of tasks) {
      taskMap.set(cleanId(t.id), t);
    }

    // Compute unfinished direct downstream dependents count for each task
    // Task X is prerequisite of Task Y if Y.dependencyIds includes X
    const unfinishedDependentsMap = new Map<string, number>();
    for (const t of tasks) {
      unfinishedDependentsMap.set(cleanId(t.id), 0);
    }

    for (const dependentTask of tasks) {
      const isDependentFinished = isCompletedStatus(dependentTask.executionStatus);
      if (!isDependentFinished) {
        for (const rawDepId of dependentTask.dependencyIds) {
          const prereqId = cleanId(rawDepId);
          const currentCount = unfinishedDependentsMap.get(prereqId) ?? 0;
          unfinishedDependentsMap.set(prereqId, currentCount + 1);
        }
      }
    }

    const needsAttention: NeedsAttentionTask[] = [];
    const candidateActionable: LiveTaskRecord[] = [];
    const blockedWaiting: BlockedTask[] = [];
    const completed: LiveTaskRecord[] = [];
    const nonActionable: NonActionableTask[] = [];
    const atRisk: AtRiskTask[] = [];

    // Phase 1: Partitioning
    for (const task of tasks) {
      const reviewStatus = task.reviewStatus ? task.reviewStatus.trim() : null;
      const executionStatus = task.executionStatus ? task.executionStatus.trim() : null;
      const lowerReview = reviewStatus?.toLowerCase() ?? "";

      // Check for Completed first
      if (isCompletedStatus(executionStatus)) {
        completed.push(task);
        continue;
      }

      // Check for Non-Actionable terminal states
      if (lowerReview === "rejected" || lowerReview === "superseded") {
        nonActionable.push({
          task,
          reason: `Review Status is '${reviewStatus}'. Task proposal is not active work.`,
        });
        continue;
      }

      // Check for Needs Attention
      const attentionReasons: string[] = [];

      if (!task.title || task.title.trim().length === 0) {
        attentionReasons.push("Task has no title or empty title in Notion.");
      }

      if (!reviewStatus) {
        attentionReasons.push("Missing Review Status: review state is unrecorded.");
      } else if (lowerReview.includes("clarification") || lowerReview.includes("needs review")) {
        attentionReasons.push(`Review Status is '${reviewStatus}': requires human clarification before execution.`);
      } else if (lowerReview.includes("ready for approval") || lowerReview.includes("draft")) {
        attentionReasons.push(`Review Status is '${reviewStatus}': awaiting founder approval before work can be activated.`);
      } else if (lowerReview.includes("conflict")) {
        attentionReasons.push(`Review Status is '${reviewStatus}': human edit conflict detected.`);
      } else if (!isApprovedStatus(reviewStatus)) {
        attentionReasons.push(`Unrecognized Review Status '${reviewStatus}'.`);
      }

      if (!executionStatus) {
        attentionReasons.push("Missing Execution Status: execution state is unrecorded.");
      }

      if (attentionReasons.length > 0) {
        needsAttention.push({
          task,
          reasons: attentionReasons,
        });
        continue;
      }

      // At this stage, reviewStatus === "Approved" and executionStatus is not Done.
      // Check dependencies to partition between Today's Focus and Blocked / Waiting
      const blockingPrerequisites: BlockingPrerequisiteInfo[] = [];

      for (const depId of task.dependencyIds) {
        const cleanDepId = cleanId(depId);
        const prereqTask = taskMap.get(cleanDepId);

        if (!prereqTask) {
          blockingPrerequisites.push({
            prerequisiteId: cleanDepId,
            prerequisiteTitle: null,
            assigneeName: null,
            executionStatus: null,
            dueDate: null,
            isMissingPage: true,
            reason: `Prerequisite page [${cleanDepId}] was not found in the Tasks database. Unresolved dependency constraint.`,
          });
        } else if (!isCompletedStatus(prereqTask.executionStatus)) {
          const assigneeName = prereqTask.assignees.length > 0
            ? prereqTask.assignees.map((a) => a.name ?? a.id).join(", ")
            : "Unassigned";

          blockingPrerequisites.push({
            prerequisiteId: cleanDepId,
            prerequisiteTitle: prereqTask.title,
            assigneeName,
            executionStatus: prereqTask.executionStatus ?? "Unset",
            dueDate: prereqTask.dueDate,
            isMissingPage: false,
            reason: `Prerequisite '${prereqTask.title ?? cleanDepId}' is not completed (Execution Status: ${prereqTask.executionStatus ?? "Unset"}, Assignee: ${assigneeName}).`,
          });
        }
      }

      if (blockingPrerequisites.length > 0) {
        blockedWaiting.push({
          task,
          blockingPrerequisites,
        });
      } else {
        candidateActionable.push(task);
      }
    }

    // Phase 2: Compute At-Risk (Active / Blocked / Attention uncompleted tasks with deadline risks)
    // Examines all uncompleted tasks that have due dates
    for (const task of tasks) {
      if (isCompletedStatus(task.executionStatus)) {
        continue;
      }
      if (!task.dueDate) {
        continue;
      }

      const daysDiff = diffCalendarDays(task.dueDate, referenceDate);

      if (daysDiff < 0) {
        atRisk.push({
          task,
          riskCategory: "OVERDUE",
          daysDifference: daysDiff,
          reason: `OVERDUE by ${Math.abs(daysDiff)} day(s) (due ${task.dueDate}, reference date ${referenceDate}).`,
        });
      } else if (daysDiff === 0) {
        atRisk.push({
          task,
          riskCategory: "DUE_TODAY",
          daysDifference: 0,
          reason: `DUE TODAY (${task.dueDate}).`,
        });
      } else if (daysDiff <= 3) {
        atRisk.push({
          task,
          riskCategory: "APPROACHING_DEADLINE",
          daysDifference: daysDiff,
          reason: `Approaching deadline: due in ${daysDiff} day(s) (${task.dueDate}).`,
        });
      }
    }

    // Sort At Risk: Overdue first (most overdue first), then Due Today, then Approaching
    atRisk.sort((a, b) => {
      if (a.daysDifference !== b.daysDifference) {
        return a.daysDifference - b.daysDifference; // most negative first
      }
      return (a.task.title ?? "").localeCompare(b.task.title ?? "");
    });

    // Phase 3: Deterministic Ranking of Today's Focus
    // Lexicographical sort ordering:
    // 1. Earliest due date first (Overdue < Today < Upcoming < Null)
    // 2. Greater number of unfinished direct downstream dependents first
    // 3. In Progress before Not Started
    // 4. Alphabetical task title
    // 5. Notion page ID
    const rankedActionable = candidateActionable.map((task) => {
      const unfinishedCount = unfinishedDependentsMap.get(cleanId(task.id)) ?? 0;
      let dueCategory: RankedActionableTask["dueCategory"] = "UNSCHEDULED";
      let daysUntilDue: number | null = null;

      if (task.dueDate) {
        daysUntilDue = diffCalendarDays(task.dueDate, referenceDate);
        if (daysUntilDue < 0) {
          dueCategory = "OVERDUE";
        } else if (daysUntilDue === 0) {
          dueCategory = "TODAY";
        } else {
          dueCategory = "UPCOMING";
        }
      }

      return {
        task,
        rank: 0, // Assigned after sorting
        reasons: [] as string[],
        unfinishedDependentsCount: unfinishedCount,
        dueCategory,
        daysUntilDue,
      };
    });

    rankedActionable.sort((a, b) => {
      // 1. Due date proximity
      // Tasks with due dates come before tasks without
      if (a.daysUntilDue !== null && b.daysUntilDue !== null) {
        if (a.daysUntilDue !== b.daysUntilDue) {
          return a.daysUntilDue - b.daysUntilDue;
        }
      } else if (a.daysUntilDue !== null && b.daysUntilDue === null) {
        return -1;
      } else if (a.daysUntilDue === null && b.daysUntilDue !== null) {
        return 1;
      }

      // 2. Greater number of unfinished direct downstream dependents first
      if (a.unfinishedDependentsCount !== b.unfinishedDependentsCount) {
        return b.unfinishedDependentsCount - a.unfinishedDependentsCount;
      }

      // 3. In Progress before Not Started
      const aInProgress = isInProgressStatus(a.task.executionStatus);
      const bInProgress = isInProgressStatus(b.task.executionStatus);
      if (aInProgress !== bInProgress) {
        return aInProgress ? -1 : 1;
      }

      // 4. Alphabetical task title
      const titleA = (a.task.title ?? "").toLowerCase();
      const titleB = (b.task.title ?? "").toLowerCase();
      const titleCmp = titleA.localeCompare(titleB);
      if (titleCmp !== 0) {
        return titleCmp;
      }

      // 5. Notion page ID
      return a.task.id.localeCompare(b.task.id);
    });

    // Assign final 1-based ranks and generate human-readable explainability strings
    const todaysFocus: RankedActionableTask[] = rankedActionable.map((item, index) => {
      const rank = index + 1;
      const reasons: string[] = [];

      // Reason 1: Schedule
      if (item.daysUntilDue !== null) {
        if (item.daysUntilDue < 0) {
          reasons.push(`OVERDUE by ${Math.abs(item.daysUntilDue)} day(s) (due ${item.task.dueDate})`);
        } else if (item.daysUntilDue === 0) {
          reasons.push(`DUE TODAY (${item.task.dueDate})`);
        } else if (item.daysUntilDue === 1) {
          reasons.push(`Due tomorrow (${item.task.dueDate})`);
        } else {
          reasons.push(`Due in ${item.daysUntilDue} days (${item.task.dueDate})`);
        }
      } else {
        reasons.push("No explicit deadline scheduled");
      }

      // Reason 2: Blocking leverage
      if (item.unfinishedDependentsCount > 0) {
        reasons.push(
          `Blocks ${item.unfinishedDependentsCount} unfinished downstream task(s)`
        );
      } else {
        reasons.push("Leaf task (no downstream tasks waiting)");
      }

      // Reason 3: Execution progress
      if (isInProgressStatus(item.task.executionStatus)) {
        reasons.push("Execution Status: 'In Progress' (active momentum)");
      } else {
        reasons.push(`Execution Status: '${item.task.executionStatus ?? "Not Started"}'`);
      }

      return {
        ...item,
        rank,
        reasons,
      };
    });

    // Summary calculation
    const summary = {
      totalTasks: tasks.length,
      needsAttentionCount: needsAttention.length,
      todaysFocusCount: todaysFocus.length,
      blockedWaitingCount: blockedWaiting.length,
      atRiskCount: atRisk.length,
      completedCount: completed.length,
      nonActionableCount: nonActionable.length,
    };

    return {
      referenceDate,
      timezone,
      summary,
      needsAttention,
      todaysFocus,
      blockedWaiting,
      atRisk,
      completed,
      nonActionable,
    };
  }
}

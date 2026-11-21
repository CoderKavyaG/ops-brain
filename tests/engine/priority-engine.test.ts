import { describe, it, expect } from "vitest";
import {
  OperationsPriorityEngine,
  getCalendarDateInTimezone,
  diffCalendarDays,
} from "../../src/engine/priority-engine.js";
import type { LiveTaskRecord } from "../../src/integrations/notion/task-reader.js";

function makeTask(overrides: Partial<LiveTaskRecord> = {}): LiveTaskRecord {
  return {
    id: "task-" + Math.random().toString(36).slice(2, 8),
    url: "https://www.notion.so/test-task",
    title: "Sample Task",
    reviewStatus: "Approved",
    executionStatus: "Not Started",
    dueDate: "2026-11-25",
    projectIds: [],
    dependencyIds: [],
    assignees: [{ id: "user-1", name: "Alice", email: "alice@example.com" }],
    proposalId: "meet-1:PROP-1",
    proposalHash: "hash-123",
    lastEditedTime: "2026-11-20T10:00:00Z",
    ...overrides,
  };
}

describe("OperationsPriorityEngine", () => {
  const REF_DATE = "2026-11-21"; // Saturday, 21 November 2026

  it("1. handles empty tasks array gracefully", () => {
    const result = OperationsPriorityEngine.evaluate([], {
      referenceDate: REF_DATE,
    });
    expect(result.summary.totalTasks).toBe(0);
    expect(result.summary.todaysFocusCount).toBe(0);
    expect(result.todaysFocus).toEqual([]);
    expect(result.needsAttention).toEqual([]);
    expect(result.blockedWaiting).toEqual([]);
    expect(result.atRisk).toEqual([]);
    expect(result.completed).toEqual([]);
  });

  describe("Bucket Classification", () => {
    it("2. classifies unapproved proposals and missing properties into Needs Attention", () => {
      const taskClarification = makeTask({
        id: "t-clarify",
        title: "Photo Brief",
        reviewStatus: "Needs Clarification",
        executionStatus: "Not Started",
      });

      const taskDraft = makeTask({
        id: "t-ready",
        title: "Landing Page Copy",
        reviewStatus: "Ready for Approval",
        executionStatus: "Not Started",
      });

      const taskConflict = makeTask({
        id: "t-conflict",
        title: "API Spec",
        reviewStatus: "Conflict",
        executionStatus: "Not Started",
      });

      const taskNoTitle = makeTask({
        id: "t-notitle",
        title: null,
        reviewStatus: "Approved",
        executionStatus: "Not Started",
      });

      const taskNoReview = makeTask({
        id: "t-noreview",
        title: "Unreviewed Task",
        reviewStatus: null,
        executionStatus: "Not Started",
      });

      const taskNoExec = makeTask({
        id: "t-noexec",
        title: "Unassigned Status Task",
        reviewStatus: "Approved",
        executionStatus: null,
      });

      const result = OperationsPriorityEngine.evaluate(
        [
          taskClarification,
          taskDraft,
          taskConflict,
          taskNoTitle,
          taskNoReview,
          taskNoExec,
        ],
        { referenceDate: REF_DATE }
      );

      expect(result.needsAttention).toHaveLength(6);
      expect(result.todaysFocus).toHaveLength(0);
      expect(result.summary.needsAttentionCount).toBe(6);

      // Verify specific reasons
      const clarifyItem = result.needsAttention.find((i) => i.task.id === "t-clarify")!;
      expect(clarifyItem.reasons[0]).toContain("Needs Clarification");

      const draftItem = result.needsAttention.find((i) => i.task.id === "t-ready")!;
      expect(draftItem.reasons[0]).toContain("Ready for Approval");

      const noTitleItem = result.needsAttention.find((i) => i.task.id === "t-notitle")!;
      expect(noTitleItem.reasons[0]).toContain("empty title");

      const noReviewItem = result.needsAttention.find((i) => i.task.id === "t-noreview")!;
      expect(noReviewItem.reasons[0]).toContain("Missing Review Status");
    });

    it("3. classifies Completed tasks separately from active work", () => {
      const doneTask = makeTask({
        id: "t-done",
        title: "Setup Analytics",
        executionStatus: "Done",
        dueDate: "2026-11-19", // Was due in the past
      });

      const result = OperationsPriorityEngine.evaluate([doneTask], {
        referenceDate: REF_DATE,
      });

      expect(result.completed).toHaveLength(1);
      expect(result.completed[0].id).toBe("t-done");
      expect(result.todaysFocus).toHaveLength(0);
      // Completed tasks must NOT be flagged as Overdue in At Risk
      expect(result.atRisk).toHaveLength(0);
    });

    it("4. excludes Rejected and Superseded proposals from actionable work", () => {
      const rejectedTask = makeTask({
        id: "t-rejected",
        title: "Old Feature Idea",
        reviewStatus: "Rejected",
      });

      const supersededTask = makeTask({
        id: "t-superseded",
        title: "Outdated Copy",
        reviewStatus: "Superseded",
      });

      const result = OperationsPriorityEngine.evaluate(
        [rejectedTask, supersededTask],
        { referenceDate: REF_DATE }
      );

      expect(result.nonActionable).toHaveLength(2);
      expect(result.todaysFocus).toHaveLength(0);
      expect(result.needsAttention).toHaveLength(0);
    });
  });

  describe("Dependencies & Blocked Handling", () => {
    it("5. identifies blocked tasks waiting on unfinished prerequisites", () => {
      const prereq = makeTask({
        id: "task-prereq",
        title: "Prepare photography brief",
        reviewStatus: "Approved",
        executionStatus: "In Progress",
        dueDate: "2026-11-23",
        assignees: [{ id: "u-rohan", name: "Rohan", email: null }],
      });

      const dependent = makeTask({
        id: "task-dep",
        title: "Review and approve brief",
        reviewStatus: "Approved",
        executionStatus: "Not Started",
        dueDate: "2026-11-24",
        dependencyIds: ["task-prereq"],
      });

      const result = OperationsPriorityEngine.evaluate([prereq, dependent], {
        referenceDate: REF_DATE,
      });

      // Prereq is unblocked -> Today's Focus
      expect(result.todaysFocus).toHaveLength(1);
      expect(result.todaysFocus[0].task.id).toBe("task-prereq");

      // Dependent is blocked by prereq -> Blocked / Waiting
      expect(result.blockedWaiting).toHaveLength(1);
      const blocked = result.blockedWaiting[0];
      expect(blocked.task.id).toBe("task-dep");
      expect(blocked.blockingPrerequisites).toHaveLength(1);
      expect(blocked.blockingPrerequisites[0].prerequisiteTitle).toBe(
        "Prepare photography brief"
      );
      expect(blocked.blockingPrerequisites[0].assigneeName).toBe("Rohan");
      expect(blocked.blockingPrerequisites[0].executionStatus).toBe("In Progress");
    });

    it("6. unblocks dependent task once prerequisite is marked Done", () => {
      const finishedPrereq = makeTask({
        id: "task-prereq",
        title: "Prepare photography brief",
        reviewStatus: "Approved",
        executionStatus: "Done",
        dueDate: "2026-11-20",
      });

      const dependent = makeTask({
        id: "task-dep",
        title: "Review and approve brief",
        reviewStatus: "Approved",
        executionStatus: "Not Started",
        dueDate: "2026-11-24",
        dependencyIds: ["task-prereq"],
      });

      const result = OperationsPriorityEngine.evaluate(
        [finishedPrereq, dependent],
        { referenceDate: REF_DATE }
      );

      // Prereq is in completed
      expect(result.completed).toHaveLength(1);
      expect(result.completed[0].id).toBe("task-prereq");

      // Dependent is now unblocked -> in Today's Focus!
      expect(result.blockedWaiting).toHaveLength(0);
      expect(result.todaysFocus).toHaveLength(1);
      expect(result.todaysFocus[0].task.id).toBe("task-dep");
    });

    it("7. classifies missing prerequisite page as unresolved rather than pretending it is complete", () => {
      const taskWithMissingPrereq = makeTask({
        id: "task-orphan",
        title: "Dependent task",
        reviewStatus: "Approved",
        executionStatus: "Not Started",
        dependencyIds: ["missing-page-uuid-999"],
      });

      const result = OperationsPriorityEngine.evaluate([taskWithMissingPrereq], {
        referenceDate: REF_DATE,
      });

      expect(result.todaysFocus).toHaveLength(0);
      expect(result.blockedWaiting).toHaveLength(1);
      const blocked = result.blockedWaiting[0];
      expect(blocked.blockingPrerequisites[0].isMissingPage).toBe(true);
      expect(blocked.blockingPrerequisites[0].reason).toContain(
        "was not found in the Tasks database"
      );
    });

    it("8. ignores inferred dependencies not confirmed in Notion relation property", () => {
      // Task with empty dependencyIds relation, even if title suggests review
      const taskWithInferredSuggestionOnly = makeTask({
        id: "task-inferred-only",
        title: "Review and approve photography brief",
        reviewStatus: "Approved",
        executionStatus: "Not Started",
        dependencyIds: [], // Empty confirmed relations!
      });

      const result = OperationsPriorityEngine.evaluate(
        [taskWithInferredSuggestionOnly],
        { referenceDate: REF_DATE }
      );

      // Must NOT be blocked: confirmed relations are empty
      expect(result.blockedWaiting).toHaveLength(0);
      expect(result.todaysFocus).toHaveLength(1);
      expect(result.todaysFocus[0].task.id).toBe("task-inferred-only");
    });
  });

  describe("At-Risk Deadline Evaluation", () => {
    it("9. distinguishes overdue, due today, approaching, and safe upcoming deadlines", () => {
      const overdueTask = makeTask({
        id: "t-overdue",
        title: "Overdue Task",
        dueDate: "2026-11-19", // 2 days past REF_DATE (2026-11-21)
      });

      const dueTodayTask = makeTask({
        id: "t-today",
        title: "Due Today Task",
        dueDate: "2026-11-21", // Exact match
      });

      const dueIn2DaysTask = makeTask({
        id: "t-2days",
        title: "Due Soon Task",
        dueDate: "2026-11-23", // +2 days
      });

      const dueIn3DaysTask = makeTask({
        id: "t-3days",
        title: "Due in 3 Days",
        dueDate: "2026-11-24", // +3 days
      });

      const dueIn5DaysTask = makeTask({
        id: "t-5days",
        title: "Due in 5 Days Task",
        dueDate: "2026-11-26", // +5 days (not at risk)
      });

      const result = OperationsPriorityEngine.evaluate(
        [
          overdueTask,
          dueTodayTask,
          dueIn2DaysTask,
          dueIn3DaysTask,
          dueIn5DaysTask,
        ],
        { referenceDate: REF_DATE }
      );

      expect(result.atRisk).toHaveLength(4);

      expect(result.atRisk[0].task.id).toBe("t-overdue");
      expect(result.atRisk[0].riskCategory).toBe("OVERDUE");
      expect(result.atRisk[0].daysDifference).toBe(-2);

      expect(result.atRisk[1].task.id).toBe("t-today");
      expect(result.atRisk[1].riskCategory).toBe("DUE_TODAY");
      expect(result.atRisk[1].daysDifference).toBe(0);

      expect(result.atRisk[2].task.id).toBe("t-2days");
      expect(result.atRisk[2].riskCategory).toBe("APPROACHING_DEADLINE");
      expect(result.atRisk[2].daysDifference).toBe(2);

      expect(result.atRisk[3].task.id).toBe("t-3days");
      expect(result.atRisk[3].riskCategory).toBe("APPROACHING_DEADLINE");
      expect(result.atRisk[3].daysDifference).toBe(3);

      // t-5days is safe and not in At Risk
      expect(result.atRisk.some((r) => r.task.id === "t-5days")).toBe(false);
    });
  });

  describe("Deterministic Ranking in Today's Focus", () => {
    it("10. ranks actionable tasks lexicographically using deadline, blocking leverage, WIP, title, and page ID", () => {
      // Task 1: Overdue task
      const tOverdue = makeTask({
        id: "id-4",
        title: "Deploy hotfix",
        dueDate: "2026-11-20", // Overdue
        executionStatus: "Not Started",
      });

      // Task 2: Due tomorrow, blocks 2 downstream tasks
      const tBlocksTwo = makeTask({
        id: "id-2",
        title: "Build auth module",
        dueDate: "2026-11-22",
        executionStatus: "Not Started",
      });

      // Task 3: Due tomorrow, blocks 0 downstream tasks, In Progress
      const tInProgress = makeTask({
        id: "id-1",
        title: "Create dashboard",
        dueDate: "2026-11-22",
        executionStatus: "In Progress",
      });

      // Task 4: Due tomorrow, blocks 0 downstream tasks, Not Started
      const tNotStarted = makeTask({
        id: "id-3",
        title: "Create styles",
        dueDate: "2026-11-22",
        executionStatus: "Not Started",
      });

      // Task 5: No deadline
      const tUnscheduled = makeTask({
        id: "id-5",
        title: "Refactor utilities",
        dueDate: null,
        executionStatus: "Not Started",
      });

      // Two downstream tasks waiting on tBlocksTwo ("id-2")
      const downstream1 = makeTask({
        id: "id-down-1",
        title: "Downstream 1",
        dependencyIds: ["id-2"],
        executionStatus: "Not Started",
      });
      const downstream2 = makeTask({
        id: "id-down-2",
        title: "Downstream 2",
        dependencyIds: ["id-2"],
        executionStatus: "Not Started",
      });

      const result = OperationsPriorityEngine.evaluate(
        [
          tUnscheduled,
          tNotStarted,
          tBlocksTwo,
          tInProgress,
          tOverdue,
          downstream1,
          downstream2,
        ],
        { referenceDate: REF_DATE }
      );

      // Today's Focus holds unblocked tasks:
      // Expected Order:
      // Rank 1: tOverdue (due 2026-11-20: overdue)
      // Rank 2: tBlocksTwo (due 2026-11-22: blocks 2 downstream tasks)
      // Rank 3: tInProgress (due 2026-11-22: blocks 0, In Progress)
      // Rank 4: tNotStarted (due 2026-11-22: blocks 0, Not Started)
      // Rank 5: tUnscheduled (no deadline)
      expect(result.todaysFocus).toHaveLength(5);

      expect(result.todaysFocus[0].task.id).toBe("id-4");
      expect(result.todaysFocus[0].rank).toBe(1);
      expect(result.todaysFocus[0].reasons.some((r) => r.includes("OVERDUE"))).toBe(true);

      expect(result.todaysFocus[1].task.id).toBe("id-2");
      expect(result.todaysFocus[1].rank).toBe(2);
      expect(result.todaysFocus[1].unfinishedDependentsCount).toBe(2);
      expect(result.todaysFocus[1].reasons.some((r) => r.includes("Blocks 2"))).toBe(true);

      expect(result.todaysFocus[2].task.id).toBe("id-1");
      expect(result.todaysFocus[2].rank).toBe(3);
      expect(result.todaysFocus[2].reasons.some((r) => r.includes("In Progress"))).toBe(true);

      expect(result.todaysFocus[3].task.id).toBe("id-3");
      expect(result.todaysFocus[3].rank).toBe(4);

      expect(result.todaysFocus[4].task.id).toBe("id-5");
      expect(result.todaysFocus[4].rank).toBe(5);
      expect(result.todaysFocus[4].reasons.some((r) => r.includes("No explicit deadline"))).toBe(true);
    });

    it("11. breaks ties using alphabetical task title and then page ID", () => {
      const taskB = makeTask({
        id: "uuid-z",
        title: "Beta Task",
        dueDate: "2026-11-22",
      });

      const taskA = makeTask({
        id: "uuid-a",
        title: "Alpha Task",
        dueDate: "2026-11-22",
      });

      const result = OperationsPriorityEngine.evaluate([taskB, taskA], {
        referenceDate: REF_DATE,
      });

      expect(result.todaysFocus[0].task.title).toBe("Alpha Task");
      expect(result.todaysFocus[1].task.title).toBe("Beta Task");
    });
  });

  describe("Timezone Handling", () => {
    it("12. correctly evaluates calendar date in Asia/Kolkata timezone (+05:30)", () => {
      // 2026-11-20T20:00:00Z in UTC is 2026-11-21 01:30 in Asia/Kolkata
      const utcEvening = new Date("2026-11-20T20:00:00.000Z");
      const kolkataDate = getCalendarDateInTimezone(utcEvening, "Asia/Kolkata");
      expect(kolkataDate).toBe("2026-11-21");

      const diff = diffCalendarDays("2026-11-24", kolkataDate);
      expect(diff).toBe(3);
    });
  });
});

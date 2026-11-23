import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { OperationalContextService } from "../../src/services/operational-context.js";
import { PersistentDependencyGraph } from "../../src/graph/persistent-dependency-graph.js";

describe("OperationalContextService — High-Level Operational Query API (Milestone 2.1)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let context: OperationalContextService;
  let depGraph: PersistentDependencyGraph;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    context = new OperationalContextService(memory);
    depGraph = new PersistentDependencyGraph(memory);

    // Setup people
    memory.upsertPerson({ id: "usr-maya", displayName: "Maya Patel", primaryEmail: "maya@example.com" });
    memory.upsertPerson({ id: "usr-leo", displayName: "Leo Chen", primaryEmail: "leo@example.com" });
    memory.upsertPerson({ id: "usr-sarah", displayName: "Sarah Jenkins", primaryEmail: "sarah@example.com" });

    // Setup projects
    memory.upsertProject({ id: "proj-holiday", name: "Q4 Holiday Bundle Launch" });

    // Setup tasks
    memory.upsertCanonicalTask({
      id: "task-photo",
      title: "Approve photography",
      normalizedTitle: "approve photography",
      status: "IN_PROGRESS",
      primaryOwnerId: "usr-maya",
      projectId: "proj-holiday",
      dueDate: "2026-11-24",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: "fp-photo",
    });

    memory.upsertCanonicalTask({
      id: "task-email",
      title: "Launch email teaser",
      normalizedTitle: "launch email teaser",
      status: "BLOCKED",
      primaryOwnerId: "usr-sarah",
      projectId: "proj-holiday",
      dueDate: "2026-11-26",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: "fp-email",
    });

    memory.upsertCanonicalTask({
      id: "task-contract",
      title: "Finalize warehouse 3PL contract",
      normalizedTitle: "finalize warehouse 3pl contract",
      status: "COMPLETED",
      primaryOwnerId: "usr-leo",
      projectId: "proj-holiday",
      dueDate: "2026-11-22",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: "fp-contract",
    });

    // Add dependency: task-email DEPENDS_ON task-photo
    depGraph.addDependency({
      prerequisiteTaskId: "task-photo",
      dependentTaskId: "task-email",
      relationshipType: "DEPENDS_ON",
      sourceMeetingId: "meet-1",
      evidenceQuote: "Sarah will launch teaser once Maya approves photography",
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("queries tasks for a specific person with optional status filtering", () => {
    const mayaTasks = context.getTasksForPerson("usr-maya");
    expect(mayaTasks).toHaveLength(1);
    expect(mayaTasks[0].id).toBe("task-photo");

    const completedLeo = context.getTasksForPerson("usr-leo", { statusFilter: ["COMPLETED"] });
    expect(completedLeo).toHaveLength(1);

    const activeLeo = context.getTasksForPerson("usr-leo", { statusFilter: ["IN_PROGRESS"] });
    expect(activeLeo).toHaveLength(0);
  });

  it("queries tasks for a project and calculates project progress", () => {
    const progress = context.getProjectProgress("proj-holiday");
    expect(progress.totalTasks).toBe(3);
    expect(progress.completedTasks).toBe(1);
    expect(progress.inProgressTasks).toBe(1);
    expect(progress.blockedTasks).toBe(1);
    expect(progress.percentComplete).toBe(33);
  });

  it("queries all blocked tasks across the organization", () => {
    const blocked = context.getBlockedTasks();
    expect(blocked.some((t) => t.id === "task-email")).toBe(true);
  });

  it("identifies blocker owners for blocked tasks", () => {
    const blockerOwners = context.getBlockerOwner("task-email");
    expect(blockerOwners).toHaveLength(1);
    expect(blockerOwners[0].blockerTaskId).toBe("task-photo");
    expect(blockerOwners[0].owner?.name).toBe("Maya Patel");
  });

  it("queries tasks due soon or overdue relative to a reference date", () => {
    // Relative to Nov 23
    const asOf = "2026-11-23T00:00:00Z";
    const dueSoon = context.getTasksDueSoon(3, asOf);
    expect(dueSoon.some((t) => t.id === "task-photo")).toBe(true);

    // Overdue tasks as of Nov 25
    const overdue = context.getOverdueTasks("2026-11-25T00:00:00Z");
    expect(overdue.some((t) => t.id === "task-photo")).toBe(true); // due Nov 24, still in progress!
  });

  it("explains why a task has its current status", () => {
    const explanation = context.getWhyTaskHasStatus("task-email");
    expect(explanation.taskId).toBe("task-email");
    expect(explanation.currentStatus).toBe("BLOCKED");
    expect(explanation.blockedBy).toHaveLength(1);
    expect(explanation.explanation).toContain("blocked by prerequisite tasks");
    expect(explanation.explanation).toContain("Approve photography");
  });

  it("queries downstream tasks dependent on a prerequisite", () => {
    const downstream = context.getTasksDependentOn("task-photo");
    expect(downstream).toHaveLength(1);
    expect(downstream[0].id).toBe("task-email");
  });
});

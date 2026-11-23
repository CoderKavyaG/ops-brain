import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { PersistentDependencyGraph } from "../../src/graph/persistent-dependency-graph.js";

describe("PersistentDependencyGraph — Cross-Meeting Dependency Engine (Milestone 2.1)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let graph: PersistentDependencyGraph;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    graph = new PersistentDependencyGraph(memory);

    // Setup canonical tasks across multiple meetings
    memory.upsertCanonicalTask({
      id: "task-spec",
      title: "Write database specification",
      normalizedTitle: "write database specification",
      status: "COMPLETED",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: "fp-spec",
    });

    memory.upsertCanonicalTask({
      id: "task-migration",
      title: "Execute database migration",
      normalizedTitle: "execute database migration",
      status: "IN_PROGRESS",
      firstObservedMeetingId: "meet-2",
      lastObservedMeetingId: "meet-2",
      firstObservedAt: "2026-11-22T10:00:00Z",
      lastObservedAt: "2026-11-22T10:00:00Z",
      canonicalFingerprint: "fp-migration",
    });

    memory.upsertCanonicalTask({
      id: "task-deploy",
      title: "Deploy API service",
      normalizedTitle: "deploy api service",
      status: "PROPOSED",
      firstObservedMeetingId: "meet-3",
      lastObservedMeetingId: "meet-3",
      firstObservedAt: "2026-11-24T10:00:00Z",
      lastObservedAt: "2026-11-24T10:00:00Z",
      canonicalFingerprint: "fp-deploy",
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("persists a valid cross-meeting dependency edge", () => {
    // task-migration depends on task-spec (which was from meet-1)
    const res = graph.addDependency({
      prerequisiteTaskId: "task-spec",
      dependentTaskId: "task-migration",
      relationshipType: "DEPENDS_ON",
      sourceMeetingId: "meet-2",
      evidenceQuote: "Cannot start migration until database specification is finished.",
    });

    expect(res.success).toBe(true);
    expect(res.edgeId).toBeDefined();

    const edges = memory.getPrerequisitesForTask("task-migration");
    expect(edges).toHaveLength(1);
    expect(edges[0].prerequisiteTaskId).toBe("task-spec");
  });

  it("rejects self-dependencies", () => {
    const res = graph.addDependency({
      prerequisiteTaskId: "task-migration",
      dependentTaskId: "task-migration",
      sourceMeetingId: "meet-2",
      evidenceQuote: "Task depends on itself",
    });

    expect(res.success).toBe(false);
    expect(res.error).toBe("SELF_DEPENDENCY");
  });

  it("detects and rejects circular dependencies (A -> B -> A)", () => {
    // Edge 1: migration -> deploy
    const res1 = graph.addDependency({
      prerequisiteTaskId: "task-migration",
      dependentTaskId: "task-deploy",
      sourceMeetingId: "meet-3",
      evidenceQuote: "Deploy depends on migration",
    });
    expect(res1.success).toBe(true);

    // Edge 2: deploy -> migration (Cycle!)
    const res2 = graph.addDependency({
      prerequisiteTaskId: "task-deploy",
      dependentTaskId: "task-migration",
      sourceMeetingId: "meet-3",
      evidenceQuote: "Cycle attempt",
    });
    expect(res2.success).toBe(false);
    expect(res2.error).toBe("CYCLE_DETECTED");
    expect(res2.cyclePath).toBeDefined();
  });

  it("computes task blocker status accurately based on prerequisite completion", () => {
    // migration depends on completed task-spec -> NOT blocked by spec!
    graph.addDependency({
      prerequisiteTaskId: "task-spec",
      dependentTaskId: "task-migration",
      sourceMeetingId: "meet-2",
      evidenceQuote: "Migration depends on spec",
    });

    const statusMigration = graph.getTaskBlockerStatus("task-migration");
    expect(statusMigration.isBlocked).toBe(false);
    expect(statusMigration.blockedBy).toHaveLength(0);

    // deploy depends on in-progress task-migration -> IS blocked!
    graph.addDependency({
      prerequisiteTaskId: "task-migration",
      dependentTaskId: "task-deploy",
      sourceMeetingId: "meet-3",
      evidenceQuote: "Deploy depends on migration",
    });

    const statusDeploy = graph.getTaskBlockerStatus("task-deploy");
    expect(statusDeploy.isBlocked).toBe(true);
    expect(statusDeploy.blockedBy).toHaveLength(1);
    expect(statusDeploy.blockedBy[0].taskId).toBe("task-migration");
    expect(statusDeploy.blockedBy[0].status).toBe("IN_PROGRESS");
  });

  it("resolves cross-meeting references by title similarity when declaring dependencies", () => {
    const resolvedId = graph.resolveCrossMeetingReference(
      "database specification",
      [{ id: "task-in-batch", title: "Some other task" }]
    );

    expect(resolvedId).toBe("task-spec");
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { OperationalRiskEngine } from "../../src/engine/risk-engine.js";
import { RiskSnapshotService } from "../../src/services/risk-snapshot-service.js";
import type { CanonicalTask } from "../../src/contracts/operational-memory.js";

describe("RiskSnapshotService (TASK-M2.2)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let riskRepo: RiskRepository;
  let riskEngine: OperationalRiskEngine;
  let snapshotService: RiskSnapshotService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    riskEngine = new OperationalRiskEngine(memory, riskRepo);
    snapshotService = new RiskSnapshotService(riskEngine, riskRepo);
  });

  afterEach(() => {
    if (storage.isOpen) storage.close();
  });

  it("generates a comprehensive snapshot with correct severity and category counts", () => {
    const taskOverdue: CanonicalTask = {
      id: "t-od",
      title: "Overdue task",
      normalizedTitle: "overdue task",
      description: null,
      status: "IN_PROGRESS",
      priority: "HIGH",
      primaryOwnerId: "usr-1",
      coOwnerIds: [],
      projectId: "proj-1",
      dueDate: "2026-11-15",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-10T10:00:00Z",
      lastObservedAt: "2026-11-10T10:00:00Z",
      canonicalFingerprint: "fp-od",
      version: 1,
      reviewStatus: "APPROVED",
      createdAt: "2026-11-10T10:00:00Z",
      updatedAt: "2026-11-10T10:00:00Z",
      supersededByTaskId: null,
    };

    const taskBlocked: CanonicalTask = {
      id: "t-bl",
      title: "Blocked task",
      normalizedTitle: "blocked task",
      description: null,
      status: "BLOCKED",
      priority: "MEDIUM",
      primaryOwnerId: "usr-2",
      coOwnerIds: [],
      projectId: "proj-1",
      dueDate: "2026-11-28",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-10T10:00:00Z",
      lastObservedAt: "2026-11-10T10:00:00Z",
      canonicalFingerprint: "fp-bl",
      version: 1,
      reviewStatus: "APPROVED",
      createdAt: "2026-11-10T10:00:00Z",
      updatedAt: "2026-11-10T10:00:00Z",
      supersededByTaskId: null,
    };

    memory.upsertCanonicalTask(taskOverdue);
    memory.upsertCanonicalTask(taskBlocked);

    const snapshot = snapshotService.generateSnapshot("2026-11-20T10:00:00Z");

    expect(snapshot.totalRisks).toBeGreaterThanOrEqual(2);
    expect(snapshot.overdueTasks).toHaveLength(1);
    expect(snapshot.blockedTasks).toHaveLength(1);
    expect(snapshot.countsBySeverity.CRITICAL + snapshot.countsBySeverity.HIGH).toBeGreaterThanOrEqual(1);
    expect(snapshot.asOfDate).toBe("2026-11-20T10:00:00Z");
  });
});

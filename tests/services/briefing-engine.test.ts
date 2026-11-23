import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { OperationalRiskEngine } from "../../src/engine/risk-engine.js";
import { RiskSnapshotService } from "../../src/services/risk-snapshot-service.js";
import { BriefingEngine } from "../../src/services/briefing-engine.js";
import type { CanonicalTask } from "../../src/contracts/operational-memory.js";

describe("BriefingEngine (TASK-M2.2)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let riskRepo: RiskRepository;
  let riskEngine: OperationalRiskEngine;
  let snapshotService: RiskSnapshotService;
  let briefingEngine: BriefingEngine;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    riskEngine = new OperationalRiskEngine(memory, riskRepo);
    snapshotService = new RiskSnapshotService(riskEngine, riskRepo);
    briefingEngine = new BriefingEngine(riskRepo, memory);

    memory.upsertPerson({ id: "usr-maya", displayName: "Maya Patel", primaryEmail: "maya@example.com", aliases: ["Maya"] });
    memory.upsertPerson({ id: "usr-leo", displayName: "Leo Chen", primaryEmail: "leo@example.com", aliases: ["Leo"] });
  });

  afterEach(() => {
    if (storage.isOpen) storage.close();
  });

  it("generates markdown operational briefing with ranked recommendations grounded in evidence", () => {
    const taskOverdue: CanonicalTask = {
      id: "t-od",
      title: "Warehouse 3PL contract signing",
      normalizedTitle: "warehouse 3pl contract signing",
      description: null,
      status: "IN_PROGRESS",
      priority: "HIGH",
      primaryOwnerId: "usr-leo",
      coOwnerIds: [],
      projectId: "proj-holiday",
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

    memory.upsertCanonicalTask(taskOverdue);

    const snapshot = snapshotService.generateSnapshot("2026-11-20T10:00:00Z");
    const briefing = briefingEngine.generateBriefing(snapshot);

    expect(briefing.id).toContain("brief-");
    expect(briefing.markdown).toContain("# 🧠 Ops Brain — Operational Risk Briefing");
    expect(briefing.markdown).toContain("Executive Summary");
    expect(briefing.markdown).toContain("Ranked Recommended Actions");
    expect(briefing.recommendations.length).toBeGreaterThan(0);
    expect(briefing.recommendations[0].accountableOwner?.name).toBe("Leo Chen");
  });

  it("tracks change delta between consecutive briefing snapshots", () => {
    // Session 1: One overdue task
    const task1: CanonicalTask = {
      id: "t-1",
      title: "Initial task",
      normalizedTitle: "initial task",
      description: null,
      status: "IN_PROGRESS",
      priority: "HIGH",
      primaryOwnerId: "usr-leo",
      coOwnerIds: [],
      projectId: null,
      dueDate: "2026-11-15",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-10T10:00:00Z",
      lastObservedAt: "2026-11-10T10:00:00Z",
      canonicalFingerprint: "fp-1",
      version: 1,
      reviewStatus: "APPROVED",
      createdAt: "2026-11-10T10:00:00Z",
      updatedAt: "2026-11-10T10:00:00Z",
      supersededByTaskId: null,
    };
    memory.upsertCanonicalTask(task1);

    const snapshot1 = snapshotService.generateSnapshot("2026-11-18T10:00:00Z");
    const briefing1 = briefingEngine.generateBriefing(snapshot1);
    expect(briefing1.delta).toBeNull(); // First briefing has no prior delta

    // Session 2: Resolve task 1, add new blocked task 2
    task1.status = "COMPLETED";
    memory.upsertCanonicalTask(task1);

    const task2: CanonicalTask = {
      id: "t-2",
      title: "Newly blocked task",
      normalizedTitle: "newly blocked task",
      description: null,
      status: "BLOCKED",
      priority: "HIGH",
      primaryOwnerId: "usr-maya",
      coOwnerIds: [],
      projectId: null,
      dueDate: "2026-11-22",
      firstObservedMeetingId: "meet-2",
      lastObservedMeetingId: "meet-2",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: "fp-2",
      version: 1,
      reviewStatus: "APPROVED",
      createdAt: "2026-11-20T10:00:00Z",
      updatedAt: "2026-11-20T10:00:00Z",
      supersededByTaskId: null,
    };
    memory.upsertCanonicalTask(task2);

    const snapshot2 = snapshotService.generateSnapshot("2026-11-20T10:00:00Z");
    const briefing2 = briefingEngine.generateBriefing(snapshot2);

    expect(briefing2.delta).not.toBeNull();
    expect(briefing2.delta?.newRisks.length).toBeGreaterThan(0);
    expect(briefing2.delta?.resolvedRisks.length).toBeGreaterThan(0);
    expect(briefing2.markdown).toContain("What Changed Since Last Briefing");
  });
});

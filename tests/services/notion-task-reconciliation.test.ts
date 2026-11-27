import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { StorageEngine, createStorageEngine } from "../../src/storage/database.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { ActionRepository } from "../../src/storage/action-repository.js";
import { SlackInteractionRepository } from "../../src/storage/slack-interaction-repository.js";
import { NotionSnapshotRepository } from "../../src/storage/notion-snapshot-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { OperationalRiskEngine } from "../../src/engine/risk-engine.js";
import { MockNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import { NotionChangeDetector } from "../../src/engine/notion-change-detector.js";
import { NotionTaskReconciliationService } from "../../src/services/notion-task-reconciliation-service.js";
import { NotificationOutbox } from "../../src/notifications/outbox.js";
import { NotificationPolicyEngine } from "../../src/engine/notification-policy-engine.js";
import { ProactiveDispatchService } from "../../src/services/proactive-dispatch-service.js";
import { ConsoleNotificationAdapter } from "../../src/notifications/notification-service.js";
import { IdentityResolver } from "../../src/engine/identity-resolver.js";
import { BackgroundEngine } from "../../src/services/background-engine.js";
import { SourcePollerService, MockSourceAdapter } from "../../src/services/source-poller-service.js";
import { composeProductionBackgroundServices } from "../../src/services/production-background-engine.js";
import { LiveNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import { ActionExecutionService } from "../../src/services/action-execution-service.js";
import { NotionDatabaseSourceAdapter } from "../../src/services/source-poller-service.js";
import { NotionApiClient } from "../../src/integrations/notion/client.js";
import type { ExternalTaskObservation } from "../../src/contracts/notion-sync.js";

describe("Notion External Task Change Detection & Reconciliation (TASK-M4.2.1)", () => {
  let tempDir: string;
  let dbPath: string;
  let storage: StorageEngine;
  let jobRepo: JobRepository;
  let sourceRepo: SourceRepository;
  let auditLedger: AuditLedger;
  let actionRepo: ActionRepository;
  let snapshotRepo: NotionSnapshotRepository;
  let opMemory: OperationalMemory;
  let riskRepo: RiskRepository;
  let coordRepo: CoordinationRepository;
  let mockAdapter: MockNotionActionAdapter;
  let changeDetector: NotionChangeDetector;
  let riskEngine: OperationalRiskEngine;
  let service: NotionTaskReconciliationService;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-brain-notion-sync-"));
    dbPath = path.join(tempDir, "test.sqlite");
    storage = createStorageEngine({ dbPath });

    jobRepo = new JobRepository(storage);
    sourceRepo = new SourceRepository(storage);
    auditLedger = new AuditLedger(storage);
    actionRepo = new ActionRepository(storage);
    snapshotRepo = new NotionSnapshotRepository(storage);
    opMemory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    coordRepo = new CoordinationRepository(storage);
    mockAdapter = new MockNotionActionAdapter();

    const identityResolver = new IdentityResolver(opMemory);
    changeDetector = new NotionChangeDetector(identityResolver);
    riskEngine = new OperationalRiskEngine(opMemory, riskRepo);

    service = new NotionTaskReconciliationService(
      storage,
      opMemory,
      snapshotRepo,
      actionRepo,
      mockAdapter,
      auditLedger,
      sourceRepo,
      jobRepo,
      riskEngine,
      changeDetector
    );
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // Helper to seed a canonical task
  function seedCanonicalTask(params: {
    id: string;
    title: string;
    status?: "PROPOSED" | "IN_PROGRESS" | "BLOCKED" | "COMPLETED";
    primaryOwnerId?: string | null;
    dueDate?: string | null;
    priority?: "URGENT" | "HIGH" | "MEDIUM" | "LOW";
    description?: string | null;
  }) {
    return opMemory.upsertCanonicalTask({
      id: params.id,
      title: params.title,
      status: params.status ?? "IN_PROGRESS",
      primaryOwnerId: params.primaryOwnerId !== undefined ? params.primaryOwnerId : "usr-alice",
      dueDate: params.dueDate !== undefined ? params.dueDate : "2026-12-02",
      priority: params.priority !== undefined ? params.priority : "MEDIUM",
      description: params.description !== undefined ? params.description : "Task description",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      firstObservedMeetingId: "m1",
      lastObservedMeetingId: "m1",
    });
  }

  // =========================================================================
  // 1-7: Focused Change Detection & Field Diffs
  // =========================================================================

  it("1. No-change poll creates zero duplicate changes or events", async () => {
    const pageId = "pg-auth-101";
    seedCanonicalTask({ id: pageId, title: "Complete authentication", status: "IN_PROGRESS" });

    mockAdapter.setPage({
      pageId,
      title: "Complete authentication",
      status: "IN_PROGRESS",
      ownerId: "usr-alice",
      dueDate: "2026-12-02",
      priority: "MEDIUM",
      lastEditedTime: "2026-11-20T10:00:00Z",
    });

    // First reconciliation initializes baseline snapshot
    const res1 = await service.reconcilePage(pageId);
    expect(res1.applied).toBe(false);
    expect(snapshotRepo.getSnapshot(pageId)).not.toBeNull();

    const initialHistory = opMemory.getTaskChangeHistory(pageId);
    const initialEvents = auditLedger.getEventsForEntity(pageId);

    // Second reconciliation with identical state
    const res2 = await service.reconcilePage(pageId);
    expect(res2.applied).toBe(false);
    expect(res2.changesApplied).toHaveLength(0);

    // Assert zero duplicate history or audit events
    const secondHistory = opMemory.getTaskChangeHistory(pageId);
    const secondEvents = auditLedger.getEventsForEntity(pageId);
    expect(secondHistory.length).toBe(initialHistory.length);
    expect(secondEvents.length).toBe(initialEvents.length);
  });

  it("2. Detects external status change from IN_PROGRESS to BLOCKED", async () => {
    const pageId = "pg-auth-102";
    seedCanonicalTask({ id: pageId, title: "Complete authentication", status: "IN_PROGRESS" });

    // Initial sync
    mockAdapter.setPage({
      pageId,
      title: "Complete authentication",
      status: "IN_PROGRESS",
      ownerId: "usr-alice",
      dueDate: "2026-12-02",
      priority: "MEDIUM",
      description: "Task description",
    });
    await service.reconcilePage(pageId);

    // Team member changes task in Notion to BLOCKED
    mockAdapter.setPage({
      pageId,
      title: "Complete authentication",
      status: "BLOCKED",
      ownerId: "usr-alice",
      dueDate: "2026-12-02",
      lastEditedTime: "2026-11-27T10:00:00Z",
    });

    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    expect(res.changesApplied).toHaveLength(1);
    expect(res.changesApplied[0].field).toBe("status");
    expect(res.changesApplied[0].oldValue).toBe("IN_PROGRESS");
    expect(res.changesApplied[0].newValue).toBe("BLOCKED");

    // Canonical task updated
    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("BLOCKED");

    // Provenance preserved in task_change_history
    const history = opMemory.getTaskChangeHistory(pageId);
    const statusChange = history.find((h: any) => h.changeType === "STATUS_CHANGE" && h.newValue === "BLOCKED")!;
    expect(statusChange).toBeDefined();
    expect(statusChange.actorType).toBe("EXTERNAL");
  });

  it("3. Detects multiple simultaneous field changes (status and deadline)", async () => {
    const pageId = "pg-auth-103";
    seedCanonicalTask({
      id: pageId,
      title: "Complete authentication",
      status: "IN_PROGRESS",
      dueDate: "2026-12-02",
    });

    mockAdapter.setPage({
      pageId,
      title: "Complete authentication",
      status: "IN_PROGRESS",
      ownerId: "usr-alice",
      dueDate: "2026-12-02",
      priority: "MEDIUM",
      description: "Task description",
    });
    await service.reconcilePage(pageId);

    // Team member changes both status and deadline in Notion
    mockAdapter.setPage({
      pageId,
      title: "Complete authentication",
      status: "BLOCKED",
      ownerId: "usr-alice",
      dueDate: "2026-12-05",
      lastEditedTime: "2026-11-27T10:00:00Z",
    });

    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    expect(res.changesApplied).toHaveLength(2);

    const changedFields = res.changesApplied.map((c) => c.field);
    expect(changedFields).toContain("status");
    expect(changedFields).toContain("dueDate");

    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("BLOCKED");
    expect(task.dueDate).toBe("2026-12-05");
  });

  it("4. Detects owner change in Notion", async () => {
    const pageId = "pg-owner-104";
    seedCanonicalTask({ id: pageId, title: "Database Migration", primaryOwnerId: "usr-alice" });

    mockAdapter.setPage({ pageId, title: "Database Migration", status: "IN_PROGRESS", ownerId: "usr-alice" });
    await service.reconcilePage(pageId);

    // Reassigned in Notion to Bob
    mockAdapter.setPage({
      pageId,
      title: "Database Migration",
      status: "IN_PROGRESS",
      ownerId: "usr-bob",
      ownerName: "Bob",
    });

    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    const ownerChange = res.changesApplied.find((c) => c.field === "ownerId")!;
    expect(ownerChange.oldValue).toBe("usr-alice");
    expect(ownerChange.newValue).toBe("usr-bob");

    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.primaryOwnerId).toBe("usr-bob");
  });

  it("5. Detects deadline change in Notion", async () => {
    const pageId = "pg-due-105";
    seedCanonicalTask({ id: pageId, title: "Security Review", dueDate: "2026-11-30" });

    mockAdapter.setPage({ pageId, title: "Security Review", status: "IN_PROGRESS", dueDate: "2026-11-30" });
    await service.reconcilePage(pageId);

    mockAdapter.setPage({ pageId, title: "Security Review", status: "IN_PROGRESS", dueDate: "2026-12-15" });
    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    const dueChange = res.changesApplied.find((c) => c.field === "dueDate")!;
    expect(dueChange.oldValue).toBe("2026-11-30");
    expect(dueChange.newValue).toBe("2026-12-15");
  });

  it("6. Detects priority change in Notion", async () => {
    const pageId = "pg-prio-106";
    seedCanonicalTask({ id: pageId, title: "Fix crash on login", priority: "MEDIUM" });

    mockAdapter.setPage({ pageId, title: "Fix crash on login", status: "IN_PROGRESS", priority: "MEDIUM" });
    await service.reconcilePage(pageId);

    // Elevated to URGENT
    mockAdapter.setPage({ pageId, title: "Fix crash on login", status: "IN_PROGRESS", priority: "URGENT" });
    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    const prioChange = res.changesApplied.find((c) => c.field === "priority")!;
    expect(prioChange.oldValue).toBe("MEDIUM");
    expect(prioChange.newValue).toBe("URGENT");
  });

  it("7. Detects description change in Notion", async () => {
    const pageId = "pg-desc-107";
    seedCanonicalTask({ id: pageId, title: "API Specs", description: "Initial draft" });

    mockAdapter.setPage({ pageId, title: "API Specs", status: "IN_PROGRESS", description: "Initial draft" });
    await service.reconcilePage(pageId);

    mockAdapter.setPage({ pageId, title: "API Specs", status: "IN_PROGRESS", description: "Updated v2 specs with auth" });
    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    const descChange = res.changesApplied.find((c) => c.field === "description")!;
    expect(descChange.oldValue).toBe("Initial draft");
    expect(descChange.newValue).toBe("Updated v2 specs with auth");
  });

  // =========================================================================
  // 8-13: Lifecycle, Deletion, Identity, and Stale Data
  // =========================================================================

  it("8. Detects external task completion and updates canonical state", async () => {
    const pageId = "pg-comp-108";
    seedCanonicalTask({ id: pageId, title: "Deploy gateway", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Deploy gateway", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    // Marked Done in Notion
    mockAdapter.setPage({ pageId, title: "Deploy gateway", status: "Done" });
    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    expect(res.changesApplied[0].newValue).toBe("COMPLETED");

    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("COMPLETED");
  });

  it("9. Detects external task reopening from COMPLETED to IN_PROGRESS", async () => {
    const pageId = "pg-reopen-109";
    seedCanonicalTask({ id: pageId, title: "Audit logs verification", status: "COMPLETED" });

    mockAdapter.setPage({ pageId, title: "Audit logs verification", status: "COMPLETED" });
    await service.reconcilePage(pageId);

    // Reopened in Notion
    mockAdapter.setPage({ pageId, title: "Audit logs verification", status: "In Progress" });
    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    expect(res.changesApplied[0].oldValue).toBe("COMPLETED");
    expect(res.changesApplied[0].newValue).toBe("IN_PROGRESS");
  });

  it("10. Detects external blocking and propagates status to BLOCKED", async () => {
    const pageId = "pg-block-110";
    seedCanonicalTask({ id: pageId, title: "Setup SSL", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Setup SSL", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    mockAdapter.setPage({ pageId, title: "Setup SSL", status: "Blocked" });
    const res = await service.reconcilePage(pageId);
    expect(res.applied).toBe(true);
    expect(res.changesApplied[0].newValue).toBe("BLOCKED");
  });

  it("11. Handles archived/deleted tasks explicitly without data loss", async () => {
    const pageId = "pg-arch-111";
    seedCanonicalTask({ id: pageId, title: "Obsolete task", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Obsolete task", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    // Task archived in Notion
    const obs: ExternalTaskObservation = {
      pageId,
      canonicalTaskId: pageId,
      title: "Obsolete task",
      status: "IN_PROGRESS",
      isArchived: true,
      observedAt: new Date().toISOString(),
    };

    const res = await service.reconcileObservation(obs);
    expect(res.applied).toBe(true);
    const archChange = res.changesApplied.find((c) => c.field === "isArchived")!;
    expect(archChange).toBeDefined();

    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("CANCELLED");
  });

  it("12. Preserves unknown external identities conservatively without weak merging", async () => {
    const pageId = "pg-ident-112";
    seedCanonicalTask({ id: pageId, title: "External vendor sync", primaryOwnerId: null });

    const obs: ExternalTaskObservation = {
      pageId,
      canonicalTaskId: pageId,
      title: "External vendor sync",
      ownerId: "notion-user-external-999",
      ownerName: "Unregistered Vendor",
      observedAt: new Date().toISOString(),
    };

    const res = await service.reconcileObservation(obs);
    expect(res.applied).toBe(true);

    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.primaryOwnerId).toBe("notion-user-external-999");
  });

  it("13. Ignores stale observations if lastEditedTime has not changed", async () => {
    const pageId = "pg-stale-113";
    seedCanonicalTask({ id: pageId, title: "Telemetry Pipeline", status: "IN_PROGRESS" });

    mockAdapter.setPage({
      pageId,
      title: "Telemetry Pipeline",
      status: "IN_PROGRESS",
      lastEditedTime: "2026-11-20T10:00:00Z",
    });
    await service.reconcilePage(pageId);

    // Re-reading identical state at later observation time
    mockAdapter.setPage({
      pageId,
      title: "Telemetry Pipeline",
      status: "IN_PROGRESS",
      lastEditedTime: "2026-11-20T10:00:00Z",
    });
    const res = await service.reconcilePage(pageId, { nowIso: "2026-11-27T10:00:00Z" });
    expect(res.applied).toBe(false);
  });

  // =========================================================================
  // 14-17: Conflict Policies (Phase 5: Cases B, C, D, E)
  // =========================================================================

  it("14. Case B: External change while action is PROPOSED invalidates proposal", async () => {
    const pageId = "pg-conflict-prop-114";
    seedCanonicalTask({ id: pageId, title: "Refactor Auth", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Refactor Auth", status: "IN_PROGRESS", ownerId: "usr-alice" });
    await service.reconcilePage(pageId);

    // Propose an action internally
    const action = actionRepo.createAction({
      canonicalTaskId: pageId,
      externalPageId: pageId,
      actionType: "CHANGE_OWNER",
      targetProperty: "Owner",
      beforeState: { pageId, ownerId: "usr-alice" },
      proposedState: { ownerId: "usr-charlie" },
      rationale: "Reassign to Charlie",
      status: "PROPOSED",
    });

    // In the meantime, external user in Notion changes status to BLOCKED
    mockAdapter.setPage({ pageId, title: "Refactor Auth", status: "BLOCKED", ownerId: "usr-alice" });
    const res = await service.reconcilePage(pageId);

    expect(res.applied).toBe(true);
    expect(res.conflict).toBeDefined();
    expect(res.conflict!.hasConflict).toBe(true);
    expect(res.conflict!.conflictType).toBe("PROPOSED_ACTION_STALE");

    // Proposed action is marked INVALIDATED
    const updatedAction = actionRepo.getAction(action.id)!;
    expect(updatedAction.status).toBe("INVALIDATED");
    expect(updatedAction.errorMessage).toContain("External Notion state changed");
  });

  it("15. Case C: External change while action is APPROVED invalidates approval", async () => {
    const pageId = "pg-conflict-app-115";
    seedCanonicalTask({ id: pageId, title: "Extend SLA", dueDate: "2026-11-30" });

    mockAdapter.setPage({ pageId, title: "Extend SLA", status: "IN_PROGRESS", dueDate: "2026-11-30" });
    await service.reconcilePage(pageId);

    // Create and approve action internally
    const action = actionRepo.createAction({
      canonicalTaskId: pageId,
      externalPageId: pageId,
      actionType: "CHANGE_DEADLINE",
      targetProperty: "DueDate",
      beforeState: { pageId, dueDate: "2026-11-30" },
      proposedState: { dueDate: "2026-12-10" },
      rationale: "Extend to Dec 10",
      status: "PROPOSED",
    });
    actionRepo.approveAction(action.id, "actor-lead");

    // Notion user independently changes deadline to Dec 05
    mockAdapter.setPage({ pageId, title: "Extend SLA", status: "IN_PROGRESS", dueDate: "2026-12-05" });
    const res = await service.reconcilePage(pageId);

    expect(res.applied).toBe(true);
    expect(res.conflict!.conflictType).toBe("APPROVED_ACTION_INVALIDATED");

    // Approval invalidated; requires human reconciliation
    const updatedAction = actionRepo.getAction(action.id)!;
    expect(updatedAction.status).toBe("RECONCILIATION_REQUIRED");
  });

  it("16. Case D: External change during EXECUTING marks RECONCILIATION_REQUIRED", async () => {
    const pageId = "pg-conflict-exec-116";
    seedCanonicalTask({ id: pageId, title: "Migrate DB", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Migrate DB", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    const action = actionRepo.createAction({
      canonicalTaskId: pageId,
      externalPageId: pageId,
      actionType: "CHANGE_STATUS",
      targetProperty: "Status",
      beforeState: { pageId, status: "IN_PROGRESS" },
      proposedState: { status: "COMPLETED" },
      rationale: "Mark completed",
      status: "EXECUTING",
    });

    // Concurrent external edit arrives while action was executing
    mockAdapter.setPage({ pageId, title: "Migrate DB", status: "BLOCKED" });
    const res = await service.reconcilePage(pageId);

    expect(res.applied).toBe(true);
    expect(res.conflict!.conflictType).toBe("EXECUTING_ACTION_DRIFT");

    const updatedAction = actionRepo.getAction(action.id)!;
    expect(updatedAction.status).toBe("RECONCILIATION_REQUIRED");
  });

  it("17. Case E: External change after VERIFIED action records as new subsequent event", async () => {
    const pageId = "pg-conflict-ver-117";
    seedCanonicalTask({ id: pageId, title: "Close sprint", status: "COMPLETED" });

    mockAdapter.setPage({ pageId, title: "Close sprint", status: "COMPLETED" });
    await service.reconcilePage(pageId);

    // Prior verified action in history
    const action = actionRepo.createAction({
      canonicalTaskId: pageId,
      externalPageId: pageId,
      actionType: "CHANGE_STATUS",
      targetProperty: "Status",
      beforeState: { pageId, status: "IN_PROGRESS" },
      proposedState: { status: "COMPLETED" },
      rationale: "Sprint complete",
      status: "VERIFIED",
    });

    // Subsequent external reopening
    mockAdapter.setPage({ pageId, title: "Close sprint", status: "IN_PROGRESS" });
    const res = await service.reconcilePage(pageId);

    expect(res.applied).toBe(true);
    expect(res.conflict!.hasConflict).toBe(false);
    expect(res.conflict!.conflictType).toBe("POST_VERIFIED_SUBSEQUENT_CHANGE");

    // Old verified action untouched
    const historicalAction = actionRepo.getAction(action.id)!;
    expect(historicalAction.status).toBe("VERIFIED");
  });

  // =========================================================================
  // 18-22: Idempotency, Failure Recovery, Restart Continuity, Concurrency
  // =========================================================================

  it("18. Duplicate event idempotency produces exactly one operational event", async () => {
    const pageId = "pg-idemp-118";
    seedCanonicalTask({ id: pageId, title: "Event Dedup", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Event Dedup", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    mockAdapter.setPage({ pageId, title: "Event Dedup", status: "BLOCKED" });

    // Reconcile once
    await service.reconcilePage(pageId);
    const events1 = sourceRepo.getUnprocessedEvents();

    // Reconcile again with same state
    await service.reconcilePage(pageId);
    const events2 = sourceRepo.getUnprocessedEvents();

    expect(events2.length).toBe(events1.length);
  });

  it("19. Rollback on database failure maintains atomic consistency", async () => {
    const pageId = "pg-fail-119";
    seedCanonicalTask({ id: pageId, title: "Fail safety", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Fail safety", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    // Break storage by dropping foreign table or simulating constraint error
    const brokenService = new NotionTaskReconciliationService(
      storage,
      opMemory,
      snapshotRepo,
      actionRepo,
      mockAdapter,
      {
        appendTransitionEvent: () => {
          throw new Error("Simulated audit disk failure");
        },
      } as any,
      sourceRepo,
      jobRepo
    );

    mockAdapter.setPage({ pageId, title: "Fail safety", status: "BLOCKED" });

    await expect(brokenService.reconcilePage(pageId)).rejects.toThrow("Simulated audit disk failure");

    // Verify canonical task was NOT corrupted / partially committed
    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("IN_PROGRESS");
  });

  it("20. Audit failure remains strictly fail-closed", async () => {
    const pageId = "pg-audit-fail-120";
    seedCanonicalTask({ id: pageId, title: "Audit fail-closed", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Audit fail-closed", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    const brokenAudit = {
      appendTransitionEvent: () => {
        throw new Error("FAIL_CLOSED: Audit write rejected");
      },
    } as any;

    const brokenService = new NotionTaskReconciliationService(
      storage,
      opMemory,
      snapshotRepo,
      actionRepo,
      mockAdapter,
      brokenAudit
    );

    mockAdapter.setPage({ pageId, title: "Audit fail-closed", status: "BLOCKED" });
    await expect(brokenService.reconcilePage(pageId)).rejects.toThrow("FAIL_CLOSED: Audit write rejected");
  });

  it("21. Restart continuity preserves snapshot and canonical task state across DB reopen", async () => {
    const pageId = "pg-restart-121";
    seedCanonicalTask({ id: pageId, title: "Restart Test", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Restart Test", status: "IN_PROGRESS", dueDate: "2026-12-05" });
    await service.reconcilePage(pageId);

    mockAdapter.setPage({ pageId, title: "Restart Test", status: "BLOCKED", dueDate: "2026-12-08" });
    await service.reconcilePage(pageId);

    // 1. Close database
    storage.close();

    // 2. Re-open same file-backed SQLite database
    const storage2 = createStorageEngine({ dbPath });
    const snapshotRepo2 = new NotionSnapshotRepository(storage2);
    const opMemory2 = new OperationalMemory(storage2);

    const snapshot = snapshotRepo2.getSnapshot(pageId)!;
    expect(snapshot).toBeDefined();
    expect(snapshot.status).toBe("BLOCKED");
    expect(snapshot.dueDate).toBe("2026-12-08");

    const task = opMemory2.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("BLOCKED");
    expect(task.dueDate).toBe("2026-12-08");

    storage2.close();
  });

  it("22. Concurrent reconciliations serialize safely without race conditions", async () => {
    const pageId = "pg-concurrent-122";
    seedCanonicalTask({ id: pageId, title: "Concurrent Test", status: "IN_PROGRESS" });

    mockAdapter.setPage({ pageId, title: "Concurrent Test", status: "IN_PROGRESS" });
    await service.reconcilePage(pageId);

    // Trigger two rapid updates concurrently
    mockAdapter.setPage({ pageId, title: "Concurrent Test", status: "BLOCKED" });
    const p1 = service.reconcilePage(pageId);
    const p2 = service.reconcilePage(pageId);

    const [r1, r2] = await Promise.all([p1, p2]);

    // Exactly one should apply the change; the other sees no diff
    const appliedCount = (r1.applied ? 1 : 0) + (r2.applied ? 1 : 0);
    expect(appliedCount).toBe(1);

    const task = opMemory.getCanonicalTaskById(pageId)!;
    expect(task.status).toBe("BLOCKED");
  });

  // =========================================================================
  // 23-25: Risk Propagation, Goal Drift, and Notification Deduplication
  // =========================================================================

  it("23. Propagates cascade risk to dependent tasks when prerequisite is BLOCKED in Notion", async () => {
    const taskAId = "task-prereq-a";
    const taskBId = "task-dependent-b";
    const taskCId = "task-dependent-c";

    seedCanonicalTask({ id: taskAId, title: "Core Auth Module", status: "IN_PROGRESS" });
    seedCanonicalTask({ id: taskBId, title: "User Profile Screen", status: "IN_PROGRESS" });
    seedCanonicalTask({ id: taskCId, title: "Settings Screen", status: "IN_PROGRESS" });

    // Seed dependencies: Tasks B and C depend on Task A
    opMemory.upsertDependencyEdge({
      id: "edge-a-b",
      prerequisiteTaskId: taskAId,
      dependentTaskId: taskBId,
      relationshipType: "DEPENDS_ON",
      sourceMeetingId: "m1",
      evidenceQuote: "Profile screen depends on Core Auth module",
      status: "ACTIVE",
      confidence: 1.0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    opMemory.upsertDependencyEdge({
      id: "edge-a-c",
      prerequisiteTaskId: taskAId,
      dependentTaskId: taskCId,
      relationshipType: "DEPENDS_ON",
      sourceMeetingId: "m1",
      evidenceQuote: "Settings screen depends on Core Auth module",
      status: "ACTIVE",
      confidence: 1.0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    mockAdapter.setPage({
      pageId: taskAId,
      title: "Core Auth Module",
      status: "IN_PROGRESS",
      ownerId: "usr-alice",
      dueDate: "2026-12-02",
      priority: "MEDIUM",
      description: "Task description",
    });
    await service.reconcilePage(taskAId, { reevaluateRisks: true });

    // Before external blocking, Task A is IN_PROGRESS and cascade severity is not CRITICAL
    let evalResult = riskEngine.evaluateRisks({ persist: true });
    expect(opMemory.getCanonicalTaskById(taskAId)!.status).toBe("IN_PROGRESS");
    let criticalCascade = evalResult.activeRisks.find(
      (r) => r.riskType === "BLOCKER_CASCADE" && r.severity === "CRITICAL"
    );
    expect(criticalCascade).toBeUndefined();

    // Notion user marks Task A as BLOCKED
    mockAdapter.setPage({ pageId: taskAId, title: "Core Auth Module", status: "BLOCKED" });
    await service.reconcilePage(taskAId, { reevaluateRisks: true });

    // Risk engine detects escalated critical cascade risk on root Task A!
    evalResult = riskEngine.evaluateRisks({ persist: true });
    const cascadeRisk = evalResult.activeRisks.find(
      (r) => r.riskType === "BLOCKER_CASCADE" && r.entityId === taskAId
    );
    expect(cascadeRisk).toBeDefined();
    expect(cascadeRisk!.severity).toBe("CRITICAL");
    expect(cascadeRisk!.affectedTaskIds).toContain(taskBId);
    expect(cascadeRisk!.affectedTaskIds).toContain(taskCId);

    // Inferred blocker risk on dependent Task B
    const blockedTaskRisk = evalResult.activeRisks.find(
      (r) => r.riskType === "BLOCKED_TASK" && r.entityId === taskBId
    );
    expect(blockedTaskRisk).toBeDefined();
  });

  it("24. Reevaluates goal drift risk when linked task is BLOCKED in Notion", async () => {
    const taskId = "task-mvp-124";
    seedCanonicalTask({ id: taskId, title: "Deploy Production DB", status: "IN_PROGRESS" });

    // Seed strategic goal
    const goalId = "goal-launch-mvp";
    riskRepo.upsertGoal({
      id: goalId,
      title: "Launch MVP",
      description: null,
      projectId: null,
      targetDate: "2026-12-10",
      status: "ON_TRACK",
      primaryOwnerId: null,
      evidenceQuote: null,
      sourceMeetingId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    riskRepo.linkTaskToGoal({
      id: "link-goal-task-1",
      goalId,
      taskId,
      contributionType: "DIRECT",
      createdAt: new Date().toISOString(),
    });

    mockAdapter.setPage({ pageId: taskId, title: "Deploy Production DB", status: "IN_PROGRESS" });
    await service.reconcilePage(taskId, { reevaluateRisks: true });

    // Task becomes BLOCKED in Notion
    mockAdapter.setPage({ pageId: taskId, title: "Deploy Production DB", status: "BLOCKED" });
    await service.reconcilePage(taskId, { reevaluateRisks: true });

    const evalResult = riskEngine.evaluateRisks({ persist: true });
    const goalDrift = evalResult.activeRisks.find(
      (r) => r.riskType === "GOAL_DRIFT" && r.entityId === goalId
    );
    expect(goalDrift).toBeDefined();
  });

  it("25. Deduplicates notifications on repeated polls after risk detection", async () => {
    const pageId = "pg-notify-dedup-125";
    seedCanonicalTask({ id: pageId, title: "SSL Cert Renewal", dueDate: "2026-11-20", status: "IN_PROGRESS" });

    const outbox = new NotificationOutbox(storage);
    const notificationAdapter = new ConsoleNotificationAdapter();
    const proactiveDispatch = new ProactiveDispatchService(
      coordRepo,
      outbox,
      notificationAdapter,
      auditLedger
    );

    mockAdapter.setPage({ pageId, title: "SSL Cert Renewal", status: "IN_PROGRESS", dueDate: "2026-11-20" });
    await service.reconcilePage(pageId, { reevaluateRisks: true });

    // First dispatch sends notification for overdue risk
    const dispatch1 = await proactiveDispatch.dispatchApproved({ asOfDate: "2026-11-27T10:00:00Z" });
    const outboxEntries1 = outbox.getAllDispatches();

    // Reconcile again on unchanged poll
    await service.reconcilePage(pageId, { reevaluateRisks: true });
    const dispatch2 = await proactiveDispatch.dispatchApproved({ asOfDate: "2026-11-27T10:00:00Z" });
    const outboxEntries2 = outbox.getAllDispatches();

    // Zero duplicate notification dispatches created!
    expect(dispatch2.dispatched).toBe(0);
    expect(outboxEntries2.length).toBe(outboxEntries1.length);
  });

  // =========================================================================
  // Adversarial Scenarios
  // =========================================================================

  describe("Adversarial Scenarios", () => {
    it("Adv-1: Stale external data does not overwrite newer canonical state", async () => {
      const pageId = "pg-adv-stale-01";
      seedCanonicalTask({ id: pageId, title: "Cache Optimization", status: "IN_PROGRESS" });

      // State at T1
      mockAdapter.setPage({
        pageId,
        title: "Cache Optimization",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-20T10:00:00Z",
      });
      await service.reconcilePage(pageId, { nowIso: "2026-11-20T10:00:00Z" });

      // Internal action or newer update at T2 advances status to COMPLETED
      opMemory.updateCanonicalTask(pageId, {
        status: "COMPLETED",
        version: 5,
        lastObservedAt: "2026-11-25T10:00:00Z",
        updatedAt: "2026-11-25T10:00:00Z",
      });

      // Stale observation arriving late with lastEditedTime from T1
      const staleObs: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        title: "Cache Optimization",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-20T10:00:00Z",
        observedAt: "2026-11-26T10:00:00Z",
      };

      const res = await service.reconcileObservation(staleObs);
      expect(res.applied).toBe(false);

      // Newer canonical task status remains COMPLETED
      const task = opMemory.getCanonicalTaskById(pageId)!;
      expect(task.status).toBe("COMPLETED");
    });

    it("Adv-2: Out-of-order observations do not regress state", async () => {
      const pageId = "pg-adv-order-02";
      seedCanonicalTask({ id: pageId, title: "Payment Gateway", status: "IN_PROGRESS" });

      mockAdapter.setPage({ pageId, title: "Payment Gateway", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      // Observation 2 (T2: COMPLETED) arrives and applies
      const obsT2: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        title: "Payment Gateway",
        status: "COMPLETED",
        lastEditedTime: "2026-11-27T10:00:00Z",
        observedAt: "2026-11-27T10:00:00Z",
      };
      await service.reconcileObservation(obsT2);

      // Observation 1 (T1: BLOCKED) arrives out-of-order second
      const obsT1: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        title: "Payment Gateway",
        status: "BLOCKED",
        lastEditedTime: "2026-11-26T10:00:00Z",
        observedAt: "2026-11-26T10:00:00Z",
      };
      await service.reconcileObservation(obsT1);

      // Canonical state stays at T2 (COMPLETED)
      const task = opMemory.getCanonicalTaskById(pageId)!;
      expect(task.status).toBe("COMPLETED");
    });

    it("Adv-3: External state reverting A -> B -> A is accurately recorded in history", async () => {
      const pageId = "pg-adv-revert-03";
      seedCanonicalTask({ id: pageId, title: "Feature Flag", status: "IN_PROGRESS" });

      mockAdapter.setPage({ pageId, title: "Feature Flag", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      // Change A -> B (BLOCKED)
      mockAdapter.setPage({ pageId, title: "Feature Flag", status: "BLOCKED" });
      await service.reconcilePage(pageId);

      // Change B -> A (IN_PROGRESS)
      mockAdapter.setPage({ pageId, title: "Feature Flag", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      const history = opMemory.getTaskChangeHistory(pageId);
      const statusChanges = history.filter((h: any) => h.changeType === "STATUS_CHANGE");
      expect(statusChanges).toHaveLength(2);
      expect(statusChanges[0].newValue).toBe("BLOCKED");
      expect(statusChanges[1].newValue).toBe("IN_PROGRESS");
    });

    it("Adv-4: Repeated polling after failure recovers cleanly without stranded state", async () => {
      const pageId = "pg-adv-retry-04";
      seedCanonicalTask({ id: pageId, title: "Resilient Task", status: "IN_PROGRESS" });

      mockAdapter.setPage({ pageId, title: "Resilient Task", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      // Simulate transient Notion API failure
      mockAdapter.simulateNetworkDrop = true;
      await expect(service.reconcilePage(pageId)).rejects.toThrow();

      // Network recovers
      mockAdapter.simulateNetworkDrop = false;
      mockAdapter.setPage({ pageId, title: "Resilient Task", status: "BLOCKED" });

      const res = await service.reconcilePage(pageId);
      expect(res.applied).toBe(true);

      const task = opMemory.getCanonicalTaskById(pageId)!;
      expect(task.status).toBe("BLOCKED");
    });

    it("Adv-5: Never triggers compensating mutations when external change conflicts with action", async () => {
      const pageId = "pg-adv-no-mutate-05";
      seedCanonicalTask({ id: pageId, title: "No Auto Mutation", status: "IN_PROGRESS" });

      mockAdapter.setPage({ pageId, title: "No Auto Mutation", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      const action = actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_STATUS",
        targetProperty: "Status",
        beforeState: { pageId, status: "IN_PROGRESS" },
        proposedState: { status: "COMPLETED" },
        rationale: "Complete task",
        status: "APPROVED",
      });

      // External user changes status to BLOCKED
      mockAdapter.setPage({ pageId, title: "No Auto Mutation", status: "BLOCKED" });
      const res = await service.reconcilePage(pageId);

      expect(res.applied).toBe(true);
      expect(res.conflict!.hasConflict).toBe(true);

      // Verify NO compensating mutation was executed in mock adapter
      const externalTask = await mockAdapter.readExternalState(pageId);
      expect(externalTask.status).toBe("BLOCKED");
    });
  });

  describe("TASK-M4.2.3 Remediation Verification (All 10 Audit Findings)", () => {
    it("AUD-M4.2-001: Autonomous polling loop discovers task records and enqueues NOTION_TASK_SYNC jobs", async () => {
      const sourceId = "src-notion-tasks-01";
      sourceRepo.registerSource({
        id: sourceId,
        sourceType: "NOTION_TASK_DATABASE",
        sourceName: "Engineering Tasks DB",
        sourceConfig: { target: "TASKS", databaseId: "notion-db-123" },
        pollingIntervalSeconds: 60,
      });

      const mockSourceAdapter = new MockSourceAdapter();
      mockSourceAdapter.addRecord(sourceId, {
        pageId: "pg-auto-task-01",
        title: "Autonomous DB Task",
        lastEditedTime: "2026-11-27T08:00:00Z",
      });

      const poller = new SourcePollerService(sourceRepo, jobRepo, mockSourceAdapter, auditLedger);
      const pollRes = await poller.pollSource(sourceId, { force: true });
      expect(pollRes.polled).toBe(true);
      expect(pollRes.enqueuedCount).toBe(1);

      // Verify the enqueued job type is NOTION_TASK_SYNC (not MEETING_INGESTION)
      const jobs = jobRepo.getJobs({ limit: 10 });
      const syncJob = jobs.find((j) => j.jobType === "NOTION_TASK_SYNC");
      expect(syncJob).toBeDefined();
      expect(syncJob?.payload.pageId).toBe("pg-auto-task-01");

      // Verify BackgroundEngine autonomous worker processes NOTION_TASK_SYNC
      mockAdapter.setPage({
        pageId: "pg-auto-task-01",
        title: "Autonomous DB Task",
        status: "In Progress",
      });

      const engine = new BackgroundEngine(
        jobRepo,
        sourceRepo,
        poller,
        null,
        null,
        riskEngine,
        null,
        auditLedger,
        { taskReconciliationService: service }
      );

      const processedJob = await engine.step({ jobTypes: ["NOTION_TASK_SYNC"] });
      expect(processedJob?.status).toBe("COMPLETED");

      const canonicalTask = opMemory.getCanonicalTaskById("pg-auto-task-01");
      expect(canonicalTask).toBeDefined();
      expect(canonicalTask?.status).toBe("IN_PROGRESS");
    });

    it("AUD-M4.2-002: Incomplete observations preserve canonical priority, due date, owner, and description", async () => {
      const pageId = "pg-incomplete-obs-02";
      seedCanonicalTask({
        id: pageId,
        title: "Security Hardening",
        status: "IN_PROGRESS",
        priority: "HIGH",
        dueDate: "2026-12-25",
        primaryOwnerId: "usr-alice",
        description: "Critical security fix for gateway",
      });

      // Partial observation: only status is provided, other fields are undefined
      const partialObs: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        status: "Done",
        observedAt: "2026-11-27T10:00:00Z",
        lastEditedTime: "2026-11-27T10:00:00Z",
      };

      const res = await service.reconcileObservation(partialObs);
      expect(res.applied).toBe(true);
      expect(res.changesApplied).toHaveLength(1);
      expect(res.changesApplied[0].field).toBe("status");
      expect(res.changesApplied[0].newValue).toBe("COMPLETED");

      // Verify canonical task preserved all unobserved fields without destructive demotion
      const task = opMemory.getCanonicalTaskById(pageId)!;
      expect(task.status).toBe("COMPLETED");
      expect(task.priority).toBe("HIGH"); // NOT wiped to MEDIUM
      expect(task.dueDate).toBe("2026-12-25"); // NOT wiped to null
      expect(task.primaryOwnerId).toBe("usr-alice"); // NOT wiped to null
      expect(task.description).toBe("Critical security fix for gateway"); // NOT wiped to null
    });

    it("AUD-M4.2-003: Fail-closed audit integrity aborts transaction when audit ledger fails", async () => {
      const pageId = "pg-fail-closed-audit-03";
      seedCanonicalTask({ id: pageId, title: "Audit Integrity Test", status: "IN_PROGRESS" });

      actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_STATUS",
        targetProperty: "Status",
        beforeState: { pageId, status: "IN_PROGRESS" },
        proposedState: { status: "COMPLETED" },
        rationale: "Complete action",
        status: "PROPOSED",
      });

      // Mock audit ledger to throw an error
      const mockAuditLedger = new AuditLedger(storage);
      mockAuditLedger.appendTransitionEvent = () => {
        throw new Error("Disk full or audit database locked");
      };

      const failingService = new NotionTaskReconciliationService(
        storage,
        opMemory,
        snapshotRepo,
        actionRepo,
        mockAdapter,
        mockAuditLedger,
        sourceRepo,
        jobRepo,
        riskEngine,
        changeDetector
      );

      mockAdapter.setPage({ pageId, title: "Audit Integrity Test", status: "BLOCKED" });

      await expect(failingService.reconcilePage(pageId)).rejects.toThrow(
        "Audit ledger write failure during proposal invalidation"
      );

      // Verify proposal action was NOT permanently mutated because the transaction rolled back
      const actions = actionRepo.getActions({ canonicalTaskId: pageId });
      expect(actions[0].status).toBe("PROPOSED");
    });

    it("AUD-M4.2-004: State transitions A -> B -> A -> B emit unique operational events without deduplication suppression", async () => {
      const pageId = "pg-dedup-aba-04";
      seedCanonicalTask({ id: pageId, title: "Ping Pong Task", status: "IN_PROGRESS" });

      mockAdapter.setPage({ pageId, title: "Ping Pong Task", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      // Transition 1: A -> B (BLOCKED)
      mockAdapter.setPage({ pageId, title: "Ping Pong Task", status: "BLOCKED" });
      await service.reconcilePage(pageId);

      // Transition 2: B -> A (IN_PROGRESS)
      mockAdapter.setPage({ pageId, title: "Ping Pong Task", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      // Transition 3: A -> B (BLOCKED)
      mockAdapter.setPage({ pageId, title: "Ping Pong Task", status: "BLOCKED" });
      await service.reconcilePage(pageId);

      const events = storage.db
        .prepare("SELECT * FROM operational_events WHERE aggregate_id = ? ORDER BY id ASC")
        .all(pageId) as any[];

      // Verify all 3 transitions emitted separate operational events
      expect(events).toHaveLength(3);
      expect(events[0].dedup_key).not.toBe(events[1].dedup_key);
      expect(events[1].dedup_key).not.toBe(events[2].dedup_key);
    });

    it("AUD-M4.2-005: Initial baseline snapshot is created when initial observation matches canonical task", async () => {
      const pageId = "pg-baseline-init-05";
      seedCanonicalTask({
        id: pageId,
        title: "Existing Task",
        status: "IN_PROGRESS",
        priority: "HIGH",
        dueDate: "2026-12-10",
      });

      // Prior to reconciliation, no snapshot exists
      expect(snapshotRepo.getSnapshot(pageId)).toBeNull();

      // Notion page matches canonical task exactly (diff.hasChanges is false)
      mockAdapter.setPage({
        pageId,
        title: "Existing Task",
        status: "In Progress",
        priority: "High",
        dueDate: "2026-12-10",
      });

      const res = await service.reconcilePage(pageId);
      expect(res.applied).toBe(false); // No field changes applied to memory

      // Verify baseline snapshot was created
      const snapshot = snapshotRepo.getSnapshot(pageId);
      expect(snapshot).not.toBeNull();
      expect(snapshot?.canonicalTaskId).toBe(pageId);
      expect(snapshot?.title).toBe("Existing Task");
      expect(snapshot?.status).toBe("IN_PROGRESS");
    });

    it("AUD-M4.2-006: Action conflict invalidation occurs atomically and cannot be overwritten by delayed verification", async () => {
      const pageId = "pg-concurrency-06";
      seedCanonicalTask({ id: pageId, title: "Concurrent Race Task", status: "IN_PROGRESS" });

      const action = actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_STATUS",
        targetProperty: "Status",
        beforeState: { pageId, status: "IN_PROGRESS" },
        proposedState: { status: "COMPLETED" },
        rationale: "Complete action",
        status: "APPROVED",
      });

      // External state changes before action completes
      mockAdapter.setPage({ pageId, title: "Concurrent Race Task", status: "BLOCKED" });
      const res = await service.reconcilePage(pageId);
      expect(res.applied).toBe(true);

      const conflictAction = actionRepo.getAction(action.id)!;
      expect(conflictAction.status).toBe("RECONCILIATION_REQUIRED");

      // Delayed verification worker attempts to mark the action as VERIFIED
      actionRepo.markVerificationResult(action.id, {
        status: "VERIFIED",
        verificationStatus: "VERIFIED",
        evidence: { verified: true, property: "status", verifiedAt: new Date().toISOString() },
      });

      // The action status must NOT be overwritten to VERIFIED
      const guardedAction = actionRepo.getAction(action.id)!;
      expect(guardedAction.status).toBe("RECONCILIATION_REQUIRED");
    });

    it("AUD-M4.2-007: Production background composition fails fast without NOTION_API_KEY unless mockMode is specified", () => {
      const originalEnv = process.env.NODE_ENV;
      const originalKey = process.env.NOTION_API_KEY;

      try {
        process.env.NODE_ENV = "production";
        delete process.env.NOTION_API_KEY;

        expect(() => {
          composeProductionBackgroundServices({ storage });
        }).toThrow("Missing NOTION_API_KEY for production background engine composition");

        // Explicit mock mode succeeds
        const mockedServices = composeProductionBackgroundServices({ storage, mockMode: true });
        expect(mockedServices).toBeDefined();
        expect(mockedServices.actionAdapter).toBeInstanceOf(MockNotionActionAdapter);
      } finally {
        process.env.NODE_ENV = originalEnv;
        if (originalKey) process.env.NOTION_API_KEY = originalKey;
      }
    });

    it("AUD-M4.2-008: Audit provenance is recorded in task_change_history matching audit_events.event_id", async () => {
      const pageId = "pg-provenance-08";
      seedCanonicalTask({ id: pageId, title: "Audit Trail Task", status: "IN_PROGRESS" });

      mockAdapter.setPage({ pageId, title: "Audit Trail Task", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId);

      // Trigger change
      mockAdapter.setPage({ pageId, title: "Audit Trail Task", status: "COMPLETED" });
      const res = await service.reconcilePage(pageId);
      expect(res.applied).toBe(true);

      const history = opMemory.getTaskChangeHistory(pageId);
      expect(history.length).toBeGreaterThan(0);

      const lastChange = history[history.length - 1];
      expect(lastChange.auditEventId).toBeDefined();
      expect(lastChange.auditEventId).toMatch(/^audit-/);

      // Verify auditEventId exists in audit ledger
      const auditEvents = auditLedger.getEventsForEntity(pageId);
      expect(auditEvents.length).toBeGreaterThan(0);
      expect(auditEvents.some((e) => e.eventId === lastChange.auditEventId)).toBe(true);
    });

    it("AUD-M4.2-009: Stale observations with older or invalid timestamps are rejected", async () => {
      const pageId = "pg-stale-monotonic-09";
      seedCanonicalTask({ id: pageId, title: "Monotonic Task", status: "IN_PROGRESS" });

      mockAdapter.setPage({
        pageId,
        title: "Monotonic Task",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-27T12:00:00Z",
      });
      await service.reconcilePage(pageId);

      // Out of order observation with older lastEditedTime
      const staleObs: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        title: "Monotonic Task",
        status: "BLOCKED",
        lastEditedTime: "2026-11-27T11:00:00Z",
        observedAt: "2026-11-27T11:00:00Z",
      };

      const staleRes = await service.reconcileObservation(staleObs);
      expect(staleRes.applied).toBe(false);

      const task = opMemory.getCanonicalTaskById(pageId)!;
      expect(task.status).toBe("IN_PROGRESS");
    });

    it("AUD-M4.2-010: Snapshot identity integrity rejects mismatched page to canonical task mappings", async () => {
      const pageId1 = "pg-identity-10a";
      const pageId2 = "pg-identity-10b";
      const taskId = "task-canonical-10";

      seedCanonicalTask({ id: taskId, title: "Identity Integrity Task" });

      mockAdapter.setPage({ pageId: pageId1, title: "Identity Integrity Task", status: "IN_PROGRESS" });
      await service.reconcilePage(pageId1, { canonicalTaskId: taskId });

      // Attempt to map a different pageId2 to the same canonical taskId
      mockAdapter.setPage({ pageId: pageId2, title: "Conflicting Task", status: "IN_PROGRESS" });
      await expect(
        service.reconcilePage(pageId2, { canonicalTaskId: taskId })
      ).rejects.toThrow("Identity collision");
    });
  });

  describe("TASK-M4.2.5 Hardening & Remediation Verification", () => {
    it("AUD-M4.2-201: LiveNotionActionAdapter returns undefined for unmapped fields and does not corrupt baseline state", async () => {
      const mockClient = {
        getPage: async (_pageId: string) => ({
          id: "pg-live-unmapped-01",
          last_edited_time: "2026-11-27T14:00:00Z",
          properties: {
            "Task Name": {
              type: "title",
              title: [{ plain_text: "Preserved Canonical Task" }],
            },
            // Priority, Due Date, and Description properties are absent from this Notion DB schema!
          },
        }),
      } as any;

      const liveAdapter = new LiveNotionActionAdapter(mockClient);
      const snapshot = await liveAdapter.readExternalState("pg-live-unmapped-01");

      // Verify that unmapped properties are strictly undefined, NOT null
      expect(snapshot.priority).toBeUndefined();
      expect(snapshot.dueDate).toBeUndefined();
      expect(snapshot.description).toBeUndefined();
      expect(snapshot.ownerId).toBeUndefined();

      // Diffing this observation against an existing canonical task must NOT generate changes or demote priority
      const existingTask = opMemory.upsertCanonicalTask({
        id: "task-live-preserve",
        title: "Preserved Canonical Task",
        status: "IN_PROGRESS",
        priority: "HIGH", // Non-default priority
        dueDate: "2026-12-25", // Existing deadline
        description: "Important architecture notes",
        firstObservedAt: "2026-11-27T10:00:00Z",
        lastObservedAt: "2026-11-27T10:00:00Z",
        firstObservedMeetingId: "init",
        lastObservedMeetingId: "init",
      });

      const obs: ExternalTaskObservation = {
        pageId: "pg-live-unmapped-01",
        canonicalTaskId: "task-live-preserve",
        title: snapshot.title,
        status: snapshot.status,
        ownerId: snapshot.ownerId,
        ownerName: snapshot.ownerName,
        dueDate: snapshot.dueDate,
        priority: snapshot.priority,
        description: snapshot.description,
        lastEditedTime: snapshot.lastEditedTime,
        observedAt: "2026-11-27T14:00:00Z",
      };

      const diff = changeDetector.diffObservation(obs, null, "task-live-preserve", existingTask);
      expect(diff.hasChanges).toBe(false);
      expect(diff.changes).toHaveLength(0);

      // Verify explicitly empty fields DO resolve to null and generate diffs
      const mockClientCleared = {
        getPage: async (_pageId: string) => ({
          id: "pg-live-cleared-01",
          last_edited_time: "2026-11-27T15:00:00Z",
          properties: {
            "Task Name": {
              type: "title",
              title: [{ plain_text: "Preserved Canonical Task" }],
            },
            "Due Date": {
              type: "date",
              date: null, // Explicitly cleared by user
            },
            "Assignee": {
              type: "people",
              people: [], // Explicitly cleared by user
            },
          },
        }),
      } as any;

      const liveAdapterCleared = new LiveNotionActionAdapter(mockClientCleared);
      const clearedSnapshot = await liveAdapterCleared.readExternalState("pg-live-cleared-01");
      expect(clearedSnapshot.dueDate).toBeNull();
      expect(clearedSnapshot.ownerId).toBeNull();

      const clearedObs: ExternalTaskObservation = {
        pageId: "pg-live-cleared-01",
        canonicalTaskId: "task-live-preserve",
        title: clearedSnapshot.title,
        status: clearedSnapshot.status,
        ownerId: clearedSnapshot.ownerId,
        ownerName: clearedSnapshot.ownerName,
        dueDate: clearedSnapshot.dueDate,
        priority: clearedSnapshot.priority,
        description: clearedSnapshot.description,
        lastEditedTime: clearedSnapshot.lastEditedTime,
        observedAt: "2026-11-27T15:00:00Z",
      };

      const clearedDiff = changeDetector.diffObservation(clearedObs, null, "task-live-preserve", existingTask);
      expect(clearedDiff.hasChanges).toBe(true);
      expect(clearedDiff.changes.some((c) => c.field === "dueDate" && c.newValue === null)).toBe(true);
    });

    it("AUD-M4.2-202: Action state machine enforces allowlist and completeSuccessfulVerification aborts downstream feedback on concurrent conflict", async () => {
      // 1. Verify markExecutionResult and markVerificationResult reject updates to RECONCILIATION_REQUIRED
      const prop = actionRepo.createAction({
        actionType: "CHANGE_DEADLINE",
        targetProperty: "dueDate",
        externalPageId: "pg-concurrent-02",
        canonicalTaskId: "task-concurrent-02",
        beforeState: { pageId: "pg-concurrent-02", dueDate: "2026-12-01" },
        proposedState: { dueDate: "2026-12-15" },
        rationale: "Extend deadline",
      });

      actionRepo.approveAction(prop.id, "approver-01");
      actionRepo.claimActionForExecution(prop.id, "claim-01");

      // Concurrently flag as RECONCILIATION_REQUIRED
      actionRepo.markReconciliationRequired(prop.id, "External drift detected concurrently");

      // markExecutionResult with EXECUTED must fail to update (0 rows changed)
      const execRes = actionRepo.markExecutionResult(prop.id, {
        status: "EXECUTED",
        executionStatus: "EXECUTED",
      });
      expect(execRes.success).toBe(false);
      expect(execRes.changes).toBe(0);

      // markVerificationResult with VERIFIED must fail to update (0 rows changed)
      const verifRes = actionRepo.markVerificationResult(prop.id, {
        status: "VERIFIED",
        verificationStatus: "VERIFIED",
        evidence: {
          verified: true,
          property: "dueDate",
          expectedValue: { dueDate: "2026-12-15" },
          observedValue: "2026-12-15",
          verifiedAt: new Date().toISOString(),
          externalObjectId: "pg-concurrent-02",
        },
      });
      expect(verifRes.success).toBe(false);
      expect(verifRes.changes).toBe(0);

      // Action remains RECONCILIATION_REQUIRED
      expect(actionRepo.getAction(prop.id)!.status).toBe("RECONCILIATION_REQUIRED");

      // 2. Verify completeSuccessfulVerification aborts downstream feedback
      const execService = new ActionExecutionService(
        actionRepo,
        opMemory,
        riskRepo,
        mockAdapter,
        auditLedger
      );

      const action = actionRepo.getAction(prop.id)!;
      const verifyEvidence = {
        verified: true,
        property: "dueDate",
        expectedValue: { dueDate: "2026-12-15" },
        observedValue: "2026-12-15",
        verifiedAt: new Date().toISOString(),
        externalObjectId: "pg-concurrent-02",
      };

      // Call completeSuccessfulVerification on action that is RECONCILIATION_REQUIRED
      const outcome = (execService as any).completeSuccessfulVerification(action, verifyEvidence, {});
      expect(outcome.success).toBe(false);
      expect(outcome.error).toContain("CONCURRENT_CONFLICT");

      // Ensure no ACTION_VERIFIED audit event was logged
      const events = auditLedger.getEventsForEntity(prop.id);
      expect(events.some((e) => e.eventType === "ACTION_VERIFIED")).toBe(false);
    });

    it("AUD-M4.2-203: Monotonic timestamp validation rejects observations lacking lastEditedTime when baseline exists", async () => {
      const pageId = "pg-monotonic-strict-03";
      seedCanonicalTask({ id: pageId, title: "Monotonic Baseline Task", status: "IN_PROGRESS" });

      mockAdapter.setPage({
        pageId,
        title: "Monotonic Baseline Task",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-27T12:00:00Z",
      });
      await service.reconcilePage(pageId);

      // Observation without lastEditedTime MUST be rejected even if observedAt is newer
      const missingTimeObs: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        title: "Monotonic Baseline Task",
        status: "COMPLETED",
        lastEditedTime: undefined, // Missing source timestamp!
        observedAt: "2026-11-27T16:00:00Z", // Fresh arrival time
      };

      const resMissing = await service.reconcileObservation(missingTimeObs);
      expect(resMissing.applied).toBe(false);

      // Observation with invalid/unparseable lastEditedTime MUST be rejected
      const invalidTimeObs: ExternalTaskObservation = {
        pageId,
        canonicalTaskId: pageId,
        title: "Monotonic Baseline Task",
        status: "COMPLETED",
        lastEditedTime: "NOT_A_VALID_DATE",
        observedAt: "2026-11-27T16:00:00Z",
      };

      const resInvalid = await service.reconcileObservation(invalidTimeObs);
      expect(resInvalid.applied).toBe(false);

      // Canonical task remains IN_PROGRESS
      expect(opMemory.getCanonicalTaskById(pageId)!.status).toBe("IN_PROGRESS");
    });

    it("AUD-M4.2-204: Operational event immutability guarantees existing payloads are never overwritten on duplicate dedup_key", () => {
      const dedupKey = "evt-dedup:immutable-test-04";

      const original = sourceRepo.appendOperationalEvent({
        eventType: "SOURCE_RECORD_DISCOVERED",
        aggregateId: "page-immutable-04",
        payload: { title: "Original Title", value: 42 },
        dedupKey,
      });

      expect(original.payload.title).toBe("Original Title");

      // Attempt duplicate append with different payload on identical dedupKey
      const duplicate = sourceRepo.appendOperationalEvent({
        eventType: "SOURCE_RECORD_DISCOVERED",
        aggregateId: "page-immutable-04",
        payload: { title: "Overwritten Title", value: 999 },
        dedupKey,
      });

      // Must return existing record with original payload intact (DO NOTHING)
      expect(duplicate.id).toBe(original.id);
      expect(duplicate.payload.title).toBe("Original Title");
    });

    it("AUD-M4.2-205: Archived task in poller enqueues NOTION_TASK_SYNC with isArchived: true and reconciles to CANCELLED", async () => {
      const source = sourceRepo.registerSource({
        id: "src-task-archived-05",
        sourceType: "NOTION_TASK_DATABASE",
        sourceName: "Team Tasks DB",
        sourceConfig: { databaseId: "notion-db-archived", target: "TASKS" },
        pollingIntervalSeconds: 60,
      });

      const pageId = "pg-archived-05";
      seedCanonicalTask({ id: pageId, title: "Task to be Archived", status: "IN_PROGRESS" });

      // Mock source adapter discovering an archived page
      const mockSrcAdapter = new MockSourceAdapter();
      mockSrcAdapter.setSourceRecords(source.id, [
        {
          pageId,
          title: "Task to be Archived",
          lastEditedTime: "2026-11-27T16:30:00Z",
          archived: true,
        },
      ]);

      const poller = new SourcePollerService(sourceRepo, jobRepo, mockSrcAdapter);
      const pollRes = await poller.pollSource(source.id, { force: true });

      expect(pollRes.polled).toBe(true);
      expect(pollRes.enqueuedCount).toBe(1);

      // Verify durable NOTION_TASK_SYNC job payload has isArchived: true
      const jobs = jobRepo.getJobs({ limit: 10 });
      const syncJob = jobs.find((j) => j.jobType === "NOTION_TASK_SYNC" && j.payload.pageId === pageId);
      expect(syncJob).toBeDefined();
      expect(syncJob!.payload.isArchived).toBe(true);

      // Execute background engine processing the job
      mockAdapter.setPage({
        pageId,
        title: "Task to be Archived",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-27T16:30:00Z",
        isArchived: true,
      });

      const backgroundEngine = new BackgroundEngine(
        jobRepo,
        sourceRepo,
        poller,
        null,
        null,
        riskEngine,
        null,
        auditLedger,
        {
          taskReconciliationService: service,
        }
      );

      await backgroundEngine.step();

      // Canonical task must now be CANCELLED
      const task = opMemory.getCanonicalTaskById(pageId)!;
      expect(task.status).toBe("CANCELLED");
    });

    it("AUD-M4.2-206: Background engine fails closed when NOTION_API_KEY is missing unless mockMode is specified", () => {
      const originalEnv = process.env.NODE_ENV;
      const originalKey = process.env.NOTION_API_KEY;
      try {
        process.env.NODE_ENV = "production";
        delete process.env.NOTION_API_KEY;

        expect(() => {
          composeProductionBackgroundServices({ storage });
        }).toThrow("Missing NOTION_API_KEY for production background engine composition");

        // Explicit mockMode allows safe offline execution
        const services = composeProductionBackgroundServices({ storage, mockMode: true });
        expect(services).toBeDefined();
        expect(services.actionAdapter).toBeInstanceOf(MockNotionActionAdapter);
      } finally {
        process.env.NODE_ENV = originalEnv;
        if (originalKey) process.env.NOTION_API_KEY = originalKey;
      }
    });

    it("Pagination: NotionDatabaseSourceAdapter consumes multiple pages without cursor drift", async () => {
      let queryCallCount = 0;
      const mockClient = {
        queryDatabase: async (_dbId: string, params: any) => {
          queryCallCount++;
          if (queryCallCount === 1) {
            return {
              results: [
                {
                  id: "pg-page1-01",
                  last_edited_time: "2026-11-27T10:00:00Z",
                  properties: { Name: { type: "title", title: [{ plain_text: "Item 1" }] } },
                },
              ],
              has_more: true,
              next_cursor: "cursor-page-2",
            };
          } else {
            // Page 2: start_cursor passed
            expect(params.start_cursor).toBe("cursor-page-2");
            return {
              results: [
                {
                  id: "pg-page2-01",
                  last_edited_time: "2026-11-27T11:00:00Z",
                  properties: { Name: { type: "title", title: [{ plain_text: "Item 2" }] } },
                },
              ],
              has_more: false,
              next_cursor: null,
            };
          }
        },
      } as any;

      const adapter = new NotionDatabaseSourceAdapter(mockClient);
      const source = {
        id: "src-multi-page",
        sourceType: "NOTION_TASK_DATABASE" as any,
        sourceName: "Multi Page DB",
        sourceConfig: { databaseId: "db-123" },
        pollingIntervalSeconds: 60,
        jitterSeconds: 0,
        isEnabled: true,
        healthStatus: "HEALTHY" as any,
        consecutiveFailureCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const result = await adapter.pollSource(source as any, null);
      expect(result.records).toHaveLength(2);
      expect(result.hasMore).toBe(false);
      expect(result.nextCursor.lastEditedTime).toBe("2026-11-27T11:00:00Z");
      expect(result.nextCursor.nextPaginationToken).toBeNull();
    });
  });
});

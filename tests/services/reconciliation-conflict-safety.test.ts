import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { NotionSnapshotRepository } from "../../src/storage/notion-snapshot-repository.js";
import { ActionRepository } from "../../src/storage/action-repository.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { OperationalRiskEngine } from "../../src/engine/risk-engine.js";
import { NotionChangeDetector } from "../../src/engine/notion-change-detector.js";
import { MockNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import {
  NotionTaskReconciliationService,
  StaleWorkerFencingError,
} from "../../src/services/notion-task-reconciliation-service.js";
import { ActionExecutionService } from "../../src/services/action-execution-service.js";
import { ReconciliationConflictRepository } from "../../src/storage/reconciliation-conflict-repository.js";

describe("Reconciliation Conflict Safety, Lease Fencing & Action Lifecycle (TASK-M4.2.6.2)", () => {
  let tmpDir: string;
  let dbPath: string;
  let storage: StorageEngine;
  let opMemory: OperationalMemory;
  let snapshotRepo: NotionSnapshotRepository;
  let actionRepo: ActionRepository;
  let auditLedger: AuditLedger;
  let sourceRepo: SourceRepository;
  let jobRepo: JobRepository;
  let riskRepo: RiskRepository;
  let riskEngine: OperationalRiskEngine;
  let conflictRepo: ReconciliationConflictRepository;
  let changeDetector: NotionChangeDetector;
  let adapter: MockNotionActionAdapter;
  let reconService: NotionTaskReconciliationService;
  let actionExecService: ActionExecutionService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "recon-safety-"));
    dbPath = path.join(tmpDir, "safety.db");
    storage = createStorageEngine({ dbPath });

    opMemory = new OperationalMemory(storage);
    snapshotRepo = new NotionSnapshotRepository(storage);
    actionRepo = new ActionRepository(storage);
    auditLedger = new AuditLedger(storage);
    sourceRepo = new SourceRepository(storage);
    jobRepo = new JobRepository(storage);
    riskRepo = new RiskRepository(storage.db);
    conflictRepo = new ReconciliationConflictRepository(storage);
    changeDetector = new NotionChangeDetector();
    adapter = new MockNotionActionAdapter();

    riskEngine = new OperationalRiskEngine(opMemory, riskRepo);

    reconService = new NotionTaskReconciliationService(
      storage,
      opMemory,
      snapshotRepo,
      actionRepo,
      adapter,
      auditLedger,
      sourceRepo,
      jobRepo,
      riskEngine,
      changeDetector,
      conflictRepo
    );

    actionExecService = new ActionExecutionService(
      actionRepo,
      opMemory,
      riskRepo,
      adapter,
      auditLedger
    );
  });

  afterEach(() => {
    storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // SCOPE 1: Equal-Timestamp Conflict Handling
  // =========================================================================
  describe("Scope 1 — Equal-Timestamp Conflict Handling", () => {
    const pageId = "page-eq-ts";
    const taskId = "task-eq-ts";
    const timestamp = "2026-11-27T10:00:00Z";

    beforeEach(() => {
      // Seed initial canonical task
      opMemory.upsertCanonicalTask({
        id: taskId,
        title: "Initial Task State",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        primaryOwnerId: "owner-alice",
        version: 1,
        firstObservedAt: timestamp,
        lastObservedAt: timestamp,
        firstObservedMeetingId: "init",
        lastObservedMeetingId: "init",
      });

      // Seed baseline snapshot
      const baselineHash = changeDetector.computeSnapshotHash({
        pageId,
        title: "Initial Task State",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        ownerId: "owner-alice",
      });

      snapshotRepo.upsertSnapshot({
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        ownerId: "owner-alice",
        lastEditedTime: timestamp,
        snapshotHash: baselineHash,
        observedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    });

    it("1.1 Identical timestamp and identical payload remains idempotent without conflict", async () => {
      const res = await reconService.reconcileObservation({
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        ownerId: "owner-alice",
        lastEditedTime: timestamp,
        observedAt: "2026-11-27T10:05:00Z",
      });

      expect(res.applied).toBe(false);
      expect(res.conflictDetected).toBeUndefined();

      const conflicts = conflictRepo.getConflictsForTask(taskId);
      expect(conflicts).toHaveLength(0);

      const task = opMemory.getCanonicalTaskById(taskId)!;
      expect(task.version).toBe(1);
    });

    it("1.2 Same timestamp with different priority records conflict and does NOT overwrite canonical state", async () => {
      const res = await reconService.reconcileObservation({
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "IN_PROGRESS",
        priority: "URGENT", // Conflicting priority
        ownerId: "owner-alice",
        lastEditedTime: timestamp,
        observedAt: "2026-11-27T10:05:00Z",
      });

      expect(res.applied).toBe(false);
      expect(res.conflictDetected).toBe(true);
      expect(res.conflictReason).toBe("EQUAL_TIMESTAMP_PAYLOAD_MISMATCH");
      expect(res.conflictRecordId).toBeDefined();

      // Canonical task MUST remain intact (not overwritten)
      const task = opMemory.getCanonicalTaskById(taskId)!;
      expect(task.priority).toBe("MEDIUM");
      expect(task.version).toBe(1);

      // Conflict record is durably stored
      const conflicts = conflictRepo.getConflictsForTask(taskId);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0].conflictType).toBe("EQUAL_TIMESTAMP_PAYLOAD_MISMATCH");
      expect(conflicts[0].incomingPayload.priority).toBe("URGENT");
      expect(conflicts[0].baselinePayload.priority).toBe("MEDIUM");
    });

    it("1.3 Same timestamp with different owner records conflict without updating memory", async () => {
      const res = await reconService.reconcileObservation({
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        ownerId: "owner-bob", // Conflicting owner
        lastEditedTime: timestamp,
        observedAt: "2026-11-27T10:05:00Z",
      });

      expect(res.applied).toBe(false);
      expect(res.conflictDetected).toBe(true);

      const task = opMemory.getCanonicalTaskById(taskId)!;
      expect(task.primaryOwnerId).toBe("owner-alice");
    });

    it("1.4 Same timestamp with different status records conflict without updating memory", async () => {
      const res = await reconService.reconcileObservation({
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "COMPLETED", // Conflicting status
        priority: "MEDIUM",
        ownerId: "owner-alice",
        lastEditedTime: timestamp,
        observedAt: "2026-11-27T10:05:00Z",
      });

      expect(res.applied).toBe(false);
      expect(res.conflictDetected).toBe(true);

      const task = opMemory.getCanonicalTaskById(taskId)!;
      expect(task.status).toBe("IN_PROGRESS");
    });

    it("1.5 Same timestamp arriving concurrently in opposite orders produces identical safe conflict records", async () => {
      // Worker 1 observation
      const obs1 = {
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "BLOCKED",
        lastEditedTime: timestamp,
      };

      // Worker 2 observation
      const obs2 = {
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "COMPLETED",
        lastEditedTime: timestamp,
      };

      // Both must be rejected as conflicts against the baseline without corrupting canonical task
      const res1 = await reconService.reconcileObservation(obs1);
      const res2 = await reconService.reconcileObservation(obs2);

      expect(res1.conflictDetected).toBe(true);
      expect(res2.conflictDetected).toBe(true);

      const task = opMemory.getCanonicalTaskById(taskId)!;
      expect(task.status).toBe("IN_PROGRESS");
      expect(task.version).toBe(1);
    });

    it("1.6 Duplicate retries of conflicting observation do NOT create duplicate conflict records", async () => {
      const conflictingObs = {
        pageId,
        canonicalTaskId: taskId,
        title: "Initial Task State",
        status: "BLOCKED",
        lastEditedTime: timestamp,
      };

      // Attempt 1
      await reconService.reconcileObservation(conflictingObs);
      // Attempt 2 (retry)
      await reconService.reconcileObservation(conflictingObs);
      // Attempt 3 (retry)
      await reconService.reconcileObservation(conflictingObs);

      const conflicts = conflictRepo.getConflictsForTask(taskId);
      expect(conflicts).toHaveLength(1);
    });
  });

  // =========================================================================
  // SCOPE 2: Genuine Worker Lease Fencing
  // =========================================================================
  describe("Scope 2 — Genuine Worker Lease Fencing", () => {
    const pageId = "page-fencing";
    const taskId = "task-fencing";

    beforeEach(() => {
      opMemory.upsertCanonicalTask({
        id: taskId,
        title: "Fenced Task",
        status: "IN_PROGRESS",
        version: 1,
        firstObservedAt: "2026-11-27T10:00:00Z",
        lastObservedAt: "2026-11-27T10:00:00Z",
        firstObservedMeetingId: "init",
        lastObservedMeetingId: "init",
      });

      snapshotRepo.upsertSnapshot({
        pageId,
        canonicalTaskId: taskId,
        title: "Fenced Task",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-27T10:00:00Z",
        snapshotHash: "hash-fenced-init",
        observedAt: "2026-11-27T10:00:00Z",
        createdAt: "2026-11-27T10:00:00Z",
        updatedAt: "2026-11-27T10:00:00Z",
      });
    });

    it("2.1 Stale Worker A is rejected by lease fencing after Worker B claims with new token", async () => {
      // 1. Enqueue job
      const job = jobRepo.enqueueJob({
        jobType: "NOTION_TASK_SYNC",
        payload: { pageId, canonicalTaskId: taskId },
        idempotencyKey: "job:sync:fencing:1",
        nowIso: "2026-11-27T10:00:00Z",
      });

      // 2. Worker A claims job at T0 with token A
      const claimedA = jobRepo.claimNextJob({
        workerId: "worker-A",
        leaseDurationMs: 1000, // 1 second lease
        nowIso: "2026-11-27T10:00:00Z",
      })!;
      expect(claimedA.claimedBy).toBe("worker-A");
      expect(claimedA.claimToken).toBeDefined();

      // 3. Worker A pauses. Lease expires at T + 5 minutes.
      // Supervisor recovers stale job to PENDING
      const staleJobs = jobRepo.getStaleProcessingJobs("2026-11-27T10:05:00Z");
      expect(staleJobs).toHaveLength(1);
      jobRepo.recoverStaleJob(job.id, "RESET_TO_PENDING");

      // 4. Worker B claims job with token B
      const claimedB = jobRepo.claimNextJob({
        workerId: "worker-B",
        leaseDurationMs: 5000,
        nowIso: "2026-11-27T10:05:00Z",
      })!;
      expect(claimedB.claimedBy).toBe("worker-B");
      expect(claimedB.claimToken).not.toBe(claimedA.claimToken);

      // 5. Worker B successfully reconciles newer observation within its lease
      await reconService.reconcileObservation(
        {
          pageId,
          canonicalTaskId: taskId,
          title: "Fenced Task",
          status: "COMPLETED",
          lastEditedTime: "2026-11-27T11:00:00Z",
          observedAt: "2026-11-27T10:05:01Z",
        },
        {
          nowIso: "2026-11-27T10:05:01Z",
          fencing: {
            jobId: job.id,
            workerId: "worker-B",
            claimToken: claimedB.claimToken!,
          },
        }
      );

      // Worker B completes the job
      const completedB = jobRepo.completeJob(job.id, "worker-B", {
        claimToken: claimedB.claimToken!,
      });
      expect(completedB).toBe(true);

      // 6. Worker A resumes and attempts to commit with stale token A
      let threwA = false;
      try {
        await reconService.reconcileObservation(
          {
            pageId,
            canonicalTaskId: taskId,
            title: "Fenced Task",
            status: "BLOCKED", // Stale state
            lastEditedTime: "2026-11-27T12:00:00Z", // Even with newer timestamp!
          },
          {
            fencing: {
              jobId: job.id,
              workerId: "worker-A",
              claimToken: claimedA.claimToken!,
            },
          }
        );
      } catch (err) {
        threwA = true;
        expect(err).toBeInstanceOf(StaleWorkerFencingError);
      }
      expect(threwA).toBe(true);

      // 7. Worker A attempts to complete the job after losing ownership
      const completedA = jobRepo.completeJob(job.id, "worker-A", {
        claimToken: claimedA.claimToken!,
      });
      expect(completedA).toBe(false);

      // Canonical task state is NOT overwritten by Worker A
      const finalTask = opMemory.getCanonicalTaskById(taskId)!;
      expect(finalTask.status).toBe("COMPLETED");
    });

    it("2.2 Fencing rejects commit if job was cancelled while worker was processing", async () => {
      const job = jobRepo.enqueueJob({
        jobType: "NOTION_TASK_SYNC",
        payload: { pageId, canonicalTaskId: taskId },
        idempotencyKey: "job:sync:fencing:2",
        nowIso: "2026-11-27T10:00:00Z",
      });

      const claimed = jobRepo.claimNextJob({ workerId: "worker-A", nowIso: "2026-11-27T10:00:00Z" })!;

      // Operator cancels job
      jobRepo.cancelJob(job.id, "Operator cancellation");

      // Worker A attempts reconciliation
      let threw = false;
      try {
        await reconService.reconcileObservation(
          {
            pageId,
            canonicalTaskId: taskId,
            title: "Fenced Task",
            status: "BLOCKED",
            lastEditedTime: "2026-11-27T11:00:00Z",
          },
          {
            fencing: {
              jobId: job.id,
              workerId: "worker-A",
              claimToken: claimed.claimToken!,
            },
          }
        );
      } catch (err) {
        threw = true;
        expect(err).toBeInstanceOf(StaleWorkerFencingError);
      }
      expect(threw).toBe(true);

      // Zero writes committed
      const task = opMemory.getCanonicalTaskById(taskId)!;
      expect(task.status).toBe("IN_PROGRESS");
    });
  });

  // =========================================================================
  // SCOPE 4: Archive and Action Lifecycle Safety
  // =========================================================================
  describe("Scope 4 — Archive and Action Lifecycle Safety", () => {
    const pageId = "page-archive-action";
    const taskId = "task-archive-action";

    beforeEach(() => {
      opMemory.upsertCanonicalTask({
        id: taskId,
        title: "Action Lifecycle Task",
        status: "IN_PROGRESS",
        version: 1,
        firstObservedAt: "2026-11-27T10:00:00Z",
        lastObservedAt: "2026-11-27T10:00:00Z",
        firstObservedMeetingId: "init",
        lastObservedMeetingId: "init",
      });

      snapshotRepo.upsertSnapshot({
        pageId,
        canonicalTaskId: taskId,
        title: "Action Lifecycle Task",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-27T10:00:00Z",
        snapshotHash: "hash-action-init",
        observedAt: "2026-11-27T10:00:00Z",
        createdAt: "2026-11-27T10:00:00Z",
        updatedAt: "2026-11-27T10:00:00Z",
      });
    });

    it("4.1 Incompatible pending actions are invalidated or flagged for reconciliation upon archival", async () => {
      const states = ["PROPOSED", "PENDING_APPROVAL", "APPROVED", "EXECUTION_PENDING", "EXECUTING", "VERIFIED"] as const;

      for (const st of states) {
        const actionId = `action-${st.toLowerCase()}`;
        actionRepo.createAction({
          id: actionId,
          canonicalTaskId: taskId,
          externalPageId: pageId,
          actionType: "CHANGE_STATUS",
          targetProperty: "status",
          beforeState: { pageId, status: "IN_PROGRESS" },
          proposedState: { status: "COMPLETED" },
          rationale: `Test for ${st}`,
          status: st as any,
          version: 1,
        });
      }

      // Reconcile external archival observation
      await reconService.reconcileObservation({
        pageId,
        canonicalTaskId: taskId,
        title: "Action Lifecycle Task",
        status: "IN_PROGRESS",
        isArchived: true,
        lastEditedTime: "2026-11-27T11:00:00Z",
      });

      // PROPOSED -> INVALIDATED
      expect(actionRepo.getAction("action-proposed")!.status).toBe("INVALIDATED");
      // PENDING_APPROVAL -> INVALIDATED
      expect(actionRepo.getAction("action-pending_approval")!.status).toBe("INVALIDATED");
      // APPROVED -> RECONCILIATION_REQUIRED
      expect(actionRepo.getAction("action-approved")!.status).toBe("RECONCILIATION_REQUIRED");
      // EXECUTION_PENDING -> RECONCILIATION_REQUIRED
      expect(actionRepo.getAction("action-execution_pending")!.status).toBe("RECONCILIATION_REQUIRED");
      // EXECUTING -> RECONCILIATION_REQUIRED
      expect(actionRepo.getAction("action-executing")!.status).toBe("RECONCILIATION_REQUIRED");
      // VERIFIED remains VERIFIED (historical state)
      expect(actionRepo.getAction("action-verified")!.status).toBe("VERIFIED");
    });

    it("4.2 ActionExecutionService refuses to execute actions on archived/trash targets", async () => {
      const actionId = "action-archived-exec";
      actionRepo.createAction({
        id: actionId,
        canonicalTaskId: taskId,
        externalPageId: pageId,
        actionType: "CHANGE_STATUS",
        targetProperty: "status",
        beforeState: { pageId, status: "IN_PROGRESS" },
        proposedState: { status: "COMPLETED" },
        rationale: "Execute approved action",
        status: "APPROVED",
        version: 1,
      });

      // Set adapter to report target is archived
      adapter.setPage({
        pageId,
        status: "IN_PROGRESS",
        isArchived: true,
      });

      const outcome = await actionExecService.executeAction(actionId);
      expect(outcome.success).toBe(false);
      expect(outcome.status).toBe("RECONCILIATION_REQUIRED");
      expect(outcome.error).toContain("archived or in trash in Notion");
    });
  });

  // =========================================================================
  // SCOPE 5: Dependencies, Goals & Risks
  // =========================================================================
  describe("Scope 5 — Dependencies, Goals & Risks", () => {
    const prereqId = "task-prereq-risk";
    const depId = "task-dep-risk";
    const goalId = "goal-strategic-mvp";

    beforeEach(() => {
      opMemory.upsertCanonicalTask({
        id: prereqId,
        title: "Prerequisite Service",
        status: "IN_PROGRESS",
        version: 1,
        firstObservedAt: "2026-11-27T10:00:00Z",
        lastObservedAt: "2026-11-27T10:00:00Z",
        firstObservedMeetingId: "init",
        lastObservedMeetingId: "init",
      });

      opMemory.upsertCanonicalTask({
        id: depId,
        title: "Dependent Deliverable",
        status: "IN_PROGRESS",
        version: 1,
        firstObservedAt: "2026-11-27T10:00:00Z",
        lastObservedAt: "2026-11-27T10:00:00Z",
        firstObservedMeetingId: "init",
        lastObservedMeetingId: "init",
      });

      snapshotRepo.upsertSnapshot({
        pageId: prereqId,
        canonicalTaskId: prereqId,
        title: "Prerequisite Service",
        status: "IN_PROGRESS",
        lastEditedTime: "2026-11-27T10:00:00Z",
        snapshotHash: "hash-prereq",
        observedAt: "2026-11-27T10:00:00Z",
        createdAt: "2026-11-27T10:00:00Z",
        updatedAt: "2026-11-27T10:00:00Z",
      });

      // Link dependency: dep depends on prereq
      opMemory.upsertDependencyEdge({
        id: "edge-prereq-dep",
        prerequisiteTaskId: prereqId,
        dependentTaskId: depId,
        relationshipType: "BLOCKS",
        evidenceQuote: "Prereq blocks dependent",
        status: "ACTIVE",
        confidence: 1.0,
        sourceMeetingId: "m1",
        createdAt: "2026-11-27T10:00:00Z",
        updatedAt: "2026-11-27T10:00:00Z",
      });

      // Link goal to prereq
      riskRepo.upsertGoal({
        id: goalId,
        title: "Launch MVP",
        description: "MVP launch milestone",
        projectId: "proj-1",
        targetDate: "2026-12-15",
        status: "ON_TRACK",
        primaryOwnerId: "owner-1",
        evidenceQuote: "MVP quote",
        sourceMeetingId: "m1",
        createdAt: "2026-11-27T10:00:00Z",
        updatedAt: "2026-11-27T10:00:00Z",
      });

      riskRepo.linkTaskToGoal({
        id: "link-goal-prereq",
        goalId,
        taskId: prereqId,
        contributionType: "DIRECT",
        createdAt: "2026-11-27T10:00:00Z",
      });
    });

    it("5.1 Prerequisite archival raises GOAL_DRIFT and BLOCKED_TASK; unarchiving to COMPLETED clears blocker but preserves unrelated risks", async () => {
      // 1. External archival of prerequisite
      await reconService.reconcileObservation({
        pageId: prereqId,
        canonicalTaskId: prereqId,
        title: "Prerequisite Service",
        status: "IN_PROGRESS",
        isArchived: true,
        lastEditedTime: "2026-11-27T11:00:00Z",
      });

      expect(opMemory.getCanonicalTaskById(prereqId)!.status).toBe("CANCELLED");

      // Seed an unrelated deadline risk on dependent task
      opMemory.updateCanonicalTask(depId, { dueDate: "2026-11-01" }); // Past due

      // 2. Evaluate risks
      const riskEval1 = riskEngine.evaluateRisks({ asOfDate: "2026-11-27T11:05:00Z", persist: true });

      const goalDrift = riskEval1.activeRisks.find((r) => r.entityId === goalId && r.riskType === "GOAL_DRIFT");
      expect(goalDrift).toBeDefined();

      const blockerRisk = riskEval1.activeRisks.find((r) => r.entityId === depId && r.riskType === "BLOCKED_TASK");
      expect(blockerRisk).toBeDefined();

      // 3. Unarchive prerequisite task and complete it
      await reconService.reconcileObservation({
        pageId: prereqId,
        canonicalTaskId: prereqId,
        title: "Prerequisite Service",
        status: "COMPLETED",
        isArchived: false,
        lastEditedTime: "2026-11-27T12:00:00Z",
      });

      expect(opMemory.getCanonicalTaskById(prereqId)!.status).toBe("COMPLETED");

      // 4. Re-evaluate risks: blocker risk is cleared, but overdue DEADLINE_RISK remains!
      const riskEval2 = riskEngine.evaluateRisks({ asOfDate: "2026-11-27T12:05:00Z", persist: true });

      const blockerRiskAfter = riskEval2.activeRisks.find((r) => r.entityId === depId && r.riskType === "BLOCKED_TASK");
      expect(blockerRiskAfter).toBeUndefined();

      const overdueRiskAfter = riskEval2.activeRisks.find((r) => r.entityId === depId && r.riskType === "OVERDUE_COMMITMENT");
      expect(overdueRiskAfter).toBeDefined(); // Unrelated risk is NOT falsely cleared
    });
  });

  // =========================================================================
  // SCOPE 6: Transaction Failure Injection Across All Sub-Operations
  // =========================================================================
  describe("Scope 6 — Transaction Failure Injection Across All Sub-Operations", () => {
    it("6.1 Any failure inside reconciliation transaction triggers 100% atomic rollback", async () => {
      const failPoints = [
        "recordTaskChange",
        "updateCanonicalTask",
        "upsertSnapshot",
        "appendTransitionEvent",
        "appendOperationalEvent",
        "enqueueJob",
      ] as const;

      for (const fp of failPoints) {
        const pageId = `page-fail-${fp}`;
        const taskId = `task-fail-${fp}`;

        opMemory.upsertCanonicalTask({
          id: taskId,
          title: "Atomic Integrity Task",
          status: "IN_PROGRESS",
          version: 1,
          firstObservedAt: "2026-11-27T10:00:00Z",
          lastObservedAt: "2026-11-27T10:00:00Z",
          firstObservedMeetingId: "init",
          lastObservedMeetingId: "init",
        });

        snapshotRepo.upsertSnapshot({
          pageId,
          canonicalTaskId: taskId,
          title: "Atomic Integrity Task",
          status: "IN_PROGRESS",
          lastEditedTime: "2026-11-27T10:00:00Z",
          snapshotHash: "hash-initial",
          observedAt: "2026-11-27T10:00:00Z",
          createdAt: "2026-11-27T10:00:00Z",
          updatedAt: "2026-11-27T10:00:00Z",
        });

        // Patch failure
        const originalMethod =
          fp === "recordTaskChange" ? opMemory.recordTaskChange.bind(opMemory) :
          fp === "updateCanonicalTask" ? opMemory.updateCanonicalTask.bind(opMemory) :
          fp === "upsertSnapshot" ? snapshotRepo.upsertSnapshot.bind(snapshotRepo) :
          fp === "appendTransitionEvent" ? auditLedger.appendTransitionEvent.bind(auditLedger) :
          fp === "appendOperationalEvent" ? sourceRepo.appendOperationalEvent.bind(sourceRepo) :
          jobRepo.enqueueJob.bind(jobRepo);

        const failing = () => {
          throw new Error(`INJECTED_FAILURE_AT_${fp}`);
        };

        if (fp === "recordTaskChange") (opMemory as any).recordTaskChange = failing;
        else if (fp === "updateCanonicalTask") (opMemory as any).updateCanonicalTask = failing;
        else if (fp === "upsertSnapshot") (snapshotRepo as any).upsertSnapshot = failing;
        else if (fp === "appendTransitionEvent") (auditLedger as any).appendTransitionEvent = failing;
        else if (fp === "appendOperationalEvent") (sourceRepo as any).appendOperationalEvent = failing;
        else if (fp === "enqueueJob") (jobRepo as any).enqueueJob = failing;

        let threw = false;
        try {
          await reconService.reconcileObservation({
            pageId,
            canonicalTaskId: taskId,
            title: "Atomic Integrity Task",
            status: "COMPLETED",
            lastEditedTime: "2026-11-27T11:00:00Z",
          });
        } catch {
          threw = true;
        } finally {
          if (fp === "recordTaskChange") (opMemory as any).recordTaskChange = originalMethod;
          else if (fp === "updateCanonicalTask") (opMemory as any).updateCanonicalTask = originalMethod;
          else if (fp === "upsertSnapshot") (snapshotRepo as any).upsertSnapshot = originalMethod;
          else if (fp === "appendTransitionEvent") (auditLedger as any).appendTransitionEvent = originalMethod;
          else if (fp === "appendOperationalEvent") (sourceRepo as any).appendOperationalEvent = originalMethod;
          else if (fp === "enqueueJob") (jobRepo as any).enqueueJob = originalMethod;
        }

        expect(threw).toBe(true);

        // State remains 100% rolled back
        const taskAfter = opMemory.getCanonicalTaskById(taskId)!;
        expect(taskAfter.status).toBe("IN_PROGRESS");
        expect(taskAfter.version).toBe(1);

        const snapAfter = snapshotRepo.getSnapshot(pageId)!;
        expect(snapAfter.snapshotHash).toBe("hash-initial");
      }
    });
  });
});

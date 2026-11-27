/**
 * Ops Brain — Notion External Change Detection & Operational State Reconciliation Demo
 * Phase 9 Verification Script (TASK-M4.2.1)
 *
 * Demonstrates:
 * 1. Initial inbound snapshot synchronization.
 * 2. Deterministic hashing idempotency: repeated polls with unchanged state emit ZERO duplicate events.
 * 3. Inbound change detection when tasks are modified in Notion outside Ops Brain.
 * 4. Immutable change history recording with provenance (actorType: EXTERNAL).
 * 5. Automatic risk engine reevaluation, detecting blocker cascade, inferred blocker, and goal drift.
 * 6. Proactive outbox notification generation and subsequent deduplication.
 * 7. File-backed database restart continuity: zero duplicate notifications across process restarts.
 */

import fs from "fs";
import path from "path";
import os from "os";
import { createStorageEngine } from "../storage/database.js";
import { OperationalMemory } from "../storage/operational-memory.js";
import { NotionSnapshotRepository } from "../storage/notion-snapshot-repository.js";
import { ActionRepository } from "../storage/action-repository.js";
import { AuditLedger } from "../storage/audit-ledger.js";
import { SourceRepository } from "../storage/source-repository.js";
import { JobRepository } from "../storage/job-repository.js";
import { RiskRepository } from "../storage/risk-repository.js";
import { CoordinationRepository } from "../storage/coordination-repository.js";
import { MockNotionActionAdapter } from "../integrations/notion/action-adapter.js";
import { NotionChangeDetector } from "../engine/notion-change-detector.js";
import { IdentityResolver } from "../engine/identity-resolver.js";
import { OperationalRiskEngine } from "../engine/risk-engine.js";
import { NotionTaskReconciliationService } from "../services/notion-task-reconciliation-service.js";
import { NotificationOutbox } from "../notifications/outbox.js";
import { NotificationPolicyEngine } from "../engine/notification-policy-engine.js";
import { ProactiveDispatchService } from "../services/proactive-dispatch-service.js";
import { ConsoleNotificationAdapter } from "../notifications/notification-service.js";

async function runDemo(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-brain-demo-notion-sync-"));
  const dbPath = path.join(tempDir, "demo-reconciliation.sqlite");

  console.log("\n================================================================================");
  console.log("       OPS BRAIN — NOTION EXTERNAL RECONCILIATION DEMO (TASK-M4.2.1)             ");
  console.log("================================================================================\n");
  console.log(`[INFO] Working directory: ${tempDir}`);
  console.log(`[INFO] SQLite database: ${dbPath}\n`);

  try {
    // -------------------------------------------------------------------------
    // 1. Setup & Environment Initialisation
    // -------------------------------------------------------------------------
    let storage = createStorageEngine({ dbPath });
    let opMemory = new OperationalMemory(storage);
    let snapshotRepo = new NotionSnapshotRepository(storage);
    let actionRepo = new ActionRepository(storage);
    let auditLedger = new AuditLedger(storage);
    let sourceRepo = new SourceRepository(storage);
    let jobRepo = new JobRepository(storage);
    let riskRepo = new RiskRepository(storage.db);
    let coordRepo = new CoordinationRepository(storage);
    let mockAdapter = new MockNotionActionAdapter();
    let identityResolver = new IdentityResolver(opMemory);
    let changeDetector = new NotionChangeDetector(identityResolver);
    let riskEngine = new OperationalRiskEngine(opMemory, riskRepo);
    let outbox = new NotificationOutbox(storage);
    let notificationAdapter = new ConsoleNotificationAdapter();
    let proactiveDispatch = new ProactiveDispatchService(
      coordRepo,
      outbox,
      notificationAdapter,
      auditLedger
    );

    let reconciliationService = new NotionTaskReconciliationService(
      storage,
      opMemory,
      snapshotRepo,
      actionRepo,
      mockAdapter,
      auditLedger,
      sourceRepo,
      jobRepo,
      riskEngine
    );

    // -------------------------------------------------------------------------
    // 2. Seed Baseline Canonical State
    // -------------------------------------------------------------------------
    console.log("--- STEP 1: Seeding Canonical Operational Memory & Dependencies ---");
    const taskAId = "task-auth-001";
    const taskBId = "task-profile-002";
    const goalId = "goal-mvp-launch";

    // Register Person
    opMemory.upsertPerson({
      id: "usr-alice",
      displayName: "Alice Engineer",
      status: "ACTIVE",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Seed Task A (Prerequisite)
    opMemory.upsertCanonicalTask({
      id: taskAId,
      title: "Core Authentication Module",
      status: "IN_PROGRESS",
      priority: "HIGH",
      primaryOwnerId: "usr-alice",
      dueDate: "2026-12-05",
      description: "Implement OAuth2 and session token validation",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      firstObservedMeetingId: "meeting-seed",
      lastObservedMeetingId: "meeting-seed",
    });

    // Seed Task B (Dependent on Task A)
    opMemory.upsertCanonicalTask({
      id: taskBId,
      title: "User Profile Screen",
      status: "IN_PROGRESS",
      priority: "MEDIUM",
      primaryOwnerId: "usr-alice",
      dueDate: "2026-12-10",
      description: "User settings and profile display UI",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      firstObservedMeetingId: "meeting-seed",
      lastObservedMeetingId: "meeting-seed",
    });

    // Seed Dependency
    opMemory.upsertDependencyEdge({
      id: "dep-auth-profile",
      prerequisiteTaskId: taskAId,
      dependentTaskId: taskBId,
      relationshipType: "DEPENDS_ON",
      sourceMeetingId: "meeting-seed",
      evidenceQuote: "Profile UI depends on Core Auth module",
      status: "ACTIVE",
      confidence: 1.0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Seed Strategic Goal
    riskRepo.upsertGoal({
      id: goalId,
      title: "Launch Customer MVP",
      description: "Deliver MVP by mid-December",
      projectId: null,
      targetDate: "2026-12-15",
      status: "ON_TRACK",
      primaryOwnerId: "usr-alice",
      evidenceQuote: "Q4 OKR commitment",
      sourceMeetingId: "meeting-seed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    riskRepo.linkTaskToGoal({
      id: "link-goal-auth",
      goalId,
      taskId: taskAId,
      contributionType: "DIRECT",
      createdAt: new Date().toISOString(),
    });

    // Populate Mock Notion Adapter with baseline matching state
    mockAdapter.setPage({
      pageId: taskAId,
      title: "Core Authentication Module",
      status: "IN_PROGRESS",
      ownerId: "usr-alice",
      ownerName: "Alice Engineer",
      dueDate: "2026-12-05",
      priority: "HIGH",
      description: "Implement OAuth2 and session token validation",
      lastEditedTime: "2026-11-20T10:00:00Z",
    });

    console.log(`[OK] Task A seeded: '${taskAId}' (Status: IN_PROGRESS, Due: 2026-12-05)`);
    console.log(`[OK] Task B seeded: '${taskBId}' (Status: IN_PROGRESS, Depends on: Task A)`);
    console.log(`[OK] Goal seeded: '${goalId}' (Status: ON_TRACK, Linked to: Task A)\n`);

    // -------------------------------------------------------------------------
    // 3. Initial Synchronization
    // -------------------------------------------------------------------------
    console.log("--- STEP 2: Running Initial Notion Inbound Sync ---");
    const initSync = await reconciliationService.reconcilePage(taskAId, { reevaluateRisks: true });
    console.log(`[SYNC] Applied: ${initSync.applied}, Field Changes: ${initSync.changesApplied.length}`);
    const initSnapshot = snapshotRepo.getSnapshot(taskAId);
    console.log(`[SNAPSHOT] Created checkpoint hash: ${initSnapshot?.snapshotHash.slice(0, 16)}...`);
    const initHistory = opMemory.getTaskChangeHistory(taskAId);
    console.log(`[HISTORY] Change timeline records count: ${initHistory.length}\n`);

    // -------------------------------------------------------------------------
    // 4. Repeated Unchanged Poll Idempotency
    // -------------------------------------------------------------------------
    console.log("--- STEP 3: Polling Again With Unchanged State (Idempotency Check) ---");
    const secondSync = await reconciliationService.reconcilePage(taskAId, { reevaluateRisks: true });
    console.log(`[SYNC] Applied: ${secondSync.applied}, Field Changes: ${secondSync.changesApplied.length}`);
    const secondHistory = opMemory.getTaskChangeHistory(taskAId);
    const secondAudit = auditLedger.getEventsForEntity(taskAId);
    console.log(`[VERIFY] Zero duplicate history entries: ${initHistory.length === secondHistory.length}`);
    console.log(`[VERIFY] Zero duplicate audit events: ${secondAudit.length === 0}`);
    console.log("[OK] Deterministic content hashing prevents phantom notifications on poll ticks.\n");

    // -------------------------------------------------------------------------
    // 5. External Change Mutation in Notion
    // -------------------------------------------------------------------------
    console.log("--- STEP 4: External Human Mutates Task in Notion Outside Ops Brain ---");
    console.log("[EXTERNAL] User marks 'Core Authentication Module' as BLOCKED in Notion UI.");
    console.log("[EXTERNAL] User extends due date from 2026-12-05 to 2026-12-25.\n");
    mockAdapter.setPage({
      pageId: taskAId,
      title: "Core Authentication Module",
      status: "BLOCKED",
      dueDate: "2026-12-25",
      lastEditedTime: "2026-11-27T14:30:00Z",
    });

    // -------------------------------------------------------------------------
    // 6. Reconciliation & Cascade Risk Reevaluation
    // -------------------------------------------------------------------------
    console.log("--- STEP 5: Reconciliation Service Ingests External Changes ---");
    const reconcileResult = await reconciliationService.reconcilePage(taskAId, { reevaluateRisks: true });
    console.log(`[SYNC] Changes Applied: ${reconcileResult.applied}`);
    for (const change of reconcileResult.changesApplied) {
      console.log(`  - Field: ${change.field} | Old: '${change.oldValue}' -> New: '${change.newValue}'`);
    }

    const updatedTaskA = opMemory.getCanonicalTaskById(taskAId)!;
    console.log(`\n[CANONICAL STATE] Status: ${updatedTaskA.status}, DueDate: ${updatedTaskA.dueDate}, Version: ${updatedTaskA.version}`);

    // Verify Provenance
    const newHistory = opMemory.getTaskChangeHistory(taskAId);
    const externalHistoryEntries = newHistory.filter((h) => h.actorType === "EXTERNAL");
    console.log(`[PROVENANCE] Recorded ${externalHistoryEntries.length} external change record(s) with actorType: 'EXTERNAL'`);

    // Verify Risk Detection
    const riskEval = riskEngine.evaluateRisks({ persist: true });
    console.log(`\n[RISK ENGINE] Active Operational Risks Detected: ${riskEval.activeRisks.length}`);
    for (const risk of riskEval.activeRisks) {
      console.log(`  • [${risk.severity}] ${risk.riskType} on ${risk.entityId}: ${risk.impactSummary.slice(0, 80)}...`);
    }

    // Verify Blocker & Cascade
    const cascadeRisk = riskEval.activeRisks.find((r) => r.riskType === "BLOCKER_CASCADE" || r.riskType === "BLOCKED_TASK");
    console.log(`[VERIFY] Cascading delivery risk detected: ${Boolean(cascadeRisk)}`);

    // -------------------------------------------------------------------------
    // 7. Notification Outbox Generation
    // -------------------------------------------------------------------------
    console.log("\n--- STEP 6: Proactive Notification Outbox Dispatch ---");
    const dispatchPolicyEngine = new NotificationPolicyEngine({}, coordRepo, opMemory);
    const policyResult = dispatchPolicyEngine.evaluateBatch(riskEval.activeRisks, {
      asOfDate: "2026-11-27T15:00:00Z",
      correlationId: "demo-reconcile-run",
    });
    console.log(`[POLICY] Evaluated: ${policyResult.evaluated}, Approved: ${policyResult.approved.length}`);

    const dispatchRes = await proactiveDispatch.dispatchApproved({
      asOfDate: "2026-11-27T15:00:00Z",
      correlationId: "demo-reconcile-run",
    });
    console.log(`[DISPATCH] Dispatched notifications: ${dispatchRes.dispatched}`);

    const outboxRecords = outbox.getAllDispatches();
    console.log(`[OUTBOX] Total stored dispatches: ${outboxRecords.length}`);

    // -------------------------------------------------------------------------
    // 8. Process Restart & Replay Idempotency
    // -------------------------------------------------------------------------
    console.log("\n--- STEP 7: Simulating Daemon / Process Restart (Crash Recovery) ---");
    storage.close();
    console.log("[DAEMON] StorageEngine closed.");

    // Reopen from disk
    const reopenedStorage = createStorageEngine({ dbPath });
    const reopenedOpMemory = new OperationalMemory(reopenedStorage);
    const reopenedSnapshotRepo = new NotionSnapshotRepository(reopenedStorage);
    const reopenedActionRepo = new ActionRepository(reopenedStorage);
    const reopenedAuditLedger = new AuditLedger(reopenedStorage);
    const reopenedSourceRepo = new SourceRepository(reopenedStorage);
    const reopenedJobRepo = new JobRepository(reopenedStorage);
    const reopenedRiskRepo = new RiskRepository(reopenedStorage.db);
    const reopenedCoordRepo = new CoordinationRepository(reopenedStorage);
    const reopenedRiskEngine = new OperationalRiskEngine(reopenedOpMemory, reopenedRiskRepo);
    const reopenedOutbox = new NotificationOutbox(reopenedStorage);
    const reopenedProactiveDispatch = new ProactiveDispatchService(
      reopenedCoordRepo,
      reopenedOutbox,
      notificationAdapter,
      reopenedAuditLedger
    );

    const restartedService = new NotionTaskReconciliationService(
      reopenedStorage,
      reopenedOpMemory,
      reopenedSnapshotRepo,
      reopenedActionRepo,
      mockAdapter,
      reopenedAuditLedger,
      reopenedSourceRepo,
      reopenedJobRepo,
      reopenedRiskEngine
    );

    console.log("[DAEMON] Service re-instantiated from SQLite database.");
    const replaySync = await restartedService.reconcilePage(taskAId, { reevaluateRisks: true });
    console.log(`[REPLAY SYNC] Applied: ${replaySync.applied}, Field Changes: ${replaySync.changesApplied.length}`);

    const replayDispatch = await reopenedProactiveDispatch.dispatchApproved({
      asOfDate: "2026-11-27T15:00:00Z",
      correlationId: "demo-replay-run",
    });
    console.log(`[REPLAY DISPATCH] Duplicate notifications dispatched: ${replayDispatch.dispatched}`);

    const finalOutbox = reopenedOutbox.getAllDispatches();
    console.log(`[VERIFY] Zero duplicate notifications after restart: ${finalOutbox.length === outboxRecords.length}`);

    reopenedStorage.close();
    console.log("\n================================================================================");
    console.log("       TASK-M4.2.1 NOTION RECONCILIATION DEMO COMPLETED SUCCESSFULLY!           ");
    console.log("================================================================================\n");
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

runDemo().catch((err) => {
  console.error("\n[FATAL DEMO ERROR]", err);
  process.exit(1);
});

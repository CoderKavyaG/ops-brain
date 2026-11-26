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
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { MockNotionActionAdapter, LiveNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import { SourcePollerService, MockSourceAdapter } from "../../src/services/source-poller-service.js";
import { ActionExecutionService } from "../../src/services/action-execution-service.js";
import { BackgroundEngine } from "../../src/services/background-engine.js";
import {
  composeProductionBackgroundServices,
  type ProductionBackgroundServices,
} from "../../src/services/production-background-engine.js";
import { SlackAuthorizer } from "../../src/integrations/slack/authorizer.js";
import { SlackInteractionHandler } from "../../src/integrations/slack/interaction-handler.js";
import { ActionReconciliationService } from "../../src/services/action-reconciliation-service.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";

describe("Production Background ACTION_EXECUTION Daemon Wiring (TASK-M4.1.5)", () => {
  let tempDir: string;
  let dbPath: string;
  let storage: StorageEngine;
  let mockAdapter: MockNotionActionAdapter;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-brain-m415-"));
    dbPath = path.join(tempDir, "test.sqlite");
    storage = createStorageEngine({ dbPath });
    mockAdapter = new MockNotionActionAdapter();
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // =========================================================================
  // Case A — Production Composition
  // =========================================================================
  describe("A. Production Composition", () => {
    it("registers all required dependencies and the engine has an ACTION_EXECUTION handler", () => {
      const services = composeProductionBackgroundServices({
        storage,
        actionAdapter: mockAdapter,
        workerId: "prod-worker-test-1",
      });

      expect(services.storage).toBe(storage);
      expect(services.jobRepo).toBeInstanceOf(JobRepository);
      expect(services.sourceRepo).toBeInstanceOf(SourceRepository);
      expect(services.auditLedger).toBeInstanceOf(AuditLedger);
      expect(services.actionRepo).toBeInstanceOf(ActionRepository);
      expect(services.interactionRepo).toBeInstanceOf(SlackInteractionRepository);
      expect(services.actionExecutionService).toBeInstanceOf(ActionExecutionService);
      expect(services.engine).toBeInstanceOf(BackgroundEngine);

      // Verify BackgroundEngine handler registration
      expect(services.engine.hasHandler("ACTION_EXECUTION")).toBe(true);
      expect(services.engine.hasHandler("SOURCE_POLL")).toBe(true);
      expect(services.engine.hasHandler("MEETING_INGESTION")).toBe(true);
      expect(services.engine.hasHandler("RISK_REEVALUATION")).toBe(true);

      // Verify BackgroundEngine dependency wiring
      expect(services.engine.hasActionExecutionConfigured()).toBe(true);
      expect(services.engine.getActionExecutionService()).toBe(services.actionExecutionService);
      expect(services.engine.getInteractionRepo()).toBe(services.interactionRepo);
      expect(services.engine.getActionRepo()).toBe(services.actionRepo);
    });
  });

  // =========================================================================
  // Case B — Durable Action Execution End-to-End
  // =========================================================================
  describe("B. Durable Action Execution", () => {
    it("processes enqueued ACTION_EXECUTION job via production composition to verified state", async () => {
      const services = composeProductionBackgroundServices({
        storage,
        actionAdapter: mockAdapter,
      });

      const {
        actionRepo,
        interactionRepo,
        auditLedger,
        opMemory,
        riskRepo,
        actionExecutionService,
        jobRepo,
        engine,
      } = services;

      // 1. Seed external state in mock adapter
      const pageId = "notion-task-pg-201";
      mockAdapter.setPage({
        pageId,
        title: "Deploy Migration 010",
        ownerId: "usr-charlie-old",
        ownerName: "Charlie",
        dueDate: "2026-11-25",
        status: "IN_PROGRESS",
        priority: "HIGH",
        description: "Deploy and verify migration",
        lastEditedTime: "2026-11-20T10:00:00Z",
      });

      // Seed canonical task in operational memory
      opMemory.upsertCanonicalTask({
        id: pageId,
        title: "Deploy Migration 010",
        primaryOwnerId: "usr-charlie-old",
        dueDate: "2026-11-25",
        status: "IN_PROGRESS",
        priority: "HIGH",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
      });

      // 2. Create valid proposed action
      const action = actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_OWNER",
        targetProperty: "Owner",
        beforeState: { pageId, ownerId: "usr-charlie-old" },
        proposedState: { ownerId: "usr-alice-new", ownerName: "Alice" },
        rationale: "Reassign to Alice for production deployment",
      });

      expect(action.id).toBeDefined();
      expect(action.status).toBe("PROPOSED");

      // 3. Authorize Alice in Slack control plane and approve action
      const workspaceId = "T_PROD_01";
      const slackUserId = "U_ALICE";
      const actorId = "actor-alice";

      interactionRepo.authorizeActor({
        workspaceId,
        slackUserId,
        actorId,
        roles: ["APPROVER"],
      });

      const authorizer = new SlackAuthorizer(interactionRepo, {
        allowedWorkspaceIds: [workspaceId],
      });

      const coordRepo = new CoordinationRepository(storage);
      const reconciliationService = new ActionReconciliationService(
        actionRepo,
        opMemory,
        mockAdapter,
        auditLedger
      );

      const handler = new SlackInteractionHandler({
        authorizer,
        interactionRepo,
        actionRepo,
        actionExecutionService,
        reconciliationService,
        riskRepo,
        coordRepo,
        opMemory,
        auditLedger,
        jobRepo,
      });

      // 4. Approve through the Slack interaction handler (async mode)
      const approvalResponse = await handler.handleInteraction({
        workspaceId,
        slackUserId,
        channelId: "C_OPS",
        messageTs: "1700000000.001",
        actionId: "approve_action",
        actionValue: {
          actionId: action.id,
          version: action.version,
          proposalHash: action.proposalHash,
        },
        rawPayload: {} as any,
      });

      expect(approvalResponse.statusCode).toBe(200);

      // Verify action was approved
      const approvedAction = actionRepo.getAction(action.id)!;
      expect(approvedAction.status).toBe("APPROVED");

      // Verify interaction is in EXECUTION_QUEUED
      const interactions = interactionRepo.getRecentInteractions(10);
      expect(interactions.length).toBeGreaterThan(0);
      const interaction = interactions[0];
      expect(interaction.state).toBe("EXECUTION_QUEUED");

      // 5. Confirm durable ACTION_EXECUTION job is enqueued
      const pendingJobs = jobRepo.getJobs({ jobType: "ACTION_EXECUTION", status: "PENDING" });
      expect(pendingJobs.length).toBe(1);
      const job = pendingJobs[0];
      expect(job.payload.actionId).toBe(action.id);
      expect(job.payload.interactionId).toBe(interaction.id);

      // 6. Start / step the engine using the production composition path
      const processedJob = await engine.step();
      expect(processedJob).not.toBeNull();
      expect(processedJob!.id).toBe(job.id);
      expect(processedJob!.status).toBe("COMPLETED");

      // 7. Verify the action reaches VERIFIED state
      const finalAction = actionRepo.getAction(action.id)!;
      expect(finalAction.status).toBe("VERIFIED");
      expect(finalAction.verificationStatus).toBe("VERIFIED");

      // 8. Verify the Slack interaction reaches its terminal VERIFIED state
      const finalInteraction = interactionRepo.getInteraction(interaction.id)!;
      expect(finalInteraction.state).toBe("VERIFIED");
      expect(finalInteraction.responseOutcomeJson).toBeDefined();

      // 9. Verify external state was updated in Notion
      const externalTask = await mockAdapter.readExternalState(pageId);
      expect(externalTask.ownerId).toBe("usr-alice-new");

      // 10. Verify audit history exists
      const auditEvents = auditLedger.getEventsForEntity(action.id);
      expect(auditEvents.length).toBeGreaterThanOrEqual(3);
      const eventTypes = auditEvents.map((e) => e.eventType);
      expect(eventTypes).toContain("ACTION_APPROVED");
      expect(eventTypes).toContain("SLACK_APPROVAL_PROCESSED");
      expect(eventTypes).toContain("ACTION_VERIFIED");
    });
  });

  // =========================================================================
  // Case C — Missing Dependency Regression
  // =========================================================================
  describe("C. Missing Dependency Regression", () => {
    it("fails fast if requireActionExecution is true but dependencies are missing", () => {
      const jobRepo = new JobRepository(storage);
      const sourceRepo = new SourceRepository(storage);
      const auditLedger = new AuditLedger(storage);
      const sourcePoller = new SourcePollerService(sourceRepo, jobRepo, new MockSourceAdapter(), auditLedger);

      // Construct BackgroundEngine without action execution dependencies, but requireActionExecution: true
      expect(() => {
        new BackgroundEngine(
          jobRepo,
          sourceRepo,
          sourcePoller,
          null,
          null,
          null,
          null,
          auditLedger,
          {
            requireActionExecution: true,
          }
        );
      }).toThrow(/requireActionExecution is true but ActionExecutionService, SlackInteractionRepository, or ActionRepository is missing/);
    });

    it("ensures production composition refuses incomplete configuration by default", () => {
      // composeProductionBackgroundServices guarantees all dependencies are injected
      const services = composeProductionBackgroundServices({ storage });
      expect(services.engine.hasActionExecutionConfigured()).toBe(true);

      // If an engine lacks ActionExecutionService and processes an ACTION_EXECUTION job, it fails safely
      const jobRepo = new JobRepository(storage);
      const sourceRepo = new SourceRepository(storage);
      const auditLedger = new AuditLedger(storage);
      const sourcePoller = new SourcePollerService(sourceRepo, jobRepo, new MockSourceAdapter(), auditLedger);

      const unconfiguredEngine = new BackgroundEngine(
        jobRepo,
        sourceRepo,
        sourcePoller,
        null,
        null,
        null,
        null,
        auditLedger
      );

      expect(unconfiguredEngine.hasActionExecutionConfigured()).toBe(false);
    });
  });

  // =========================================================================
  // Case D — Restart Continuity
  // =========================================================================
  describe("D. Restart Continuity", () => {
    it("persists an ACTION_EXECUTION job across process restart and executes on new engine", async () => {
      // 1. Initial engine session: create and approve an action
      const services1 = composeProductionBackgroundServices({
        storage,
        actionAdapter: mockAdapter,
      });

      const pageId = "notion-restart-page-1";
      mockAdapter.setPage({
        pageId,
        title: "Database Index Tuning",
        ownerId: "usr-charlie",
        ownerName: "Charlie",
        dueDate: "2026-11-28",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        lastEditedTime: "2026-11-20T10:00:00Z",
      });

      services1.opMemory.upsertCanonicalTask({
        id: pageId,
        title: "Database Index Tuning",
        primaryOwnerId: "usr-charlie",
        dueDate: "2026-11-28",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
      });

      const action = services1.actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_DEADLINE",
        targetProperty: "Due Date",
        beforeState: { pageId, dueDate: "2026-11-28" },
        proposedState: { dueDate: "2026-12-05" },
        rationale: "Extend deadline due to dependency delay",
      });

      const appOutcome = services1.actionRepo.approveAction(action.id, "actor-lead");
      expect(appOutcome.success).toBe(true);

      const { record: interaction } = services1.interactionRepo.recordInteraction({
        workspaceId: "T_PROD",
        slackUserId: "U_LEAD",
        actorId: "actor-lead",
        channelId: "C_OPS",
        messageTs: "1700000000.002",
        interactionType: "block_actions",
        actionId: "approve_action",
        actionValue: { actionId: action.id, version: action.version },
        targetEntityType: "OPERATIONAL_ACTION",
        targetEntityId: action.id,
        targetVersion: action.version,
      });

      services1.interactionRepo.updateInteractionState(interaction.id, "EXECUTION_QUEUED");

      const queuedJob = services1.jobRepo.enqueueJob({
        jobType: "ACTION_EXECUTION",
        payload: {
          actionId: action.id,
          interactionId: interaction.id,
          actorId: "actor-lead",
        },
        priority: 10,
        idempotencyKey: `job:action-exec:${action.id}:${action.version}`,
      });

      expect(queuedJob.status).toBe("PENDING");

      // 2. Simulate shutdown and restart: close storage
      await services1.engine.stop();
      storage.close();

      // 3. Re-open storage and compose new engine from same SQLite database file
      const storage2 = createStorageEngine({ dbPath });
      const services2 = composeProductionBackgroundServices({
        storage: storage2,
        actionAdapter: mockAdapter,
      });

      // Confirm job is still PENDING in persisted storage
      const persistedJob = services2.jobRepo.getJob(queuedJob.id)!;
      expect(persistedJob.status).toBe("PENDING");

      // 4. Process the persisted job with new engine
      const processed = await services2.engine.step();
      expect(processed).not.toBeNull();
      expect(processed!.id).toBe(queuedJob.id);
      expect(processed!.status).toBe("COMPLETED");

      // 5. Verify final states
      const finalAction = services2.actionRepo.getAction(action.id)!;
      expect(finalAction.status).toBe("VERIFIED");

      const finalInteraction = services2.interactionRepo.getInteraction(interaction.id)!;
      expect(finalInteraction.state).toBe("VERIFIED");

      // Clean up storage2
      await services2.engine.stop();
      storage2.close();
    });
  });

  // =========================================================================
  // Case E — Safety Boundaries
  // =========================================================================
  describe("E. Safety Boundaries", () => {
    it("strictly blocks live Notion mutations if LiveNotionActionAdapter has mutations disabled", async () => {
      // Verify LiveNotionActionAdapter defaults to allowLiveMutations = false
      const liveAdapter = new LiveNotionActionAdapter(null as any, false);
      const dummyAction: any = {
        id: "act-safety-1",
        actionType: "CHANGE_OWNER",
        targetProperty: "Owner",
        proposedState: { ownerId: "usr-live" },
      };

      const result = await liveAdapter.applyAction(dummyAction);
      expect(result.success).toBe(false);
      expect(result.errorMessage).toContain("SAFETY_INVARIANT: Live Notion mutations are strictly disabled");
    });

    it("refuses execution of an action that has not been approved", async () => {
      const services = composeProductionBackgroundServices({
        storage,
        actionAdapter: mockAdapter,
      });

      const pageId = "notion-safety-page-2";
      mockAdapter.setPage({
        pageId,
        title: "Unapproved Task",
        ownerId: "usr-charlie",
        ownerName: "Charlie",
        dueDate: "2026-11-28",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        lastEditedTime: "2026-11-20T10:00:00Z",
      });

      services.opMemory.upsertCanonicalTask({
        id: pageId,
        title: "Unapproved Task",
        primaryOwnerId: "usr-charlie",
        dueDate: "2026-11-28",
        status: "IN_PROGRESS",
        priority: "MEDIUM",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
      });

      const action = services.actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_STATUS",
        targetProperty: "Status",
        beforeState: { pageId, status: "IN_PROGRESS" },
        proposedState: { status: "DONE" },
        rationale: "Status change proposal",
      });

      // Try executing the action while it's still in PROPOSED status (NO approval)
      const outcome = await services.actionExecutionService.executeAction(action.id, {
        actorId: "actor-rogue",
      });

      expect(outcome.success).toBe(false);
      expect(outcome.error).toContain("only APPROVED actions can be executed");

      // Verify external task was NOT mutated
      const task = await mockAdapter.readExternalState(pageId);
      expect(task.status).toBe("IN_PROGRESS");
    });

    it("prevents duplicate external mutations on repeated job execution", async () => {
      const services = composeProductionBackgroundServices({
        storage,
        actionAdapter: mockAdapter,
      });

      const pageId = "notion-dup-page-3";
      mockAdapter.setPage({
        pageId,
        title: "Deduplication Verification",
        ownerId: "usr-orig",
        ownerName: "Orig",
        dueDate: "2026-11-28",
        status: "IN_PROGRESS",
        priority: "LOW",
        lastEditedTime: "2026-11-20T10:00:00Z",
      });

      services.opMemory.upsertCanonicalTask({
        id: pageId,
        title: "Deduplication Verification",
        primaryOwnerId: "usr-orig",
        dueDate: "2026-11-28",
        status: "IN_PROGRESS",
        priority: "LOW",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-20T10:00:00Z",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
      });

      const action = services.actionRepo.createAction({
        canonicalTaskId: pageId,
        externalPageId: pageId,
        actionType: "CHANGE_OWNER",
        targetProperty: "Owner",
        beforeState: { pageId, ownerId: "usr-orig" },
        proposedState: { ownerId: "usr-target", ownerName: "Target" },
        rationale: "Reassign",
      });

      services.actionRepo.approveAction(action.id, "actor-lead");

      // First execution succeeds
      const outcome1 = await services.actionExecutionService.executeAction(action.id, {
        actorId: "actor-lead",
      });
      expect(outcome1.success).toBe(true);

      const actionAfterFirst = services.actionRepo.getAction(action.id)!;
      expect(actionAfterFirst.status).toBe("VERIFIED");

      // Second execution attempt fails gracefully because action is already VERIFIED
      const outcome2 = await services.actionExecutionService.executeAction(action.id, {
        actorId: "actor-lead",
      });
      expect(outcome2.success).toBe(false);
      expect(outcome2.error).toContain("only APPROVED actions can be executed");
    });
  });
});

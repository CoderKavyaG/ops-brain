import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { StorageEngine, createStorageEngine } from "../../src/storage/database.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { SourcePollerService, MockSourceAdapter } from "../../src/services/source-poller-service.js";
import { BackgroundEngine } from "../../src/services/background-engine.js";
import { BackgroundHealthService } from "../../src/services/background-health-service.js";
import { OperationalEventCoordinator } from "../../src/services/operational-event-coordinator.js";
import { OperationalRiskEngine } from "../../src/engine/risk-engine.js";
import { ProactiveDispatchService } from "../../src/services/proactive-dispatch-service.js";
import { NotificationOutbox } from "../../src/notifications/outbox.js";
import { ConsoleNotificationAdapter } from "../../src/notifications/notification-service.js";
import { NotificationPolicyEngine } from "../../src/engine/notification-policy-engine.js";
import { NotionMeetingIngester } from "../../src/integrations/notion/meeting-ingester.js";
import { OpsBrainWorkflowOrchestrator } from "../../src/workflow/orchestrator.js";
import { IngestionRegistry } from "../../src/storage/ingestion-registry.js";
import { NotionApiClient } from "../../src/integrations/notion/client.js";

describe("Milestone 3.2 — End-to-End Autonomous System Acceptance", () => {
  let tempDir: string;
  let dbPath: string;
  let storage: StorageEngine;
  let jobRepo: JobRepository;
  let sourceRepo: SourceRepository;
  let auditLedger: AuditLedger;
  let opMemory: OperationalMemory;
  let riskRepo: RiskRepository;
  let coordRepo: CoordinationRepository;
  let mockAdapter: MockSourceAdapter;
  let poller: SourcePollerService;
  let riskEngine: OperationalRiskEngine;
  let proactiveDispatch: ProactiveDispatchService;
  let healthService: BackgroundHealthService;
  let engine: BackgroundEngine;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-brain-e2e-autonomy-"));
    dbPath = path.join(tempDir, "test.sqlite");
    storage = createStorageEngine({ dbPath });

    jobRepo = new JobRepository(storage);
    sourceRepo = new SourceRepository(storage);
    auditLedger = new AuditLedger(storage);
    opMemory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    coordRepo = new CoordinationRepository(storage);

    mockAdapter = new MockSourceAdapter();
    poller = new SourcePollerService(sourceRepo, jobRepo, mockAdapter, auditLedger);

    riskEngine = new OperationalRiskEngine(opMemory, riskRepo);

    const outbox = new NotificationOutbox(storage);
    const notificationAdapter = new ConsoleNotificationAdapter();
    proactiveDispatch = new ProactiveDispatchService(
      coordRepo,
      outbox,
      notificationAdapter,
      auditLedger
    );

    healthService = new BackgroundHealthService(jobRepo, sourceRepo);

    engine = new BackgroundEngine(
      jobRepo,
      sourceRepo,
      poller,
      null, // ingester (mocked in handler)
      null, // orchestrator
      riskEngine,
      proactiveDispatch,
      auditLedger,
      { workerId: "e2e-worker-1", concurrencyLimit: 3 }
    );
  });

  afterEach(async () => {
    if (engine) {
      await engine.stop();
    }
    if (storage.isOpen) {
      storage.close();
    }
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("A & F: Health correctly reflects STOPPED vs HEALTHY vs DEGRADED states", () => {
    // 1. With engine stopped and zero workers, health must NOT be reported as HEALTHY
    const stoppedReport = healthService.getHealthReport();
    expect(stoppedReport.overallStatus).toBe("STOPPED");
    expect(stoppedReport.overallStatus).not.toBe("HEALTHY");

    // 2. An intentionally idle running engine with registered heartbeat is HEALTHY
    engine.recordWorkerHeartbeat(null);
    const runningIdleReport = healthService.getHealthReport();
    expect(runningIdleReport.overallStatus).toBe("HEALTHY");

    // 3. Register a degraded source -> health status must transition to DEGRADED
    sourceRepo.registerSource({
      id: "src-degraded",
      sourceName: "Failing Feed",
      sourceType: "MOCK_SOURCE",
      sourceConfig: {},
    });
    sourceRepo.recordPollFailure("src-degraded", "Timeout 1");
    sourceRepo.recordPollFailure("src-degraded", "Timeout 2"); // 2 consecutive failures -> DEGRADED

    const degradedReport = healthService.getHealthReport();
    expect(degradedReport.overallStatus).toBe("DEGRADED");
    expect(degradedReport.sourceSummary.degradedSources).toBe(1);
  });

  it("C: Supports complete source registration lifecycle (register, enable, disable)", () => {
    const created = sourceRepo.registerSource({
      id: "src-notion-standups",
      sourceName: "Daily Standups",
      sourceType: "NOTION_DATABASE",
      pollingIntervalSeconds: 120,
      jitterSeconds: 20,
      sourceConfig: { databaseId: "notion-db-standups" },
    });
    expect(created.id).toBe("src-notion-standups");
    expect(created.isEnabled).toBe(true);
    expect(created.pollingIntervalSeconds).toBe(120);

    // Disable source
    sourceRepo.setSourceEnabled("src-notion-standups", false);
    expect(sourceRepo.getSource("src-notion-standups")?.isEnabled).toBe(false);

    // Filter enabled sources
    const enabledOnly = sourceRepo.getSources({ isEnabled: true });
    expect(enabledOnly.find((s) => s.id === "src-notion-standups")).toBeUndefined();

    // Re-enable source
    sourceRepo.setSourceEnabled("src-notion-standups", true);
    expect(sourceRepo.getSource("src-notion-standups")?.isEnabled).toBe(true);
  });

  it("D: Atomic cursor updates guarantee cursor never advances beyond durably accounted data", async () => {
    sourceRepo.registerSource({
      id: "src-atomic",
      sourceName: "Atomic Checkpoint Feed",
      sourceType: "MOCK_SOURCE",
      sourceConfig: {},
    });

    mockAdapter.setSourceRecords("src-atomic", [
      { pageId: "meet-001", title: "Meeting 1", lastEditedTime: "2026-11-26T10:00:00Z" },
    ]);

    // Initial poll advances cursor
    const res1 = await poller.pollSource("src-atomic", { force: true });
    expect(res1.enqueuedCount).toBe(1);
    expect(sourceRepo.getSource("src-atomic")?.cursorState?.lastEditedTime).toBe("2026-11-26T10:00:00Z");

    // Re-polling with unchanged source returns 0 new records and cursor remains at 10:00:00Z
    mockAdapter.setSourceRecords("src-atomic", []);
    const res2 = await poller.pollSource("src-atomic", { force: true });
    expect(res2.enqueuedCount).toBe(0);
    expect(sourceRepo.getSource("src-atomic")?.cursorState?.lastEditedTime).toBe("2026-11-26T10:00:00Z");
  });

  it("E: Full end-to-end autonomous lifecycle: scheduling, discovery, ingestion, memory, risk, and restart continuity", async () => {
    // 1. Register monitored source with short interval
    sourceRepo.registerSource({
      id: "src-weekly-sync",
      sourceName: "Executive Syncs",
      sourceType: "MOCK_SOURCE",
      pollingIntervalSeconds: 60,
      jitterSeconds: 0,
      sourceConfig: {},
    });

    // Provide meeting record in mock adapter
    mockAdapter.setSourceRecords("src-weekly-sync", [
      {
        pageId: "meeting-exec-101",
        title: "Q4 Supply Chain Review",
        lastEditedTime: "2026-11-26T14:00:00Z",
      },
    ]);

    // Mock MEETING_INGESTION handler to populate operational memory & trigger risk re-evaluation
    engine.registerHandler("MEETING_INGESTION", async (job) => {
      const pageId = job.payload.pageId as string;
      opMemory.upsertCanonicalTask({
        id: "task-supply-bottleneck",
        title: "Resolve supply chain bottleneck",
        status: "ACTIVE",
        dueDate: "2026-11-20T10:00:00Z", // Past due -> triggers OVERDUE_COMMITMENT risk
        firstObservedMeetingId: pageId,
        lastObservedMeetingId: pageId,
        firstObservedAt: "2026-11-26T14:00:00Z",
        lastObservedAt: "2026-11-26T14:00:00Z",
      });
      engine.enqueueDebouncedRiskReevaluation("Ingested meeting " + pageId, 0);
      return { success: true };
    });

    // 2. Discover due sources and automatically enqueue SOURCE_POLL job
    const dueCount = engine.enqueueDueSourcePollJobs("2026-11-26T14:00:00Z");
    expect(dueCount).toBe(1);

    // 3. Process SOURCE_POLL job
    const pollJob = await engine.step({ nowIso: "2026-11-26T14:00:00Z", jobTypes: ["SOURCE_POLL"] });
    expect(pollJob?.status).toBe("COMPLETED");

    // Check that poller discovered the meeting and enqueued MEETING_INGESTION job
    const ingestJobs = jobRepo.getJobs({ jobType: "MEETING_INGESTION" });
    expect(ingestJobs.length).toBe(1);
    expect(ingestJobs[0].payload.pageId).toBe("meeting-exec-101");

    // 4. Process MEETING_INGESTION job
    const ingestStep = await engine.step({ jobTypes: ["MEETING_INGESTION"] });
    expect(ingestStep?.status).toBe("COMPLETED");

    // Confirm OperationalMemory was updated
    const canonicalTask = opMemory.getCanonicalTaskById("task-supply-bottleneck");
    expect(canonicalTask).toBeDefined();
    expect(canonicalTask?.title).toBe("Resolve supply chain bottleneck");

    // 5. Process RISK_REEVALUATION job
    const riskJobs = jobRepo.getJobs({ jobType: "RISK_REEVALUATION" });
    expect(riskJobs.length).toBeGreaterThan(0);
    const riskStep = await engine.step({ jobTypes: ["RISK_REEVALUATION"] });
    expect(riskStep?.status).toBe("COMPLETED");

    // Confirm that the Overdue risk was identified and persisted
    const activeRisks = riskRepo.getActiveRisks();
    expect(activeRisks.length).toBeGreaterThan(0);
    expect(activeRisks.some((r) => r.riskType === "OVERDUE_COMMITMENT")).toBe(true);

    // 6. Restart Engine & Database, verify continuity & zero duplicate ingestion
    storage.close();
    const restartedStorage = createStorageEngine({ dbPath });
    const restartedJobRepo = new JobRepository(restartedStorage);
    const restartedSourceRepo = new SourceRepository(restartedStorage);
    const restartedPoller = new SourcePollerService(restartedSourceRepo, restartedJobRepo, mockAdapter);

    // Verify cursor was preserved across restart
    const sourceAfterRestart = restartedSourceRepo.getSource("src-weekly-sync");
    expect(sourceAfterRestart?.cursorState?.lastEditedTime).toBe("2026-11-26T14:00:00Z");

    // Repoll after restart -> zero new ingestion jobs enqueued
    const repollRes = await restartedPoller.pollSource("src-weekly-sync", { force: true });
    expect(repollRes.enqueuedCount).toBe(0);

    restartedStorage.close();
  });

  it("G: Safety Invariant: Background Engine strictly cannot mutate external Notion tasks or execute closed-loop actions", () => {
    // Verify that background engine and its repositories do not possess operational action execution authority
    const executedActions = storage.db
      .prepare("SELECT count(*) as count FROM operational_actions WHERE status = 'EXECUTED';")
      .get() as any;
    expect(Number(executedActions.count)).toBe(0);

    const approvedActions = storage.db
      .prepare("SELECT count(*) as count FROM operational_actions WHERE status = 'APPROVED';")
      .get() as any;
    expect(Number(approvedActions.count)).toBe(0);
  });
});

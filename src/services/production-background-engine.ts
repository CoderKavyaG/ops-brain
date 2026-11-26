import path from "path";
import { StorageEngine } from "../storage/database.js";
import { JobRepository } from "../storage/job-repository.js";
import { SourceRepository } from "../storage/source-repository.js";
import { AuditLedger } from "../storage/audit-ledger.js";
import { ActionRepository } from "../storage/action-repository.js";
import { SlackInteractionRepository } from "../storage/slack-interaction-repository.js";
import { NotionSnapshotRepository } from "../storage/notion-snapshot-repository.js";
import { OperationalMemory } from "../storage/operational-memory.js";
import { RiskRepository } from "../storage/risk-repository.js";
import { OperationalRiskEngine } from "../engine/risk-engine.js";
import { SourcePollerService, MockSourceAdapter, NotionDatabaseSourceAdapter, type SourceAdapter } from "./source-poller-service.js";
import { ActionExecutionService } from "./action-execution-service.js";
import { NotionTaskReconciliationService } from "./notion-task-reconciliation-service.js";
import { NotionChangeDetector } from "../engine/notion-change-detector.js";
import {
  MockNotionActionAdapter,
  LiveNotionActionAdapter,
  type NotionActionAdapter,
} from "../integrations/notion/action-adapter.js";
import { NotionApiClient } from "../integrations/notion/client.js";
import { BackgroundEngine, type BackgroundEngineOptions } from "./background-engine.js";
import { BackgroundHealthService } from "./background-health-service.js";
import type { NotionMeetingIngester } from "../integrations/notion/meeting-ingester.js";
import type { OpsBrainWorkflowOrchestrator } from "../workflow/orchestrator.js";
import type { ProactiveDispatchService } from "./proactive-dispatch-service.js";

export interface ProductionBackgroundCompositionOptions {
  storage?: StorageEngine;
  dbPath?: string;
  actionAdapter?: NotionActionAdapter;
  sourceAdapter?: SourceAdapter;
  mockMode?: boolean;
  workerId?: string;
  concurrencyLimit?: number;
  leaseDurationMs?: number;
  jobTimeoutMs?: number;
  pollIntervalMs?: number;
  ingester?: NotionMeetingIngester | null;
  orchestrator?: OpsBrainWorkflowOrchestrator | null;
  riskEngine?: OperationalRiskEngine | null;
  proactiveDispatch?: ProactiveDispatchService | null;
  /**
   * For testing regression handling: allow testing incomplete composition
   */
  allowIncompleteComposition?: boolean;
}

export interface ProductionBackgroundServices {
  storage: StorageEngine;
  jobRepo: JobRepository;
  sourceRepo: SourceRepository;
  auditLedger: AuditLedger;
  actionRepo: ActionRepository;
  interactionRepo: SlackInteractionRepository;
  snapshotRepo: NotionSnapshotRepository;
  opMemory: OperationalMemory;
  riskRepo: RiskRepository;
  riskEngine: OperationalRiskEngine;
  actionAdapter: NotionActionAdapter;
  actionExecutionService: ActionExecutionService;
  taskReconciliationService: NotionTaskReconciliationService;
  changeDetector: NotionChangeDetector;
  sourcePoller: SourcePollerService;
  engine: BackgroundEngine;
  healthService: BackgroundHealthService;
}

/**
 * Composes all production services and repositories for the background daemon,
 * guaranteeing that action execution, audit ledger, and Slack interaction
 * repositories are wired correctly without missing dependencies.
 */
export function composeProductionBackgroundServices(
  options: ProductionBackgroundCompositionOptions = {}
): ProductionBackgroundServices {
  const storage =
    options.storage ??
    new StorageEngine({
      dbPath:
        options.dbPath ||
        process.env.OPS_BRAIN_DB_PATH ||
        path.join(process.cwd(), ".state", "ops-brain.sqlite"),
    });

  const jobRepo = new JobRepository(storage);
  const sourceRepo = new SourceRepository(storage);
  const auditLedger = new AuditLedger(storage);
  const actionRepo = new ActionRepository(storage);
  const interactionRepo = new SlackInteractionRepository(storage);
  const snapshotRepo = new NotionSnapshotRepository(storage);
  const opMemory = new OperationalMemory(storage);
  const riskRepo = new RiskRepository(storage.db);

  const riskEngine = options.riskEngine ?? new OperationalRiskEngine(opMemory, riskRepo);

  // AUD-M4.2-007: Fail-closed production adapter resolution
  let actionAdapter: NotionActionAdapter;
  if (options.actionAdapter) {
    actionAdapter = options.actionAdapter;
  } else if (process.env.NOTION_API_KEY) {
    const notionClient = new NotionApiClient({ apiKey: process.env.NOTION_API_KEY });
    actionAdapter = new LiveNotionActionAdapter(notionClient, false); // strictly read-only
  } else if (options.mockMode || process.env.NODE_ENV === "test") {
    actionAdapter = new MockNotionActionAdapter();
  } else {
    throw new Error(
      "Missing NOTION_API_KEY for production background engine composition. Provide NOTION_API_KEY, an explicit actionAdapter, or specify mockMode: true."
    );
  }

  let sourceAdapter: SourceAdapter;
  if (options.sourceAdapter) {
    sourceAdapter = options.sourceAdapter;
  } else if (process.env.NOTION_API_KEY) {
    const notionClient = new NotionApiClient({ apiKey: process.env.NOTION_API_KEY });
    sourceAdapter = new NotionDatabaseSourceAdapter(notionClient);
  } else if (options.mockMode || process.env.NODE_ENV === "test") {
    sourceAdapter = new MockSourceAdapter();
  } else {
    throw new Error(
      "Missing NOTION_API_KEY for production background engine source adapter. Provide NOTION_API_KEY, an explicit sourceAdapter, or specify mockMode: true."
    );
  }

  const changeDetector = new NotionChangeDetector();

  const actionExecutionService = new ActionExecutionService(
    actionRepo,
    opMemory,
    riskRepo,
    actionAdapter,
    auditLedger
  );

  const sourcePoller = new SourcePollerService(sourceRepo, jobRepo, sourceAdapter, auditLedger);

  const taskReconciliationService = new NotionTaskReconciliationService(
    storage,
    opMemory,
    snapshotRepo,
    actionRepo,
    actionAdapter,
    auditLedger,
    sourceRepo,
    jobRepo,
    riskEngine,
    changeDetector
  );

  const engineOptions: BackgroundEngineOptions = {
    workerId: options.workerId,
    concurrencyLimit: options.concurrencyLimit,
    leaseDurationMs: options.leaseDurationMs,
    jobTimeoutMs: options.jobTimeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    actionExecutionService,
    taskReconciliationService,
    interactionRepo,
    actionRepo,
    requireActionExecution: !options.allowIncompleteComposition,
  };

  const engine = new BackgroundEngine(
    jobRepo,
    sourceRepo,
    sourcePoller,
    options.ingester ?? null,
    options.orchestrator ?? null,
    riskEngine,
    options.proactiveDispatch ?? null,
    auditLedger,
    engineOptions
  );

  if (!options.allowIncompleteComposition && !engine.hasActionExecutionConfigured()) {
    throw new Error(
      "Production background engine composition failure: Action execution dependencies (ActionExecutionService, SlackInteractionRepository, ActionRepository) must all be registered."
    );
  }

  const healthService = new BackgroundHealthService(jobRepo, sourceRepo);

  return {
    storage,
    jobRepo,
    sourceRepo,
    auditLedger,
    actionRepo,
    interactionRepo,
    snapshotRepo,
    opMemory,
    riskRepo,
    riskEngine,
    actionAdapter,
    actionExecutionService,
    taskReconciliationService,
    changeDetector,
    sourcePoller,
    engine,
    healthService,
  };
}

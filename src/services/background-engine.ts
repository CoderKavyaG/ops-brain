import crypto from "crypto";
import type { JobRepository } from "../storage/job-repository.js";
import type { SourceRepository } from "../storage/source-repository.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { SourcePollerService } from "./source-poller-service.js";
import type { NotionMeetingIngester } from "../integrations/notion/meeting-ingester.js";
import type { OpsBrainWorkflowOrchestrator } from "../workflow/orchestrator.js";
import type { OperationalRiskEngine } from "../engine/risk-engine.js";
import type { ProactiveDispatchService } from "./proactive-dispatch-service.js";
import type { ActionExecutionService } from "./action-execution-service.js";
import type { NotionTaskReconciliationService } from "./notion-task-reconciliation-service.js";
import type { SlackInteractionRepository } from "../storage/slack-interaction-repository.js";
import type { ActionRepository } from "../storage/action-repository.js";
import type {
  BackgroundJob,
  BackgroundJobRun,
  BackgroundWorker,
  BackgroundJobType,
  MonitoredSource,
} from "../contracts/background-jobs.js";
import { OperationalEventCoordinator } from "./operational-event-coordinator.js";

export type JobHandler = (job: BackgroundJob) => Promise<{ success: boolean; result?: unknown; error?: string }>;

export interface BackgroundEngineOptions {
  workerId?: string;
  concurrencyLimit?: number;
  leaseDurationMs?: number;
  jobTimeoutMs?: number;
  pollIntervalMs?: number;
  eventCoordinator?: OperationalEventCoordinator;
  actionExecutionService?: ActionExecutionService | null;
  taskReconciliationService?: NotionTaskReconciliationService | null;
  interactionRepo?: SlackInteractionRepository | null;
  actionRepo?: ActionRepository | null;
  requireActionExecution?: boolean;
}

export class BackgroundEngine {
  private readonly workerId: string;
  private readonly concurrencyLimit: number;
  private readonly leaseDurationMs: number;
  private readonly jobTimeoutMs: number;
  private readonly eventCoordinator: OperationalEventCoordinator | null;
  private actionExecutionService: ActionExecutionService | null;
  private taskReconciliationService: NotionTaskReconciliationService | null;
  private interactionRepo: SlackInteractionRepository | null;
  private actionRepo: ActionRepository | null;
  private readonly handlers: Map<BackgroundJobType, JobHandler> = new Map();
  private isRunning = false;
  private isShuttingDown = false;
  private activeJobsCount = 0;
  private loopTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly jobRepo: JobRepository,
    private readonly sourceRepo: SourceRepository,
    private readonly sourcePoller: SourcePollerService,
    private readonly ingester: NotionMeetingIngester | null = null,
    private readonly orchestrator: OpsBrainWorkflowOrchestrator | null = null,
    private readonly riskEngine: OperationalRiskEngine | null = null,
    private readonly proactiveDispatch: ProactiveDispatchService | null = null,
    private readonly auditLedger: AuditLedger | null = null,
    options: BackgroundEngineOptions = {}
  ) {
    this.workerId = options.workerId ?? `worker-${crypto.randomUUID().slice(0, 8)}`;
    this.concurrencyLimit = options.concurrencyLimit ?? 2;
    this.leaseDurationMs = options.leaseDurationMs ?? 5 * 60 * 1000;
    this.jobTimeoutMs = options.jobTimeoutMs ?? 30000;
    this.eventCoordinator =
      options.eventCoordinator ?? new OperationalEventCoordinator(this.sourceRepo, this.jobRepo, this.auditLedger);
    this.actionExecutionService = options.actionExecutionService ?? null;
    this.taskReconciliationService = options.taskReconciliationService ?? null;
    this.interactionRepo = options.interactionRepo ?? null;
    this.actionRepo = options.actionRepo ?? null;

    if (options.requireActionExecution && !this.hasActionExecutionConfigured()) {
      throw new Error(
        "BackgroundEngine initialization failed: requireActionExecution is true but ActionExecutionService, SlackInteractionRepository, or ActionRepository is missing."
      );
    }

    this.registerDefaultHandlers();
  }

  hasHandler(type: BackgroundJobType): boolean {
    return this.handlers.has(type);
  }

  hasActionExecutionConfigured(): boolean {
    return Boolean(this.actionExecutionService && this.interactionRepo && this.actionRepo);
  }

  getActionExecutionService(): ActionExecutionService | null {
    return this.actionExecutionService;
  }

  getTaskReconciliationService(): NotionTaskReconciliationService | null {
    return this.taskReconciliationService;
  }

  setTaskReconciliationService(service: NotionTaskReconciliationService): void {
    this.taskReconciliationService = service;
  }

  getInteractionRepo(): SlackInteractionRepository | null {
    return this.interactionRepo;
  }

  getActionRepo(): ActionRepository | null {
    return this.actionRepo;
  }

  setActionExecutionService(
    service: ActionExecutionService,
    interactionRepo?: SlackInteractionRepository,
    actionRepo?: ActionRepository
  ): void {
    this.actionExecutionService = service;
    if (interactionRepo) this.interactionRepo = interactionRepo;
    if (actionRepo) this.actionRepo = actionRepo;
  }

  getWorkerId(): string {
    return this.workerId;
  }

  getActiveJobsCount(): number {
    return this.activeJobsCount;
  }

  registerHandler(type: BackgroundJobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  private registerDefaultHandlers(): void {
    // 1. SOURCE_POLL Handler
    this.handlers.set("SOURCE_POLL", async (job) => {
      const sourceId = job.payload.sourceId as string;
      const force = Boolean(job.payload.forceFullScan);
      const res = await this.sourcePoller.pollSource(sourceId, { force });
      return { success: res.polled, result: res, error: res.error };
    });

    // 2. MEETING_INGESTION Handler
    this.handlers.set("MEETING_INGESTION", async (job) => {
      const pageId = job.payload.pageId as string;
      const sourceId = job.payload.sourceId as string;

      if (!this.ingester && !this.orchestrator) {
        return { success: false, error: "No meeting ingester or orchestrator configured on background engine." };
      }

      if (this.ingester) {
        const ingestionResult = await this.ingester.ingestMeeting(pageId);
        if (ingestionResult.status !== "SUCCESS") {
          const errMsg = ingestionResult.diagnostics?.[0]?.message ?? `Ingestion failed with status ${ingestionResult.status}`;
          return { success: false, error: errMsg };
        }

        if (this.orchestrator && ingestionResult.meetingInput) {
          await this.orchestrator.runWorkflow({ directMeetingInput: ingestionResult.meetingInput });
        }

        // Emit INGESTION_COMPLETED event
        this.sourceRepo.appendOperationalEvent({
          eventType: "INGESTION_COMPLETED",
          aggregateId: pageId,
          payload: {
            pageId,
            sourceId,
            status: ingestionResult.status,
            completedAt: new Date().toISOString(),
          },
          dedupKey: `evt:ingest-comp:${pageId}:${Date.now()}`,
        });

        // Enqueue Debounced Risk Re-evaluation Job
        this.enqueueDebouncedRiskReevaluation("Ingestion completed for meeting " + pageId);

        return { success: true, result: ingestionResult };
      }

      return { success: true };
    });

    // 3. RISK_REEVALUATION Handler
    this.handlers.set("RISK_REEVALUATION", async (job) => {
      if (!this.riskEngine) {
        return { success: true, result: "RiskEngine not registered; skipped." };
      }

      const asOfDate = (job.payload.asOfDate as string) ?? new Date().toISOString();
      const evalResult = this.riskEngine.evaluateRisks({ asOfDate, persist: true });

      // Emit RISK_REEVALUATION_COMPLETED event
      this.sourceRepo.appendOperationalEvent({
        eventType: "RISK_REEVALUATION_COMPLETED",
        aggregateId: `risk-eval-${Date.now()}`,
        payload: {
          totalEvaluated: evalResult.totalEvaluatedRisks,
          newRisksCount: evalResult.newRisksCount,
          resolvedRisksCount: evalResult.resolvedRisksCount,
          activeRisksCount: evalResult.activeRisks.length,
          completedAt: new Date().toISOString(),
        },
      });

      // Downstream: Trigger proactive notification dispatch if new risks detected
      if (this.proactiveDispatch && evalResult.activeRisks.length > 0) {
        try {
          await this.proactiveDispatch.dispatchApproved({ asOfDate });
        } catch {}
      }

      return { success: true, result: evalResult };
    });

    // 4. ACTION_EXECUTION Handler
    this.handlers.set("ACTION_EXECUTION", async (job) => {
      const actionId = job.payload.actionId as string;
      const interactionId = job.payload.interactionId as string | undefined;
      const actorId = (job.payload.actorId as string) ?? "SYSTEM";

      if (!this.actionExecutionService) {
        return { success: false, error: "ActionExecutionService not registered on background engine." };
      }

      if (interactionId && this.interactionRepo) {
        this.interactionRepo.updateInteractionState(interactionId, "EXECUTING");
      }

      const execOutcome = await this.actionExecutionService.executeAction(actionId, {
        actorId,
        correlationId: interactionId ?? job.id,
      });

      if (interactionId && this.interactionRepo) {
        const finalAction = this.actionRepo ? this.actionRepo.getAction(actionId) : null;
        const finalState =
          finalAction && (finalAction.status === "VERIFIED" || finalAction.status === "EXECUTED")
            ? "VERIFIED"
            : finalAction?.status === "RECONCILIATION_REQUIRED"
            ? "RECONCILIATION_REQUIRED"
            : "FAILED";

        this.interactionRepo.updateInteractionState(
          interactionId,
          finalState,
          { executionResult: execOutcome },
          execOutcome.error
        );
      }

      return {
        success: execOutcome.success,
        result: execOutcome,
        error: execOutcome.error,
      };
    });

    // 5. NOTION_TASK_SYNC Handler
    this.handlers.set("NOTION_TASK_SYNC", async (job) => {
      if (!this.taskReconciliationService) {
        return { success: false, error: "NotionTaskReconciliationService not registered on background engine." };
      }

      const pageId = job.payload.pageId as string;
      const canonicalTaskId = job.payload.canonicalTaskId as string | undefined;
      const sourceId = job.payload.sourceId as string | undefined;
      const isArchived = Boolean(job.payload.isArchived);

      try {
        const fencing = job.claimToken
          ? {
              jobId: job.id,
              workerId: this.workerId,
              claimToken: job.claimToken,
            }
          : undefined;

        const res = await this.taskReconciliationService.reconcilePage(pageId, {
          canonicalTaskId,
          sourceId,
          isArchived,
          fencing,
        });
        return { success: true, result: res };
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        return { success: false, error: errorMsg };
      }
    });
  }

  /**
   * Enqueues a debounced risk re-evaluation job to prevent evaluation storms.
   */
  enqueueDebouncedRiskReevaluation(triggerReason: string, delayMs = 2000): void {
    const runAt = new Date(Date.now() + delayMs).toISOString();
    // Coalesce within 10-second bucket
    const bucket = Math.floor(Date.now() / 10000);
    const idempotencyKey = `job:risk-eval:bucket-${bucket}`;

    this.jobRepo.enqueueJob({
      jobType: "RISK_REEVALUATION",
      payload: { triggerReason, asOfDate: new Date().toISOString() },
      priority: 30,
      runAt,
      idempotencyKey,
    });
  }

  /**
   * Performs a single execution step: claims an available job and processes it.
   * Useful for deterministic testing without background loops.
   */
  async step(options: { nowIso?: string; jobTypes?: BackgroundJobType[] } = {}): Promise<BackgroundJob | null> {
    if (this.isShuttingDown) return null;

    const job = this.jobRepo.claimNextJob({
      workerId: this.workerId,
      leaseDurationMs: this.leaseDurationMs,
      nowIso: options.nowIso,
      jobTypes: options.jobTypes,
    });

    if (!job) {
      return null;
    }

    await this.processJob(job, options.nowIso);
    return this.jobRepo.getJob(job.id);
  }

  /**
   * Processes a claimed background job with discrete attempt tracking and structured error handling.
   */
  private async processJob(job: BackgroundJob, nowIso?: string): Promise<void> {
    this.activeJobsCount++;
    const startedAt = nowIso ?? new Date().toISOString();
    const runId = `run-${crypto.randomUUID()}`;
    const startTime = Date.now();

    this.recordWorkerHeartbeat(job.id);

    const handler = this.handlers.get(job.jobType);
    if (!handler) {
      const errMsg = `No handler registered for job type: ${job.jobType}`;
      this.jobRepo.failJob(job.id, this.workerId, { code: "UNREGISTERED_JOB_TYPE", message: errMsg }, { nowIso });
      this.jobRepo.recordJobRun({
        id: runId,
        jobId: job.id,
        attemptNumber: job.attemptCount + 1,
        workerId: this.workerId,
        startedAt,
        completedAt: new Date().toISOString(),
        status: "FAILED",
        errorCode: "UNREGISTERED_JOB_TYPE",
        errorMessage: errMsg,
        durationMs: Date.now() - startTime,
      });
      this.activeJobsCount--;
      return;
    }

    try {
      // Execute handler with timeout safety
      const timeoutPromise = new Promise<{ success: false; error: string }>((_, reject) => {
        setTimeout(() => reject(new Error(`Job execution timed out after ${this.jobTimeoutMs}ms`)), this.jobTimeoutMs);
      });

      const outcome = await Promise.race([handler(job), timeoutPromise]);

      const completedAt = new Date().toISOString();
      const durationMs = Date.now() - startTime;

      if (outcome.success) {
        const completed = this.jobRepo.completeJob(job.id, this.workerId, {
          nowIso: completedAt,
          claimToken: job.claimToken ?? undefined,
        });
        this.jobRepo.recordJobRun({
          id: runId,
          jobId: job.id,
          attemptNumber: job.attemptCount + 1,
          workerId: this.workerId,
          startedAt,
          completedAt,
          status: completed ? "COMPLETED" : "FAILED",
          errorCode: completed ? null : "STALE_CLAIM_LOST",
          errorMessage: completed ? null : "Worker lease expired or was re-claimed by another worker",
          durationMs,
        });
      } else {
        const errorMsg = outcome.error ?? "Job handler reported failure";
        this.jobRepo.failJob(job.id, this.workerId, { code: "HANDLER_FAILURE", message: errorMsg }, { nowIso: completedAt });
        this.jobRepo.recordJobRun({
          id: runId,
          jobId: job.id,
          attemptNumber: job.attemptCount + 1,
          workerId: this.workerId,
          startedAt,
          completedAt,
          status: "FAILED",
          errorCode: "HANDLER_FAILURE",
          errorMessage: errorMsg,
          durationMs,
        });
      }
    } catch (err: unknown) {
      const completedAt = new Date().toISOString();
      const durationMs = Date.now() - startTime;
      const errorMsg = err instanceof Error ? err.message : String(err);

      this.jobRepo.failJob(job.id, this.workerId, { code: "UNCAUGHT_EXCEPTION", message: errorMsg }, { nowIso: completedAt });
      this.jobRepo.recordJobRun({
        id: runId,
        jobId: job.id,
        attemptNumber: job.attemptCount + 1,
        workerId: this.workerId,
        startedAt,
        completedAt,
        status: "FAILED",
        errorCode: "UNCAUGHT_EXCEPTION",
        errorMessage: errorMsg,
        durationMs,
      });
    } finally {
      this.activeJobsCount--;
      this.recordWorkerHeartbeat(null);
    }
  }

  /**
   * Recovers stale jobs whose lease has expired due to worker crashes or sudden process termination.
   */
  recoverStaleJobs(options: { cutoffIso?: string } = {}): {
    recoveredCount: number;
    deadLetterCount: number;
  } {
    const cutoff = options.cutoffIso ?? new Date().toISOString();
    const staleJobs = this.jobRepo.getStaleProcessingJobs(cutoff);
    let recoveredCount = 0;
    let deadLetterCount = 0;

    for (const job of staleJobs) {
      if (job.attemptCount >= job.maxAttempts) {
        this.jobRepo.recoverStaleJob(job.id, "DEAD_LETTER");
        deadLetterCount++;
      } else {
        this.jobRepo.recoverStaleJob(job.id, "RESET_TO_PENDING");
        recoveredCount++;
      }
    }

    return { recoveredCount, deadLetterCount };
  }

  /**
   * Registers a heartbeat for this worker.
   */
  recordWorkerHeartbeat(currentJobId: string | null = null): void {
    try {
      const now = new Date().toISOString();
      this.jobRepo.registerWorkerHeartbeat({
        id: this.workerId,
        status: this.isShuttingDown ? "STOPPED" : "ACTIVE",
        currentJobId,
        lastHeartbeatAt: now,
        startedAt: now,
        concurrencyLimit: this.concurrencyLimit,
        metadata: {
          activeJobsCount: this.activeJobsCount,
        },
      });
    } catch {
      // Safely ignore heartbeat failure if storage is closing/closed
    }
  }

  /**
   * Discovers enabled monitored sources that are currently due for polling based on schedule & jitter.
   */
  discoverDueSources(nowIso?: string): MonitoredSource[] {
    const now = nowIso ?? new Date().toISOString();
    const sources = this.sourceRepo.getSources({ isEnabled: true });
    const dueSources: MonitoredSource[] = [];

    for (const source of sources) {
      if (!source.lastSuccessfulPollAt) {
        dueSources.push(source);
        continue;
      }
      const intervalMs = source.pollingIntervalSeconds * 1000;
      const jitterMs = Math.floor(Math.random() * (source.jitterSeconds * 1000));
      const nextEligibleTime = new Date(source.lastSuccessfulPollAt).getTime() + intervalMs + jitterMs;
      if (new Date(now).getTime() >= nextEligibleTime) {
        dueSources.push(source);
      }
    }

    return dueSources;
  }

  /**
   * Automatically enqueues SOURCE_POLL background jobs for all due sources with deduplication.
   */
  enqueueDueSourcePollJobs(nowIso?: string): number {
    const now = nowIso ?? new Date().toISOString();
    const dueSources = this.discoverDueSources(now);
    let enqueued = 0;

    for (const source of dueSources) {
      // Slot bucket based on interval to deduplicate redundant enqueues during the same period
      const intervalMs = Math.max(1000, source.pollingIntervalSeconds * 1000);
      const slot = Math.floor(new Date(now).getTime() / intervalMs);
      const idempotencyKey = `job:poll:${source.id}:slot-${slot}`;

      this.jobRepo.enqueueJob({
        jobType: "SOURCE_POLL",
        payload: { sourceId: source.id },
        priority: 60, // Standard routine polling priority
        idempotencyKey,
        nowIso: now,
      });
      enqueued++;
    }

    return enqueued;
  }

  /**
   * Starts the continuous background polling and execution loop.
   */
  start(intervalMs = 1000): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.isShuttingDown = false;

    this.recordWorkerHeartbeat(null);

    const loop = async () => {
      if (!this.isRunning || this.isShuttingDown) return;

      try {
        // 1. Recover stale jobs on each iteration (crash recovery)
        this.recoverStaleJobs();

        // 2. Discover due sources and automatically enqueue SOURCE_POLL jobs
        this.enqueueDueSourcePollJobs();

        // 3. Process pending operational events
        if (this.eventCoordinator) {
          await this.eventCoordinator.processPendingEvents();
        }

        // 4. Fallback poll to ensure immediate coverage of active sources
        await this.sourcePoller.pollAllSources();

        // 5. Process eligible background jobs up to concurrency limit
        while (this.activeJobsCount < this.concurrencyLimit && this.isRunning) {
          const claimed = await this.step();
          if (!claimed) break;
        }

        this.recordWorkerHeartbeat(null);
      } catch {}

      if (this.isRunning && !this.isShuttingDown) {
        this.loopTimer = setTimeout(loop, intervalMs);
      }
    };

    this.loopTimer = setTimeout(loop, 10);
  }

  /**
   * Initiates graceful shutdown: stops claiming new jobs and waits for in-flight jobs to complete.
   */
  async stop(timeoutMs = 5000): Promise<void> {
    this.isShuttingDown = true;
    this.isRunning = false;

    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }

    const start = Date.now();
    while (this.activeJobsCount > 0 && Date.now() - start < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    this.recordWorkerHeartbeat(null);
  }
}

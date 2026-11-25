import type { JobRepository } from "../storage/job-repository.js";
import type { SourceRepository } from "../storage/source-repository.js";
import type {
  SystemHealthReport,
  SystemHealthClassification,
} from "../contracts/background-jobs.js";

export class BackgroundHealthService {
  constructor(
    private readonly jobRepo: JobRepository,
    private readonly sourceRepo: SourceRepository
  ) {}

  /**
   * Generates a comprehensive system health and observability report.
   */
  getHealthReport(options: { nowIso?: string; heartbeatTimeoutSeconds?: number } = {}): SystemHealthReport {
    const now = options.nowIso ?? new Date().toISOString();
    const heartbeatTimeout = options.heartbeatTimeoutSeconds ?? 120; // 2 minutes
    const heartbeatCutoff = new Date(new Date(now).getTime() - heartbeatTimeout * 1000).toISOString();

    // 1. Worker Summary
    const activeWorkers = this.jobRepo.getActiveWorkers(heartbeatCutoff);
    const totalCapacity = activeWorkers.reduce((acc, w) => acc + w.concurrencyLimit, 0);

    // 2. Queue Depth
    const queueDepth = this.jobRepo.getQueueDepth(now);

    // 3. Source Summary
    const sources = this.sourceRepo.getSources();
    let enabledSources = 0;
    let healthySources = 0;
    let degradedSources = 0;
    let unavailableSources = 0;
    let stalledSources = 0;

    const sourceDetails = sources.map((s) => {
      if (s.isEnabled) enabledSources++;
      if (s.healthStatus === "HEALTHY") healthySources++;
      else if (s.healthStatus === "DEGRADED") degradedSources++;
      else if (s.healthStatus === "UNAVAILABLE") unavailableSources++;

      // Stalled source check: enabled, has not polled within 3x interval
      const intervalMs = s.pollingIntervalSeconds * 1000;
      const lastPoll = s.lastPollAttemptAt ?? s.lastSuccessfulPollAt;
      let isStalled = false;
      if (s.isEnabled && lastPoll) {
        const elapsed = new Date(now).getTime() - new Date(lastPoll).getTime();
        if (elapsed > intervalMs * 3) {
          isStalled = true;
          stalledSources++;
        }
      }

      return {
        id: s.id,
        name: s.sourceName,
        type: s.sourceType,
        health: isStalled ? ("STALLED" as const) : s.healthStatus,
        lastSuccessfulPoll: s.lastSuccessfulPollAt,
        lastAttemptedPoll: s.lastPollAttemptAt,
        failureCount: s.consecutiveFailureCount,
        lastError: s.lastErrorMessage,
      };
    });

    // 4. Recent Failures
    const failedJobs = this.jobRepo.getJobs({ status: "FAILED", limit: 10 });
    const deadLetterJobs = this.jobRepo.getJobs({ status: "DEAD_LETTER", limit: 10 });
    const combinedFailures = [...deadLetterJobs, ...failedJobs].slice(0, 10).map((j) => ({
      jobId: j.id,
      jobType: j.jobType,
      errorCode: j.lastErrorCode,
      errorMessage: (j.lastErrorDetails?.message as string) ?? null,
      occurredAt: j.updatedAt,
    }));

    // 5. Determine Overall Health Status based on actual operational state
    let overallStatus: SystemHealthClassification = "HEALTHY";
    if (activeWorkers.length === 0) {
      // Engine is stopped or no active workers are alive
      if (queueDepth.stalled > 0 || queueDepth.pending > 0 || stalledSources > 0) {
        overallStatus = "UNAVAILABLE";
      } else {
        overallStatus = "STOPPED";
      }
    } else if (unavailableSources > 0 || queueDepth.deadLetter > 5) {
      overallStatus = "UNAVAILABLE";
    } else if (
      degradedSources > 0 ||
      queueDepth.stalled > 0 ||
      stalledSources > 0 ||
      queueDepth.deadLetter > 0 ||
      queueDepth.failed > 0
    ) {
      overallStatus = "DEGRADED";
    }

    return {
      generatedAt: now,
      overallStatus,
      workerSummary: {
        totalWorkers: activeWorkers.length,
        activeWorkers: activeWorkers.length,
        deadWorkers: 0,
        concurrencyCapacity: totalCapacity,
      },
      queueSummary: {
        pendingJobs: queueDepth.pending,
        processingJobs: queueDepth.processing,
        completedJobs: queueDepth.completed,
        failedJobs: queueDepth.failed,
        deadLetterJobs: queueDepth.deadLetter,
        stalledJobs: queueDepth.stalled,
      },
      sourceSummary: {
        totalSources: sources.length,
        enabledSources,
        healthySources,
        degradedSources,
        unavailableSources,
        stalledSources,
      },
      sources: sourceDetails,
      recentFailures: combinedFailures,
    };
  }
}

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { BackgroundEngine } from "../../src/services/background-engine.js";
import { BackgroundHealthService } from "../../src/services/background-health-service.js";
import { SourcePollerService, MockSourceAdapter } from "../../src/services/source-poller-service.js";

describe("JobRepository & BackgroundEngine (Milestone 3, Task M3.2)", () => {
  let storage: StorageEngine;
  let jobRepo: JobRepository;
  let sourceRepo: SourceRepository;
  let mockAdapter: MockSourceAdapter;
  let sourcePoller: SourcePollerService;
  let engine: BackgroundEngine;
  let healthService: BackgroundHealthService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    jobRepo = new JobRepository(storage);
    sourceRepo = new SourceRepository(storage);
    mockAdapter = new MockSourceAdapter();
    sourcePoller = new SourcePollerService(sourceRepo, jobRepo, mockAdapter);
    engine = new BackgroundEngine(jobRepo, sourceRepo, sourcePoller, null, null, null, null, null, {
      workerId: "test-worker-1",
      concurrencyLimit: 2,
    });
    healthService = new BackgroundHealthService(jobRepo, sourceRepo);
  });

  afterEach(async () => {
    await engine.stop();
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("1. Job Enqueueing & Idempotency", () => {
    it("enqueues background jobs with deterministic idempotency keys and prevents duplicates", () => {
      const job1 = jobRepo.enqueueJob({
        jobType: "RISK_REEVALUATION",
        payload: { triggerReason: "Routine check" },
      });

      expect(job1.id).toBeDefined();
      expect(job1.status).toBe("PENDING");
      expect(job1.attemptCount).toBe(0);

      // Enqueue with exact same type and payload
      const job2 = jobRepo.enqueueJob({
        jobType: "RISK_REEVALUATION",
        payload: { triggerReason: "Routine check" },
      });

      // Must return existing job without creating a duplicate!
      expect(job2.id).toBe(job1.id);
      expect(jobRepo.getJobs().length).toBe(1);
    });

    it("orders jobs by priority and run_at timestamp", () => {
      jobRepo.enqueueJob({
        id: "job-low-priority",
        jobType: "SOURCE_POLL",
        payload: { sourceId: "src-1" },
        priority: 80,
        runAt: "2026-11-26T10:00:00Z",
      });

      jobRepo.enqueueJob({
        id: "job-high-priority",
        jobType: "MEETING_INGESTION",
        payload: { pageId: "page-1" },
        priority: 10,
        runAt: "2026-11-26T10:00:00Z",
      });

      const claimed = jobRepo.claimNextJob({
        workerId: "worker-1",
        nowIso: "2026-11-26T10:00:00Z",
      });

      expect(claimed?.id).toBe("job-high-priority");
    });
  });

  describe("2. Atomic Worker Claiming & Concurrency", () => {
    it("atomically claims jobs and prevents two concurrent workers from claiming the same job", () => {
      const job = jobRepo.enqueueJob({
        jobType: "SOURCE_POLL",
        payload: { sourceId: "src-1" },
        runAt: "2026-11-26T10:00:00Z",
      });

      const claimA = jobRepo.claimNextJob({
        workerId: "worker-A",
        nowIso: "2026-11-26T10:00:00Z",
      });

      const claimB = jobRepo.claimNextJob({
        workerId: "worker-B",
        nowIso: "2026-11-26T10:00:00Z",
      });

      expect(claimA).not.toBeNull();
      expect(claimA?.id).toBe(job.id);
      expect(claimA?.claimedBy).toBe("worker-A");
      expect(claimA?.status).toBe("PROCESSING");

      // Worker B must receive null because job is already claimed
      expect(claimB).toBeNull();
    });
  });

  describe("3. Execution, Retries, Exponential Backoff & Dead-Lettering", () => {
    it("completes job successfully and logs execution run", async () => {
      engine.registerHandler("SYSTEM_HEALTH_CHECK", async () => {
        return { success: true, result: "All clear" };
      });

      const job = jobRepo.enqueueJob({
        jobType: "SYSTEM_HEALTH_CHECK",
        payload: { checkType: "ping" },
      });

      const processed = await engine.step();
      expect(processed?.id).toBe(job.id);
      expect(processed?.status).toBe("COMPLETED");

      const runs = jobRepo.getJobRuns(job.id);
      expect(runs.length).toBe(1);
      expect(runs[0].status).toBe("COMPLETED");
    });

    it("schedules retry with exponential backoff on retryable failure", async () => {
      engine.registerHandler("SOURCE_POLL", async () => {
        return { success: false, error: "Network timeout" };
      });

      const job = jobRepo.enqueueJob({
        jobType: "SOURCE_POLL",
        payload: { sourceId: "src-flake" },
        maxAttempts: 3,
        backoffBaseMs: 1000,
        backoffFactor: 2.0,
      });

      const processed = await engine.step();
      expect(processed?.id).toBe(job.id);
      expect(processed?.status).toBe("PENDING"); // Scheduled for retry
      expect(processed?.attemptCount).toBe(1);
      expect(new Date(processed?.runAt ?? 0).getTime()).toBeGreaterThan(Date.now());
    });

    it("moves job to DEAD_LETTER when maximum retry attempts are exhausted", async () => {
      engine.registerHandler("SOURCE_POLL", async () => {
        return { success: false, error: "Permanent 404 error" };
      });

      const job = jobRepo.enqueueJob({
        jobType: "SOURCE_POLL",
        payload: { sourceId: "src-bad" },
        maxAttempts: 1, // Only 1 attempt allowed
      });

      const processed = await engine.step();
      expect(processed?.id).toBe(job.id);
      expect(processed?.status).toBe("DEAD_LETTER");
      expect(processed?.lastErrorCode).toBe("HANDLER_FAILURE");
    });

    it("allows manual resurrection of DEAD_LETTER jobs via retryJob", () => {
      const job = jobRepo.enqueueJob({
        id: "job-dead-1",
        jobType: "SOURCE_POLL",
        payload: { sourceId: "src-dead" },
        maxAttempts: 1,
      });

      jobRepo.failJob("job-dead-1", "worker-1", { message: "Exhausted" });
      expect(jobRepo.getJob("job-dead-1")?.status).toBe("DEAD_LETTER");

      const resurrected = jobRepo.retryJob("job-dead-1");
      expect(resurrected).toBe(true);
      expect(jobRepo.getJob("job-dead-1")?.status).toBe("PENDING");
      expect(jobRepo.getJob("job-dead-1")?.attemptCount).toBe(0);
    });
  });

  describe("4. Crash Recovery & Stale Processing Leases", () => {
    it("recovers stale PROCESSING jobs whose lease expired due to worker crash", () => {
      const job = jobRepo.enqueueJob({
        id: "job-stale-1",
        jobType: "SOURCE_POLL",
        payload: { sourceId: "src-1" },
        runAt: "2026-11-26T10:00:00Z",
      });

      // Claim job with lease expiring at 10:05
      jobRepo.claimNextJob({
        workerId: "crashed-worker",
        leaseDurationMs: 5 * 60 * 1000,
        nowIso: "2026-11-26T10:00:00Z",
      });

      expect(jobRepo.getJob(job.id)?.status).toBe("PROCESSING");

      // Run recovery at 10:10 (after lease expiration)
      const outcome = engine.recoverStaleJobs({ cutoffIso: "2026-11-26T10:10:00Z" });
      expect(outcome.recoveredCount).toBe(1);

      // Job is safely reset to PENDING and unclaimed
      const recovered = jobRepo.getJob(job.id);
      expect(recovered?.status).toBe("PENDING");
      expect(recovered?.claimedBy).toBeNull();
    });
  });

  describe("5. Health & Observability Metrics", () => {
    it("computes accurate system health reports and queue metrics", () => {
      sourceRepo.registerSource({
        id: "src-healthy",
        sourceType: "MOCK_SOURCE",
        sourceName: "Team Notes",
        sourceConfig: {},
      });

      jobRepo.enqueueJob({ jobType: "SOURCE_POLL", payload: { sourceId: "src-healthy" } });

      engine.recordWorkerHeartbeat(null);

      const report = healthService.getHealthReport();
      expect(report.overallStatus).toBe("HEALTHY");
      expect(report.workerSummary.activeWorkers).toBeGreaterThan(0);
      expect(report.queueSummary.pendingJobs).toBe(1);
      expect(report.sourceSummary.totalSources).toBe(1);
      expect(report.sourceSummary.healthySources).toBe(1);
    });
  });
});

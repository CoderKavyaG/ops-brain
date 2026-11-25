import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { SourcePollerService, MockSourceAdapter } from "../../src/services/source-poller-service.js";

describe("SourcePollerService & Autonomous Ingestion Discovery (Milestone 3, Task M3.2)", () => {
  let storage: StorageEngine;
  let jobRepo: JobRepository;
  let sourceRepo: SourceRepository;
  let adapter: MockSourceAdapter;
  let poller: SourcePollerService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    jobRepo = new JobRepository(storage);
    sourceRepo = new SourceRepository(storage);
    adapter = new MockSourceAdapter();
    poller = new SourcePollerService(sourceRepo, jobRepo, adapter);

    sourceRepo.registerSource({
      id: "src-notion-meetings",
      sourceType: "MOCK_SOURCE",
      sourceName: "Engineering Weekly Syncs",
      sourceConfig: { pageSize: 10 },
      pollingIntervalSeconds: 60,
      jitterSeconds: 0,
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("1. Incremental Discovery & Cursor Checkpointing", () => {
    it("discovers new records and enqueues durable MEETING_INGESTION jobs", async () => {
      adapter.setSourceRecords("src-notion-meetings", [
        {
          pageId: "notion-meeting-1",
          title: "Architecture Alignment",
          lastEditedTime: "2026-11-26T09:00:00Z",
          sourceUrl: "https://notion.so/meet-1",
        },
      ]);

      const res = await poller.pollSource("src-notion-meetings", { force: true });
      expect(res.polled).toBe(true);
      expect(res.discoveredCount).toBe(1);
      expect(res.enqueuedCount).toBe(1);

      // Check enqueued background job
      const jobs = jobRepo.getJobs({ jobType: "MEETING_INGESTION" });
      expect(jobs.length).toBe(1);
      expect(jobs[0].payload.pageId).toBe("notion-meeting-1");
      expect(jobs[0].status).toBe("PENDING");

      // Verify cursor advancement
      const source = sourceRepo.getSource("src-notion-meetings");
      expect(source?.cursorState?.lastEditedTime).toBe("2026-11-26T09:00:00Z");
      expect(source?.healthStatus).toBe("HEALTHY");
      expect(source?.lastSuccessfulPollAt).toBeDefined();
    });

    it("fetches only newer records on subsequent incremental polls", async () => {
      // 1. First poll discovers meeting 1
      adapter.setSourceRecords("src-notion-meetings", [
        {
          pageId: "notion-meeting-1",
          title: "Meeting 1",
          lastEditedTime: "2026-11-26T09:00:00Z",
        },
      ]);
      await poller.pollSource("src-notion-meetings", { force: true });

      // 2. Second poll: meeting 1 unchanged, meeting 2 added with newer timestamp
      adapter.setSourceRecords("src-notion-meetings", [
        {
          pageId: "notion-meeting-1",
          title: "Meeting 1",
          lastEditedTime: "2026-11-26T09:00:00Z",
        },
        {
          pageId: "notion-meeting-2",
          title: "Meeting 2 (New)",
          lastEditedTime: "2026-11-26T10:00:00Z",
        },
      ]);

      const res2 = await poller.pollSource("src-notion-meetings", { force: true });
      expect(res2.discoveredCount).toBe(1); // Only meeting 2 discovered!
      expect(res2.enqueuedCount).toBe(1);

      const jobs = jobRepo.getJobs({ jobType: "MEETING_INGESTION" });
      expect(jobs.length).toBe(2);
      expect(jobs.map((j) => j.payload.pageId)).toContain("notion-meeting-2");

      // Cursor advanced to meeting 2
      const source = sourceRepo.getSource("src-notion-meetings");
      expect(source?.cursorState?.lastEditedTime).toBe("2026-11-26T10:00:00Z");
    });
  });

  describe("2. Poller Lease Lock Contention", () => {
    it("prevents duplicate concurrent polling using poller lease token", async () => {
      // Worker 1 acquires lease
      const acquired1 = sourceRepo.acquirePollerLease("src-notion-meetings", "lease-worker-1", 60000);
      expect(acquired1).toBe(true);

      // Worker 2 attempts poll
      const pollRes2 = await poller.pollSource("src-notion-meetings");
      expect(pollRes2.polled).toBe(false);
      expect(pollRes2.error).toContain("Could not acquire poller lease");
    });
  });

  describe("3. Error Backoff & Source Health Degradation", () => {
    it("degrades source health and logs error when adapter throws", async () => {
      adapter.simulateTimeout = true;

      const res = await poller.pollSource("src-notion-meetings", { force: true });
      expect(res.polled).toBe(false);
      expect(res.error).toContain("timeout");

      const source1 = sourceRepo.getSource("src-notion-meetings");
      expect(source1?.consecutiveFailureCount).toBe(1);

      // Second failure marks DEGRADED
      await poller.pollSource("src-notion-meetings", { force: true });
      const source2 = sourceRepo.getSource("src-notion-meetings");
      expect(source2?.consecutiveFailureCount).toBe(2);
      expect(source2?.healthStatus).toBe("DEGRADED");
    });

    it("recovers health status to HEALTHY when poll succeeds after failures", async () => {
      adapter.simulateTimeout = true;
      await poller.pollSource("src-notion-meetings", { force: true });
      await poller.pollSource("src-notion-meetings", { force: true });

      // Clear simulation failure
      adapter.simulateTimeout = false;
      const res = await poller.pollSource("src-notion-meetings", { force: true });
      expect(res.polled).toBe(true);

      const source = sourceRepo.getSource("src-notion-meetings");
      expect(source?.consecutiveFailureCount).toBe(0);
      expect(source?.healthStatus).toBe("HEALTHY");
    });
  });

  describe("4. Operational Event Emission", () => {
    it("emits SOURCE_RECORD_DISCOVERED events and deduplicates duplicate emissions", async () => {
      adapter.setSourceRecords("src-notion-meetings", [
        {
          pageId: "page-evt-1",
          title: "Strategic Sync",
          lastEditedTime: "2026-11-26T11:00:00Z",
        },
      ]);

      await poller.pollSource("src-notion-meetings", { force: true });

      const events = sourceRepo.getUnprocessedEvents();
      expect(events.length).toBe(1);
      expect(events[0].eventType).toBe("SOURCE_RECORD_DISCOVERED");
      expect(events[0].aggregateId).toBe("page-evt-1");
    });
  });
});

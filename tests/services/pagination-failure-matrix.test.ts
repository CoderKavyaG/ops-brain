import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { SourceRepository } from "../../src/storage/source-repository.js";
import { JobRepository } from "../../src/storage/job-repository.js";
import {
  SourcePollerService,
  NotionDatabaseSourceAdapter,
} from "../../src/services/source-poller-service.js";
import type { NotionApiClient } from "../../src/integrations/notion/client.js";

describe("Pagination Failure Matrix & Cursor Recovery (Scope 3 - TASK-M4.2.6.2)", () => {
  let tmpDir: string;
  let dbPath: string;
  let storage: StorageEngine;
  let sourceRepo: SourceRepository;
  let jobRepo: JobRepository;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pagination-matrix-"));
    dbPath = path.join(tmpDir, "pagination.db");
    storage = createStorageEngine({ dbPath });
    sourceRepo = new SourceRepository(storage);
    jobRepo = new JobRepository(storage);
  });

  afterEach(() => {
    storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("3.1 Correctly paginates across 25+ pages over 3 batches with MAX_PAGES = 10 boundary", async () => {
    // Generate 27 pages in mocked Notion DB
    const totalPages = 27;
    const allNotionPages = Array.from({ length: totalPages }, (_, i) => ({
      id: `page-${i + 1}`,
      properties: {
        Name: {
          type: "title",
          title: [{ plain_text: `Task Page ${i + 1}` }],
        },
      },
      last_edited_time: `2026-11-27T10:${String(i + 1).padStart(2, "0")}:00Z`,
      url: `https://notion.so/page-${i + 1}`,
    }));

    // Mock Notion API client with 10 pages per response
    const mockClient: NotionApiClient = {
      async queryDatabase(_dbId: string, params: any): Promise<any> {
        const startCursor = params?.start_cursor as string | undefined;
        let startIndex = 0;
        if (startCursor) {
          const match = startCursor.match(/cursor-after-(\d+)/);
          if (match) startIndex = parseInt(match[1], 10);
        }

        const pageSize = 1; // 1 page record per queryDatabase invocation
        const results = allNotionPages.slice(startIndex, startIndex + pageSize);
        const nextIndex = startIndex + pageSize;
        const hasMore = nextIndex < totalPages;

        return {
          results: results as any,
          has_more: hasMore,
          next_cursor: hasMore ? `cursor-after-${nextIndex}` : null,
        } as any;
      },
    } as any;

    const adapter = new NotionDatabaseSourceAdapter(mockClient);
    const poller = new SourcePollerService(sourceRepo, jobRepo, adapter);

    sourceRepo.registerSource({
      id: "source-notion-pages",
      sourceType: "NOTION_TASK_DATABASE",
      sourceName: "Task Database",
      sourceConfig: { databaseId: "db-25-pages", target: "TASKS" },
      pollingIntervalSeconds: 0,
      jitterSeconds: 0,
    });

    // Batch 1: Should consume 10 pages and anchor cursor
    const batch1 = await poller.pollSource("source-notion-pages", { force: true });
    expect(batch1.discoveredCount).toBe(10);
    expect(batch1.enqueuedCount).toBe(10);

    const cursor1 = sourceRepo.getSource("source-notion-pages")!.cursorState!;
    expect(cursor1.nextPaginationToken).toBe("cursor-after-10");

    // Batch 2: Should consume next 10 pages (pages 11-20)
    const batch2 = await poller.pollSource("source-notion-pages", { force: true });
    expect(batch2.discoveredCount).toBe(10);
    expect(batch2.enqueuedCount).toBe(10);

    const cursor2 = sourceRepo.getSource("source-notion-pages")!.cursorState!;
    expect(cursor2.nextPaginationToken).toBe("cursor-after-20");

    // Batch 3: Should consume remaining 7 pages (pages 21-27) and clear nextPaginationToken
    const batch3 = await poller.pollSource("source-notion-pages", { force: true });
    expect(batch3.discoveredCount).toBe(7);
    expect(batch3.enqueuedCount).toBe(7);

    const cursor3 = sourceRepo.getSource("source-notion-pages")!.cursorState!;
    expect(cursor3.nextPaginationToken).toBeNull();
    expect(cursor3.lastEditedTime).toBe(`2026-11-27T10:27:00Z`);

    // Verify all 27 jobs were enqueued
    const allJobs = jobRepo.getJobs({ limit: 100 });
    expect(allJobs).toHaveLength(27);
  });

  it("3.2 Safe recovery and idempotent retry when opaque continuation cursor expires", async () => {
    let callCount = 0;
    const mockClient: NotionApiClient = {
      async queryDatabase(_dbId: string, params: any): Promise<any> {
        callCount++;
        const startCursor = params?.start_cursor as string | undefined;

        if (startCursor === "cursor-expired-token") {
          const err = new Error("Invalid start_cursor or cursor expired in Notion API");
          (err as any).code = "invalid_start_cursor";
          (err as any).status = 400;
          throw err;
        }

        return {
          results: [
            {
              id: "page-recovered-1",
              properties: { Name: { type: "title", title: [{ plain_text: "Recovered Page" }] } },
              last_edited_time: "2026-11-27T10:05:00Z",
            },
          ] as any,
          has_more: false,
          next_cursor: null,
        } as any;
      },
    } as any;

    const adapter = new NotionDatabaseSourceAdapter(mockClient);
    const poller = new SourcePollerService(sourceRepo, jobRepo, adapter);

    sourceRepo.registerSource({
      id: "source-expired-cursor",
      sourceType: "NOTION_TASK_DATABASE",
      sourceName: "Task Database",
      sourceConfig: { databaseId: "db-expired", target: "TASKS" },
      pollingIntervalSeconds: 0,
      jitterSeconds: 0,
      cursorState: {
        lastEditedTime: "2026-11-27T10:00:00Z",
        nextPaginationToken: "cursor-expired-token", // Expired token
      },
    });

    // Poller should detect expired cursor, fall back to anchored lastEditedTime without start_cursor,
    // and successfully recover!
    const res = await poller.pollSource("source-expired-cursor", { force: true });
    expect(res.polled).toBe(true);
    expect(res.discoveredCount).toBe(1);
    expect(res.enqueuedCount).toBe(1);

    const finalCursor = sourceRepo.getSource("source-expired-cursor")!.cursorState!;
    expect(finalCursor.nextPaginationToken).toBeNull();
    expect(finalCursor.lastEditedTime).toBe("2026-11-27T10:05:00Z");
  });

  it("3.3 Simulated mid-pagination failure on page 11 rolls back and does not advance cursor", async () => {
    let callCount = 0;
    const mockClient: NotionApiClient = {
      async queryDatabase(_dbId: string, _params: any): Promise<any> {
        callCount++;
        if (callCount === 1) {
          return {
            results: [{ id: "page-1", properties: {}, last_edited_time: "2026-11-27T10:01:00Z" }] as any,
            has_more: true,
            next_cursor: "cursor-page-2",
          } as any;
        }
        // Failure on page 2
        throw new Error("Notion 503 Service Unavailable");
      },
    } as any;

    const adapter = new NotionDatabaseSourceAdapter(mockClient);
    const poller = new SourcePollerService(sourceRepo, jobRepo, adapter);

    sourceRepo.registerSource({
      id: "source-fail-page-2",
      sourceType: "NOTION_TASK_DATABASE",
      sourceName: "Task Database",
      sourceConfig: { databaseId: "db-fail-2", target: "TASKS" },
      pollingIntervalSeconds: 0,
      jitterSeconds: 0,
      cursorState: {
        lastEditedTime: "2026-11-27T10:00:00Z",
      },
    });

    const res = await poller.pollSource("source-fail-page-2", { force: true });
    expect(res.polled).toBe(false);
    expect(res.error).toContain("503");

    // Cursor state must NOT have advanced
    const cursor = sourceRepo.getSource("source-fail-page-2")!.cursorState!;
    expect(cursor.lastEditedTime).toBe("2026-11-27T10:00:00Z");
    expect(cursor.nextPaginationToken).toBeUndefined();

    // 0 jobs enqueued due to atomic rollback
    expect(jobRepo.getJobs({ limit: 10 })).toHaveLength(0);
  });
});

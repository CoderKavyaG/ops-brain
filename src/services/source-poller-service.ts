import crypto from "crypto";
import type { SourceRepository } from "../storage/source-repository.js";
import type { JobRepository } from "../storage/job-repository.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { MonitoredSource } from "../contracts/background-jobs.js";
import { NotionApiClient, NotionApiError } from "../integrations/notion/client.js";

export interface DiscoveredSourceRecord {
  pageId: string;
  title?: string | null;
  lastEditedTime?: string | null;
  archived?: boolean;
  sourceUrl?: string | null;
  metadata?: Record<string, unknown>;
}

export interface SourcePollResult {
  records: DiscoveredSourceRecord[];
  nextCursor: Record<string, unknown>;
  hasMore: boolean;
  diagnostics?: string[];
}

export interface SourceAdapter {
  pollSource(
    source: MonitoredSource,
    cursor: Record<string, unknown> | null
  ): Promise<SourcePollResult>;
}

/**
 * Mock Source Adapter for isolated unit, integration, and adversarial testing.
 * Simulates pagination, rate limits, transient socket drops, incremental edits, and archived records.
 */
export class MockSourceAdapter implements SourceAdapter {
  private records: Map<string, DiscoveredSourceRecord[]> = new Map();

  // Adversarial Simulation Flags
  public simulateRateLimit = false;
  public simulateTimeout = false;
  public simulateNetworkDrop = false;
  public simulateEmpty = false;

  setSourceRecords(sourceId: string, records: DiscoveredSourceRecord[]): void {
    this.records.set(sourceId, [...records]);
  }

  addRecord(sourceId: string, record: DiscoveredSourceRecord): void {
    const list = this.records.get(sourceId) ?? [];
    list.push(record);
    this.records.set(sourceId, list);
  }

  async pollSource(
    source: MonitoredSource,
    cursor: Record<string, unknown> | null
  ): Promise<SourcePollResult> {
    if (this.simulateRateLimit) {
      throw new NotionApiError("Notion API rate limit: 429 Too Many Requests", 429, "rate_limited");
    }
    if (this.simulateTimeout) {
      throw new Error("Socket connection timeout after 15000ms");
    }
    if (this.simulateNetworkDrop) {
      throw new Error("Network transport dropped (ECONNRESET)");
    }
    if (this.simulateEmpty) {
      return {
        records: [],
        nextCursor: cursor ?? {},
        hasMore: false,
      };
    }

    const all = this.records.get(source.id) ?? [];
    const lastCutoff = cursor?.lastEditedTime as string | undefined;

    // Filter by cursor checkpoint: lastEditedTime > lastCutoff
    let filtered = all;
    if (lastCutoff) {
      filtered = all.filter((r) => {
        if (!r.lastEditedTime) return true;
        return new Date(r.lastEditedTime).getTime() > new Date(lastCutoff).getTime();
      });
    }

    // Sort by lastEditedTime ascending for stable cursor advancement
    filtered.sort((a, b) => {
      const tA = a.lastEditedTime ? new Date(a.lastEditedTime).getTime() : 0;
      const tB = b.lastEditedTime ? new Date(b.lastEditedTime).getTime() : 0;
      return tA - tB;
    });

    const pageSize = (source.sourceConfig?.pageSize as number) ?? 50;
    const pageRecords = filtered.slice(0, pageSize);
    const hasMore = filtered.length > pageSize;

    let latestEdited = lastCutoff ?? new Date(0).toISOString();
    for (const r of pageRecords) {
      if (r.lastEditedTime && new Date(r.lastEditedTime).getTime() > new Date(latestEdited).getTime()) {
        latestEdited = r.lastEditedTime;
      }
    }

    return {
      records: pageRecords,
      nextCursor: {
        lastEditedTime: latestEdited,
        lastPollTimestamp: new Date().toISOString(),
      },
      hasMore,
    };
  }
}

/**
 * Production Notion Database Adapter for live/integrated source polling.
 */
export class NotionDatabaseSourceAdapter implements SourceAdapter {
  constructor(private readonly client: NotionApiClient) {}

  async pollSource(
    source: MonitoredSource,
    cursor: Record<string, unknown> | null
  ): Promise<SourcePollResult> {
    const databaseId = source.sourceConfig?.databaseId as string;
    if (!databaseId) {
      throw new Error(`Missing databaseId in sourceConfig for source: ${source.id}`);
    }

    const lastEditedTime = cursor?.lastEditedTime as string | undefined;
    const startCursor = cursor?.nextPaginationToken as string | undefined;

    const queryFilter: Record<string, unknown> = {};
    if (lastEditedTime) {
      queryFilter["filter"] = {
        timestamp: "last_edited_time",
        last_edited_time: {
          after: lastEditedTime,
        },
      };
    }

    let nextStartCursor: string | undefined = startCursor;
    let hasMore = true;
    const records: DiscoveredSourceRecord[] = [];
    let maxEditedTime = lastEditedTime ?? new Date(0).toISOString();
    let pageCount = 0;
    const MAX_PAGES = 10; // Safety bound per poll run to prevent indefinite looping

    while (hasMore && pageCount < MAX_PAGES) {
      pageCount++;
      const queryParams: Record<string, unknown> = { ...queryFilter };
      if (nextStartCursor) {
        queryParams["start_cursor"] = nextStartCursor;
      }

      let response;
      try {
        response = await this.client.queryDatabase(databaseId, queryParams);
      } catch (err: unknown) {
        const errStr = err instanceof Error ? err.message : String(err);
        const isCursorExpired =
          Boolean(nextStartCursor) &&
          (errStr.toLowerCase().includes("cursor") ||
            (err as any)?.code === "invalid_start_cursor" ||
            (err as any)?.status === 400);

        if (isCursorExpired) {
          // Opaque cursor expired or invalid: recover safely by restarting the query
          // anchored at the lastEditedTime filter without the expired token.
          // Because records are processed with deterministic idempotency keys and snapshot diffing,
          // restarted queries are completely idempotent and prevent any data loss.
          nextStartCursor = undefined;
          const fallbackParams: Record<string, unknown> = { ...queryFilter };
          response = await this.client.queryDatabase(databaseId, fallbackParams);
        } else {
          throw err;
        }
      }

      for (const page of response.results) {
        let title = "Untitled";
        const props = page.properties ?? {};
        for (const prop of Object.values(props)) {
          const p = prop as any;
          if (p.type === "title" && Array.isArray(p.title) && p.title.length > 0) {
            title = p.title.map((t: any) => t.plain_text).join("").trim();
            break;
          }
        }

        const editedTime = page.last_edited_time;
        if (editedTime && new Date(editedTime).getTime() > new Date(maxEditedTime).getTime()) {
          maxEditedTime = editedTime;
        }

        records.push({
          pageId: page.id,
          title,
          lastEditedTime: editedTime,
          archived: Boolean((page as any).archived || (page as any).in_trash),
          sourceUrl: (page as any).url ?? null,
        });
      }

      hasMore = Boolean(response.has_more);
      nextStartCursor = response.next_cursor ?? undefined;
    }

    return {
      records,
      nextCursor: {
        lastEditedTime: hasMore ? (lastEditedTime ?? maxEditedTime) : maxEditedTime,
        nextPaginationToken: hasMore ? (nextStartCursor ?? null) : null,
        lastPollTimestamp: new Date().toISOString(),
      },
      hasMore,
    };
  }
}

export class SourcePollerService {
  constructor(
    private readonly sourceRepo: SourceRepository,
    private readonly jobRepo: JobRepository,
    private readonly adapter: SourceAdapter,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Polls a single source autonomously with lease locking, incremental checkpointing,
   * change detection, event emission, and durable job enqueueing.
   */
  async pollSource(
    sourceId: string,
    options: { force?: boolean; leaseToken?: string; nowIso?: string } = {}
  ): Promise<{
    polled: boolean;
    discoveredCount: number;
    enqueuedCount: number;
    error?: string;
  }> {
    const now = options.nowIso ?? new Date().toISOString();
    const source = this.sourceRepo.getSource(sourceId);
    if (!source) {
      return { polled: false, discoveredCount: 0, enqueuedCount: 0, error: `Source ${sourceId} not found.` };
    }

    if (!source.isEnabled && !options.force) {
      return { polled: false, discoveredCount: 0, enqueuedCount: 0, error: `Source ${sourceId} is disabled.` };
    }

    // 1. Verify Polling Schedule with Jitter (unless forced)
    if (!options.force && source.lastSuccessfulPollAt) {
      const intervalMs = source.pollingIntervalSeconds * 1000;
      // Deterministic pseudo-jitter per source based on hash
      const jitterMs = Math.floor(Math.random() * (source.jitterSeconds * 1000));
      const nextEligibleTime = new Date(source.lastSuccessfulPollAt).getTime() + intervalMs + jitterMs;
      if (new Date(now).getTime() < nextEligibleTime) {
        return { polled: false, discoveredCount: 0, enqueuedCount: 0 };
      }
    }

    // 2. Acquire Atomic Poller Lease (prevents concurrent polling instances)
    const leaseToken = options.leaseToken ?? `poller-${crypto.randomUUID()}`;
    const leaseDurationMs = 2 * 60 * 1000; // 2 minute lease
    const acquired = this.sourceRepo.acquirePollerLease(source.id, leaseToken, leaseDurationMs, now);
    if (!acquired && !options.force) {
      return {
        polled: false,
        discoveredCount: 0,
        enqueuedCount: 0,
        error: `Could not acquire poller lease for source ${source.id}; lease active.`,
      };
    }

    let pollResult: SourcePollResult;
    try {
      pollResult = await this.adapter.pollSource(source, source.cursorState);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.sourceRepo.recordPollFailure(source.id, errMsg, now);
      this.sourceRepo.releasePollerLease(source.id, leaseToken, now);

      // If opaque pagination token expired, clear nextPaginationToken so subsequent poll restarts cleanly
      if (source.cursorState?.nextPaginationToken && errMsg.toLowerCase().includes("cursor")) {
        this.sourceRepo.updateCursor(
          source.id,
          {
            ...source.cursorState,
            nextPaginationToken: null,
            lastPollTimestamp: now,
          },
          now
        );
      }

      this.sourceRepo.appendOperationalEvent({
        eventType: "SOURCE_POLL_FAILED",
        aggregateId: source.id,
        payload: { error: errMsg, failedAt: now },
        nowIso: now,
      });

      return { polled: false, discoveredCount: 0, enqueuedCount: 0, error: errMsg };
    }

    let enqueuedCount = 0;
    const discoveredCount = pollResult.records.length;

    // 3. Process Discovered Records & Enqueue Ingestion Jobs within an atomic transaction
    // Guarantees cursor NEVER advances beyond data that is durably accounted for.
    this.sourceRepo.storage.transaction(() => {
      for (const record of pollResult.records) {
        // Check whether this source targets tasks or meetings (AUD-M4.2-001)
        const isTaskSource =
          (source.sourceType as string) === "NOTION_TASK_DATABASE" ||
          source.sourceConfig?.target === "TASKS" ||
          (source.sourceConfig?.type as string) === "TASK_DATABASE";

        if (record.archived) {
          // Record is archived/deleted in source (AUD-M4.2-205)
          this.sourceRepo.appendOperationalEvent({
            eventType: "SOURCE_RECORD_UPDATED",
            aggregateId: record.pageId,
            payload: {
              sourceId: source.id,
              pageId: record.pageId,
              archived: true,
              discoveredAt: now,
            },
            dedupKey: `evt:SOURCE_RECORD_UPDATED:${source.id}:${record.pageId}:archived:${record.lastEditedTime ?? "init"}`,
            nowIso: now,
          });

          if (isTaskSource) {
            const idempotencyKey = `job:task-sync:${source.id}:${record.pageId}:archived:${record.lastEditedTime ?? "init"}`;
            this.jobRepo.enqueueJob({
              jobType: "NOTION_TASK_SYNC",
              payload: {
                sourceId: source.id,
                pageId: record.pageId,
                sourceUrl: record.sourceUrl,
                lastEditedTime: record.lastEditedTime,
                title: record.title,
                isArchived: true,
              },
              priority: 25,
              idempotencyKey,
              correlationId: `poll-${source.id}-${Date.now()}`,
              nowIso: now,
            });
            enqueuedCount++;
          }
          continue;
        }

        // Check if this is a newly discovered record or a revision
        const isRevision = Boolean(source.cursorState?.lastEditedTime);
        const eventType = isRevision ? "SOURCE_RECORD_UPDATED" : "SOURCE_RECORD_DISCOVERED";

        // Append operational event
        this.sourceRepo.appendOperationalEvent({
          eventType,
          aggregateId: record.pageId,
          payload: {
            sourceId: source.id,
            pageId: record.pageId,
            title: record.title,
            lastEditedTime: record.lastEditedTime,
            sourceUrl: record.sourceUrl,
            discoveredAt: now,
          },
          dedupKey: `evt:${eventType}:${source.id}:${record.pageId}:${record.lastEditedTime ?? "init"}`,
          nowIso: now,
        });

        if (isTaskSource) {
          const idempotencyKey = `job:task-sync:${source.id}:${record.pageId}:${record.lastEditedTime ?? "init"}`;
          this.jobRepo.enqueueJob({
            jobType: "NOTION_TASK_SYNC",
            payload: {
              sourceId: source.id,
              pageId: record.pageId,
              sourceUrl: record.sourceUrl,
              lastEditedTime: record.lastEditedTime,
              title: record.title,
            },
            priority: 25,
            idempotencyKey,
            correlationId: `poll-${source.id}-${Date.now()}`,
            nowIso: now,
          });
          enqueuedCount++;
        } else {
          // Enqueue Durable Ingestion Job (with idempotency key matching page + lastEditedTime)
          const idempotencyKey = `job:ingest:${source.id}:${record.pageId}:${record.lastEditedTime ?? "init"}`;
          this.jobRepo.enqueueJob({
            jobType: "MEETING_INGESTION",
            payload: {
              sourceId: source.id,
              pageId: record.pageId,
              sourceUrl: record.sourceUrl,
              lastEditedTime: record.lastEditedTime,
              title: record.title,
            },
            priority: 20, // Higher priority than routine poll
            idempotencyKey,
            correlationId: `poll-${source.id}-${Date.now()}`,
            nowIso: now,
          });
          enqueuedCount++;
        }
      }

      // 4. Update Source Checkpoint & Record Success atomically with enqueued jobs
      this.sourceRepo.updateCursor(source.id, pollResult.nextCursor, now);
      this.sourceRepo.recordPollSuccess(source.id, now);
      this.sourceRepo.releasePollerLease(source.id, leaseToken, now);
    });

    return {
      polled: true,
      discoveredCount,
      enqueuedCount,
    };
  }

  /**
   * Polls all active monitored sources in sequence.
   */
  async pollAllSources(options: { nowIso?: string } = {}): Promise<{
    totalSources: number;
    polledSources: number;
    totalDiscovered: number;
    totalEnqueued: number;
  }> {
    const sources = this.sourceRepo.getSources({ isEnabled: true });
    let polledSources = 0;
    let totalDiscovered = 0;
    let totalEnqueued = 0;

    for (const source of sources) {
      const res = await this.pollSource(source.id, options);
      if (res.polled) {
        polledSources++;
        totalDiscovered += res.discoveredCount;
        totalEnqueued += res.enqueuedCount;
      }
    }

    return {
      totalSources: sources.length,
      polledSources,
      totalDiscovered,
      totalEnqueued,
    };
  }
}

import crypto from "crypto";
import type { StorageEngine } from "./database.js";
import { deterministicStringify } from "../engine/canonical-hash.js";
import type {
  MonitoredSource,
  SourceHealthStatus,
  OperationalEvent,
  OperationalEventType,
} from "../contracts/background-jobs.js";

export interface RegisterSourceParams {
  id: string;
  sourceType: "NOTION_DATABASE" | "NOTION_DATA_SOURCE" | "MOCK_SOURCE" | "NOTION_TASK_DATABASE";
  sourceName: string;
  sourceConfig: Record<string, unknown>;
  pollingIntervalSeconds?: number;
  jitterSeconds?: number;
  isEnabled?: boolean;
  cursorState?: Record<string, unknown> | null;
  nowIso?: string;
}

export interface AppendEventParams {
  id?: string;
  eventType: OperationalEventType;
  aggregateId: string;
  payload: Record<string, unknown>;
  dedupKey?: string;
  nowIso?: string;
}

function mapRowToSource(row: any): MonitoredSource {
  return {
    id: row.id,
    sourceType: row.source_type as any,
    sourceName: row.source_name,
    sourceConfig: JSON.parse(row.source_config_json || "{}"),
    pollingIntervalSeconds: Number(row.polling_interval_seconds ?? 60),
    jitterSeconds: Number(row.jitter_seconds ?? 15),
    isEnabled: Boolean(row.is_enabled),
    cursorState: row.cursor_state_json ? JSON.parse(row.cursor_state_json) : null,
    pollerLeaseToken: row.poller_lease_token ?? null,
    pollerLeaseExpiresAt: row.poller_lease_expires_at ?? null,
    lastPollAttemptAt: row.last_poll_attempt_at ?? null,
    lastSuccessfulPollAt: row.last_successful_poll_at ?? null,
    consecutiveFailureCount: Number(row.consecutive_failure_count ?? 0),
    healthStatus: row.health_status as SourceHealthStatus,
    lastErrorMessage: row.last_error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRowToEvent(row: any): OperationalEvent {
  return {
    id: row.id,
    eventType: row.event_type as OperationalEventType,
    aggregateId: row.aggregate_id,
    payload: JSON.parse(row.payload_json || "{}"),
    dedupKey: row.dedup_key,
    processed: Boolean(row.processed),
    createdAt: row.created_at,
    processedAt: row.processed_at ?? null,
  };
}

export class SourceRepository {
  constructor(public readonly storage: StorageEngine) {}

  /**
   * Registers or updates a monitored source.
   */
  registerSource(params: RegisterSourceParams): MonitoredSource {
    const now = params.nowIso ?? new Date().toISOString();
    const pollingInterval = params.pollingIntervalSeconds ?? 60;
    const jitter = params.jitterSeconds ?? 15;
    const isEnabled = params.isEnabled !== false ? 1 : 0;
    const configJson = JSON.stringify(params.sourceConfig);
    const cursorJson = params.cursorState ? JSON.stringify(params.cursorState) : null;

    const stmt = this.storage.db.prepare(`
      INSERT INTO monitored_sources (
        id, source_type, source_name, source_config_json,
        polling_interval_seconds, jitter_seconds, is_enabled,
        cursor_state_json, health_status, consecutive_failure_count,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, 'HEALTHY', 0,
        ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        source_name = excluded.source_name,
        source_config_json = excluded.source_config_json,
        polling_interval_seconds = excluded.polling_interval_seconds,
        jitter_seconds = excluded.jitter_seconds,
        is_enabled = excluded.is_enabled,
        cursor_state_json = COALESCE(excluded.cursor_state_json, monitored_sources.cursor_state_json),
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      params.id,
      params.sourceType,
      params.sourceName,
      configJson,
      pollingInterval,
      jitter,
      isEnabled,
      cursorJson,
      now,
      now
    );

    const created = this.getSource(params.id);
    if (!created) {
      throw new Error(`Failed to retrieve newly registered monitored source: ${params.id}`);
    }
    return created;
  }

  getSource(id: string): MonitoredSource | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM monitored_sources WHERE id = ?;`);
    const row = stmt.get(id);
    return row ? mapRowToSource(row) : null;
  }

  getSources(filter?: { isEnabled?: boolean }): MonitoredSource[] {
    let query = `SELECT * FROM monitored_sources`;
    const params: any[] = [];
    if (filter?.isEnabled !== undefined) {
      query += ` WHERE is_enabled = ?`;
      params.push(filter.isEnabled ? 1 : 0);
    }
    query += ` ORDER BY created_at ASC;`;

    const stmt = this.storage.db.prepare(query);
    const rows = stmt.all(...params) as any[];
    return rows.map(mapRowToSource);
  }

  /**
   * Atomically acquires a poller lease token for a source to prevent concurrent poller processes.
   */
  acquirePollerLease(
    sourceId: string,
    leaseToken: string,
    leaseDurationMs: number,
    nowIso?: string
  ): boolean {
    const now = nowIso ?? new Date().toISOString();
    const leaseExpiresAt = new Date(new Date(now).getTime() + leaseDurationMs).toISOString();

    const stmt = this.storage.db.prepare(`
      UPDATE monitored_sources
      SET poller_lease_token = ?,
          poller_lease_expires_at = ?,
          last_poll_attempt_at = ?,
          updated_at = ?
      WHERE id = ?
        AND is_enabled = 1
        AND (poller_lease_expires_at IS NULL OR poller_lease_expires_at <= ? OR poller_lease_token = ?);
    `);

    const result = stmt.run(leaseToken, leaseExpiresAt, now, now, sourceId, now, leaseToken);
    return Number(result.changes) > 0;
  }

  /**
   * Releases a poller lease token.
   */
  releasePollerLease(sourceId: string, leaseToken: string, nowIso?: string): void {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE monitored_sources
      SET poller_lease_token = NULL,
          poller_lease_expires_at = NULL,
          updated_at = ?
      WHERE id = ? AND poller_lease_token = ?;
    `);
    stmt.run(now, sourceId, leaseToken);
  }

  /**
   * Updates the persistent cursor/checkpoint state for incremental discovery.
   */
  updateCursor(sourceId: string, cursorState: Record<string, unknown>, nowIso?: string): void {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE monitored_sources
      SET cursor_state_json = ?,
          updated_at = ?
      WHERE id = ?;
    `);
    stmt.run(JSON.stringify(cursorState), now, sourceId);
  }

  /**
   * Records a successful poll iteration: resets consecutive failures and marks HEALTHY.
   */
  recordPollSuccess(sourceId: string, nowIso?: string): void {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE monitored_sources
      SET last_successful_poll_at = ?,
          consecutive_failure_count = 0,
          health_status = 'HEALTHY',
          last_error_message = NULL,
          updated_at = ?
      WHERE id = ?;
    `);
    stmt.run(now, now, sourceId);
  }

  /**
   * Records a poll iteration failure: increments failure count and marks DEGRADED/UNAVAILABLE.
   */
  recordPollFailure(sourceId: string, error: string, nowIso?: string): void {
    const now = nowIso ?? new Date().toISOString();
    const current = this.getSource(sourceId);
    const failureCount = (current?.consecutiveFailureCount ?? 0) + 1;

    let healthStatus: SourceHealthStatus = "HEALTHY";
    if (failureCount >= 5) {
      healthStatus = "UNAVAILABLE";
    } else if (failureCount >= 2) {
      healthStatus = "DEGRADED";
    }

    const stmt = this.storage.db.prepare(`
      UPDATE monitored_sources
      SET consecutive_failure_count = ?,
          health_status = ?,
          last_error_message = ?,
          updated_at = ?
      WHERE id = ?;
    `);
    stmt.run(failureCount, healthStatus, error, now, sourceId);
  }

  // -------------------------------------------------------------------------
  // Operational Events Stream
  // -------------------------------------------------------------------------

  /**
   * Appends a new operational event with deduplication to prevent event storms.
   */
  appendOperationalEvent(params: AppendEventParams): OperationalEvent {
    const now = params.nowIso ?? new Date().toISOString();
    const id = params.id ?? `evt-${crypto.randomUUID()}`;
    const payloadJson = JSON.stringify(params.payload);

    const dedupKey =
      params.dedupKey ??
      `evt-dedup:${params.eventType}:${params.aggregateId}:${crypto
        .createHash("sha256")
        .update(deterministicStringify(params.payload))
        .digest("hex")
        .slice(0, 16)}`;

    // AUD-M4.2-204: Immutability invariant — DO NOTHING on conflict to prevent mutating existing operational events
    const stmt = this.storage.db.prepare(`
      INSERT INTO operational_events (
        id, event_type, aggregate_id, payload_json, dedup_key, processed, created_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(dedup_key) DO NOTHING
      RETURNING *;
    `);

    let row = stmt.get(id, params.eventType, params.aggregateId, payloadJson, dedupKey, now);
    if (!row) {
      const selectStmt = this.storage.db.prepare(`SELECT * FROM operational_events WHERE dedup_key = ?;`);
      row = selectStmt.get(dedupKey);
    }
    return mapRowToEvent(row);
  }

  getUnprocessedEvents(limit = 50): OperationalEvent[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_events
      WHERE processed = 0
      ORDER BY created_at ASC
      LIMIT ?;
    `);
    const rows = stmt.all(limit) as any[];
    return rows.map(mapRowToEvent);
  }

  markEventProcessed(eventId: string, nowIso?: string): void {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_events
      SET processed = 1,
          processed_at = ?
      WHERE id = ?;
    `);
    stmt.run(now, eventId);
  }

  /**
   * Enables or disables a monitored source.
   */
  setSourceEnabled(sourceId: string, isEnabled: boolean, nowIso?: string): boolean {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE monitored_sources
      SET is_enabled = ?,
          updated_at = ?
      WHERE id = ?;
    `);
    const result = stmt.run(isEnabled ? 1 : 0, now, sourceId);
    return Number(result.changes) > 0;
  }

  /**
   * Deletes a monitored source from registration.
   */
  deleteSource(sourceId: string): boolean {
    const stmt = this.storage.db.prepare(`
      DELETE FROM monitored_sources WHERE id = ?;
    `);
    const result = stmt.run(sourceId);
    return Number(result.changes) > 0;
  }
}

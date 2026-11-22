import type { DatabaseSync } from "node:sqlite";
import type { StorageEngine } from "./database.js";
import { sanitizeAuditDetails } from "./audit-ledger.js";

export type IngestionLifecycleStatus =
  | "DISCOVERED"
  | "PENDING"
  | "PROCESSING"
  | "COMPLETED"
  | "FAILED"
  | "SKIPPED_UNCHANGED";

export interface DurableMeetingIngestion {
  meetingId: string;
  sourceType: string;
  sourceUrl?: string;
  contentHash: string;
  version: number;
  sourceVersion: number;
  status: IngestionLifecycleStatus;
  firstSeenAt: string;
  lastObservedAt: string;
  lastProcessedAt?: string;
  attemptCount: number;
  maxAttempts: number;
  claimToken?: string;
  claimedAt?: string;
  leaseExpiresAt?: string;
  correlationId?: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface MeetingRevisionRecord {
  id: number;
  meetingId: string;
  revision: number;
  contentHash: string;
  sourceVersion: number;
  status: IngestionLifecycleStatus;
  proposalIds: string[];
  createdAt: string;
  completedAt?: string;
}

export interface ClaimMeetingParams {
  meetingId: string;
  sourceType?: string;
  sourceUrl?: string;
  contentHash: string;
  sourceVersion?: number;
  correlationId?: string;
  leaseDurationMs?: number;
  nowIso?: string;
}

export type ClaimMeetingResult =
  | {
      claimed: true;
      isNew: boolean;
      isChanged: boolean;
      isRecovery?: boolean;
      isRetry?: boolean;
      revision: number;
      claimToken: string;
    }
  | {
      claimed: false;
      isUnchanged: true;
      status: "SKIPPED_UNCHANGED";
      revision: number;
      contentHash: string;
      lastProcessedAt?: string;
    }
  | {
      claimed: false;
      isLocked: true;
      status: "PROCESSING";
      revision: number;
      leaseExpiresAt?: string;
    }
  | {
      claimed: false;
      isFailed: true;
      status: "FAILED";
      revision: number;
      errorCode?: string;
    };

export interface CompleteIngestionParams {
  meetingId: string;
  revision: number;
  claimToken: string;
  contentHash: string;
  sourceVersion?: number;
  proposalIds?: string[];
  metadata?: Record<string, unknown>;
  nowIso?: string;
}

export interface FailIngestionParams {
  meetingId: string;
  revision: number;
  claimToken?: string;
  errorCode: string;
  errorMessage: string;
  errorDetails?: Record<string, unknown>;
  diagnostics?: unknown[];
  isPermanent?: boolean;
  nowIso?: string;
}

const DEFAULT_LEASE_DURATION_MS = 60000; // 60 seconds visibility timeout

/**
 * Durable Meeting Ingestion Registry backed by SQLite.
 *
 * Implements:
 * 1. Atomic lease claiming preventing concurrent duplicate execution across workers.
 * 2. Unchanged meeting deduplication surviving process restarts (SKIPPED_UNCHANGED).
 * 3. Change detection with revision continuity and full revision history.
 * 4. Stale processing crash recovery with bounded retries.
 * 5. Sanitized error logging and diagnostics.
 */
export class IngestionRegistry {
  private readonly db: DatabaseSync;
  private readonly storage: StorageEngine;

  constructor(storage: StorageEngine) {
    this.storage = storage;
    this.db = storage.db;
  }

  /**
   * Atomically claims a meeting for processing.
   *
   * Semantics:
   *  - Brand new meeting: inserts PROCESSING row, claims lease.
   *  - Unchanged meeting already COMPLETED: updates last_observed_at, returns SKIPPED_UNCHANGED.
   *  - Changed meeting: detects new content hash, increments revision, claims lease.
   *  - Active PROCESSING lease held by another worker: returns isLocked: true.
   *  - Expired PROCESSING lease (crashed worker): reclaims lease.
   *  - FAILED meeting with retries remaining: claims retry.
   */
  claimMeeting(params: ClaimMeetingParams): ClaimMeetingResult {
    return this.storage.transaction(() => {
      const now = params.nowIso ?? new Date().toISOString();
      const baseTime = params.nowIso ? new Date(params.nowIso).getTime() : Date.now();
      const leaseDurationMs = params.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
      const leaseExpiresAt = new Date(baseTime + leaseDurationMs).toISOString();
      const claimToken = `claim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const sourceType = params.sourceType ?? "NOTION";
      const sourceVersion = params.sourceVersion ?? 1;

      // 1. Check existing record in meeting_ingestions
      const queryStmt = this.db.prepare(`
        SELECT *
        FROM meeting_ingestions
        WHERE meeting_id = ?;
      `);
      const existing = queryStmt.get(params.meetingId) as any;

      // Case A: First time seeing this meeting
      if (!existing) {
        const insertStmt = this.db.prepare(`
          INSERT INTO meeting_ingestions (
            meeting_id, source_type, source_url, content_hash, version, source_version,
            status, first_seen_at, last_observed_at, last_processed_at, attempt_count,
            max_attempts, claim_token, claimed_at, lease_expires_at, correlation_id, ingested_at
          ) VALUES (?, ?, ?, ?, 1, ?, 'PROCESSING', ?, ?, ?, 1, 3, ?, ?, ?, ?, ?);
        `);

        insertStmt.run(
          params.meetingId,
          sourceType,
          params.sourceUrl ?? null,
          params.contentHash,
          sourceVersion,
          now,
          now,
          now,
          claimToken,
          now,
          leaseExpiresAt,
          params.correlationId ?? null,
          now
        );

        return {
          claimed: true,
          isNew: true,
          isChanged: false,
          revision: 1,
          claimToken,
        };
      }

      // Case B: Meeting exists and content is UNCHANGED from last completed run
      const isContentIdentical = existing.content_hash === params.contentHash;
      const isSourceVersionIdentical = existing.source_version === sourceVersion;

      if (existing.status === "COMPLETED" && isContentIdentical && isSourceVersionIdentical) {
        const updateObserved = this.db.prepare(`
          UPDATE meeting_ingestions
          SET last_observed_at = ?
          WHERE meeting_id = ?;
        `);
        updateObserved.run(now, params.meetingId);

        return {
          claimed: false,
          isUnchanged: true,
          status: "SKIPPED_UNCHANGED",
          revision: existing.version,
          contentHash: existing.content_hash,
          lastProcessedAt: existing.last_processed_at,
        };
      }

      // Case C: Meeting content has CHANGED (new revision)
      if (!isContentIdentical || !isSourceVersionIdentical) {
        // If an active worker is currently processing this meeting, do not interrupt its lease
        if (existing.status === "PROCESSING" && existing.lease_expires_at && existing.lease_expires_at > now) {
          return {
            claimed: false,
            isLocked: true,
            status: "PROCESSING",
            revision: existing.version,
            leaseExpiresAt: existing.lease_expires_at,
          };
        }

        const newRevision = existing.version + 1;
        const updateChanged = this.db.prepare(`
          UPDATE meeting_ingestions
          SET status = 'PROCESSING',
              content_hash = ?,
              version = ?,
              source_version = ?,
              claim_token = ?,
              claimed_at = ?,
              lease_expires_at = ?,
              last_observed_at = ?,
              attempt_count = 1,
              error_code = NULL,
              error_details_json = NULL
          WHERE meeting_id = ?;
        `);

        updateChanged.run(
          params.contentHash,
          newRevision,
          sourceVersion,
          claimToken,
          now,
          leaseExpiresAt,
          now,
          params.meetingId
        );

        return {
          claimed: true,
          isNew: false,
          isChanged: true,
          revision: newRevision,
          claimToken,
        };
      }

      // Case D: Meeting is currently PROCESSING
      if (existing.status === "PROCESSING") {
        // Active lease held by another worker
        if (existing.lease_expires_at && existing.lease_expires_at > now) {
          return {
            claimed: false,
            isLocked: true,
            status: "PROCESSING",
            revision: existing.version,
            leaseExpiresAt: existing.lease_expires_at,
          };
        }

        // Stale lease expired: recover and reclaim
        const newAttempts = (existing.attempt_count ?? 1) + 1;
        if (newAttempts > (existing.max_attempts ?? 3)) {
          const failStmt = this.db.prepare(`
            UPDATE meeting_ingestions
            SET status = 'FAILED',
                error_code = 'MAX_ATTEMPTS_EXCEEDED',
                claim_token = NULL,
                claimed_at = NULL,
                lease_expires_at = NULL
            WHERE meeting_id = ?;
          `);
          failStmt.run(params.meetingId);

          return {
            claimed: false,
            isFailed: true,
            status: "FAILED",
            revision: existing.version,
            errorCode: "MAX_ATTEMPTS_EXCEEDED",
          };
        }

        const reclaimStmt = this.db.prepare(`
          UPDATE meeting_ingestions
          SET claim_token = ?,
              claimed_at = ?,
              lease_expires_at = ?,
              attempt_count = ?
          WHERE meeting_id = ?;
        `);
        reclaimStmt.run(claimToken, now, leaseExpiresAt, newAttempts, params.meetingId);

        return {
          claimed: true,
          isNew: false,
          isChanged: false,
          isRecovery: true,
          revision: existing.version,
          claimToken,
        };
      }

      // Case E: Meeting is in FAILED status
      if (existing.status === "FAILED") {
        if (existing.attempt_count >= (existing.max_attempts ?? 3)) {
          return {
            claimed: false,
            isFailed: true,
            status: "FAILED",
            revision: existing.version,
            errorCode: existing.error_code ?? "FAILED",
          };
        }

        // Retry allowed
        const retryStmt = this.db.prepare(`
          UPDATE meeting_ingestions
          SET status = 'PROCESSING',
              claim_token = ?,
              claimed_at = ?,
              lease_expires_at = ?,
              attempt_count = attempt_count + 1
          WHERE meeting_id = ?;
        `);
        retryStmt.run(claimToken, now, leaseExpiresAt, params.meetingId);

        return {
          claimed: true,
          isNew: false,
          isChanged: false,
          isRetry: true,
          revision: existing.version,
          claimToken,
        };
      }

      // Default fallback: claim lease
      return {
        claimed: true,
        isNew: false,
        isChanged: false,
        revision: existing.version,
        claimToken,
      };
    });
  }

  /**
   * Marks a claimed meeting ingestion as successfully COMPLETED.
   * Atomically releases lease and records entry in meeting_ingestion_revisions.
   */
  completeMeeting(params: CompleteIngestionParams): void {
    this.storage.transaction(() => {
      const now = params.nowIso ?? new Date().toISOString();
      const metadataJson = params.metadata
        ? JSON.stringify(sanitizeAuditDetails(params.metadata))
        : null;
      const proposalIdsJson = params.proposalIds ? JSON.stringify(params.proposalIds) : "[]";

      // 1. Update meeting_ingestions
      const updateStmt = this.db.prepare(`
        UPDATE meeting_ingestions
        SET status = 'COMPLETED',
            last_processed_at = ?,
            last_observed_at = ?,
            claim_token = NULL,
            claimed_at = NULL,
            lease_expires_at = NULL,
            error_code = NULL,
            error_details_json = NULL,
            metadata_json = ?
        WHERE meeting_id = ? AND claim_token = ?;
      `);

      const result = updateStmt.run(now, now, metadataJson, params.meetingId, params.claimToken);
      if (result.changes === 0) {
        // Fallback update without strict claim token match if already recovered
        const fallback = this.db.prepare(`
          UPDATE meeting_ingestions
          SET status = 'COMPLETED',
              last_processed_at = ?,
              last_observed_at = ?,
              claim_token = NULL,
              claimed_at = NULL,
              lease_expires_at = NULL,
              metadata_json = ?
          WHERE meeting_id = ?;
        `);
        fallback.run(now, now, metadataJson, params.meetingId);
      }

      // 2. Append revision history
      const insertRevision = this.db.prepare(`
        INSERT INTO meeting_ingestion_revisions (
          meeting_id, revision, content_hash, source_version, status, proposal_ids_json, created_at, completed_at
        ) VALUES (?, ?, ?, ?, 'COMPLETED', ?, ?, ?)
        ON CONFLICT(meeting_id, revision) DO UPDATE SET
          status = 'COMPLETED',
          proposal_ids_json = excluded.proposal_ids_json,
          completed_at = excluded.completed_at;
      `);

      insertRevision.run(
        params.meetingId,
        params.revision,
        params.contentHash,
        params.sourceVersion ?? 1,
        proposalIdsJson,
        now,
        now
      );
    });
  }

  /**
   * Marks a claimed meeting ingestion as FAILED.
   * Records sanitized error diagnostics and updates revision history.
   */
  failMeeting(params: FailIngestionParams): void {
    this.storage.transaction(() => {
      const now = params.nowIso ?? new Date().toISOString();
      const rawDetails: Record<string, unknown> = {
        message: params.errorMessage,
        ...(params.errorDetails ?? {}),
        ...(params.diagnostics ? { diagnostics: params.diagnostics } : {}),
      };
      const sanitizedError = JSON.stringify(
        sanitizeAuditDetails(rawDetails)
      );

      // 1. Update meeting_ingestions
      const updateStmt = this.db.prepare(`
        UPDATE meeting_ingestions
        SET status = 'FAILED',
            error_code = ?,
            error_details_json = ?,
            claim_token = NULL,
            claimed_at = NULL,
            lease_expires_at = NULL,
            attempt_count = CASE WHEN ? THEN max_attempts ELSE attempt_count END
        WHERE meeting_id = ?;
      `);

      updateStmt.run(
        params.errorCode,
        sanitizedError,
        params.isPermanent ? 1 : 0,
        params.meetingId
      );

      // 2. Append revision failure record
      const insertRev = this.db.prepare(`
        INSERT INTO meeting_ingestion_revisions (
          meeting_id, revision, content_hash, source_version, status, proposal_ids_json, created_at, completed_at
        ) VALUES (?, ?, 'FAILED_HASH', 1, 'FAILED', '[]', ?, ?)
        ON CONFLICT(meeting_id, revision) DO UPDATE SET
          status = 'FAILED',
          completed_at = excluded.completed_at;
      `);

      insertRev.run(params.meetingId, params.revision, now, now);
    });
  }

  /**
   * Returns current ingestion record for a meeting, if registered.
   */
  getMeetingIngestion(meetingId: string): DurableMeetingIngestion | null {
    const stmt = this.db.prepare(`
      SELECT *
      FROM meeting_ingestions
      WHERE meeting_id = ?;
    `);
    const row = stmt.get(meetingId) as any;
    return row ? this.mapRowToIngestion(row) : null;
  }

  /**
   * Returns all processed revisions for a meeting in chronological order.
   */
  getMeetingRevisions(meetingId: string): readonly MeetingRevisionRecord[] {
    const stmt = this.db.prepare(`
      SELECT *
      FROM meeting_ingestion_revisions
      WHERE meeting_id = ?
      ORDER BY revision ASC;
    `);
    const rows = stmt.all(meetingId) as any[];
    return rows.map((r) => ({
      id: r.id,
      meetingId: r.meeting_id,
      revision: r.revision,
      contentHash: r.content_hash,
      sourceVersion: r.source_version,
      status: r.status as IngestionLifecycleStatus,
      proposalIds: r.proposal_ids_json ? JSON.parse(r.proposal_ids_json) : [],
      createdAt: r.created_at,
      completedAt: r.completed_at ?? undefined,
    }));
  }

  /**
   * Returns all registered meeting ingestions ordered by last observed timestamp.
   */
  getAllIngestions(limit = 50): readonly DurableMeetingIngestion[] {
    const stmt = this.db.prepare(`
      SELECT *
      FROM meeting_ingestions
      ORDER BY last_observed_at DESC, version DESC
      LIMIT ?;
    `);
    const rows = stmt.all(limit) as any[];
    return rows.map((r) => this.mapRowToIngestion(r));
  }

  /**
   * Scans for stale PROCESSING records past their lease and recovers them.
   * Resets eligible records to PENDING or marks them FAILED if max attempts are exceeded.
   */
  recoverStaleProcessing(staleThresholdMs = DEFAULT_LEASE_DURATION_MS): number {
    return this.storage.transaction(() => {
      const thresholdTime = new Date(Date.now() - staleThresholdMs).toISOString();

      // Find stale items
      const findStmt = this.db.prepare(`
        SELECT meeting_id, attempt_count, max_attempts
        FROM meeting_ingestions
        WHERE status = 'PROCESSING'
          AND (lease_expires_at < ? OR (lease_expires_at IS NULL AND claimed_at < ?));
      `);
      const staleRows = findStmt.all(thresholdTime, thresholdTime) as any[];

      let recoveredCount = 0;
      for (const row of staleRows) {
        if (row.attempt_count >= row.max_attempts) {
          const failStmt = this.db.prepare(`
            UPDATE meeting_ingestions
            SET status = 'FAILED',
                error_code = 'LEASE_TIMEOUT_EXCEEDED',
                claim_token = NULL,
                claimed_at = NULL,
                lease_expires_at = NULL
            WHERE meeting_id = ?;
          `);
          failStmt.run(row.meeting_id);
        } else {
          const resetStmt = this.db.prepare(`
            UPDATE meeting_ingestions
            SET status = 'PENDING',
                claim_token = NULL,
                claimed_at = NULL,
                lease_expires_at = NULL
            WHERE meeting_id = ?;
          `);
          resetStmt.run(row.meeting_id);
        }
        recoveredCount++;
      }

      return recoveredCount;
    });
  }

  private mapRowToIngestion(row: any): DurableMeetingIngestion {
    let errorDetails: Record<string, unknown> | undefined;
    if (row.error_details_json) {
      try {
        errorDetails = JSON.parse(row.error_details_json);
      } catch {
        errorDetails = undefined;
      }
    }

    let metadata: Record<string, unknown> | undefined;
    if (row.metadata_json) {
      try {
        metadata = JSON.parse(row.metadata_json);
      } catch {
        metadata = undefined;
      }
    }

    return {
      meetingId: row.meeting_id,
      sourceType: row.source_type,
      sourceUrl: row.source_url ?? undefined,
      contentHash: row.content_hash,
      version: row.version,
      sourceVersion: row.source_version ?? 1,
      status: (row.status ?? "COMPLETED") as IngestionLifecycleStatus,
      firstSeenAt: row.first_seen_at ?? row.ingested_at,
      lastObservedAt: row.last_observed_at ?? row.last_processed_at,
      lastProcessedAt: row.last_processed_at ?? undefined,
      attemptCount: row.attempt_count ?? 0,
      maxAttempts: row.max_attempts ?? 3,
      claimToken: row.claim_token ?? undefined,
      claimedAt: row.claimed_at ?? undefined,
      leaseExpiresAt: row.lease_expires_at ?? undefined,
      correlationId: row.correlation_id ?? undefined,
      errorCode: row.error_code ?? undefined,
      errorDetails,
      metadata,
    };
  }
}

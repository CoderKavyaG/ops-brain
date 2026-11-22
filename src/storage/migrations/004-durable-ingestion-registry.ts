import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 004: Durable Meeting Ingestion Registry & Revision Continuity
 *
 * Extends meeting_ingestions with lifecycle, lease/claim, error tracking, and concurrency columns:
 *  - status: Ingestion lifecycle status (DISCOVERED, PENDING, PROCESSING, COMPLETED, FAILED, SKIPPED_UNCHANGED)
 *  - source_version: Document version from Notion or upstream source
 *  - first_seen_at: Timestamp when meeting was first polled or discovered
 *  - last_observed_at: Timestamp when meeting was most recently repolled
 *  - attempt_count: Number of processing attempts
 *  - max_attempts: Bounded retry limit (default 3)
 *  - claim_token: UUID/token acquired by worker during atomic claim
 *  - claimed_at: Timestamp when current worker acquired lease
 *  - lease_expires_at: Expiration timestamp for visibility timeout / stale recovery
 *  - correlation_id: Trace/workflow execution ID
 *  - error_code: Machine-readable error code if processing failed
 *  - error_details_json: Sanitized error diagnostics
 *  - metadata_json: Extraction metrics and summary payload
 *
 * Creates meeting_ingestion_revisions:
 *  - Immutable historical record of every content revision processed for a meeting
 *  - Links revisions to content hashes, versions, and generated proposal IDs
 */
export const migration004: Migration = {
  version: 4,
  name: "durable_ingestion_registry",
  up(db: DatabaseSync): void {
    // 1. Extend meeting_ingestions table
    db.exec(`
      ALTER TABLE meeting_ingestions ADD COLUMN status TEXT NOT NULL DEFAULT 'COMPLETED';
      ALTER TABLE meeting_ingestions ADD COLUMN source_version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE meeting_ingestions ADD COLUMN first_seen_at TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN last_observed_at TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE meeting_ingestions ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
      ALTER TABLE meeting_ingestions ADD COLUMN claim_token TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN claimed_at TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN lease_expires_at TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN correlation_id TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN error_code TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN error_details_json TEXT;
      ALTER TABLE meeting_ingestions ADD COLUMN metadata_json TEXT;
    `);

    // 2. Indexes for meeting_ingestions
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_meeting_ingestions_status ON meeting_ingestions(status);
      CREATE INDEX IF NOT EXISTS idx_meeting_ingestions_hash ON meeting_ingestions(content_hash);
    `);

    // 3. Historical revisions table
    db.exec(`
      CREATE TABLE IF NOT EXISTS meeting_ingestion_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        source_version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        proposal_ids_json TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_revisions_ver ON meeting_ingestion_revisions(meeting_id, revision);
      CREATE INDEX IF NOT EXISTS idx_meeting_revisions_hash ON meeting_ingestion_revisions(meeting_id, content_hash);
    `);
  },
};

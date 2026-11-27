import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 012: Reconciliation Conflict Safety & Worker Lease Fencing
 *
 * Establishes persistent infrastructure for:
 * 1. reconciliation_conflicts: Durable repository for equal-source-timestamp conflicting
 *    observations, preserving both baseline and incoming snapshots, provenance, and hashes
 *    without treating arrival order as authoritative.
 * 2. background_jobs: Extends background jobs table with claim_token and fencing_token
 *    to provide atomic worker lease fencing at the SQLite transaction boundary.
 */
export const migration012: Migration = {
  version: 12,
  name: "reconciliation_conflict_safety_and_fencing",
  up(db: DatabaseSync): void {
    // 1. Reconciliation Conflicts Table
    db.exec(`
      CREATE TABLE IF NOT EXISTS reconciliation_conflicts (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL,
        canonical_task_id TEXT NOT NULL,
        conflict_type TEXT NOT NULL DEFAULT 'EQUAL_TIMESTAMP_PAYLOAD_MISMATCH',
        source_timestamp TEXT NOT NULL,
        baseline_hash TEXT NOT NULL,
        incoming_hash TEXT NOT NULL,
        baseline_payload_json TEXT NOT NULL,
        incoming_payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
        resolution_notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_recon_conflicts_dedup
        ON reconciliation_conflicts(page_id, source_timestamp, incoming_hash);
      CREATE INDEX IF NOT EXISTS idx_recon_conflicts_task
        ON reconciliation_conflicts(canonical_task_id);
      CREATE INDEX IF NOT EXISTS idx_recon_conflicts_page
        ON reconciliation_conflicts(page_id);
      CREATE INDEX IF NOT EXISTS idx_recon_conflicts_status
        ON reconciliation_conflicts(status);
    `);

    // 2. Add Worker Fencing Columns to background_jobs
    // Verify columns do not already exist before adding (idempotent migration)
    const tableInfo = db.prepare("PRAGMA table_info(background_jobs);").all() as any[];
    const columnNames = new Set(tableInfo.map((col) => col.name));

    if (!columnNames.has("claim_token")) {
      db.exec(`ALTER TABLE background_jobs ADD COLUMN claim_token TEXT;`);
    }

    if (!columnNames.has("fencing_token")) {
      db.exec(`ALTER TABLE background_jobs ADD COLUMN fencing_token INTEGER NOT NULL DEFAULT 0;`);
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bg_jobs_claim_token ON background_jobs(claim_token);
    `);
  },
};

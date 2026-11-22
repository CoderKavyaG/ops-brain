import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 002: Notification Outbox Lifecycle & Concurrency Leasing
 *
 * Expands notification_dispatches table with lifecycle tracking, retry counting,
 * worker claim leasing, and response metadata.
 */
export const migration002: Migration = {
  version: 2,
  name: "notification_outbox_lifecycle",
  up(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE notification_dispatches ADD COLUMN notification_type TEXT NOT NULL DEFAULT 'TASK_ACTIVATED';
      ALTER TABLE notification_dispatches ADD COLUMN payload_json TEXT;
      ALTER TABLE notification_dispatches ADD COLUMN last_attempt_at TEXT;
      ALTER TABLE notification_dispatches ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE notification_dispatches ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
      ALTER TABLE notification_dispatches ADD COLUMN claim_token TEXT;
      ALTER TABLE notification_dispatches ADD COLUMN claimed_at TEXT;
      ALTER TABLE notification_dispatches ADD COLUMN retry_after_seconds INTEGER;
      ALTER TABLE notification_dispatches ADD COLUMN response_metadata_json TEXT;
      CREATE INDEX IF NOT EXISTS idx_notification_status ON notification_dispatches(status);
    `);
  },
};

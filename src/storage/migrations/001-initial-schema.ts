import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 001: Core Operational Schema
 *
 * Establishes the foundational tables:
 * 1. schema_migrations - Tracks versioned migration executions.
 * 2. meeting_ingestions - Durable meeting metadata, content hashes, and processing timestamps.
 * 3. task_proposals - Durable task proposals, review states, execution states, and canonical hashes.
 * 4. notification_dispatches - Durable outbox and dispatch deduplication registry across process restarts.
 * 5. audit_events - Persistent audit trail of state transitions, approvals, and activations.
 */
export const migration001: Migration = {
  version: 1,
  name: "initial_operational_schema",
  up(db: DatabaseSync): void {
    // 1. Meeting Ingestions
    db.exec(`
      CREATE TABLE IF NOT EXISTS meeting_ingestions (
        meeting_id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_url TEXT,
        content_hash TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        ingested_at TEXT NOT NULL,
        last_processed_at TEXT NOT NULL
      );
    `);

    // 2. Task Proposals
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_proposals (
        proposal_id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL,
        title TEXT NOT NULL,
        raw_owner TEXT,
        resolved_member_id TEXT,
        due_date TEXT,
        project_id TEXT,
        canonical_hash TEXT NOT NULL,
        review_status TEXT NOT NULL,
        execution_status TEXT NOT NULL DEFAULT 'Not Started',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_proposals_meeting ON task_proposals(meeting_id);
      CREATE INDEX IF NOT EXISTS idx_task_proposals_status ON task_proposals(review_status, execution_status);
    `);

    // 3. Notification Dispatches (Outbox & Deduplication)
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_dispatches (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        dispatch_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        delivered_at TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_dispatch_key ON notification_dispatches(dispatch_key);
      CREATE INDEX IF NOT EXISTS idx_notification_task ON notification_dispatches(task_id);
    `);

    // 4. Audit Events
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        details_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_events(entity_type, entity_id);
    `);
  },
};

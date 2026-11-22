import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 003: Audit Ledger & Cryptographic Hash Chaining
 *
 * Extends audit_events with:
 *  - event_id: Unique business identifier for the audit event
 *  - from_state: Source state in lifecycle transition
 *  - to_state: Target state in lifecycle transition
 *  - actor_name: Human readable name of the acting user/system
 *  - auth_method: Authentication provider/method used
 *  - action: High-level action (APPROVE, REJECT, ACTIVATE, etc.)
 *  - proposal_version: Exact proposal version referenced
 *  - proposal_hash: Exact canonical proposal hash reviewed
 *  - reason: Reviewer justification or rejection explanation
 *  - success: Boolean flag (1/0) indicating transition outcome
 *  - error_message: Sanitized error description if transition failed
 *  - correlation_id: Workflow run ID or distributed trace ID
 *  - page_id: Target Notion page ID
 *  - meeting_id: Source meeting identifier
 *  - event_hash: SHA-256 hash of this event record for tamper detection
 *  - previous_event_hash: SHA-256 hash of previous event forming an immutable cryptographic chain
 *
 * Enforces:
 *  - SQLite triggers preventing UPDATE or DELETE on audit_events (immutability)
 *  - Indexing for fast chronological retrieval and entity lookup
 */
export const migration003: Migration = {
  version: 3,
  name: "audit_ledger_hash_chain",
  up(db: DatabaseSync): void {
    // 1. Add columns to audit_events table
    db.exec(`
      ALTER TABLE audit_events ADD COLUMN event_id TEXT;
      ALTER TABLE audit_events ADD COLUMN from_state TEXT;
      ALTER TABLE audit_events ADD COLUMN to_state TEXT;
      ALTER TABLE audit_events ADD COLUMN actor_name TEXT;
      ALTER TABLE audit_events ADD COLUMN auth_method TEXT;
      ALTER TABLE audit_events ADD COLUMN action TEXT;
      ALTER TABLE audit_events ADD COLUMN proposal_version INTEGER;
      ALTER TABLE audit_events ADD COLUMN proposal_hash TEXT;
      ALTER TABLE audit_events ADD COLUMN reason TEXT;
      ALTER TABLE audit_events ADD COLUMN success INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE audit_events ADD COLUMN error_message TEXT;
      ALTER TABLE audit_events ADD COLUMN correlation_id TEXT;
      ALTER TABLE audit_events ADD COLUMN page_id TEXT;
      ALTER TABLE audit_events ADD COLUMN meeting_id TEXT;
      ALTER TABLE audit_events ADD COLUMN event_hash TEXT;
      ALTER TABLE audit_events ADD COLUMN previous_event_hash TEXT;
    `);

    // 2. Create indexes for performance and chain traversal
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_events_event_id ON audit_events(event_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_created_at ON audit_events(created_at, id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_proposal ON audit_events(entity_id, proposal_version);
      CREATE INDEX IF NOT EXISTS idx_audit_events_chain ON audit_events(event_hash);
    `);

    // 3. Database-level immutability triggers (disallow UPDATE and DELETE on audit log)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS prevent_audit_events_update
      BEFORE UPDATE ON audit_events
      BEGIN
        SELECT RAISE(FAIL, 'audit_events records are immutable and cannot be updated');
      END;

      CREATE TRIGGER IF NOT EXISTS prevent_audit_events_delete
      BEFORE DELETE ON audit_events
      BEGIN
        SELECT RAISE(FAIL, 'audit_events records are immutable and cannot be deleted');
      END;
    `);
  },
};

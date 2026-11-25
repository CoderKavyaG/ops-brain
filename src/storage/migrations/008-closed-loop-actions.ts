import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 008: Closed-Loop Action Execution, Verification & Reconciliation
 *
 * Establishes persistent schema for explicitly approved operational actions:
 * 1. operational_actions: Full lifecycle tracking from proposal to human approval,
 *    read-before-write validation, atomic execution, read-after-write verification,
 *    and reconciliation.
 * 2. action_execution_attempts: Detailed audit log of every discrete execution attempt,
 *    claim locks, timeout tracking, and raw API responses.
 */
export const migration008: Migration = {
  version: 8,
  name: "closed_loop_actions",
  up(db: DatabaseSync): void {
    // 1. Operational Actions
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_actions (
        id TEXT PRIMARY KEY,
        risk_id TEXT,
        canonical_task_id TEXT,
        external_page_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        target_property TEXT NOT NULL,
        before_state_json TEXT NOT NULL,
        proposed_state_json TEXT NOT NULL,
        rationale TEXT NOT NULL,
        evidence_quote TEXT,
        source_meeting_id TEXT,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        version INTEGER NOT NULL DEFAULT 1,
        proposal_hash TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        approval_expires_at TEXT,
        approval_payload_hash TEXT,
        rejected_by TEXT,
        rejected_at TEXT,
        rejection_reason TEXT,
        execution_status TEXT NOT NULL DEFAULT 'UNEXECUTED',
        execution_attempt_count INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT NOT NULL UNIQUE,
        correlation_id TEXT,
        claim_token TEXT,
        executed_at TEXT,
        verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
        verification_evidence_json TEXT,
        verified_at TEXT,
        reconciliation_status TEXT NOT NULL DEFAULT 'NONE',
        reconciliation_notes TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_op_act_risk ON operational_actions(risk_id);
      CREATE INDEX IF NOT EXISTS idx_op_act_task ON operational_actions(canonical_task_id);
      CREATE INDEX IF NOT EXISTS idx_op_act_page ON operational_actions(external_page_id);
      CREATE INDEX IF NOT EXISTS idx_op_act_status ON operational_actions(status);
      CREATE INDEX IF NOT EXISTS idx_op_act_idemp ON operational_actions(idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_op_act_created ON operational_actions(created_at);
    `);

    // 2. Action Execution Attempts
    db.exec(`
      CREATE TABLE IF NOT EXISTS action_execution_attempts (
        id TEXT PRIMARY KEY,
        action_id TEXT NOT NULL REFERENCES operational_actions(id),
        attempt_number INTEGER NOT NULL,
        claim_token TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        status TEXT NOT NULL,
        external_response_json TEXT,
        error_message TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_act_attempt_action ON action_execution_attempts(action_id);
      CREATE INDEX IF NOT EXISTS idx_act_attempt_claim ON action_execution_attempts(claim_token);
    `);
  },
};

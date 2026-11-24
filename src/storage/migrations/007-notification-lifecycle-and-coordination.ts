import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 007: Proactive Notification Lifecycle, Escalations & Mitigation Proposals
 *
 * Establishes persistent schema for Milestone 2, Task M2.3:
 * 1. operational_notifications: Full lifecycle tracking of risk alerts and digests
 * 2. notification_acknowledgements: Records human acknowledgement of notifications & risks
 * 3. risk_escalations: Tracks bounded escalation history to prevent escalation storms
 * 4. mitigation_proposals: Human-in-the-loop operational actions with strict approval gates
 * 5. scheduled_digest_state: Persistent checkpointing for scheduled morning briefings / digests
 */
export const migration007: Migration = {
  version: 7,
  name: "notification_lifecycle_and_coordination",
  up(db: DatabaseSync): void {
    // 1. Operational Notifications
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_notifications (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        risk_id TEXT,
        entity_id TEXT,
        recipient_id TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'SLACK',
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        message_text TEXT NOT NULL,
        blocks_json TEXT,
        fingerprint TEXT NOT NULL,
        policy_version TEXT NOT NULL DEFAULT '1.0',
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        suppression_reason TEXT,
        approved_at TEXT,
        approved_by TEXT,
        rejected_at TEXT,
        rejected_by TEXT,
        dispatched_at TEXT,
        dispatch_key TEXT,
        created_at TEXT NOT NULL,
        correlation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_op_notif_status ON operational_notifications(status);
      CREATE INDEX IF NOT EXISTS idx_op_notif_event ON operational_notifications(event_type);
      CREATE INDEX IF NOT EXISTS idx_op_notif_risk ON operational_notifications(risk_id);
      CREATE INDEX IF NOT EXISTS idx_op_notif_recipient ON operational_notifications(recipient_id);
      CREATE INDEX IF NOT EXISTS idx_op_notif_fingerprint ON operational_notifications(fingerprint);
      CREATE INDEX IF NOT EXISTS idx_op_notif_dispatch_key ON operational_notifications(dispatch_key);
    `);

    // 2. Human Acknowledgements
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_acknowledgements (
        id TEXT PRIMARY KEY,
        notification_id TEXT,
        risk_id TEXT,
        actor_id TEXT NOT NULL,
        comment TEXT,
        acknowledged_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notif_ack_notif ON notification_acknowledgements(notification_id);
      CREATE INDEX IF NOT EXISTS idx_notif_ack_risk ON notification_acknowledgements(risk_id);
      CREATE INDEX IF NOT EXISTS idx_notif_ack_actor ON notification_acknowledgements(actor_id);
    `);

    // 3. Risk Escalation History
    db.exec(`
      CREATE TABLE IF NOT EXISTS risk_escalations (
        id TEXT PRIMARY KEY,
        risk_id TEXT NOT NULL,
        escalation_level INTEGER NOT NULL DEFAULT 1,
        reason TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ESCALATED',
        escalated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_risk_esc_risk ON risk_escalations(risk_id);
      CREATE INDEX IF NOT EXISTS idx_risk_esc_level ON risk_escalations(escalation_level);
    `);

    // 4. Mitigation Proposals (Human-Controlled Execution Boundary)
    db.exec(`
      CREATE TABLE IF NOT EXISTS mitigation_proposals (
        id TEXT PRIMARY KEY,
        risk_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        proposed_action TEXT NOT NULL,
        target_entity_type TEXT NOT NULL,
        target_entity_id TEXT NOT NULL,
        rationale TEXT NOT NULL,
        supporting_evidence TEXT,
        expected_impact TEXT NOT NULL,
        proposed_owner_id TEXT,
        approval_status TEXT NOT NULL DEFAULT 'PROPOSED',
        execution_state TEXT NOT NULL DEFAULT 'UNEXECUTED',
        approved_by TEXT,
        approved_at TEXT,
        rejected_by TEXT,
        rejected_at TEXT,
        rejection_reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mitig_prop_risk ON mitigation_proposals(risk_id);
      CREATE INDEX IF NOT EXISTS idx_mitig_prop_status ON mitigation_proposals(approval_status);
      CREATE INDEX IF NOT EXISTS idx_mitig_prop_entity ON mitigation_proposals(target_entity_type, target_entity_id);
    `);

    // 5. Scheduled Digest State
    db.exec(`
      CREATE TABLE IF NOT EXISTS scheduled_digest_state (
        id TEXT PRIMARY KEY,
        digest_type TEXT NOT NULL,
        channel TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        last_generated_at TEXT NOT NULL,
        next_scheduled_at TEXT,
        summary_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sched_digest_type ON scheduled_digest_state(digest_type);
    `);
  },
};

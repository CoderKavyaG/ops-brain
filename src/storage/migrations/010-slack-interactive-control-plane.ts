import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 010: Secure Slack Interactive Control Plane & Human Approvals.
 *
 * Establishes persistent tables for:
 * 1. `slack_authorizations`: Trusted actor identity mapping, roles, and granular permissions.
 * 2. `slack_interactions`: Durable interaction state, replay protection, and idempotency tracking.
 */
export const migration010: Migration = {
  version: 10,
  name: "010-slack-interactive-control-plane",

  up(db: DatabaseSync): void {
    // 1. Slack Authorization Registry
    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_authorizations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        slack_user_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        roles_json TEXT NOT NULL DEFAULT '[]',
        permissions_json TEXT NOT NULL DEFAULT '[]',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(workspace_id, slack_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_slack_auth_workspace_user ON slack_authorizations(workspace_id, slack_user_id);
      CREATE INDEX IF NOT EXISTS idx_slack_auth_actor_id ON slack_authorizations(actor_id);
    `);

    // 2. Slack Interactions State & Idempotency
    db.exec(`
      CREATE TABLE IF NOT EXISTS slack_interactions (
        id TEXT PRIMARY KEY,
        trigger_id TEXT,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        interaction_type TEXT NOT NULL,
        action_id TEXT NOT NULL,
        action_value_json TEXT,
        target_entity_type TEXT NOT NULL,
        target_entity_id TEXT NOT NULL,
        target_version INTEGER,
        slack_user_id TEXT NOT NULL,
        actor_id TEXT,
        state TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        response_outcome_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        processed_at TEXT,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_slack_interactions_idemp ON slack_interactions(idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_slack_interactions_state ON slack_interactions(state);
      CREATE INDEX IF NOT EXISTS idx_slack_interactions_target ON slack_interactions(target_entity_type, target_entity_id);
    `);
  },
};

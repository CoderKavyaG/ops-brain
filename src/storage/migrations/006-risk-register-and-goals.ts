import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 006: Operational Risk Register, Strategic Goals & Briefings
 *
 * Establishes persistent schema for Phase 4 & Phase 8:
 * 1. canonical_goals: Strategic organizational goals/outcomes linked to projects.
 * 2. goal_task_links: Relational links between canonical tasks and strategic goals.
 * 3. risk_assessments: Persistent risk register with deterministic IDs, severity, confidence, lifecycle states.
 * 4. risk_history: Append-only audit trail of all risk transitions (severity/status mutations).
 * 5. risk_actions_log: Human action records (acknowledgements, mitigations, dismissals).
 * 6. briefing_snapshots: Persisted operational briefings and change-tracking fingerprints.
 */
export const migration006: Migration = {
  version: 6,
  name: "operational_risk_register_and_goals",
  up(db: DatabaseSync): void {
    // 1. Canonical Strategic Goals
    db.exec(`
      CREATE TABLE IF NOT EXISTS canonical_goals (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        project_id TEXT,
        target_date TEXT,
        status TEXT NOT NULL DEFAULT 'ON_TRACK',
        primary_owner_id TEXT,
        evidence_quote TEXT,
        source_meeting_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_canonical_goals_project ON canonical_goals(project_id);
      CREATE INDEX IF NOT EXISTS idx_canonical_goals_status ON canonical_goals(status);
      CREATE INDEX IF NOT EXISTS idx_canonical_goals_owner ON canonical_goals(primary_owner_id);
    `);

    // 2. Goal to Task Links
    db.exec(`
      CREATE TABLE IF NOT EXISTS goal_task_links (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        contribution_type TEXT NOT NULL DEFAULT 'DIRECT',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_goal_task_links_goal ON goal_task_links(goal_id);
      CREATE INDEX IF NOT EXISTS idx_goal_task_links_task ON goal_task_links(task_id);
    `);

    // 3. Persistent Risk Register
    db.exec(`
      CREATE TABLE IF NOT EXISTS risk_assessments (
        id TEXT PRIMARY KEY,
        risk_type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        affected_task_ids_json TEXT NOT NULL DEFAULT '[]',
        affected_project_ids_json TEXT NOT NULL DEFAULT '[]',
        affected_goal_ids_json TEXT NOT NULL DEFAULT '[]',
        severity TEXT NOT NULL DEFAULT 'MEDIUM',
        confidence TEXT NOT NULL DEFAULT 'HIGH',
        score REAL NOT NULL DEFAULT 50.0,
        status TEXT NOT NULL DEFAULT 'OPEN',
        acknowledged_at TEXT,
        acknowledged_by TEXT,
        mitigation_owner_id TEXT,
        mitigation_notes TEXT,
        dismissed_reason TEXT,
        dismissed_at TEXT,
        dismissed_by TEXT,
        first_detected_at TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        resolved_at TEXT,
        evidence_quote TEXT,
        explanation TEXT NOT NULL,
        impact_summary TEXT NOT NULL,
        recommended_action TEXT NOT NULL,
        root_cause_risk_id TEXT,
        rule_id TEXT NOT NULL,
        rule_version TEXT NOT NULL DEFAULT '1.0',
        detection_context_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_risk_assessments_type ON risk_assessments(risk_type);
      CREATE INDEX IF NOT EXISTS idx_risk_assessments_status ON risk_assessments(status);
      CREATE INDEX IF NOT EXISTS idx_risk_assessments_severity ON risk_assessments(severity);
      CREATE INDEX IF NOT EXISTS idx_risk_assessments_entity ON risk_assessments(entity_type, entity_id);
      CREATE INDEX IF NOT EXISTS idx_risk_assessments_root ON risk_assessments(root_cause_risk_id);
    `);

    // 4. Append-Only Risk History Audit
    db.exec(`
      CREATE TABLE IF NOT EXISTS risk_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        risk_id TEXT NOT NULL REFERENCES risk_assessments(id),
        change_type TEXT NOT NULL,
        old_severity TEXT,
        new_severity TEXT,
        old_status TEXT,
        new_status TEXT,
        reason TEXT,
        changed_by TEXT NOT NULL DEFAULT 'SYSTEM',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_risk_history_risk ON risk_history(risk_id);
      CREATE INDEX IF NOT EXISTS idx_risk_history_created ON risk_history(created_at);
    `);

    // 5. Human Risk Actions Log
    db.exec(`
      CREATE TABLE IF NOT EXISTS risk_actions_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        risk_id TEXT NOT NULL REFERENCES risk_assessments(id),
        action_type TEXT NOT NULL,
        performed_by TEXT NOT NULL,
        action_payload_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_risk_actions_risk ON risk_actions_log(risk_id);
    `);

    // 6. Briefing Snapshots
    db.exec(`
      CREATE TABLE IF NOT EXISTS briefing_snapshots (
        id TEXT PRIMARY KEY,
        generated_at TEXT NOT NULL,
        as_of_date TEXT NOT NULL,
        briefing_markdown TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        risk_counts_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_briefing_snapshots_generated ON briefing_snapshots(generated_at);
    `);
  },
};

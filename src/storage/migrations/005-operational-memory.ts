import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "../types.js";

/**
 * Migration 005: Persistent Operational Memory Layer
 *
 * Establishes persistent schema for cross-meeting operational understanding:
 * 1. operational_people: Persistent identity store with canonical person IDs, aliases, and contacts.
 * 2. identity_mappings: Explicit mappings from mentions/emails/Slack IDs to canonical identities.
 * 3. operational_projects: Persistent projects and strategic goals.
 * 4. canonical_tasks: Persistent operational tasks existing independently of single meeting proposals.
 * 5. proposal_canonical_links: Mapping between meeting-level proposals and canonical operational tasks.
 * 6. task_change_history: Immutable chronological record of all task state, owner, deadline, and blocker changes.
 * 7. task_dependencies: Persistent cross-meeting directed dependency graph edges.
 * 8. operational_decisions: Persistent meeting decisions, tracking confirmations, supersessions, and contradictions.
 */
export const migration005: Migration = {
  version: 5,
  name: "persistent_operational_memory",
  up(db: DatabaseSync): void {
    // 1. Operational People (Identities)
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_people (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        primary_email TEXT UNIQUE,
        role TEXT,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        notion_user_id TEXT,
        slack_user_id TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        evidence_summary TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operational_people_email ON operational_people(primary_email);
      CREATE INDEX IF NOT EXISTS idx_operational_people_status ON operational_people(status);
    `);

    // 2. Explicit Identity Mappings
    db.exec(`
      CREATE TABLE IF NOT EXISTS identity_mappings (
        id TEXT PRIMARY KEY,
        raw_mention TEXT NOT NULL UNIQUE,
        canonical_person_id TEXT NOT NULL REFERENCES operational_people(id),
        source TEXT NOT NULL DEFAULT 'MANUAL',
        confidence REAL NOT NULL DEFAULT 1.0,
        notes TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_identity_mappings_mention ON identity_mappings(raw_mention);
      CREATE INDEX IF NOT EXISTS idx_identity_mappings_person ON identity_mappings(canonical_person_id);
    `);

    // 3. Operational Projects & Goals
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        target_outcome TEXT,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operational_projects_name ON operational_projects(name);
      CREATE INDEX IF NOT EXISTS idx_operational_projects_code ON operational_projects(code);
    `);

    // 4. Canonical Tasks
    db.exec(`
      CREATE TABLE IF NOT EXISTS canonical_tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        normalized_title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'PROPOSED',
        priority TEXT NOT NULL DEFAULT 'MEDIUM',
        primary_owner_id TEXT,
        co_owner_ids_json TEXT NOT NULL DEFAULT '[]',
        project_id TEXT,
        due_date TEXT,
        first_observed_meeting_id TEXT NOT NULL,
        last_observed_meeting_id TEXT NOT NULL,
        first_observed_at TEXT NOT NULL,
        last_observed_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        review_status TEXT NOT NULL DEFAULT 'IN_REVIEW',
        superseded_by_task_id TEXT,
        canonical_fingerprint TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_canonical_tasks_fingerprint ON canonical_tasks(canonical_fingerprint);
      CREATE INDEX IF NOT EXISTS idx_canonical_tasks_project ON canonical_tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_canonical_tasks_owner ON canonical_tasks(primary_owner_id);
      CREATE INDEX IF NOT EXISTS idx_canonical_tasks_status ON canonical_tasks(status, review_status);
      CREATE INDEX IF NOT EXISTS idx_canonical_tasks_due_date ON canonical_tasks(due_date);
    `);

    // 5. Proposal to Canonical Task Links
    db.exec(`
      CREATE TABLE IF NOT EXISTS proposal_canonical_links (
        proposal_id TEXT NOT NULL,
        meeting_id TEXT NOT NULL,
        canonical_task_id TEXT NOT NULL REFERENCES canonical_tasks(id),
        match_type TEXT NOT NULL,
        match_signals_json TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (proposal_id, meeting_id, canonical_task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_prop_canon_links_canonical ON proposal_canonical_links(canonical_task_id);
      CREATE INDEX IF NOT EXISTS idx_prop_canon_links_meeting ON proposal_canonical_links(meeting_id);
    `);

    // 6. Task Change History (Immutable Timeline)
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_change_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES canonical_tasks(id),
        change_type TEXT NOT NULL,
        field_name TEXT,
        old_value TEXT,
        new_value TEXT,
        source_meeting_id TEXT,
        evidence_quote TEXT,
        actor_type TEXT NOT NULL DEFAULT 'SYSTEM',
        actor_id TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        audit_event_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_task_change_history_task ON task_change_history(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_task_change_history_meeting ON task_change_history(source_meeting_id);
    `);

    // 7. Persistent Cross-Meeting Dependency Graph
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_dependencies (
        id TEXT PRIMARY KEY,
        prerequisite_task_id TEXT NOT NULL REFERENCES canonical_tasks(id),
        dependent_task_id TEXT NOT NULL REFERENCES canonical_tasks(id),
        relationship_type TEXT NOT NULL DEFAULT 'DEPENDS_ON',
        source_meeting_id TEXT NOT NULL,
        evidence_quote TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        confidence REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(prerequisite_task_id, dependent_task_id, relationship_type)
      );
      CREATE INDEX IF NOT EXISTS idx_task_deps_prereq ON task_dependencies(prerequisite_task_id);
      CREATE INDEX IF NOT EXISTS idx_task_deps_dependent ON task_dependencies(dependent_task_id);
      CREATE INDEX IF NOT EXISTS idx_task_deps_status ON task_dependencies(status);
    `);

    // 8. Operational Decisions
    db.exec(`
      CREATE TABLE IF NOT EXISTS operational_decisions (
        id TEXT PRIMARY KEY,
        decision_text TEXT NOT NULL,
        normalized_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        decision_maker_ids_json TEXT NOT NULL DEFAULT '[]',
        project_id TEXT REFERENCES operational_projects(id),
        source_meeting_id TEXT NOT NULL,
        evidence_quote TEXT NOT NULL,
        decision_date TEXT,
        superseded_by_id TEXT,
        conflict_with_id TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_decisions_project ON operational_decisions(project_id);
      CREATE INDEX IF NOT EXISTS idx_decisions_status ON operational_decisions(status);
      CREATE INDEX IF NOT EXISTS idx_decisions_meeting ON operational_decisions(source_meeting_id);
    `);
  },
};

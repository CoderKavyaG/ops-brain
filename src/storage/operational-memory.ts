import type { DatabaseSync } from "node:sqlite";
import type { StorageEngine } from "./database.js";
import type {
  OperationalPerson,
  IdentityMapping,
  OperationalProject,
  CanonicalTask,
  CanonicalTaskStatus,
  ProposalCanonicalLink,
  TaskChangeRecord,
  TaskChangeType,
  PersistentDependencyEdge,
  OperationalDecision,
} from "../contracts/operational-memory.js";

export interface UpsertPersonParams {
  id: string;
  displayName: string;
  primaryEmail?: string | null;
  role?: string | null;
  aliases?: string[];
  notionUserId?: string | null;
  slackUserId?: string | null;
  confidence?: number;
  evidenceSummary?: string | null;
  status?: "ACTIVE" | "INACTIVE";
  createdAt?: string;
  updatedAt?: string;
}

export interface UpsertProjectParams {
  id: string;
  name: string;
  code?: string | null;
  description?: string | null;
  status?: "ACTIVE" | "COMPLETED" | "PAUSED" | "PLANNED";
  targetOutcome?: string | null;
  aliases?: string[];
  confidence?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpsertCanonicalTaskParams {
  id: string;
  title: string;
  normalizedTitle?: string;
  firstObservedMeetingId?: string;
  lastObservedMeetingId?: string;
  firstObservedAt: string;
  lastObservedAt: string;
  canonicalFingerprint?: string;
  description?: string | null;
  status?: CanonicalTaskStatus;
  priority?: "URGENT" | "HIGH" | "MEDIUM" | "LOW";
  primaryOwnerId?: string | null;
  coOwnerIds?: string[];
  projectId?: string | null;
  dueDate?: string | null;
  version?: number;
  reviewStatus?: "IN_REVIEW" | "APPROVED" | "REJECTED";
  supersededByTaskId?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface RecordTaskChangeParams {
  taskId: string;
  changeType: TaskChangeType;
  fieldName?: string | null;
  oldValue?: string | null;
  newValue?: string | null;
  sourceMeetingId?: string | null;
  evidenceQuote?: string | null;
  actorType?: "HUMAN" | "SYSTEM" | "EXTRACTION" | "EXTERNAL";
  actorId?: string | null;
  confidence?: number;
  auditEventId?: string | null;
  createdAt?: string;
}

export interface UpsertDecisionParams {
  id: string;
  decisionText: string;
  normalizedText: string;
  sourceMeetingId: string;
  evidenceQuote: string;
  status?: "ACTIVE" | "SUPERSEDED" | "CONTRADICTED" | "AMENDED";
  decisionMakerIds?: string[];
  projectId?: string | null;
  decisionDate?: string | null;
  supersededById?: string | null;
  conflictWithId?: string | null;
  confidence?: number;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Operational Memory Repository backed by SQLite.
 *
 * Implements persistent data access for:
 * - People & Identity Mappings
 * - Projects & Strategic Goals
 * - Canonical Tasks
 * - Proposal-to-Canonical Links
 * - Task Change History (Immutable Timeline)
 * - Persistent Cross-Meeting Dependency Graph
 * - Operational Decisions & Conflict Tracking
 */
export class OperationalMemory {
  private db: DatabaseSync;

  constructor(private storage: StorageEngine) {
    this.db = storage.db;
  }

  // ---------------------------------------------------------------------------
  // 1. People / Identity Management
  // ---------------------------------------------------------------------------

  upsertPerson(person: UpsertPersonParams): OperationalPerson {
    const now = new Date().toISOString();
    const createdAt = person.createdAt ?? now;
    const updatedAt = person.updatedAt ?? now;
    const aliasesJson = JSON.stringify(person.aliases ?? []);

    const stmt = this.db.prepare(`
      INSERT INTO operational_people (
        id, display_name, primary_email, role, aliases_json, notion_user_id, slack_user_id,
        confidence, evidence_summary, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        primary_email = COALESCE(excluded.primary_email, operational_people.primary_email),
        role = COALESCE(excluded.role, operational_people.role),
        aliases_json = excluded.aliases_json,
        notion_user_id = COALESCE(excluded.notion_user_id, operational_people.notion_user_id),
        slack_user_id = COALESCE(excluded.slack_user_id, operational_people.slack_user_id),
        confidence = excluded.confidence,
        evidence_summary = COALESCE(excluded.evidence_summary, operational_people.evidence_summary),
        status = excluded.status,
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      person.id,
      person.displayName,
      person.primaryEmail ?? null,
      person.role ?? null,
      aliasesJson,
      person.notionUserId ?? null,
      person.slackUserId ?? null,
      person.confidence ?? 1.0,
      person.evidenceSummary ?? null,
      person.status ?? "ACTIVE",
      createdAt,
      updatedAt
    );

    return this.getPersonById(person.id)!;
  }

  getPersonById(id: string): OperationalPerson | null {
    const stmt = this.db.prepare(`
      SELECT id, display_name, primary_email, role, aliases_json, notion_user_id, slack_user_id,
             confidence, evidence_summary, status, created_at, updated_at
      FROM operational_people
      WHERE id = ?;
    `);
    const row = stmt.get(id) as any;
    if (!row) return null;

    return {
      id: row.id,
      displayName: row.display_name,
      primaryEmail: row.primary_email,
      role: row.role,
      aliases: JSON.parse(row.aliases_json || "[]"),
      notionUserId: row.notion_user_id,
      slackUserId: row.slack_user_id,
      confidence: row.confidence,
      evidenceSummary: row.evidence_summary,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getAllPeople(): OperationalPerson[] {
    const stmt = this.db.prepare(`
      SELECT id, display_name, primary_email, role, aliases_json, notion_user_id, slack_user_id,
             confidence, evidence_summary, status, created_at, updated_at
      FROM operational_people
      ORDER BY display_name ASC;
    `);
    const rows = stmt.all() as any[];
    return rows.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      primaryEmail: row.primary_email,
      role: row.role,
      aliases: JSON.parse(row.aliases_json || "[]"),
      notionUserId: row.notion_user_id,
      slackUserId: row.slack_user_id,
      confidence: row.confidence,
      evidenceSummary: row.evidence_summary,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  addIdentityMapping(mapping: { rawMention: string; canonicalPersonId: string; id?: string; source?: "MANUAL" | "EVIDENCED" | "CONFIG"; confidence?: number; notes?: string | null; createdAt?: string }): IdentityMapping {
    const id = mapping.id ?? `map-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const createdAt = mapping.createdAt ?? new Date().toISOString();
    const rawMentionNorm = mapping.rawMention.trim().toLowerCase();

    const stmt = this.db.prepare(`
      INSERT INTO identity_mappings (id, raw_mention, canonical_person_id, source, confidence, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(raw_mention) DO UPDATE SET
        canonical_person_id = excluded.canonical_person_id,
        source = excluded.source,
        confidence = excluded.confidence,
        notes = excluded.notes;
    `);

    stmt.run(
      id,
      rawMentionNorm,
      mapping.canonicalPersonId,
      mapping.source ?? "MANUAL",
      mapping.confidence ?? 1.0,
      mapping.notes ?? null,
      createdAt
    );

    return {
      id,
      rawMention: rawMentionNorm,
      canonicalPersonId: mapping.canonicalPersonId,
      source: mapping.source ?? "MANUAL",
      confidence: mapping.confidence ?? 1.0,
      notes: mapping.notes ?? null,
      createdAt,
    };
  }

  getIdentityMapping(rawMention: string): IdentityMapping | null {
    const stmt = this.db.prepare(`
      SELECT id, raw_mention, canonical_person_id, source, confidence, notes, created_at
      FROM identity_mappings
      WHERE raw_mention = ?;
    `);
    const row = stmt.get(rawMention.trim().toLowerCase()) as any;
    if (!row) return null;

    return {
      id: row.id,
      rawMention: row.raw_mention,
      canonicalPersonId: row.canonical_person_id,
      source: row.source,
      confidence: row.confidence,
      notes: row.notes,
      createdAt: row.created_at,
    };
  }

  getAllIdentityMappings(): IdentityMapping[] {
    const stmt = this.db.prepare(`
      SELECT id, raw_mention, canonical_person_id, source, confidence, notes, created_at
      FROM identity_mappings
      ORDER BY raw_mention ASC;
    `);
    const rows = stmt.all() as any[];
    return rows.map((r) => ({
      id: r.id,
      rawMention: r.raw_mention,
      canonicalPersonId: r.canonical_person_id,
      source: r.source,
      confidence: r.confidence,
      notes: r.notes,
      createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // 2. Project / Goal Management
  // ---------------------------------------------------------------------------

  upsertProject(project: UpsertProjectParams): OperationalProject {
    const now = new Date().toISOString();
    const createdAt = project.createdAt ?? now;
    const updatedAt = project.updatedAt ?? now;
    const aliasesJson = JSON.stringify(project.aliases ?? []);

    const stmt = this.db.prepare(`
      INSERT INTO operational_projects (
        id, name, code, description, status, target_outcome, aliases_json, confidence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        code = COALESCE(excluded.code, operational_projects.code),
        description = COALESCE(excluded.description, operational_projects.description),
        status = excluded.status,
        target_outcome = COALESCE(excluded.target_outcome, operational_projects.target_outcome),
        aliases_json = excluded.aliases_json,
        confidence = excluded.confidence,
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      project.id,
      project.name,
      project.code ?? null,
      project.description ?? null,
      project.status ?? "ACTIVE",
      project.targetOutcome ?? null,
      aliasesJson,
      project.confidence ?? 1.0,
      createdAt,
      updatedAt
    );

    return this.getProjectById(project.id)!;
  }

  getProjectById(id: string): OperationalProject | null {
    const stmt = this.db.prepare(`
      SELECT id, name, code, description, status, target_outcome, aliases_json, confidence, created_at, updated_at
      FROM operational_projects
      WHERE id = ?;
    `);
    const row = stmt.get(id) as any;
    if (!row) return null;

    return {
      id: row.id,
      name: row.name,
      code: row.code,
      description: row.description,
      status: row.status,
      targetOutcome: row.target_outcome,
      aliases: JSON.parse(row.aliases_json || "[]"),
      confidence: row.confidence,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getAllProjects(): OperationalProject[] {
    const stmt = this.db.prepare(`
      SELECT id, name, code, description, status, target_outcome, aliases_json, confidence, created_at, updated_at
      FROM operational_projects
      ORDER BY name ASC;
    `);
    const rows = stmt.all() as any[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      code: r.code,
      description: r.description,
      status: r.status,
      targetOutcome: r.target_outcome,
      aliases: JSON.parse(rowAliases(r)),
      confidence: r.confidence,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // 3. Canonical Task Management
  // ---------------------------------------------------------------------------

  upsertCanonicalTask(task: UpsertCanonicalTaskParams): CanonicalTask {
    const now = new Date().toISOString();
    const createdAt = task.createdAt ?? now;
    const updatedAt = task.updatedAt ?? now;
    const coOwnerIdsJson = JSON.stringify(task.coOwnerIds ?? []);

    const stmt = this.db.prepare(`
      INSERT INTO canonical_tasks (
        id, title, normalized_title, description, status, priority, primary_owner_id,
        co_owner_ids_json, project_id, due_date, first_observed_meeting_id, last_observed_meeting_id,
        first_observed_at, last_observed_at, version, review_status, superseded_by_task_id,
        canonical_fingerprint, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        normalized_title = excluded.normalized_title,
        description = COALESCE(excluded.description, canonical_tasks.description),
        status = excluded.status,
        priority = excluded.priority,
        primary_owner_id = COALESCE(excluded.primary_owner_id, canonical_tasks.primary_owner_id),
        co_owner_ids_json = excluded.co_owner_ids_json,
        project_id = COALESCE(excluded.project_id, canonical_tasks.project_id),
        due_date = excluded.due_date,
        last_observed_meeting_id = excluded.last_observed_meeting_id,
        last_observed_at = excluded.last_observed_at,
        version = excluded.version,
        review_status = excluded.review_status,
        superseded_by_task_id = excluded.superseded_by_task_id,
        canonical_fingerprint = excluded.canonical_fingerprint,
        updated_at = excluded.updated_at;
    `);

    const normalizedTitle = task.normalizedTitle ?? task.title.toLowerCase().trim();
    const firstObservedMeetingId = task.firstObservedMeetingId ?? "meeting-direct";
    const lastObservedMeetingId = task.lastObservedMeetingId ?? firstObservedMeetingId;
    const canonicalFingerprint = task.canonicalFingerprint ?? `fp-${task.id}`;

    stmt.run(
      task.id,
      task.title,
      normalizedTitle,
      task.description ?? null,
      task.status ?? "PROPOSED",
      task.priority ?? "MEDIUM",
      task.primaryOwnerId ?? null,
      coOwnerIdsJson,
      task.projectId ?? null,
      task.dueDate ?? null,
      firstObservedMeetingId,
      lastObservedMeetingId,
      task.firstObservedAt ?? now,
      task.lastObservedAt ?? now,
      task.version ?? 1,
      task.reviewStatus ?? "IN_REVIEW",
      task.supersededByTaskId ?? null,
      canonicalFingerprint,
      createdAt,
      updatedAt
    );

    return this.getCanonicalTaskById(task.id)!;
  }

  /**
   * Updates discrete fields of a canonical task with explicit NULL support.
   */
  updateCanonicalTask(
    id: string,
    updates: {
      title?: string;
      description?: string | null;
      status?: CanonicalTaskStatus;
      priority?: "URGENT" | "HIGH" | "MEDIUM" | "LOW";
      primaryOwnerId?: string | null;
      dueDate?: string | null;
      version?: number;
      lastObservedAt?: string;
      updatedAt?: string;
    }
  ): CanonicalTask | null {
    const existing = this.getCanonicalTaskById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const title = updates.title !== undefined ? updates.title : existing.title;
    const normalizedTitle = updates.title !== undefined ? updates.title.toLowerCase().trim() : existing.normalizedTitle;
    const description = updates.description !== undefined ? updates.description : existing.description;
    const status = updates.status !== undefined ? updates.status : existing.status;
    const priority = updates.priority !== undefined ? updates.priority : existing.priority;
    const primaryOwnerId = updates.primaryOwnerId !== undefined ? updates.primaryOwnerId : existing.primaryOwnerId;
    const dueDate = updates.dueDate !== undefined ? updates.dueDate : existing.dueDate;
    const version = updates.version !== undefined ? updates.version : existing.version + 1;
    const lastObservedAt = updates.lastObservedAt ?? now;
    const updatedAt = updates.updatedAt ?? now;

    const stmt = this.db.prepare(`
      UPDATE canonical_tasks
      SET title = ?,
          normalized_title = ?,
          description = ?,
          status = ?,
          priority = ?,
          primary_owner_id = ?,
          due_date = ?,
          version = ?,
          last_observed_at = ?,
          updated_at = ?
      WHERE id = ?;
    `);

    stmt.run(
      title,
      normalizedTitle,
      description,
      status,
      priority,
      primaryOwnerId,
      dueDate,
      version,
      lastObservedAt,
      updatedAt,
      id
    );

    return this.getCanonicalTaskById(id);
  }

  getCanonicalTaskById(id: string): CanonicalTask | null {
    const stmt = this.db.prepare(`
      SELECT id, title, normalized_title, description, status, priority, primary_owner_id,
             co_owner_ids_json, project_id, due_date, first_observed_meeting_id, last_observed_meeting_id,
             first_observed_at, last_observed_at, version, review_status, superseded_by_task_id,
             canonical_fingerprint, created_at, updated_at
      FROM canonical_tasks
      WHERE id = ?;
    `);
    const row = stmt.get(id) as any;
    if (!row) return null;

    return this.mapCanonicalTaskRow(row);
  }

  findCanonicalTaskByFingerprint(fingerprint: string): CanonicalTask | null {
    const stmt = this.db.prepare(`
      SELECT id, title, normalized_title, description, status, priority, primary_owner_id,
             co_owner_ids_json, project_id, due_date, first_observed_meeting_id, last_observed_meeting_id,
             first_observed_at, last_observed_at, version, review_status, superseded_by_task_id,
             canonical_fingerprint, created_at, updated_at
      FROM canonical_tasks
      WHERE canonical_fingerprint = ?
      LIMIT 1;
    `);
    const row = stmt.get(fingerprint) as any;
    if (!row) return null;

    return this.mapCanonicalTaskRow(row);
  }

  findCanonicalTasksByNormalizedTitle(normalizedTitle: string): CanonicalTask[] {
    const stmt = this.db.prepare(`
      SELECT id, title, normalized_title, description, status, priority, primary_owner_id,
             co_owner_ids_json, project_id, due_date, first_observed_meeting_id, last_observed_meeting_id,
             first_observed_at, last_observed_at, version, review_status, superseded_by_task_id,
             canonical_fingerprint, created_at, updated_at
      FROM canonical_tasks
      WHERE normalized_title = ?;
    `);
    const rows = stmt.all(normalizedTitle) as any[];
    return rows.map((r) => this.mapCanonicalTaskRow(r));
  }

  getAllCanonicalTasks(): CanonicalTask[] {
    const stmt = this.db.prepare(`
      SELECT id, title, normalized_title, description, status, priority, primary_owner_id,
             co_owner_ids_json, project_id, due_date, first_observed_meeting_id, last_observed_meeting_id,
             first_observed_at, last_observed_at, version, review_status, superseded_by_task_id,
             canonical_fingerprint, created_at, updated_at
      FROM canonical_tasks
      ORDER BY created_at ASC;
    `);
    const rows = stmt.all() as any[];
    return rows.map((r) => this.mapCanonicalTaskRow(r));
  }

  private mapCanonicalTaskRow(row: any): CanonicalTask {
    return {
      id: row.id,
      title: row.title,
      normalizedTitle: row.normalized_title,
      description: row.description,
      status: row.status,
      priority: row.priority,
      primaryOwnerId: row.primary_owner_id,
      coOwnerIds: JSON.parse(row.co_owner_ids_json || "[]"),
      projectId: row.project_id,
      dueDate: row.due_date,
      firstObservedMeetingId: row.first_observed_meeting_id,
      lastObservedMeetingId: row.last_observed_meeting_id,
      firstObservedAt: row.first_observed_at,
      lastObservedAt: row.last_observed_at,
      version: row.version,
      reviewStatus: row.review_status,
      supersededByTaskId: row.superseded_by_task_id,
      canonicalFingerprint: row.canonical_fingerprint,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Proposal to Canonical Task Links
  // ---------------------------------------------------------------------------

  recordProposalCanonicalLink(link: ProposalCanonicalLink): void {
    const matchSignalsJson = link.matchSignals ? JSON.stringify(link.matchSignals) : null;
    const stmt = this.db.prepare(`
      INSERT INTO proposal_canonical_links (
        proposal_id, meeting_id, canonical_task_id, match_type, match_signals_json, confidence, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id, meeting_id, canonical_task_id) DO UPDATE SET
        match_type = excluded.match_type,
        match_signals_json = excluded.match_signals_json,
        confidence = excluded.confidence;
    `);
    stmt.run(
      link.proposalId,
      link.meetingId,
      link.canonicalTaskId,
      link.matchType,
      matchSignalsJson,
      link.confidence,
      link.createdAt
    );
  }

  getCanonicalTaskIdForProposal(proposalId: string, meetingId: string): string | null {
    const stmt = this.db.prepare(`
      SELECT canonical_task_id FROM proposal_canonical_links
      WHERE proposal_id = ? AND meeting_id = ?;
    `);
    const row = stmt.get(proposalId, meetingId) as any;
    return row?.canonical_task_id ?? null;
  }

  getProposalsForCanonicalTask(canonicalTaskId: string): { proposalId: string; meetingId: string; matchType: string; createdAt: string }[] {
    const stmt = this.db.prepare(`
      SELECT proposal_id, meeting_id, match_type, created_at
      FROM proposal_canonical_links
      WHERE canonical_task_id = ?
      ORDER BY created_at ASC;
    `);
    const rows = stmt.all(canonicalTaskId) as any[];
    return rows.map((r) => ({
      proposalId: r.proposal_id,
      meetingId: r.meeting_id,
      matchType: r.match_type,
      createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // 5. Task Change History (Immutable Timeline)
  // ---------------------------------------------------------------------------

  recordTaskChange(change: RecordTaskChangeParams): TaskChangeRecord {
    const createdAt = change.createdAt ?? new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO task_change_history (
        task_id, change_type, field_name, old_value, new_value, source_meeting_id,
        evidence_quote, actor_type, actor_id, confidence, audit_event_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);
    const result = stmt.run(
      change.taskId,
      change.changeType,
      change.fieldName ?? null,
      change.oldValue ?? null,
      change.newValue ?? null,
      change.sourceMeetingId ?? null,
      change.evidenceQuote ?? null,
      change.actorType ?? "SYSTEM",
      change.actorId ?? null,
      change.confidence ?? 1.0,
      change.auditEventId ?? null,
      createdAt
    );

    return {
      ...change,
      id: Number(result.lastInsertRowid),
      fieldName: change.fieldName ?? null,
      oldValue: change.oldValue ?? null,
      newValue: change.newValue ?? null,
      sourceMeetingId: change.sourceMeetingId ?? null,
      evidenceQuote: change.evidenceQuote ?? null,
      actorType: change.actorType ?? "SYSTEM",
      actorId: change.actorId ?? null,
      confidence: change.confidence ?? 1.0,
      auditEventId: change.auditEventId ?? null,
      createdAt,
    };
  }

  getTaskHistory(taskId: string): TaskChangeRecord[] {
    const stmt = this.db.prepare(`
      SELECT id, task_id, change_type, field_name, old_value, new_value, source_meeting_id,
             evidence_quote, actor_type, actor_id, confidence, audit_event_id, created_at
      FROM task_change_history
      WHERE task_id = ?
      ORDER BY id ASC;
    `);
    const rows = stmt.all(taskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      changeType: r.change_type,
      fieldName: r.field_name,
      oldValue: r.old_value,
      newValue: r.new_value,
      sourceMeetingId: r.source_meeting_id,
      evidenceQuote: r.evidence_quote,
      actorType: r.actor_type,
      actorId: r.actor_id,
      confidence: r.confidence,
      auditEventId: r.audit_event_id,
      createdAt: r.created_at,
    }));
  }

  getTaskChangeHistory(taskId: string): TaskChangeRecord[] {
    return this.getTaskHistory(taskId);
  }

  // ---------------------------------------------------------------------------
  // 6. Persistent Cross-Meeting Dependency Graph
  // ---------------------------------------------------------------------------

  upsertDependencyEdge(edge: PersistentDependencyEdge): void {
    this.addDependencyEdge(edge);
  }

  addDependencyEdge(edge: PersistentDependencyEdge): void {
    const stmt = this.db.prepare(`
      INSERT INTO task_dependencies (
        id, prerequisite_task_id, dependent_task_id, relationship_type, source_meeting_id,
        evidence_quote, status, confidence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(prerequisite_task_id, dependent_task_id, relationship_type) DO UPDATE SET
        evidence_quote = excluded.evidence_quote,
        status = excluded.status,
        confidence = excluded.confidence,
        updated_at = excluded.updated_at;
    `);
    stmt.run(
      edge.id,
      edge.prerequisiteTaskId,
      edge.dependentTaskId,
      edge.relationshipType ?? "DEPENDS_ON",
      edge.sourceMeetingId,
      edge.evidenceQuote,
      edge.status ?? "ACTIVE",
      edge.confidence ?? 1.0,
      edge.createdAt ?? new Date().toISOString(),
      edge.updatedAt ?? new Date().toISOString()
    );
  }

  getAllDependencyEdges(statusFilter?: "ACTIVE" | "RESOLVED" | "SUPERSEDED"): PersistentDependencyEdge[] {
    let sql = `
      SELECT id, prerequisite_task_id, dependent_task_id, relationship_type, source_meeting_id,
             evidence_quote, status, confidence, created_at, updated_at
      FROM task_dependencies
    `;
    const params: any[] = [];
    if (statusFilter) {
      sql += " WHERE status = ?";
      params.push(statusFilter);
    }
    sql += " ORDER BY created_at ASC;";

    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as any[];
    return rows.map((r) => ({
      id: r.id,
      prerequisiteTaskId: r.prerequisite_task_id,
      dependentTaskId: r.dependent_task_id,
      relationshipType: r.relationship_type,
      sourceMeetingId: r.source_meeting_id,
      evidenceQuote: r.evidence_quote,
      status: r.status,
      confidence: r.confidence,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getPrerequisitesForTask(taskId: string): PersistentDependencyEdge[] {
    const stmt = this.db.prepare(`
      SELECT id, prerequisite_task_id, dependent_task_id, relationship_type, source_meeting_id,
             evidence_quote, status, confidence, created_at, updated_at
      FROM task_dependencies
      WHERE dependent_task_id = ? AND status = 'ACTIVE'
      ORDER BY created_at ASC;
    `);
    const rows = stmt.all(taskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      prerequisiteTaskId: r.prerequisite_task_id,
      dependentTaskId: r.dependent_task_id,
      relationshipType: r.relationship_type,
      sourceMeetingId: r.source_meeting_id,
      evidenceQuote: r.evidence_quote,
      status: r.status,
      confidence: r.confidence,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getDependentsForTask(taskId: string): PersistentDependencyEdge[] {
    const stmt = this.db.prepare(`
      SELECT id, prerequisite_task_id, dependent_task_id, relationship_type, source_meeting_id,
             evidence_quote, status, confidence, created_at, updated_at
      FROM task_dependencies
      WHERE prerequisite_task_id = ? AND status = 'ACTIVE'
      ORDER BY created_at ASC;
    `);
    const rows = stmt.all(taskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      prerequisiteTaskId: r.prerequisite_task_id,
      dependentTaskId: r.dependent_task_id,
      relationshipType: r.relationship_type,
      sourceMeetingId: r.source_meeting_id,
      evidenceQuote: r.evidence_quote,
      status: r.status,
      confidence: r.confidence,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  // ---------------------------------------------------------------------------
  // 7. Operational Decisions & Conflict Tracking
  // ---------------------------------------------------------------------------

  upsertDecision(decision: UpsertDecisionParams): OperationalDecision {
    const now = new Date().toISOString();
    const createdAt = decision.createdAt ?? now;
    const updatedAt = decision.updatedAt ?? now;
    const makersJson = JSON.stringify(decision.decisionMakerIds ?? []);

    const stmt = this.db.prepare(`
      INSERT INTO operational_decisions (
        id, decision_text, normalized_text, status, decision_maker_ids_json, project_id,
        source_meeting_id, evidence_quote, decision_date, superseded_by_id, conflict_with_id,
        confidence, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        decision_text = excluded.decision_text,
        normalized_text = excluded.normalized_text,
        status = excluded.status,
        decision_maker_ids_json = excluded.decision_maker_ids_json,
        project_id = COALESCE(excluded.project_id, operational_decisions.project_id),
        evidence_quote = excluded.evidence_quote,
        decision_date = COALESCE(excluded.decision_date, operational_decisions.decision_date),
        superseded_by_id = excluded.superseded_by_id,
        conflict_with_id = excluded.conflict_with_id,
        confidence = excluded.confidence,
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      decision.id,
      decision.decisionText,
      decision.normalizedText,
      decision.status ?? "ACTIVE",
      makersJson,
      decision.projectId ?? null,
      decision.sourceMeetingId,
      decision.evidenceQuote,
      decision.decisionDate ?? null,
      decision.supersededById ?? null,
      decision.conflictWithId ?? null,
      decision.confidence ?? 1.0,
      createdAt,
      updatedAt
    );

    return this.getDecisionById(decision.id)!;
  }

  getDecisionById(id: string): OperationalDecision | null {
    const stmt = this.db.prepare(`
      SELECT id, decision_text, normalized_text, status, decision_maker_ids_json, project_id,
             source_meeting_id, evidence_quote, decision_date, superseded_by_id, conflict_with_id,
             confidence, created_at, updated_at
      FROM operational_decisions
      WHERE id = ?;
    `);
    const row = stmt.get(id) as any;
    if (!row) return null;

    return {
      id: row.id,
      decisionText: row.decision_text,
      normalizedText: row.normalized_text,
      status: row.status,
      decisionMakerIds: JSON.parse(row.decision_maker_ids_json || "[]"),
      projectId: row.project_id,
      sourceMeetingId: row.source_meeting_id,
      evidenceQuote: row.evidence_quote,
      decisionDate: row.decision_date,
      supersededById: row.superseded_by_id,
      conflictWithId: row.conflict_with_id,
      confidence: row.confidence,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getAllDecisions(): OperationalDecision[] {
    const stmt = this.db.prepare(`
      SELECT id, decision_text, normalized_text, status, decision_maker_ids_json, project_id,
             source_meeting_id, evidence_quote, decision_date, superseded_by_id, conflict_with_id,
             confidence, created_at, updated_at
      FROM operational_decisions
      ORDER BY created_at ASC;
    `);
    const rows = stmt.all() as any[];
    return rows.map((r) => ({
      id: r.id,
      decisionText: r.decision_text,
      normalizedText: r.normalized_text,
      status: r.status,
      decisionMakerIds: JSON.parse(r.decision_maker_ids_json || "[]"),
      projectId: r.project_id,
      sourceMeetingId: r.source_meeting_id,
      evidenceQuote: r.evidence_quote,
      decisionDate: r.decision_date,
      supersededById: r.superseded_by_id,
      conflictWithId: r.conflict_with_id,
      confidence: r.confidence,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }
}

function rowAliases(row: any): string {
  return row.aliases_json || "[]";
}

import type { DatabaseSync } from "node:sqlite";
import type {
  CanonicalGoal,
  GoalTaskLink,
  RiskAssessment,
  RiskHistoryRecord,
  RiskStatus,
  RiskSeverity,
  RiskType,
} from "../contracts/risk-engine.js";
import type { CanonicalTask } from "../contracts/operational-memory.js";

export class RiskRepository {
  constructor(private db: DatabaseSync) {}

  // ===========================================================================
  // 1. CANONICAL STRATEGIC GOALS
  // ===========================================================================

  upsertGoal(goal: CanonicalGoal): void {
    const stmt = this.db.prepare(`
      INSERT INTO canonical_goals (
        id, title, description, project_id, target_date, status,
        primary_owner_id, evidence_quote, source_meeting_id, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        project_id = excluded.project_id,
        target_date = excluded.target_date,
        status = excluded.status,
        primary_owner_id = excluded.primary_owner_id,
        evidence_quote = excluded.evidence_quote,
        source_meeting_id = excluded.source_meeting_id,
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      goal.id,
      goal.title,
      goal.description,
      goal.projectId,
      goal.targetDate,
      goal.status,
      goal.primaryOwnerId,
      goal.evidenceQuote,
      goal.sourceMeetingId,
      goal.createdAt,
      goal.updatedAt
    );
  }

  getGoalById(id: string): CanonicalGoal | null {
    const stmt = this.db.prepare(`SELECT * FROM canonical_goals WHERE id = ?;`);
    const row = stmt.get(id) as any;
    if (!row) return null;
    return this.mapGoalRow(row);
  }

  getAllGoals(): CanonicalGoal[] {
    const stmt = this.db.prepare(`SELECT * FROM canonical_goals ORDER BY target_date ASC, title ASC;`);
    const rows = stmt.all() as any[];
    return rows.map((r) => this.mapGoalRow(r));
  }

  getGoalsForProject(projectId: string): CanonicalGoal[] {
    const stmt = this.db.prepare(`SELECT * FROM canonical_goals WHERE project_id = ? ORDER BY target_date ASC;`);
    const rows = stmt.all(projectId) as any[];
    return rows.map((r) => this.mapGoalRow(r));
  }

  linkTaskToGoal(link: GoalTaskLink): void {
    const stmt = this.db.prepare(`
      INSERT INTO goal_task_links (id, goal_id, task_id, contribution_type, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        contribution_type = excluded.contribution_type;
    `);
    stmt.run(link.id, link.goalId, link.taskId, link.contributionType, link.createdAt);
  }

  getGoalLinksForGoal(goalId: string): GoalTaskLink[] {
    const stmt = this.db.prepare(`SELECT * FROM goal_task_links WHERE goal_id = ?;`);
    const rows = stmt.all(goalId) as any[];
    return rows.map((r) => ({
      id: r.id,
      goalId: r.goal_id,
      taskId: r.task_id,
      contributionType: r.contribution_type,
      createdAt: r.created_at,
    }));
  }

  getGoalLinksForTask(taskId: string): GoalTaskLink[] {
    const stmt = this.db.prepare(`SELECT * FROM goal_task_links WHERE task_id = ?;`);
    const rows = stmt.all(taskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      goalId: r.goal_id,
      taskId: r.task_id,
      contributionType: r.contribution_type,
      createdAt: r.created_at,
    }));
  }

  // ===========================================================================
  // 2. PERSISTENT RISK REGISTER
  // ===========================================================================

  upsertRiskAssessment(risk: RiskAssessment): { isNew: boolean; severityChanged: boolean; statusChanged: boolean } {
    const existing = this.getRiskById(risk.id);
    const now = new Date().toISOString();

    if (!existing) {
      // Create new risk assessment
      const stmt = this.db.prepare(`
        INSERT INTO risk_assessments (
          id, risk_type, entity_type, entity_id,
          affected_task_ids_json, affected_project_ids_json, affected_goal_ids_json,
          severity, confidence, score, status,
          acknowledged_at, acknowledged_by, mitigation_owner_id, mitigation_notes,
          dismissed_reason, dismissed_at, dismissed_by,
          first_detected_at, last_observed_at, resolved_at,
          evidence_quote, explanation, impact_summary, recommended_action,
          root_cause_risk_id, rule_id, rule_version, detection_context_json
        ) VALUES (
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        );
      `);

      stmt.run(
        risk.id,
        risk.riskType,
        risk.entityType,
        risk.entityId,
        JSON.stringify(risk.affectedTaskIds ?? []),
        JSON.stringify(risk.affectedProjectIds ?? []),
        JSON.stringify(risk.affectedGoalIds ?? []),
        risk.severity,
        risk.confidence,
        risk.score,
        risk.status,
        risk.acknowledgedAt ?? null,
        risk.acknowledgedBy ?? null,
        risk.mitigationOwnerId ?? null,
        risk.mitigationNotes ?? null,
        risk.dismissedReason ?? null,
        risk.dismissedAt ?? null,
        risk.dismissedBy ?? null,
        risk.firstDetectedAt,
        risk.lastObservedAt,
        risk.resolvedAt ?? null,
        risk.evidenceQuote ?? null,
        risk.explanation,
        risk.impactSummary,
        risk.recommendedAction,
        risk.rootCauseRiskId ?? null,
        risk.ruleId,
        risk.ruleVersion ?? "1.0",
        JSON.stringify(risk.detectionContext ?? {})
      );

      this.recordRiskHistory({
        riskId: risk.id,
        changeType: "DETECTED",
        oldSeverity: null,
        newSeverity: risk.severity,
        oldStatus: null,
        newStatus: risk.status,
        reason: risk.explanation,
        changedBy: "SYSTEM",
        createdAt: now,
      });

      return { isNew: true, severityChanged: false, statusChanged: false };
    }

    // Existing risk: preserve human lifecycle states (ACKNOWLEDGED, MITIGATING, DISMISSED)
    const severityChanged = existing.severity !== risk.severity;
    const isDismissed = existing.status === "DISMISSED";
    const statusChanged = false; // System re-eval preserves human lifecycle state unless auto-resolved

    const stmt = this.db.prepare(`
      UPDATE risk_assessments SET
        affected_task_ids_json = ?,
        affected_project_ids_json = ?,
        affected_goal_ids_json = ?,
        severity = ?,
        confidence = ?,
        score = ?,
        last_observed_at = ?,
        evidence_quote = ?,
        explanation = ?,
        impact_summary = ?,
        recommended_action = ?,
        root_cause_risk_id = ?,
        rule_id = ?,
        rule_version = ?,
        detection_context_json = ?
      WHERE id = ?;
    `);

    stmt.run(
      JSON.stringify(risk.affectedTaskIds ?? []),
      JSON.stringify(risk.affectedProjectIds ?? []),
      JSON.stringify(risk.affectedGoalIds ?? []),
      risk.severity,
      risk.confidence,
      risk.score,
      risk.lastObservedAt,
      risk.evidenceQuote,
      risk.explanation,
      risk.impactSummary,
      risk.recommendedAction,
      risk.rootCauseRiskId,
      risk.ruleId,
      risk.ruleVersion,
      JSON.stringify(risk.detectionContext ?? {}),
      risk.id
    );

    if (severityChanged) {
      this.recordRiskHistory({
        riskId: risk.id,
        changeType: "SEVERITY_CHANGED",
        oldSeverity: existing.severity,
        newSeverity: risk.severity,
        oldStatus: existing.status,
        newStatus: existing.status,
        reason: `Severity adjusted from ${existing.severity} to ${risk.severity} during re-evaluation.`,
        changedBy: "SYSTEM",
        createdAt: now,
      });
    }

    return { isNew: false, severityChanged, statusChanged };
  }

  getRiskById(id: string): RiskAssessment | null {
    const stmt = this.db.prepare(`SELECT * FROM risk_assessments WHERE id = ?;`);
    const row = stmt.get(id) as any;
    if (!row) return null;
    return this.mapRiskRow(row);
  }

  getAllRisks(filter?: {
    status?: RiskStatus[];
    severity?: RiskSeverity[];
    type?: RiskType;
  }): RiskAssessment[] {
    let sql = `SELECT * FROM risk_assessments WHERE 1=1`;
    const params: any[] = [];

    if (filter?.status && filter.status.length > 0) {
      const placeholders = filter.status.map(() => "?").join(",");
      sql += ` AND status IN (${placeholders})`;
      params.push(...filter.status);
    }

    if (filter?.severity && filter.severity.length > 0) {
      const placeholders = filter.severity.map(() => "?").join(",");
      sql += ` AND severity IN (${placeholders})`;
      params.push(...filter.severity);
    }

    if (filter?.type) {
      sql += ` AND risk_type = ?`;
      params.push(filter.type);
    }

    sql += ` ORDER BY score DESC, first_detected_at ASC;`;
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params) as any[];
    return rows.map((r) => this.mapRiskRow(r));
  }

  getActiveRisks(): RiskAssessment[] {
    return this.getAllRisks({ status: ["OPEN", "ACKNOWLEDGED", "MITIGATING"] });
  }

  // ===========================================================================
  // 3. HUMAN RISK LIFECYCLE MUTATIONS
  // ===========================================================================

  acknowledgeRisk(id: string, by: string): RiskAssessment {
    const existing = this.getRiskById(id);
    if (!existing) throw new Error(`Risk '${id}' not found.`);

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE risk_assessments SET
        status = 'ACKNOWLEDGED',
        acknowledged_at = ?,
        acknowledged_by = ?
      WHERE id = ?;
    `);
    stmt.run(now, by, id);

    this.recordRiskHistory({
      riskId: id,
      changeType: "ACKNOWLEDGED",
      oldSeverity: existing.severity,
      newSeverity: existing.severity,
      oldStatus: existing.status,
      newStatus: "ACKNOWLEDGED",
      reason: `Acknowledged by ${by}`,
      changedBy: by,
      createdAt: now,
    });

    return this.getRiskById(id)!;
  }

  mitigateRisk(id: string, mitigationOwnerId: string, notes: string, by: string): RiskAssessment {
    const existing = this.getRiskById(id);
    if (!existing) throw new Error(`Risk '${id}' not found.`);

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE risk_assessments SET
        status = 'MITIGATING',
        mitigation_owner_id = ?,
        mitigation_notes = ?
      WHERE id = ?;
    `);
    stmt.run(mitigationOwnerId, notes, id);

    this.recordRiskHistory({
      riskId: id,
      changeType: "MITIGATING",
      oldSeverity: existing.severity,
      newSeverity: existing.severity,
      oldStatus: existing.status,
      newStatus: "MITIGATING",
      reason: `Mitigation assigned to ${mitigationOwnerId}: ${notes}`,
      changedBy: by,
      createdAt: now,
    });

    return this.getRiskById(id)!;
  }

  resolveRisk(id: string, reason?: string, by = "SYSTEM"): RiskAssessment {
    const existing = this.getRiskById(id);
    if (!existing) throw new Error(`Risk '${id}' not found.`);

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE risk_assessments SET
        status = 'RESOLVED',
        resolved_at = ?
      WHERE id = ?;
    `);
    stmt.run(now, id);

    this.recordRiskHistory({
      riskId: id,
      changeType: "RESOLVED",
      oldSeverity: existing.severity,
      newSeverity: existing.severity,
      oldStatus: existing.status,
      newStatus: "RESOLVED",
      reason: reason ?? "Condition resolved.",
      changedBy: by,
      createdAt: now,
    });

    return this.getRiskById(id)!;
  }

  dismissRisk(id: string, reason: string, by: string): RiskAssessment {
    const existing = this.getRiskById(id);
    if (!existing) throw new Error(`Risk '${id}' not found.`);

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE risk_assessments SET
        status = 'DISMISSED',
        dismissed_reason = ?,
        dismissed_at = ?,
        dismissed_by = ?
      WHERE id = ?;
    `);
    stmt.run(reason, now, by, id);

    this.recordRiskHistory({
      riskId: id,
      changeType: "DISMISSED",
      oldSeverity: existing.severity,
      newSeverity: existing.severity,
      oldStatus: existing.status,
      newStatus: "DISMISSED",
      reason: `Dismissed by ${by}: ${reason}`,
      changedBy: by,
      createdAt: now,
    });

    return this.getRiskById(id)!;
  }

  reopenRisk(id: string, reason?: string, by = "SYSTEM"): RiskAssessment {
    const existing = this.getRiskById(id);
    if (!existing) throw new Error(`Risk '${id}' not found.`);

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE risk_assessments SET
        status = 'OPEN',
        resolved_at = null,
        dismissed_at = null,
        dismissed_reason = null
      WHERE id = ?;
    `);
    stmt.run(id);

    this.recordRiskHistory({
      riskId: id,
      changeType: "REOPENED",
      oldSeverity: existing.severity,
      newSeverity: existing.severity,
      oldStatus: existing.status,
      newStatus: "OPEN",
      reason: reason ?? "Underlying risk condition reappeared.",
      changedBy: by,
      createdAt: now,
    });

    return this.getRiskById(id)!;
  }

  // ===========================================================================
  // 4. RISK AUDIT HISTORY
  // ===========================================================================

  recordRiskHistory(record: Omit<RiskHistoryRecord, "id">): void {
    const stmt = this.db.prepare(`
      INSERT INTO risk_history (
        risk_id, change_type, old_severity, new_severity,
        old_status, new_status, reason, changed_by, created_at
      ) VALUES (
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      );
    `);

    stmt.run(
      record.riskId,
      record.changeType,
      record.oldSeverity,
      record.newSeverity,
      record.oldStatus,
      record.newStatus,
      record.reason,
      record.changedBy,
      record.createdAt
    );
  }

  getRiskHistory(riskId: string): RiskHistoryRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM risk_history WHERE risk_id = ? ORDER BY id ASC;
    `);
    const rows = stmt.all(riskId) as any[];
    return rows.map((r) => ({
      id: r.id,
      riskId: r.risk_id,
      changeType: r.change_type,
      oldSeverity: r.old_severity,
      newSeverity: r.new_severity,
      oldStatus: r.old_status,
      newStatus: r.new_status,
      reason: r.reason,
      changedBy: r.changed_by,
      createdAt: r.created_at,
    }));
  }

  // ===========================================================================
  // 5. BRIEFING SNAPSHOTS
  // ===========================================================================

  saveBriefingSnapshot(snapshot: {
    id: string;
    generatedAt: string;
    asOfDate: string;
    briefingMarkdown: string;
    summaryJson: string;
    riskCountsJson: string;
    fingerprint: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO briefing_snapshots (
        id, generated_at, as_of_date, briefing_markdown, summary_json, risk_counts_json, fingerprint
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        briefing_markdown = excluded.briefing_markdown,
        summary_json = excluded.summary_json,
        risk_counts_json = excluded.risk_counts_json,
        fingerprint = excluded.fingerprint;
    `);

    stmt.run(
      snapshot.id,
      snapshot.generatedAt,
      snapshot.asOfDate,
      snapshot.briefingMarkdown,
      snapshot.summaryJson,
      snapshot.riskCountsJson,
      snapshot.fingerprint
    );
  }

  getLatestBriefingSnapshot(): {
    id: string;
    generatedAt: string;
    asOfDate: string;
    briefingMarkdown: string;
    summaryJson: string;
    riskCountsJson: string;
    fingerprint: string;
  } | null {
    const stmt = this.db.prepare(`
      SELECT * FROM briefing_snapshots ORDER BY generated_at DESC LIMIT 1;
    `);
    const row = stmt.get() as any;
    if (!row) return null;
    return {
      id: row.id,
      generatedAt: row.generated_at,
      asOfDate: row.as_of_date,
      briefingMarkdown: row.briefing_markdown,
      summaryJson: row.summary_json,
      riskCountsJson: row.risk_counts_json,
      fingerprint: row.fingerprint,
    };
  }

  getBriefingSnapshotById(id: string): {
    id: string;
    generatedAt: string;
    asOfDate: string;
    briefingMarkdown: string;
    summaryJson: string;
    riskCountsJson: string;
    fingerprint: string;
  } | null {
    const stmt = this.db.prepare(`SELECT * FROM briefing_snapshots WHERE id = ?;`);
    const row = stmt.get(id) as any;
    if (!row) return null;
    return {
      id: row.id,
      generatedAt: row.generated_at,
      asOfDate: row.as_of_date,
      briefingMarkdown: row.briefing_markdown,
      summaryJson: row.summary_json,
      riskCountsJson: row.risk_counts_json,
      fingerprint: row.fingerprint,
    };
  }

  // ===========================================================================
  // PRIVATE ROW MAPPERS
  // ===========================================================================

  private mapGoalRow(row: any): CanonicalGoal {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      projectId: row.project_id,
      targetDate: row.target_date,
      status: row.status,
      primaryOwnerId: row.primary_owner_id,
      evidenceQuote: row.evidence_quote,
      sourceMeetingId: row.source_meeting_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapRiskRow(row: any): RiskAssessment {
    let affectedTaskIds: string[] = [];
    let affectedProjectIds: string[] = [];
    let affectedGoalIds: string[] = [];
    let detectionContext: Record<string, unknown> = {};

    try {
      affectedTaskIds = JSON.parse(row.affected_task_ids_json || "[]");
    } catch {}
    try {
      affectedProjectIds = JSON.parse(row.affected_project_ids_json || "[]");
    } catch {}
    try {
      affectedGoalIds = JSON.parse(row.affected_goal_ids_json || "[]");
    } catch {}
    try {
      detectionContext = JSON.parse(row.detection_context_json || "{}");
    } catch {}

    return {
      id: row.id,
      riskType: row.risk_type,
      entityType: row.entity_type,
      entityId: row.entity_id,
      affectedTaskIds,
      affectedProjectIds,
      affectedGoalIds,
      severity: row.severity,
      confidence: row.confidence,
      score: row.score,
      status: row.status,
      acknowledgedAt: row.acknowledged_at,
      acknowledgedBy: row.acknowledged_by,
      mitigationOwnerId: row.mitigation_owner_id,
      mitigationNotes: row.mitigation_notes,
      dismissedReason: row.dismissed_reason,
      dismissedAt: row.dismissed_at,
      dismissedBy: row.dismissed_by,
      firstDetectedAt: row.first_detected_at,
      lastObservedAt: row.last_observed_at,
      resolvedAt: row.resolved_at,
      evidenceQuote: row.evidence_quote,
      explanation: row.explanation,
      impactSummary: row.impact_summary,
      recommendedAction: row.recommended_action,
      rootCauseRiskId: row.root_cause_risk_id,
      ruleId: row.rule_id,
      ruleVersion: row.rule_version,
      detectionContext,
    };
  }
}

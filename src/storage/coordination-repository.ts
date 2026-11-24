import crypto from "crypto";
import type { StorageEngine } from "./database.js";
import type {
  OperationalNotification,
  NotificationLifecycleStatus,
  NotificationEventType,
  HumanAcknowledgement,
  RiskEscalation,
  MitigationProposal,
  MitigationApprovalStatus,
  MitigationActionType,
  ScheduledDigestState,
} from "../contracts/notification-policy.js";
import type { RiskSeverity } from "../contracts/risk-engine.js";

function mapRowToNotification(row: any): OperationalNotification {
  return {
    id: row.id,
    eventType: row.event_type as NotificationEventType,
    riskId: row.risk_id ?? null,
    entityId: row.entity_id ?? null,
    recipientId: row.recipient_id,
    channel: row.channel as "SLACK" | "CONSOLE",
    severity: row.severity as RiskSeverity,
    title: row.title,
    messageText: row.message_text,
    blocksJson: row.blocks_json ?? null,
    fingerprint: row.fingerprint,
    policyVersion: row.policy_version ?? "1.0",
    status: row.status as NotificationLifecycleStatus,
    suppressionReason: row.suppression_reason ?? null,
    approvedAt: row.approved_at ?? null,
    approvedBy: row.approved_by ?? null,
    rejectedAt: row.rejected_at ?? null,
    rejectedBy: row.rejected_by ?? null,
    dispatchedAt: row.dispatched_at ?? null,
    dispatchKey: row.dispatch_key ?? null,
    createdAt: row.created_at,
    correlationId: row.correlation_id ?? null,
  };
}

function mapRowToAcknowledgement(row: any): HumanAcknowledgement {
  return {
    id: row.id,
    notificationId: row.notification_id ?? null,
    riskId: row.risk_id ?? null,
    actorId: row.actor_id,
    comment: row.comment ?? null,
    acknowledgedAt: row.acknowledged_at,
  };
}

function mapRowToEscalation(row: any): RiskEscalation {
  return {
    id: row.id,
    riskId: row.risk_id,
    escalationLevel: Number(row.escalation_level ?? 1),
    reason: row.reason,
    recipientId: row.recipient_id,
    status: row.status as "PENDING" | "ESCALATED" | "SUPPRESSED",
    escalatedAt: row.escalated_at,
  };
}

function mapRowToMitigation(row: any): MitigationProposal {
  return {
    id: row.id,
    riskId: row.risk_id,
    actionType: row.action_type as MitigationActionType,
    proposedAction: row.proposed_action,
    targetEntityType: row.target_entity_type,
    targetEntityId: row.target_entity_id,
    rationale: row.rationale,
    supportingEvidence: row.supporting_evidence ?? null,
    expectedImpact: row.expected_impact,
    proposedOwnerId: row.proposed_owner_id ?? null,
    approvalStatus: row.approval_status as MitigationApprovalStatus,
    executionState: row.execution_state as any,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    rejectedBy: row.rejected_by ?? null,
    rejectedAt: row.rejected_at ?? null,
    rejectionReason: row.rejection_reason ?? null,
    createdAt: row.created_at,
  };
}

export class CoordinationRepository {
  constructor(private readonly storage: StorageEngine) {}

  // -------------------------------------------------------------------------
  // Operational Notifications
  // -------------------------------------------------------------------------

  proposeNotification(params: {
    id?: string;
    eventType: NotificationEventType;
    riskId?: string | null;
    entityId?: string | null;
    recipientId: string;
    channel?: "SLACK" | "CONSOLE";
    severity: RiskSeverity;
    title: string;
    messageText: string;
    blocksJson?: string | null;
    fingerprint: string;
    policyVersion?: string;
    status?: NotificationLifecycleStatus;
    suppressionReason?: string | null;
    createdAt?: string;
    correlationId?: string | null;
  }): OperationalNotification {
    const id = params.id ?? `notif-${crypto.randomUUID()}`;
    const channel = params.channel ?? "SLACK";
    const status = params.status ?? "PROPOSED";
    const policyVersion = params.policyVersion ?? "1.0";
    const createdAt = params.createdAt ?? new Date().toISOString();

    const stmt = this.storage.db.prepare(`
      INSERT INTO operational_notifications (
        id, event_type, risk_id, entity_id, recipient_id, channel,
        severity, title, message_text, blocks_json, fingerprint,
        policy_version, status, suppression_reason, created_at, correlation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      params.eventType,
      params.riskId ?? null,
      params.entityId ?? null,
      params.recipientId,
      channel,
      params.severity,
      params.title,
      params.messageText,
      params.blocksJson ?? null,
      params.fingerprint,
      policyVersion,
      status,
      params.suppressionReason ?? null,
      createdAt,
      params.correlationId ?? null
    );

    const record = this.getNotification(id);
    if (!record) {
      throw new Error(`Failed to retrieve newly inserted notification: ${id}`);
    }
    return record;
  }

  getNotification(id: string): OperationalNotification | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_notifications WHERE id = ?;
    `);
    const row = stmt.get(id);
    return row ? mapRowToNotification(row) : null;
  }

  getNotificationByFingerprint(fingerprint: string): OperationalNotification | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_notifications WHERE fingerprint = ? ORDER BY created_at DESC LIMIT 1;
    `);
    const row = stmt.get(fingerprint);
    return row ? mapRowToNotification(row) : null;
  }

  getActiveNotificationForRisk(riskId: string, eventType?: string): OperationalNotification | null {
    const sql = eventType
      ? `SELECT * FROM operational_notifications WHERE risk_id = ? AND event_type = ? AND status IN ('PROPOSED', 'PENDING_APPROVAL', 'APPROVED', 'DISPATCH_PENDING', 'DISPATCHED') ORDER BY created_at DESC LIMIT 1;`
      : `SELECT * FROM operational_notifications WHERE risk_id = ? AND status IN ('PROPOSED', 'PENDING_APPROVAL', 'APPROVED', 'DISPATCH_PENDING', 'DISPATCHED') ORDER BY created_at DESC LIMIT 1;`;
    const stmt = this.storage.db.prepare(sql);
    const row = eventType ? stmt.get(riskId, eventType) : stmt.get(riskId);
    return row ? mapRowToNotification(row) : null;
  }

  getNotifications(filters?: {
    status?: NotificationLifecycleStatus;
    recipientId?: string;
    riskId?: string;
    eventType?: NotificationEventType;
    limit?: number;
  }): OperationalNotification[] {
    const conditions: string[] = [];
    const params: any[] = [];

    if (filters?.status) {
      conditions.push("status = ?");
      params.push(filters.status);
    }
    if (filters?.recipientId) {
      conditions.push("recipient_id = ?");
      params.push(filters.recipientId);
    }
    if (filters?.riskId) {
      conditions.push("risk_id = ?");
      params.push(filters.riskId);
    }
    if (filters?.eventType) {
      conditions.push("event_type = ?");
      params.push(filters.eventType);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitClause = filters?.limit ? `LIMIT ${filters.limit}` : "";

    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_notifications ${whereClause} ORDER BY created_at DESC ${limitClause};
    `);
    return (stmt.all(...params) as any[]).map(mapRowToNotification);
  }

  approveNotification(
    id: string,
    actorId: string,
    approvedAt?: string
  ): { success: boolean; notification?: OperationalNotification; error?: string } {
    const existing = this.getNotification(id);
    if (!existing) {
      return { success: false, error: `Notification ${id} not found.` };
    }
    if (existing.status !== "PROPOSED" && existing.status !== "PENDING_APPROVAL") {
      return {
        success: false,
        error: `Notification ${id} is in status ${existing.status}; cannot be approved.`,
      };
    }

    const nowIso = approvedAt ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_notifications
      SET status = 'APPROVED', approved_at = ?, approved_by = ?
      WHERE id = ?;
    `);
    stmt.run(nowIso, actorId, id);
    return { success: true, notification: this.getNotification(id)! };
  }

  rejectNotification(
    id: string,
    actorId: string,
    reason?: string
  ): { success: boolean; notification?: OperationalNotification; error?: string } {
    const existing = this.getNotification(id);
    if (!existing) {
      return { success: false, error: `Notification ${id} not found.` };
    }
    if (existing.status !== "PROPOSED" && existing.status !== "PENDING_APPROVAL") {
      return {
        success: false,
        error: `Notification ${id} is in status ${existing.status}; cannot be rejected.`,
      };
    }

    const nowIso = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_notifications
      SET status = 'REJECTED', rejected_at = ?, rejected_by = ?, suppression_reason = ?
      WHERE id = ?;
    `);
    stmt.run(nowIso, actorId, reason ?? "Rejected by human reviewer", id);
    return { success: true, notification: this.getNotification(id)! };
  }

  markDispatched(id: string, dispatchKey: string, dispatchedAt?: string): void {
    const nowIso = dispatchedAt ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_notifications
      SET status = 'DISPATCHED', dispatched_at = ?, dispatch_key = ?
      WHERE id = ?;
    `);
    stmt.run(nowIso, dispatchKey, id);
  }

  markSuppressed(id: string, reason: string): void {
    const stmt = this.storage.db.prepare(`
      UPDATE operational_notifications
      SET status = 'SUPPRESSED', suppression_reason = ?
      WHERE id = ?;
    `);
    stmt.run(reason, id);
  }

  // -------------------------------------------------------------------------
  // Human Acknowledgements
  // -------------------------------------------------------------------------

  recordAcknowledgement(params: {
    id?: string;
    notificationId?: string | null;
    riskId?: string | null;
    actorId: string;
    comment?: string | null;
    acknowledgedAt?: string;
  }): HumanAcknowledgement {
    const id = params.id ?? `ack-${crypto.randomUUID()}`;
    const acknowledgedAt = params.acknowledgedAt ?? new Date().toISOString();

    const stmt = this.storage.db.prepare(`
      INSERT INTO notification_acknowledgements (
        id, notification_id, risk_id, actor_id, comment, acknowledged_at
      ) VALUES (?, ?, ?, ?, ?, ?);
    `);
    stmt.run(
      id,
      params.notificationId ?? null,
      params.riskId ?? null,
      params.actorId,
      params.comment ?? null,
      acknowledgedAt
    );

    return {
      id,
      notificationId: params.notificationId ?? null,
      riskId: params.riskId ?? null,
      actorId: params.actorId,
      comment: params.comment ?? null,
      acknowledgedAt,
    };
  }

  getAcknowledgements(filters?: {
    notificationId?: string;
    riskId?: string;
    actorId?: string;
  }): HumanAcknowledgement[] {
    const conditions: string[] = [];
    const params: any[] = [];

    if (filters?.notificationId) {
      conditions.push("notification_id = ?");
      params.push(filters.notificationId);
    }
    if (filters?.riskId) {
      conditions.push("risk_id = ?");
      params.push(filters.riskId);
    }
    if (filters?.actorId) {
      conditions.push("actor_id = ?");
      params.push(filters.actorId);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const stmt = this.storage.db.prepare(`
      SELECT * FROM notification_acknowledgements ${whereClause} ORDER BY acknowledged_at DESC;
    `);
    return (stmt.all(...params) as any[]).map(mapRowToAcknowledgement);
  }

  isRiskAcknowledged(riskId: string): boolean {
    const stmt = this.storage.db.prepare(`
      SELECT COUNT(*) as cnt FROM notification_acknowledgements WHERE risk_id = ?;
    `);
    const row = stmt.get(riskId) as any;
    return Number(row?.cnt ?? 0) > 0;
  }

  // -------------------------------------------------------------------------
  // Risk Escalations
  // -------------------------------------------------------------------------

  recordEscalation(params: {
    id?: string;
    riskId: string;
    escalationLevel: number;
    reason: string;
    recipientId: string;
    status?: "PENDING" | "ESCALATED" | "SUPPRESSED";
    escalatedAt?: string;
  }): RiskEscalation {
    const id = params.id ?? `esc-${crypto.randomUUID()}`;
    const status = params.status ?? "ESCALATED";
    const escalatedAt = params.escalatedAt ?? new Date().toISOString();

    const stmt = this.storage.db.prepare(`
      INSERT INTO risk_escalations (
        id, risk_id, escalation_level, reason, recipient_id, status, escalated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?);
    `);
    stmt.run(
      id,
      params.riskId,
      params.escalationLevel,
      params.reason,
      params.recipientId,
      status,
      escalatedAt
    );

    return {
      id,
      riskId: params.riskId,
      escalationLevel: params.escalationLevel,
      reason: params.reason,
      recipientId: params.recipientId,
      status,
      escalatedAt,
    };
  }

  getEscalationsForRisk(riskId: string): RiskEscalation[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM risk_escalations WHERE risk_id = ? ORDER BY escalation_level ASC, escalated_at ASC;
    `);
    return (stmt.all(riskId) as any[]).map(mapRowToEscalation);
  }

  getLatestEscalation(riskId: string): RiskEscalation | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM risk_escalations WHERE risk_id = ? ORDER BY escalation_level DESC, escalated_at DESC LIMIT 1;
    `);
    const row = stmt.get(riskId);
    return row ? mapRowToEscalation(row) : null;
  }

  // -------------------------------------------------------------------------
  // Mitigation Proposals (Human Boundary)
  // -------------------------------------------------------------------------

  proposeMitigation(params: {
    id?: string;
    riskId: string;
    actionType: MitigationActionType;
    proposedAction: string;
    targetEntityType: string;
    targetEntityId: string;
    rationale: string;
    supportingEvidence?: string | null;
    expectedImpact: string;
    proposedOwnerId?: string | null;
    approvalStatus?: MitigationApprovalStatus;
    createdAt?: string;
  }): MitigationProposal {
    const id = params.id ?? `mit-${crypto.randomUUID()}`;
    const approvalStatus = params.approvalStatus ?? "PROPOSED";
    const createdAt = params.createdAt ?? new Date().toISOString();

    const stmt = this.storage.db.prepare(`
      INSERT INTO mitigation_proposals (
        id, risk_id, action_type, proposed_action, target_entity_type,
        target_entity_id, rationale, supporting_evidence, expected_impact,
        proposed_owner_id, approval_status, execution_state, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNEXECUTED', ?);
    `);

    stmt.run(
      id,
      params.riskId,
      params.actionType,
      params.proposedAction,
      params.targetEntityType,
      params.targetEntityId,
      params.rationale,
      params.supportingEvidence ?? null,
      params.expectedImpact,
      params.proposedOwnerId ?? null,
      approvalStatus,
      createdAt
    );

    const record = this.getMitigationProposal(id);
    if (!record) {
      throw new Error(`Failed to retrieve newly created mitigation proposal: ${id}`);
    }
    return record;
  }

  getMitigationProposal(id: string): MitigationProposal | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM mitigation_proposals WHERE id = ?;
    `);
    const row = stmt.get(id);
    return row ? mapRowToMitigation(row) : null;
  }

  getMitigationProposals(filters?: {
    riskId?: string;
    approvalStatus?: MitigationApprovalStatus;
  }): MitigationProposal[] {
    const conditions: string[] = [];
    const params: any[] = [];

    if (filters?.riskId) {
      conditions.push("risk_id = ?");
      params.push(filters.riskId);
    }
    if (filters?.approvalStatus) {
      conditions.push("approval_status = ?");
      params.push(filters.approvalStatus);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const stmt = this.storage.db.prepare(`
      SELECT * FROM mitigation_proposals ${whereClause} ORDER BY created_at DESC;
    `);
    return (stmt.all(...params) as any[]).map(mapRowToMitigation);
  }

  approveMitigationProposal(
    id: string,
    actorId: string,
    approvedAt?: string
  ): { success: boolean; proposal?: MitigationProposal; error?: string } {
    const existing = this.getMitigationProposal(id);
    if (!existing) {
      return { success: false, error: `Mitigation proposal ${id} not found.` };
    }
    if (existing.approvalStatus !== "PROPOSED" && existing.approvalStatus !== "PENDING_APPROVAL") {
      return {
        success: false,
        error: `Mitigation proposal ${id} is in status ${existing.approvalStatus}; cannot be approved.`,
      };
    }

    const nowIso = approvedAt ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE mitigation_proposals
      SET approval_status = 'APPROVED', approved_at = ?, approved_by = ?
      WHERE id = ?;
    `);
    stmt.run(nowIso, actorId, id);
    return { success: true, proposal: this.getMitigationProposal(id)! };
  }

  rejectMitigationProposal(
    id: string,
    actorId: string,
    reason?: string
  ): { success: boolean; proposal?: MitigationProposal; error?: string } {
    const existing = this.getMitigationProposal(id);
    if (!existing) {
      return { success: false, error: `Mitigation proposal ${id} not found.` };
    }
    if (existing.approvalStatus !== "PROPOSED" && existing.approvalStatus !== "PENDING_APPROVAL") {
      return {
        success: false,
        error: `Mitigation proposal ${id} is in status ${existing.approvalStatus}; cannot be rejected.`,
      };
    }

    const nowIso = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE mitigation_proposals
      SET approval_status = 'REJECTED', rejected_at = ?, rejected_by = ?, rejection_reason = ?
      WHERE id = ?;
    `);
    stmt.run(nowIso, actorId, reason ?? "Rejected by human reviewer", id);
    return { success: true, proposal: this.getMitigationProposal(id)! };
  }

  // -------------------------------------------------------------------------
  // Scheduled Digest State
  // -------------------------------------------------------------------------

  recordDigestState(params: {
    id?: string;
    digestType: string;
    channel: string;
    recipientId: string;
    lastGeneratedAt: string;
    nextScheduledAt?: string | null;
    summaryJson?: string | null;
  }): ScheduledDigestState {
    const id = params.id ?? `digest-${crypto.randomUUID()}`;
    const stmt = this.storage.db.prepare(`
      INSERT INTO scheduled_digest_state (
        id, digest_type, channel, recipient_id, last_generated_at, next_scheduled_at, summary_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?);
    `);
    stmt.run(
      id,
      params.digestType,
      params.channel,
      params.recipientId,
      params.lastGeneratedAt,
      params.nextScheduledAt ?? null,
      params.summaryJson ?? null
    );

    return {
      id,
      digestType: params.digestType,
      channel: params.channel,
      recipientId: params.recipientId,
      lastGeneratedAt: params.lastGeneratedAt,
      nextScheduledAt: params.nextScheduledAt ?? null,
      summaryJson: params.summaryJson ?? null,
    };
  }

  getLatestDigestState(digestType: string): ScheduledDigestState | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM scheduled_digest_state WHERE digest_type = ? ORDER BY last_generated_at DESC LIMIT 1;
    `);
    const row = stmt.get(digestType) as any;
    if (!row) return null;
    return {
      id: row.id,
      digestType: row.digest_type,
      channel: row.channel,
      recipientId: row.recipient_id,
      lastGeneratedAt: row.last_generated_at,
      nextScheduledAt: row.next_scheduled_at ?? null,
      summaryJson: row.summary_json ?? null,
    };
  }
}

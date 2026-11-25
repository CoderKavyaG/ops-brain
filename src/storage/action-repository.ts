import crypto from "crypto";
import type { StorageEngine } from "./database.js";
import { deterministicStringify } from "../engine/canonical-hash.js";
import type {
  OperationalAction,
  ActionTaxonomyType,
  ActionLifecycleStatus,
  ActionExecutionStatus,
  ActionVerificationStatus,
  ActionReconciliationStatus,
  ActionPayload,
  ExternalTaskSnapshot,
  VerificationEvidence,
  ActionExecutionAttempt,
} from "../contracts/action-execution.js";

export interface CreateActionParams {
  id?: string;
  riskId?: string | null;
  canonicalTaskId?: string | null;
  externalPageId: string;
  actionType: ActionTaxonomyType;
  targetProperty: string;
  beforeState: ExternalTaskSnapshot;
  proposedState: ActionPayload;
  rationale: string;
  evidenceQuote?: string | null;
  sourceMeetingId?: string | null;
  status?: ActionLifecycleStatus;
  version?: number;
  proposalHash?: string;
  idempotencyKey?: string;
  correlationId?: string | null;
  createdAt?: string;
}

export interface ActionFilters {
  riskId?: string;
  canonicalTaskId?: string;
  externalPageId?: string;
  status?: ActionLifecycleStatus;
  actionType?: ActionTaxonomyType;
  limit?: number;
}

function mapRowToAction(row: any): OperationalAction {
  return {
    id: row.id,
    riskId: row.risk_id ?? null,
    canonicalTaskId: row.canonical_task_id ?? null,
    externalPageId: row.external_page_id,
    actionType: row.action_type as ActionTaxonomyType,
    targetProperty: row.target_property,
    beforeState: JSON.parse(row.before_state_json || "{}"),
    proposedState: JSON.parse(row.proposed_state_json || "{}"),
    rationale: row.rationale,
    evidenceQuote: row.evidence_quote ?? null,
    sourceMeetingId: row.source_meeting_id ?? null,
    status: row.status as ActionLifecycleStatus,
    version: Number(row.version ?? 1),
    proposalHash: row.proposal_hash,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    approvalExpiresAt: row.approval_expires_at ?? null,
    approvalPayloadHash: row.approval_payload_hash ?? null,
    rejectedBy: row.rejected_by ?? null,
    rejectedAt: row.rejected_at ?? null,
    rejectionReason: row.rejection_reason ?? null,
    executionStatus: row.execution_status as ActionExecutionStatus,
    executionAttemptCount: Number(row.execution_attempt_count ?? 0),
    idempotencyKey: row.idempotency_key,
    correlationId: row.correlation_id ?? null,
    executedAt: row.executed_at ?? null,
    verificationStatus: row.verification_status as ActionVerificationStatus,
    verificationEvidence: row.verification_evidence_json
      ? JSON.parse(row.verification_evidence_json)
      : null,
    verifiedAt: row.verified_at ?? null,
    reconciliationStatus: row.reconciliation_status as ActionReconciliationStatus,
    reconciliationNotes: row.reconciliation_notes ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRowToAttempt(row: any): ActionExecutionAttempt {
  return {
    id: row.id,
    actionId: row.action_id,
    attemptNumber: Number(row.attempt_number),
    claimToken: row.claim_token,
    startedAt: row.started_at,
    completedAt: row.completed_at ?? null,
    status: row.status as any,
    externalResponseJson: row.external_response_json ?? null,
    errorMessage: row.error_message ?? null,
  };
}

export class ActionRepository {
  constructor(public readonly storage: StorageEngine) {}

  get storageEngine(): StorageEngine {
    return this.storage;
  }

  /**
   * Deterministically computes the proposal hash for an action.
   */
  computeProposalHash(params: {
    actionType: ActionTaxonomyType;
    externalPageId: string;
    beforeState: ExternalTaskSnapshot;
    proposedState: ActionPayload;
    version: number;
  }): string {
    const raw = `${params.actionType}:${params.externalPageId}:${deterministicStringify(
      params.beforeState
    )}:${deterministicStringify(params.proposedState)}:${params.version}`;
    return crypto.createHash("sha256").update(raw).digest("hex");
  }

  /**
   * Creates a new operational action in PROPOSED status.
   */
  createAction(params: CreateActionParams): OperationalAction {
    const id = params.id ?? `act-${crypto.randomUUID()}`;
    const version = params.version ?? 1;
    const now = params.createdAt ?? new Date().toISOString();
    const status = params.status ?? "PROPOSED";

    const proposalHash =
      params.proposalHash ??
      this.computeProposalHash({
        actionType: params.actionType,
        externalPageId: params.externalPageId,
        beforeState: params.beforeState,
        proposedState: params.proposedState,
        version,
      });

    const idempotencyKey =
      params.idempotencyKey ?? `act-exec:${id}:${proposalHash.slice(0, 16)}`;

    const stmt = this.storage.db.prepare(`
      INSERT INTO operational_actions (
        id, risk_id, canonical_task_id, external_page_id, action_type,
        target_property, before_state_json, proposed_state_json, rationale,
        evidence_quote, source_meeting_id, status, version, proposal_hash,
        execution_status, execution_attempt_count, idempotency_key, correlation_id,
        verification_status, reconciliation_status, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        'UNEXECUTED', 0, ?, ?,
        'UNVERIFIED', 'NONE', ?, ?
      );
    `);

    stmt.run(
      id,
      params.riskId ?? null,
      params.canonicalTaskId ?? null,
      params.externalPageId,
      params.actionType,
      params.targetProperty,
      JSON.stringify(params.beforeState),
      JSON.stringify(params.proposedState),
      params.rationale,
      params.evidenceQuote ?? null,
      params.sourceMeetingId ?? null,
      status,
      version,
      proposalHash,
      idempotencyKey,
      params.correlationId ?? null,
      now,
      now
    );

    const created = this.getAction(id);
    if (!created) {
      throw new Error(`Failed to retrieve newly created operational action: ${id}`);
    }
    return created;
  }

  getAction(id: string): OperationalAction | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_actions WHERE id = ?;
    `);
    const row = stmt.get(id);
    return row ? mapRowToAction(row) : null;
  }

  getActionByIdempotencyKey(key: string): OperationalAction | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_actions WHERE idempotency_key = ?;
    `);
    const row = stmt.get(key);
    return row ? mapRowToAction(row) : null;
  }

  getActions(filters?: ActionFilters): OperationalAction[] {
    const conditions: string[] = [];
    const params: any[] = [];

    if (filters?.riskId) {
      conditions.push("risk_id = ?");
      params.push(filters.riskId);
    }
    if (filters?.canonicalTaskId) {
      conditions.push("canonical_task_id = ?");
      params.push(filters.canonicalTaskId);
    }
    if (filters?.externalPageId) {
      conditions.push("external_page_id = ?");
      params.push(filters.externalPageId);
    }
    if (filters?.status) {
      conditions.push("status = ?");
      params.push(filters.status);
    }
    if (filters?.actionType) {
      conditions.push("action_type = ?");
      params.push(filters.actionType);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limitClause = filters?.limit ? `LIMIT ${filters.limit}` : "";

    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_actions ${whereClause} ORDER BY created_at DESC ${limitClause};
    `);
    return (stmt.all(...params) as any[]).map(mapRowToAction);
  }

  /**
   * Approves an operational action proposal, binding it cryptographically to the proposal version and payload.
   */
  approveAction(
    id: string,
    actorId: string,
    options: { approvedAt?: string; expiresAt?: string; payloadHash?: string } = {}
  ): { success: boolean; action?: OperationalAction; error?: string } {
    const existing = this.getAction(id);
    if (!existing) {
      return { success: false, error: `Action ${id} not found.` };
    }
    if (existing.status !== "PROPOSED" && existing.status !== "PENDING_APPROVAL") {
      return {
        success: false,
        error: `Action ${id} cannot be approved in status '${existing.status}'.`,
      };
    }

    const approvedAt = options.approvedAt ?? new Date().toISOString();
    // Default approval expiration: 24 hours
    const expiresAt =
      options.expiresAt ??
      new Date(new Date(approvedAt).getTime() + 24 * 60 * 60 * 1000).toISOString();

    const payloadHash =
      options.payloadHash ??
      this.computeProposalHash({
        actionType: existing.actionType,
        externalPageId: existing.externalPageId,
        beforeState: existing.beforeState,
        proposedState: existing.proposedState,
        version: existing.version,
      });

    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'APPROVED',
          approved_by = ?,
          approved_at = ?,
          approval_expires_at = ?,
          approval_payload_hash = ?,
          updated_at = ?
      WHERE id = ? AND (status = 'PROPOSED' OR status = 'PENDING_APPROVAL');
    `);

    const result = stmt.run(actorId, approvedAt, expiresAt, payloadHash, approvedAt, id);
    if (Number(result.changes) === 0) {
      const current = this.getAction(id);
      return {
        success: false,
        error: current
          ? `Action ${id} cannot be approved from status '${current.status}'.`
          : `Action ${id} not found.`,
      };
    }
    return { success: true, action: this.getAction(id)! };
  }

  /**
   * Rejects an operational action proposal.
   */
  rejectAction(
    id: string,
    actorId: string,
    reason?: string,
    rejectedAt?: string
  ): { success: boolean; action?: OperationalAction; error?: string } {
    const existing = this.getAction(id);
    if (!existing) {
      return { success: false, error: `Action ${id} not found.` };
    }
    if (
      existing.status === "EXECUTING" ||
      existing.status === "EXECUTED" ||
      existing.status === "VERIFIED" ||
      existing.status === "APPROVED"
    ) {
      return {
        success: false,
        error: `Action ${id} is in status '${existing.status}'; cannot be rejected.`,
      };
    }

    const now = rejectedAt ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'REJECTED',
          rejected_by = ?,
          rejected_at = ?,
          rejection_reason = ?,
          updated_at = ?
      WHERE id = ? AND (status = 'PROPOSED' OR status = 'PENDING_APPROVAL');
    `);

    const result = stmt.run(actorId, now, reason ?? "Rejected by reviewer", now, id);
    if (Number(result.changes) === 0) {
      const current = this.getAction(id);
      return {
        success: false,
        error: current
          ? `Action ${id} cannot be rejected from status '${current.status}'.`
          : `Action ${id} not found.`,
      };
    }
    return { success: true, action: this.getAction(id)! };
  }

  /**
   * Atomically acquires an execution claim lock on an approved action.
   */
  claimActionForExecution(id: string, claimToken: string): boolean {
    const now = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'EXECUTING',
          execution_status = 'EXECUTING',
          claim_token = ?,
          execution_attempt_count = execution_attempt_count + 1,
          updated_at = ?
      WHERE id = ? AND status = 'APPROVED';
    `);

    const result = stmt.run(claimToken, now, id);
    return result.changes > 0;
  }

  /**
   * Records a discrete execution attempt.
   */
  recordExecutionAttempt(attempt: ActionExecutionAttempt): void {
    const stmt = this.storage.db.prepare(`
      INSERT INTO action_execution_attempts (
        id, action_id, attempt_number, claim_token, started_at, completed_at, status, external_response_json, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
    `);

    stmt.run(
      attempt.id,
      attempt.actionId,
      attempt.attemptNumber,
      attempt.claimToken,
      attempt.startedAt,
      attempt.completedAt ?? null,
      attempt.status,
      attempt.externalResponseJson ?? null,
      attempt.errorMessage ?? null
    );
  }

  getExecutionAttempts(actionId: string): ActionExecutionAttempt[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM action_execution_attempts WHERE action_id = ? ORDER BY attempt_number ASC;
    `);
    const rows = stmt.all(actionId) as any[];
    return rows.map(mapRowToAttempt);
  }

  /**
   * Updates execution result status.
   * AUD-M4.2-202: Uses strict positive allowlist and returns change count.
   */
  markExecutionResult(
    id: string,
    params: {
      status: ActionLifecycleStatus;
      executionStatus: ActionExecutionStatus;
      executedAt?: string;
      errorMessage?: string;
    }
  ): { success: boolean; changes: number } {
    const now = new Date().toISOString();
    const executedAt = params.executedAt ?? (params.executionStatus === "EXECUTED" ? now : null);

    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = ?,
          execution_status = ?,
          executed_at = COALESCE(?, executed_at),
          error_message = ?,
          updated_at = ?
      WHERE id = ? AND status IN ('APPROVED', 'EXECUTION_PENDING', 'EXECUTING');
    `);

    const result = stmt.run(params.status, params.executionStatus, executedAt, params.errorMessage ?? null, now, id);
    const changes = Number(result.changes);
    return { success: changes === 1, changes };
  }

  /**
   * Updates verification result and stores verification evidence.
   * AUD-M4.2-202: Uses strict positive allowlist and returns change count.
   */
  markVerificationResult(
    id: string,
    params: {
      status: ActionLifecycleStatus;
      verificationStatus: ActionVerificationStatus;
      evidence: VerificationEvidence;
      verifiedAt?: string;
      errorMessage?: string;
    }
  ): { success: boolean; changes: number } {
    const now = new Date().toISOString();
    const verifiedAt = params.verifiedAt ?? (params.verificationStatus === "VERIFIED" ? now : null);

    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = ?,
          verification_status = ?,
          verification_evidence_json = ?,
          verified_at = COALESCE(?, verified_at),
          error_message = ?,
          updated_at = ?
      WHERE id = ? AND status IN ('APPROVED', 'EXECUTION_PENDING', 'EXECUTING', 'EXECUTED', 'VERIFICATION_PENDING');
    `);

    const result = stmt.run(
      params.status,
      params.verificationStatus,
      JSON.stringify(params.evidence ?? {}),
      verifiedAt,
      params.errorMessage ?? null,
      now,
      id
    );
    const changes = Number(result.changes);
    return { success: changes === 1, changes };
  }

  /**
   * Flags an action as requiring human reconciliation due to state drift or external conflict.
   */
  markReconciliationRequired(id: string, notes: string): void {
    const now = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'RECONCILIATION_REQUIRED',
          reconciliation_status = 'RECONCILIATION_REQUIRED',
          reconciliation_notes = ?,
          updated_at = ?
      WHERE id = ?;
    `);

    stmt.run(notes, now, id);
  }

  /**
   * Marks an action proposal as INVALIDATED due to external state modification.
   */
  markInvalidated(id: string, reason: string): void {
    const now = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'INVALIDATED',
          error_message = ?,
          updated_at = ?
      WHERE id = ?;
    `);

    stmt.run(reason, now, id);
  }

  /**
   * Marks an action as reconciled.
   */
  markReconciled(id: string, notes?: string): void {
    const now = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET reconciliation_status = 'RECONCILED',
          reconciliation_notes = COALESCE(?, reconciliation_notes),
          updated_at = ?
      WHERE id = ?;
    `);

    stmt.run(notes ?? null, now, id);
  }

  /**
   * Marks stale approved actions as EXPIRED if their approval TTL has elapsed.
   */
  expireStaleApprovals(asOfDate?: string): number {
    const now = asOfDate ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'EXPIRED',
          updated_at = ?
      WHERE status = 'APPROVED'
        AND approval_expires_at IS NOT NULL
        AND approval_expires_at < ?;
    `);

    const result = stmt.run(now, now);
    return Number(result.changes);
  }

  /**
   * Retrieves actions stuck in EXECUTING status older than the specified cutoff timestamp.
   */
  getStaleExecutingActions(cutoffIso: string): OperationalAction[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM operational_actions
      WHERE status = 'EXECUTING'
        AND updated_at < ?
      ORDER BY updated_at ASC;
    `);
    const rows = stmt.all(cutoffIso) as any[];
    return rows.map(mapRowToAction);
  }

  /**
   * Resets a stale EXECUTING action back to APPROVED state with cleared claim token
   * ONLY after external verification confirms mutation did not execute.
   */
  resetStaleExecutingToApproved(id: string): boolean {
    const now = new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE operational_actions
      SET status = 'APPROVED',
          execution_status = 'UNEXECUTED',
          claim_token = NULL,
          updated_at = ?
      WHERE id = ? AND status = 'EXECUTING';
    `);
    const result = stmt.run(now, id);
    return Number(result.changes) > 0;
  }
}

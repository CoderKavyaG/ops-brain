import crypto from "crypto";
import type { DatabaseSync } from "node:sqlite";
import type { StorageEngine } from "./database.js";
import { deterministicStringify } from "../engine/canonical-hash.js";
import type { ProposalLifecycleState } from "../engine/types.js";

export const GENESIS_HASH = "GENESIS";

/**
 * Persisted audit event structure matching migration 001 + 003 schema.
 */
export interface DurableAuditEvent {
  id: number;
  eventId: string;
  eventType: string;
  entityType: string;
  entityId: string;
  actorId: string;
  actorName: string;
  authMethod: string;
  fromState: ProposalLifecycleState;
  toState: ProposalLifecycleState;
  action: string;
  proposalVersion: number;
  proposalHash: string;
  reason?: string;
  success: boolean;
  errorMessage?: string;
  correlationId?: string;
  pageId?: string;
  meetingId?: string;
  details?: Record<string, unknown>;
  eventHash: string;
  previousEventHash: string;
  createdAt: string;
}

/**
 * Parameters for appending a state transition event.
 */
export interface AppendAuditEventParams {
  eventId?: string;
  eventType?: string;
  entityType?: string;
  entityId: string;
  meetingId?: string;
  pageId?: string;
  proposalTitle?: string;
  fromState: ProposalLifecycleState | string;
  toState: ProposalLifecycleState | string;
  action: string;
  actorId: string;
  actorName: string;
  authMethod: string;
  proposalVersion: number;
  proposalHash: string;
  reason?: string;
  success: boolean;
  errorMessage?: string;
  correlationId?: string;
  details?: Record<string, unknown>;
  createdAt?: string;
}

/**
 * Audit ledger integrity report returned by verifyLedgerIntegrity().
 */
export interface AuditVerificationResult {
  isValid: boolean;
  totalEvents: number;
  entitiesChecked: number;
  tamperedEvents: Array<{
    id: number;
    eventId: string;
    expectedHash: string;
    actualHash: string;
    reason: string;
  }>;
  chainBreaks: Array<{
    id: number;
    eventId: string;
    expectedPreviousHash: string;
    actualPreviousHash: string;
  }>;
  sequenceErrors: Array<{
    eventId: string;
    entityId: string;
    fromState: string;
    toState: string;
    reason: string;
  }>;
  stateDiscrepancies: Array<{
    entityId: string;
    proposalReviewStatus: string;
    proposalExecutionStatus: string;
    latestAuditState: string;
    reason: string;
  }>;
  duplicateEventIds: string[];
  errors: string[];
}

/**
 * Sanitizes an object by recursively stripping credentials, auth headers, and secrets.
 */
export function sanitizeAuditDetails(obj: unknown): Record<string, unknown> {
  if (!obj || typeof obj !== "object") {
    return {};
  }

  const SENSITIVE_KEYS = new Set([
    "token",
    "secret",
    "signature",
    "password",
    "auth",
    "authorization",
    "rawheaders",
    "apikey",
    "key",
    "cookie",
    "bearer",
    "clientsecret",
  ]);

  function sanitizeValue(val: unknown): unknown {
    if (val === null || val === undefined) return val;
    if (typeof val === "string") {
      // Redact potential secret tokens
      let cleaned = val.replace(/xox[baprs]-[a-zA-Z0-9-]+/gi, "[REDACTED_SLACK_TOKEN]");
      cleaned = cleaned.replace(/Bearer\s+[a-zA-Z0-9._-]+/gi, "Bearer [REDACTED]");
      cleaned = cleaned.replace(/sk-[a-zA-Z0-9_-]{20,}/gi, "[REDACTED_SECRET_KEY]");
      return cleaned;
    }
    if (Array.isArray(val)) {
      return val.map(sanitizeValue);
    }
    if (typeof val === "object") {
      const res: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (SENSITIVE_KEYS.has(k.toLowerCase())) {
          res[k] = "[REDACTED]";
        } else {
          res[k] = sanitizeValue(v);
        }
      }
      return res;
    }
    return val;
  }

  return sanitizeValue(obj) as Record<string, unknown>;
}

/**
 * Computes deterministic SHA-256 hash for an audit event in the cryptographic chain.
 */
export function computeAuditEventHash(payload: {
  eventId: string;
  entityId: string;
  eventType: string;
  fromState: string;
  toState: string;
  actorId: string;
  proposalVersion: number;
  proposalHash: string;
  action: string;
  success: number;
  createdAt: string;
  previousEventHash: string;
}): string {
  const canonicalString = deterministicStringify({
    action: payload.action,
    actorId: payload.actorId,
    createdAt: payload.createdAt,
    entityId: payload.entityId,
    eventType: payload.eventType,
    eventId: payload.eventId,
    fromState: payload.fromState,
    previousEventHash: payload.previousEventHash,
    proposalHash: payload.proposalHash,
    proposalVersion: payload.proposalVersion,
    success: payload.success,
    toState: payload.toState,
  });
  return crypto.createHash("sha256").update(canonicalString).digest("hex");
}

/**
 * Persistent Audit Ledger service backed by SQLite.
 *
 * Implements:
 * 1. Append-only, immutable audit trail enforced by SQLite triggers.
 * 2. Cryptographic SHA-256 hash chaining: every event hashes the previous event's hash.
 * 3. Atomic synchronization: updating proposal state and appending audit event in one transaction.
 * 4. Tamper detection and chain integrity verification via verifyLedgerIntegrity().
 * 5. Complete sanitization of credentials and sensitive tokens.
 */
export class AuditLedger {
  private readonly db: DatabaseSync;
  private readonly storage: StorageEngine;

  constructor(storage: StorageEngine) {
    this.storage = storage;
    this.db = storage.db;
  }

  /**
   * Appends a state transition event to the immutable audit ledger.
   * Atomically synchronizes task_proposals table within the same SQLite transaction.
   */
  appendTransitionEvent(params: AppendAuditEventParams): DurableAuditEvent {
    return this.storage.transaction(() => {
      const createdAt = params.createdAt ?? new Date().toISOString();
      const eventId =
        params.eventId ??
        `audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const eventType = params.eventType ?? "PROPOSAL_STATE_TRANSITION";
      const entityType = params.entityType ?? "TASK_PROPOSAL";

      // 1. Fetch previous event hash for cryptographic chaining
      const prevStmt = this.db.prepare(`
        SELECT event_hash
        FROM audit_events
        ORDER BY id DESC
        LIMIT 1;
      `);
      const lastRow = prevStmt.get() as { event_hash?: string } | undefined;
      const previousEventHash = lastRow?.event_hash ?? GENESIS_HASH;

      // 2. Sanitize details and error message
      const sanitizedDetails = params.details
        ? sanitizeAuditDetails(params.details)
        : {};
      const sanitizedError = params.errorMessage
        ? String(sanitizeAuditDetails({ err: params.errorMessage }).err)
        : null;

      // 3. Compute deterministic event hash
      const eventHash = computeAuditEventHash({
        eventId,
        entityId: params.entityId,
        eventType,
        fromState: params.fromState as ProposalLifecycleState,
        toState: params.toState as ProposalLifecycleState,
        actorId: params.actorId,
        proposalVersion: params.proposalVersion,
        proposalHash: params.proposalHash,
        action: params.action,
        success: params.success ? 1 : 0,
        createdAt,
        previousEventHash,
      });

      // 4. Insert into audit_events
      const insertAudit = this.db.prepare(`
        INSERT INTO audit_events (
          event_id, event_type, entity_type, entity_id, actor_id, actor_name, auth_method,
          from_state, to_state, action, proposal_version, proposal_hash, reason,
          success, error_message, correlation_id, page_id, meeting_id, details_json,
          event_hash, previous_event_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
      `);

      insertAudit.run(
        eventId,
        eventType,
        entityType,
        params.entityId,
        params.actorId,
        params.actorName,
        params.authMethod,
        params.fromState,
        params.toState,
        params.action,
        params.proposalVersion ?? null,
        params.proposalHash ?? null,
        params.reason ?? null,
        params.success ? 1 : 0,
        sanitizedError,
        params.correlationId ?? null,
        params.pageId ?? null,
        params.meetingId ?? null,
        JSON.stringify(sanitizedDetails),
        eventHash,
        previousEventHash,
        createdAt
      );

      // Fetch newly generated autoincrement ID
      const rowIdStmt = this.db.prepare("SELECT last_insert_rowid() as id;");
      const { id } = rowIdStmt.get() as { id: number };

      // 5. Synchronize task_proposals table if transition was successful and entity is a TASK_PROPOSAL
      if (params.success && (!params.entityType || params.entityType === "TASK_PROPOSAL")) {
        this.syncTaskProposalState({
          proposalId: params.entityId,
          meetingId: params.meetingId ?? "UNKNOWN_MEETING",
          title: params.proposalTitle ?? `Task ${params.entityId}`,
          reviewStatus: params.toState === "ACTIVE" ? "APPROVED" : params.toState,
          executionStatus: params.toState === "ACTIVE" ? "In Progress" : "Not Started",
          canonicalHash: params.proposalHash,
          version: params.proposalVersion,
          updatedAt: createdAt,
        });
      }

      return {
        id,
        eventId,
        eventType,
        entityType,
        entityId: params.entityId,
        actorId: params.actorId,
        actorName: params.actorName,
        authMethod: params.authMethod,
        fromState: params.fromState as ProposalLifecycleState,
        toState: params.toState as ProposalLifecycleState,
        action: params.action,
        proposalVersion: params.proposalVersion,
        proposalHash: params.proposalHash,
        reason: params.reason,
        success: params.success,
        errorMessage: sanitizedError ?? undefined,
        correlationId: params.correlationId,
        pageId: params.pageId,
        meetingId: params.meetingId,
        details: sanitizedDetails,
        eventHash,
        previousEventHash,
        createdAt,
      };
    });
  }

  /**
   * Synchronizes task_proposals state with the target transition state.
   */
  private syncTaskProposalState(params: {
    proposalId: string;
    meetingId: string;
    title: string;
    reviewStatus: string;
    executionStatus: string;
    canonicalHash: string;
    version: number;
    updatedAt: string;
  }): void {
    const upsertStmt = this.db.prepare(`
      INSERT INTO task_proposals (
        proposal_id, meeting_id, title, canonical_hash, review_status, execution_status, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET
        review_status = excluded.review_status,
        execution_status = excluded.execution_status,
        canonical_hash = excluded.canonical_hash,
        version = excluded.version,
        updated_at = excluded.updated_at;
    `);

    upsertStmt.run(
      params.proposalId,
      params.meetingId,
      params.title,
      params.canonicalHash,
      params.reviewStatus,
      params.executionStatus,
      params.version,
      params.updatedAt,
      params.updatedAt
    );
  }

  /**
   * Returns all audit events for a given entity ordered chronologically.
   */
  getEventsForEntity(entityId: string): readonly DurableAuditEvent[] {
    const stmt = this.db.prepare(`
      SELECT *
      FROM audit_events
      WHERE entity_id = ?
      ORDER BY created_at ASC, id ASC;
    `);
    const rows = stmt.all(entityId) as any[];
    return rows.map((r) => this.mapRowToAuditEvent(r));
  }

  /**
   * Returns the most recent audit events globally.
   */
  getRecentEvents(limit = 50): readonly DurableAuditEvent[] {
    const stmt = this.db.prepare(`
      SELECT *
      FROM audit_events
      ORDER BY created_at DESC, id DESC
      LIMIT ?;
    `);
    const rows = stmt.all(limit) as any[];
    return rows.map((r) => this.mapRowToAuditEvent(r));
  }

  /**
   * Returns the latest audit event for a given entity.
   */
  getLatestEventForEntity(entityId: string): DurableAuditEvent | null {
    const stmt = this.db.prepare(`
      SELECT *
      FROM audit_events
      WHERE entity_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1;
    `);
    const row = stmt.get(entityId) as any;
    return row ? this.mapRowToAuditEvent(row) : null;
  }

  /**
   * Returns the latest event hash in the chain.
   */
  getLatestEventHash(): string {
    const stmt = this.db.prepare(`
      SELECT event_hash
      FROM audit_events
      ORDER BY id DESC
      LIMIT 1;
    `);
    const row = stmt.get() as { event_hash?: string } | undefined;
    return row?.event_hash ?? GENESIS_HASH;
  }

  /**
   * Comprehensive integrity verification of the entire audit ledger.
   *
   * Verifies:
   *  1. Cryptographic Hash Chain: Every event's previous_event_hash matches the prior event's event_hash.
   *  2. Tamper Detection: Every event's content matches its SHA-256 event_hash.
   *  3. Unique Event IDs: No duplicate event IDs exist.
   *  4. State Transition Sequences: Valid transitions per entity.
   *  5. Consistency with task_proposals table: Proposal state matches the latest successful audit event.
   */
  verifyLedgerIntegrity(): AuditVerificationResult {
    const stmt = this.db.prepare(`
      SELECT *
      FROM audit_events
      ORDER BY id ASC;
    `);
    const rows = stmt.all() as any[];

    const tamperedEvents: AuditVerificationResult["tamperedEvents"] = [];
    const chainBreaks: AuditVerificationResult["chainBreaks"] = [];
    const sequenceErrors: AuditVerificationResult["sequenceErrors"] = [];
    const stateDiscrepancies: AuditVerificationResult["stateDiscrepancies"] = [];
    const duplicateEventIds: string[] = [];
    const errors: string[] = [];

    const seenEventIds = new Set<string>();
    const entityLastKnownState = new Map<string, string>();
    let expectedPreviousHash = GENESIS_HASH;

    for (const row of rows) {
      // 1. Check duplicate event ID
      if (row.event_id) {
        if (seenEventIds.has(row.event_id)) {
          duplicateEventIds.push(row.event_id);
          errors.push(`Duplicate audit event ID detected: '${row.event_id}' (row ID: ${row.id})`);
        } else {
          seenEventIds.add(row.event_id);
        }
      }

      // 2. Check cryptographic chain continuity
      const actualPrevHash = row.previous_event_hash ?? GENESIS_HASH;
      if (actualPrevHash !== expectedPreviousHash) {
        chainBreaks.push({
          id: row.id,
          eventId: row.event_id,
          expectedPreviousHash,
          actualPreviousHash: actualPrevHash,
        });
        errors.push(
          `Broken audit chain at event '${row.event_id}' (id: ${row.id}): expected previous hash '${expectedPreviousHash.slice(0, 10)}...', but found '${actualPrevHash.slice(0, 10)}...'`
        );
      }

      // 3. Check event content hash tampering
      const recomputedHash = computeAuditEventHash({
        eventId: row.event_id,
        entityId: row.entity_id,
        eventType: row.event_type,
        fromState: row.from_state,
        toState: row.to_state,
        actorId: row.actor_id,
        proposalVersion: row.proposal_version,
        proposalHash: row.proposal_hash,
        action: row.action,
        success: row.success,
        createdAt: row.created_at,
        previousEventHash: actualPrevHash,
      });

      if (row.event_hash !== recomputedHash) {
        tamperedEvents.push({
          id: row.id,
          eventId: row.event_id,
          expectedHash: recomputedHash,
          actualHash: row.event_hash,
          reason: "Event contents do not match recorded event_hash. Data has been tampered with or modified.",
        });
        errors.push(
          `Tampered audit record detected at event '${row.event_id}' (id: ${row.id}): recomputed hash does not match recorded event_hash`
        );
      }

      // Chain moves forward with row.event_hash
      expectedPreviousHash = row.event_hash;

      // 4. Verify Lifecycle Transition Sequence (only for successful transitions)
      if (row.success === 1 && row.entity_id) {
        const lastState = entityLastKnownState.get(row.entity_id);
        if (lastState && row.from_state && row.from_state !== lastState) {
          sequenceErrors.push({
            eventId: row.event_id,
            entityId: row.entity_id,
            fromState: row.from_state,
            toState: row.to_state,
            reason: `Sequence jump: previous state was '${lastState}', but event claims fromState '${row.from_state}'`,
          });
          errors.push(
            `Invalid state transition sequence for entity '${row.entity_id}' at event '${row.event_id}': fromState '${row.from_state}' does not match prior state '${lastState}'`
          );
        }

        // Check prohibited transitions
        if (lastState === "REJECTED" && row.to_state === "APPROVED") {
          sequenceErrors.push({
            eventId: row.event_id,
            entityId: row.entity_id,
            fromState: row.from_state,
            toState: row.to_state,
            reason: "Illegal transition: cannot approve a previously rejected proposal",
          });
          errors.push(
            `Illegal lifecycle transition: proposal '${row.entity_id}' was previously REJECTED and cannot be APPROVED`
          );
        }

        entityLastKnownState.set(row.entity_id, row.to_state);
      }
    }

    // 5. Verify task_proposals table agreement
    const propStmt = this.db.prepare("SELECT * FROM task_proposals;");
    const proposals = propStmt.all() as any[];

    for (const prop of proposals) {
      const latestState = entityLastKnownState.get(prop.proposal_id);
      if (latestState) {
        const expectedReview = latestState === "ACTIVE" ? "APPROVED" : latestState;
        const expectedExec = latestState === "ACTIVE" ? "In Progress" : prop.execution_status;

        if (
          prop.review_status.toUpperCase() !== expectedReview.toUpperCase() ||
          (latestState === "ACTIVE" && !prop.execution_status.toLowerCase().includes("progress") && prop.execution_status !== "ACTIVE")
        ) {
          stateDiscrepancies.push({
            entityId: prop.proposal_id,
            proposalReviewStatus: prop.review_status,
            proposalExecutionStatus: prop.execution_status,
            latestAuditState: latestState,
            reason: `Proposal table (${prop.review_status}/${prop.execution_status}) does not match latest audit event (${latestState})`,
          });
          errors.push(
            `State discrepancy for proposal '${prop.proposal_id}': task_proposals review_status is '${prop.review_status}', but latest audit event state is '${latestState}'`
          );
        }
      }
    }

    return {
      isValid: errors.length === 0,
      totalEvents: rows.length,
      entitiesChecked: entityLastKnownState.size,
      tamperedEvents,
      chainBreaks,
      sequenceErrors,
      stateDiscrepancies,
      duplicateEventIds,
      errors,
    };
  }

  private mapRowToAuditEvent(row: any): DurableAuditEvent {
    let details: Record<string, unknown> = {};
    if (row.details_json) {
      try {
        details = JSON.parse(row.details_json);
      } catch {
        details = {};
      }
    }

    return {
      id: row.id,
      eventId: row.event_id ?? `audit-${row.id}`,
      eventType: row.event_type,
      entityType: row.entity_type,
      entityId: row.entity_id,
      actorId: row.actor_id,
      actorName: row.actor_name ?? "Unknown Actor",
      authMethod: row.auth_method ?? "UNAUTHENTICATED",
      fromState: (row.from_state ?? "READY_FOR_APPROVAL") as ProposalLifecycleState,
      toState: (row.to_state ?? "READY_FOR_APPROVAL") as ProposalLifecycleState,
      action: row.action ?? "UNKNOWN",
      proposalVersion: row.proposal_version ?? 1,
      proposalHash: row.proposal_hash ?? "",
      reason: row.reason ?? undefined,
      success: Boolean(row.success),
      errorMessage: row.error_message ?? undefined,
      correlationId: row.correlation_id ?? undefined,
      pageId: row.page_id ?? undefined,
      meetingId: row.meeting_id ?? undefined,
      details,
      eventHash: row.event_hash ?? "",
      previousEventHash: row.previous_event_hash ?? GENESIS_HASH,
      createdAt: row.created_at,
    };
  }
}

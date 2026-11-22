import crypto from "crypto";
import type { StorageEngine } from "../storage/database.js";

export type OutboxDispatchStatus =
  | "PENDING"
  | "PROCESSING"
  | "SENT"
  | "FAILED"
  | "DELIVERY_UNCERTAIN";

export interface NotificationDispatchRecord {
  id: string;
  taskId: string;
  channel: string;
  recipientId: string;
  dispatchKey: string;
  status: OutboxDispatchStatus;
  deliveredAt: string | null;
  errorMessage: string | null;
  createdAt: string;
  notificationType: string;
  payloadJson: string | null;
  lastAttemptAt: string | null;
  attemptCount: number;
  maxAttempts: number;
  claimToken: string | null;
  claimedAt: string | null;
  retryAfterSeconds: number | null;
  responseMetadataJson: string | null;
}

export interface EnqueueDispatchParams {
  dispatchKey: string;
  taskId: string;
  channel: string;
  recipientId: string;
  notificationType?: string;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
}

export type EnqueueResult =
  | { action: "ENQUEUED"; record: NotificationDispatchRecord }
  | { action: "ALREADY_SENT"; record: NotificationDispatchRecord }
  | { action: "ALREADY_PROCESSING"; record: NotificationDispatchRecord }
  | { action: "ALREADY_PENDING"; record: NotificationDispatchRecord }
  | { action: "FAILED"; record: NotificationDispatchRecord }
  | { action: "DELIVERY_UNCERTAIN"; record: NotificationDispatchRecord };

export interface MarkSentParams {
  deliveredAt?: string;
  responseMetadata?: Record<string, unknown>;
}

export interface MarkFailedParams {
  errorMessage: string;
  isPermanent?: boolean;
}

export interface MarkRetryableParams {
  errorMessage: string;
  retryAfterSeconds?: number;
}

const SECRET_PATTERNS = [
  /xoxb-[0-9a-zA-Z-]+/g,
  /xapp-[0-9a-zA-Z-]+/g,
  /sk-or-v1-[0-9a-fA-F-]+/g,
  /sk-[0-9a-zA-Z-]+/g,
  /secret_[0-9a-zA-Z]+/g,
  /ntn_[0-9a-zA-Z]+/g,
  /Bearer\s+[0-9a-zA-Z._-]+/gi,
];

/**
 * Sanitizes sensitive credentials and API tokens from logs, error messages, and persisted JSON.
 */
export function sanitizeSecrets(text: string): string {
  if (!text) return "";
  let sanitized = text;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED_SECRET]");
  }
  return sanitized;
}

function mapRowToRecord(row: any): NotificationDispatchRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    channel: row.channel,
    recipientId: row.recipient_id,
    dispatchKey: row.dispatch_key,
    status: row.status as OutboxDispatchStatus,
    deliveredAt: row.delivered_at ?? null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    notificationType: row.notification_type ?? "TASK_ACTIVATED",
    payloadJson: row.payload_json ?? null,
    lastAttemptAt: row.last_attempt_at ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    claimToken: row.claim_token ?? null,
    claimedAt: row.claimed_at ?? null,
    retryAfterSeconds: row.retry_after_seconds ? Number(row.retry_after_seconds) : null,
    responseMetadataJson: row.response_metadata_json ?? null,
  };
}

/**
 * NotificationOutbox manages the durable lifecycle, atomic locking,
 * duplicate suppression, and safe crash recovery of outbound dispatches.
 */
export class NotificationOutbox {
  constructor(private readonly storage: StorageEngine) {}

  /**
   * Enqueues a notification dispatch into persistent storage.
   * If a dispatch with the same dispatch_key already exists, returns the existing record
   * without creating a duplicate.
   */
  enqueue(params: EnqueueDispatchParams): EnqueueResult {
    const existing = this.getDispatch(params.dispatchKey);
    if (existing) {
      switch (existing.status) {
        case "SENT":
          return { action: "ALREADY_SENT", record: existing };
        case "PROCESSING":
          return { action: "ALREADY_PROCESSING", record: existing };
        case "DELIVERY_UNCERTAIN":
          return { action: "DELIVERY_UNCERTAIN", record: existing };
        case "PENDING":
          return { action: "ALREADY_PENDING", record: existing };
        case "FAILED":
          return { action: "FAILED", record: existing };
      }
    }

    const id = `disp-${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();
    const payloadJson = params.payload
      ? sanitizeSecrets(JSON.stringify(params.payload))
      : null;
    const maxAttempts = params.maxAttempts ?? 3;
    const notificationType = params.notificationType ?? "TASK_ACTIVATED";

    const insertStmt = this.storage.db.prepare(`
      INSERT INTO notification_dispatches (
        id, task_id, channel, recipient_id, dispatch_key,
        status, created_at, notification_type, payload_json,
        attempt_count, max_attempts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?);
    `);

    insertStmt.run(
      id,
      params.taskId,
      params.channel,
      params.recipientId,
      params.dispatchKey,
      "PENDING",
      nowIso,
      notificationType,
      payloadJson,
      maxAttempts
    );

    const created = this.getDispatch(params.dispatchKey);
    if (!created) {
      throw new Error(`Failed to retrieve newly created dispatch record: ${params.dispatchKey}`);
    }

    return { action: "ENQUEUED", record: created };
  }

  /**
   * Atomically claims a dispatch for processing.
   * Uses an atomic UPDATE with conditional WHERE clause to guarantee that only one
   * concurrent worker can claim a dispatch.
   * Returns true if claimed, false if already claimed or ineligible.
   */
  claim(dispatchKey: string, claimToken: string): boolean {
    const nowIso = new Date().toISOString();
    const updateStmt = this.storage.db.prepare(`
      UPDATE notification_dispatches
      SET status = 'PROCESSING',
          claim_token = ?,
          claimed_at = ?,
          last_attempt_at = ?,
          attempt_count = attempt_count + 1
      WHERE dispatch_key = ?
        AND (status = 'PENDING' OR (status = 'FAILED' AND attempt_count < max_attempts));
    `);

    const result = updateStmt.run(claimToken, nowIso, nowIso, dispatchKey);
    return (result as any).changes === 1;
  }

  /**
   * Records confirmed successful delivery by the messaging transport.
   */
  markSent(dispatchKey: string, params: MarkSentParams = {}): void {
    const deliveredAt = params.deliveredAt ?? new Date().toISOString();
    const metadataJson = params.responseMetadata
      ? sanitizeSecrets(JSON.stringify(params.responseMetadata))
      : null;

    const stmt = this.storage.db.prepare(`
      UPDATE notification_dispatches
      SET status = 'SENT',
          delivered_at = ?,
          response_metadata_json = ?,
          claim_token = NULL,
          error_message = NULL
      WHERE dispatch_key = ?;
    `);

    stmt.run(deliveredAt, metadataJson, dispatchKey);
  }

  /**
   * Records a permanent or final delivery failure.
   */
  markFailed(dispatchKey: string, params: MarkFailedParams): void {
    const sanitizedMsg = sanitizeSecrets(params.errorMessage);
    const setExhausted = params.isPermanent ? ", attempt_count = max_attempts" : "";
    const stmt = this.storage.db.prepare(`
      UPDATE notification_dispatches
      SET status = 'FAILED'${setExhausted},
          error_message = ?,
          claim_token = NULL
      WHERE dispatch_key = ?;
    `);

    stmt.run(sanitizedMsg, dispatchKey);
  }

  /**
   * Handles transient errors with bounded retries.
   * If attempt count has reached max_attempts, transitions to FAILED.
   * Otherwise returns status to PENDING for subsequent retry.
   */
  markRetryableFailure(
    dispatchKey: string,
    params: MarkRetryableParams
  ): { retriesExhausted: boolean } {
    const record = this.getDispatch(dispatchKey);
    const sanitizedMsg = sanitizeSecrets(params.errorMessage);
    const retryAfter = params.retryAfterSeconds ?? null;

    if (!record || record.attemptCount >= record.maxAttempts) {
      this.markFailed(dispatchKey, { errorMessage: `${sanitizedMsg} (Max retries exhausted)` });
      return { retriesExhausted: true };
    }

    const stmt = this.storage.db.prepare(`
      UPDATE notification_dispatches
      SET status = 'PENDING',
          error_message = ?,
          retry_after_seconds = ?,
          claim_token = NULL
      WHERE dispatch_key = ?;
    `);

    stmt.run(sanitizedMsg, retryAfter, dispatchKey);
    return { retriesExhausted: false };
  }

  /**
   * Marks a dispatch as DELIVERY_UNCERTAIN.
   * Triggered when a transport network connection drops mid-flight or a process terminates
   * while an API call is active. Blind retry is strictly suppressed to avoid duplicate notifications.
   */
  markDeliveryUncertain(dispatchKey: string, params: { errorMessage: string }): void {
    const sanitizedMsg = sanitizeSecrets(params.errorMessage);
    const stmt = this.storage.db.prepare(`
      UPDATE notification_dispatches
      SET status = 'DELIVERY_UNCERTAIN',
          error_message = ?,
          claim_token = NULL
      WHERE dispatch_key = ?;
    `);

    stmt.run(sanitizedMsg, dispatchKey);
  }

  /**
   * Safely recovers dispatches left in 'PROCESSING' state across process crashes.
   * Rather than blindly re-sending messages that may have already been accepted by Slack,
   * stale PROCESSING records are transitioned to 'DELIVERY_UNCERTAIN' for human/admin reconciliation.
   */
  recoverStaleProcessing(options: {
    staleTimeoutMs?: number;
    nowIso?: string;
  } = {}): { recoveredCount: number; dispatchKeys: string[] } {
    const staleTimeoutMs = options.staleTimeoutMs ?? 5 * 60 * 1000; // default 5 minutes
    const nowTime = options.nowIso ? new Date(options.nowIso).getTime() : Date.now();
    const cutoffIso = new Date(nowTime - staleTimeoutMs).toISOString();

    const query = this.storage.db.prepare(`
      SELECT dispatch_key, claimed_at
      FROM notification_dispatches
      WHERE status = 'PROCESSING'
        AND (claimed_at IS NULL OR claimed_at <= ?);
    `);

    const staleRows = query.all(cutoffIso) as any[];
    const dispatchKeys: string[] = [];

    const updateStmt = this.storage.db.prepare(`
      UPDATE notification_dispatches
      SET status = 'DELIVERY_UNCERTAIN',
          error_message = 'Process terminated or timed out while dispatch was in flight. Delivery status is uncertain; duplicate dispatch prevented.',
          claim_token = NULL
      WHERE dispatch_key = ?;
    `);

    for (const row of staleRows) {
      updateStmt.run(row.dispatch_key);
      dispatchKeys.push(row.dispatch_key);
    }

    return {
      recoveredCount: dispatchKeys.length,
      dispatchKeys,
    };
  }

  /**
   * Retrieves a single dispatch record by dispatch_key.
   */
  getDispatch(dispatchKey: string): NotificationDispatchRecord | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM notification_dispatches WHERE dispatch_key = ?;
    `);
    const row = stmt.get(dispatchKey);
    return row ? mapRowToRecord(row) : null;
  }

  /**
   * Checks whether a notification with this key has already been delivered,
   * is currently in-flight, or has an uncertain delivery outcome.
   * Used to quickly filter out proposals before sending.
   */
  isDeliveredOrUncertain(dispatchKey: string): boolean {
    const record = this.getDispatch(dispatchKey);
    if (!record) return false;
    return (
      record.status === "SENT" ||
      record.status === "DELIVERY_UNCERTAIN" ||
      record.status === "PROCESSING"
    );
  }

  /**
   * Returns all recorded dispatches.
   */
  getAllDispatches(): NotificationDispatchRecord[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM notification_dispatches ORDER BY created_at ASC;
    `);
    return (stmt.all() as any[]).map(mapRowToRecord);
  }
}

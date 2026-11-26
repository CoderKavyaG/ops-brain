import crypto from "crypto";
import type { StorageEngine } from "./database.js";
import { deterministicStringify } from "../engine/canonical-hash.js";
import type {
  SlackInteractionRecord,
  SlackAuthorizationRecord,
  SlackInteractionState,
  SlackRole,
  SlackPermission,
  TargetEntityType,
} from "../contracts/slack-interaction.js";
import { ROLE_DEFAULT_PERMISSIONS } from "../contracts/slack-interaction.js";

export interface RecordInteractionParams {
  id?: string;
  triggerId?: string | null;
  workspaceId: string;
  channelId: string;
  messageTs: string;
  interactionType: string;
  actionId: string;
  actionValue?: Record<string, unknown> | null;
  targetEntityType: TargetEntityType;
  targetEntityId: string;
  targetVersion?: number | null;
  slackUserId: string;
  actorId?: string | null;
  state?: SlackInteractionState;
  idempotencyKey?: string;
  expiresAt?: string | null;
  nowIso?: string;
}

export interface AuthorizeActorParams {
  id?: string;
  workspaceId: string;
  slackUserId: string;
  actorId: string;
  roles?: SlackRole[];
  permissions?: SlackPermission[];
  isActive?: boolean;
  nowIso?: string;
}

function mapRowToAuth(row: any): SlackAuthorizationRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    slackUserId: row.slack_user_id,
    actorId: row.actor_id,
    roles: JSON.parse(row.roles_json || "[]"),
    permissions: JSON.parse(row.permissions_json || "[]"),
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRowToInteraction(row: any): SlackInteractionRecord {
  return {
    id: row.id,
    triggerId: row.trigger_id ?? null,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    messageTs: row.message_ts,
    interactionType: row.interaction_type,
    actionId: row.action_id,
    actionValue: row.action_value_json ? JSON.parse(row.action_value_json) : null,
    targetEntityType: row.target_entity_type as TargetEntityType,
    targetEntityId: row.target_entity_id,
    targetVersion: row.target_version !== null ? Number(row.target_version) : null,
    slackUserId: row.slack_user_id,
    actorId: row.actor_id ?? null,
    state: row.state as SlackInteractionState,
    idempotencyKey: row.idempotency_key,
    responseOutcomeJson: row.response_outcome_json ? JSON.parse(row.response_outcome_json) : null,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    processedAt: row.processed_at ?? null,
    expiresAt: row.expires_at ?? null,
  };
}

export const LEGAL_INTERACTION_TRANSITIONS: Record<SlackInteractionState, SlackInteractionState[]> = {
  RECEIVED: [
    "PROCESSING",
    "APPROVAL_RECORDED",
    "EXECUTION_QUEUED",
    "APPROVED",
    "REJECTED",
    "ACKNOWLEDGED",
    "SUPERSEDED",
    "INVALIDATED",
    "FAILED",
    "VERIFIED",
    "RECONCILIATION_REQUIRED",
  ],
  PROCESSING: [
    "APPROVAL_RECORDED",
    "EXECUTION_QUEUED",
    "APPROVED",
    "REJECTED",
    "ACKNOWLEDGED",
    "SUPERSEDED",
    "INVALIDATED",
    "FAILED",
    "VERIFIED",
    "RECONCILIATION_REQUIRED",
  ],
  APPROVAL_RECORDED: ["EXECUTION_QUEUED", "APPROVED", "FAILED", "DELIVERY_UNCERTAIN"],
  APPROVED: ["EXECUTION_QUEUED", "EXECUTING", "VERIFIED", "FAILED", "DELIVERY_UNCERTAIN"],
  EXECUTION_QUEUED: ["EXECUTING", "FAILED", "DELIVERY_UNCERTAIN", "VERIFIED", "RECONCILIATION_REQUIRED"],
  EXECUTING: ["VERIFIED", "FAILED", "DELIVERY_UNCERTAIN", "RECONCILIATION_REQUIRED"],
  DELIVERY_UNCERTAIN: ["VERIFIED", "FAILED", "RECONCILIATION_REQUIRED"],
  RECONCILIATION_REQUIRED: ["VERIFIED", "FAILED"],
  VERIFIED: [], // terminal
  REJECTED: [], // terminal
  ACKNOWLEDGED: [], // terminal
  SUPERSEDED: [], // terminal
  INVALIDATED: [], // terminal
  FAILED: [], // terminal
};

export interface RecoverStaleInteractionsOptions {
  nowIso?: string;
  actionRepo?: any;
  actionExecutionService?: any;
  jobRepo?: any;
}

export class SlackInteractionRepository {
  constructor(public readonly storage: StorageEngine) {}

  get storageEngine(): StorageEngine {
    return this.storage;
  }

  // =========================================================================
  // 1. Authorization & Role-Based Access Control
  // =========================================================================

  /**
   * Authorizes or updates a Slack user mapping with explicit roles and permissions.
   */
  authorizeActor(params: AuthorizeActorParams): SlackAuthorizationRecord {
    const now = params.nowIso ?? new Date().toISOString();
    const id = params.id ?? `sauth-${crypto.randomUUID()}`;
    const roles = params.roles ?? ["VIEWER"];
    const isActive = params.isActive !== false ? 1 : 0;

    // Collect distinct permissions based on assigned roles + custom permissions
    const derivedPermissions = new Set<SlackPermission>(params.permissions ?? []);
    for (const role of roles) {
      const defaults = ROLE_DEFAULT_PERMISSIONS[role] ?? [];
      for (const p of defaults) {
        derivedPermissions.add(p);
      }
    }
    const finalPermissions = Array.from(derivedPermissions);

    const rolesJson = JSON.stringify(roles);
    const permissionsJson = JSON.stringify(finalPermissions);

    const stmt = this.storage.db.prepare(`
      INSERT INTO slack_authorizations (
        id, workspace_id, slack_user_id, actor_id, roles_json, permissions_json, is_active, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(workspace_id, slack_user_id) DO UPDATE SET
        actor_id = excluded.actor_id,
        roles_json = excluded.roles_json,
        permissions_json = excluded.permissions_json,
        is_active = excluded.is_active,
        updated_at = excluded.updated_at;
    `);

    stmt.run(
      id,
      params.workspaceId,
      params.slackUserId,
      params.actorId,
      rolesJson,
      permissionsJson,
      isActive,
      now,
      now
    );

    const record = this.getAuthorization(params.workspaceId, params.slackUserId);
    if (!record) {
      throw new Error(`Failed to retrieve newly authorized Slack user: ${params.slackUserId}`);
    }
    return record;
  }

  getAuthorization(workspaceId: string, slackUserId: string): SlackAuthorizationRecord | null {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM slack_authorizations
      WHERE workspace_id = ? AND slack_user_id = ?;
    `);
    const row = stmt.get(workspaceId, slackUserId);
    return row ? mapRowToAuth(row) : null;
  }

  getAllAuthorizations(workspaceId?: string): SlackAuthorizationRecord[] {
    let query = `SELECT * FROM slack_authorizations`;
    const params: any[] = [];
    if (workspaceId) {
      query += ` WHERE workspace_id = ?`;
      params.push(workspaceId);
    }
    query += ` ORDER BY created_at ASC;`;
    const stmt = this.storage.db.prepare(query);
    const rows = stmt.all(...params) as any[];
    return rows.map(mapRowToAuth);
  }

  revokeAuthorization(workspaceId: string, slackUserId: string, nowIso?: string): boolean {
    const now = nowIso ?? new Date().toISOString();
    const stmt = this.storage.db.prepare(`
      UPDATE slack_authorizations
      SET is_active = 0, updated_at = ?
      WHERE workspace_id = ? AND slack_user_id = ?;
    `);
    const result = stmt.run(now, workspaceId, slackUserId);
    return Number(result.changes) > 0;
  }

  hasPermission(workspaceId: string, slackUserId: string, permission: SlackPermission): boolean {
    const auth = this.getAuthorization(workspaceId, slackUserId);
    if (!auth || !auth.isActive) {
      return false;
    }
    return auth.permissions.includes(permission);
  }

  // =========================================================================
  // 2. Interaction Lifecycle & Durable Idempotency
  // =========================================================================

  computeIdempotencyKey(params: {
    workspaceId: string;
    channelId: string;
    messageTs: string;
    actionId: string;
    targetEntityId: string;
    targetVersion?: number | null;
  }): string {
    const raw = `${params.workspaceId}:${params.channelId}:${params.messageTs}:${params.actionId}:${params.targetEntityId}:${params.targetVersion ?? "none"}`;
    return `sint-idemp:${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 24)}`;
  }

  recordInteraction(params: RecordInteractionParams): {
    record: SlackInteractionRecord;
    isDuplicate: boolean;
    claimed: boolean;
  } {
    const now = params.nowIso ?? new Date().toISOString();
    const id = params.id ?? `sint-${crypto.randomUUID()}`;
    const state = params.state ?? "RECEIVED";
    const idempotencyKey =
      params.idempotencyKey ??
      this.computeIdempotencyKey({
        workspaceId: params.workspaceId,
        channelId: params.channelId,
        messageTs: params.messageTs,
        actionId: params.actionId,
        targetEntityId: params.targetEntityId,
        targetVersion: params.targetVersion,
      });

    // Check existing interaction by idempotency key
    const existing = this.getInteractionByIdempotencyKey(idempotencyKey);
    if (existing) {
      return { record: existing, isDuplicate: true, claimed: false };
    }

    const valueJson = params.actionValue ? JSON.stringify(params.actionValue) : null;

    try {
      const stmt = this.storage.db.prepare(`
        INSERT INTO slack_interactions (
          id, trigger_id, workspace_id, channel_id, message_ts, interaction_type, action_id,
          action_value_json, target_entity_type, target_entity_id, target_version,
          slack_user_id, actor_id, state, idempotency_key, created_at, expires_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        );
      `);

      stmt.run(
        id,
        params.triggerId ?? null,
        params.workspaceId,
        params.channelId,
        params.messageTs,
        params.interactionType,
        params.actionId,
        valueJson,
        params.targetEntityType,
        params.targetEntityId,
        params.targetVersion ?? null,
        params.slackUserId,
        params.actorId ?? null,
        state,
        idempotencyKey,
        now,
        params.expiresAt ?? null
      );

      const record = this.getInteraction(id);
      if (!record) {
        throw new Error(`Failed to retrieve newly recorded Slack interaction: ${id}`);
      }
      return { record, isDuplicate: false, claimed: true };
    } catch (err: unknown) {
      // Handle atomic race condition where another concurrent worker inserted the same idempotency key
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("UNIQUE constraint failed: slack_interactions.idempotency_key")) {
        const concurrentExisting = this.getInteractionByIdempotencyKey(idempotencyKey);
        if (concurrentExisting) {
          return { record: concurrentExisting, isDuplicate: true, claimed: false };
        }
      }
      throw err;
    }
  }

  getInteraction(id: string): SlackInteractionRecord | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM slack_interactions WHERE id = ?;`);
    const row = stmt.get(id);
    return row ? mapRowToInteraction(row) : null;
  }

  getInteractionByIdempotencyKey(key: string): SlackInteractionRecord | null {
    const stmt = this.storage.db.prepare(`SELECT * FROM slack_interactions WHERE idempotency_key = ?;`);
    const row = stmt.get(key);
    return row ? mapRowToInteraction(row) : null;
  }

  getInteractionsForTarget(
    targetEntityType: string,
    targetEntityId: string
  ): SlackInteractionRecord[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM slack_interactions
      WHERE target_entity_type = ? AND target_entity_id = ?
      ORDER BY created_at DESC;
    `);
    const rows = stmt.all(targetEntityType, targetEntityId) as any[];
    return rows.map(mapRowToInteraction);
  }

  /**
   * Recovers stale interactions left in non-terminal in-flight states
   * following worker crash or unhandled process termination.
   * Synchronizes with underlying operational action state when available.
   */
  recoverStaleInteractions(
    staleAgeSeconds = 300,
    options?: RecoverStaleInteractionsOptions | string
  ): { recoveredCount: number; interactions: SlackInteractionRecord[] } {
    const opts: RecoverStaleInteractionsOptions =
      typeof options === "string" ? { nowIso: options } : options ?? {};
    const now = opts.nowIso ? new Date(opts.nowIso) : new Date();
    const thresholdIso = new Date(now.getTime() - staleAgeSeconds * 1000).toISOString();

    const stmt = this.storage.db.prepare(`
      SELECT * FROM slack_interactions
      WHERE state IN ('RECEIVED', 'PROCESSING', 'APPROVAL_RECORDED', 'EXECUTION_QUEUED', 'EXECUTING')
        AND (created_at < ? OR (processed_at IS NOT NULL AND processed_at < ?))
      ORDER BY created_at ASC;
    `);

    const rows = stmt.all(thresholdIso, thresholdIso) as any[];
    const staleRecords = rows.map(mapRowToInteraction);
    const recovered: SlackInteractionRecord[] = [];

    for (const record of staleRecords) {
      let newState: SlackInteractionState = "FAILED";
      let errorMsg = `Stale interaction lease expired after ${staleAgeSeconds}s without worker heartbeat (crashed in state: ${record.state})`;

      // Synchronize with underlying Operational Action if actionRepo is provided
      if (opts.actionRepo && record.targetEntityType === "OPERATIONAL_ACTION" && record.targetEntityId) {
        const action = opts.actionRepo.getAction(record.targetEntityId);
        if (action) {
          if (action.status === "VERIFIED" || action.status === "EXECUTED") {
            newState = "VERIFIED";
            errorMsg = "Recovered: Action was verified in external systems.";
          } else if (action.status === "RECONCILIATION_REQUIRED") {
            newState = "RECONCILIATION_REQUIRED";
            errorMsg = "Recovered: Action requires manual state reconciliation.";
          } else if (action.status === "REJECTED") {
            newState = "REJECTED";
            errorMsg = "Recovered: Action was previously rejected.";
          } else if (action.status === "EXECUTING") {
            newState = "DELIVERY_UNCERTAIN";
            errorMsg = `Action '${action.id}' was executing when process terminated. External verification required.`;
          } else if (action.status === "APPROVED") {
            newState = "EXECUTION_QUEUED";
            errorMsg = `Action '${action.id}' is approved; durable execution job waiting or queued.`;
          } else {
            newState = "FAILED";
            errorMsg = `Action '${action.id}' was not approved prior to crash (status: ${action.status}).`;
          }
        }
      } else {
        newState =
          record.state === "EXECUTING" || record.state === "EXECUTION_QUEUED"
            ? "DELIVERY_UNCERTAIN"
            : "FAILED";
      }

      this.updateInteractionState(record.id, newState, undefined, errorMsg, now.toISOString(), { force: true });
      const updated = this.getInteraction(record.id);
      if (updated) {
        recovered.push(updated);
      }
    }

    return { recoveredCount: recovered.length, interactions: recovered };
  }

  /**
   * Updates interaction state enforcing legal lifecycle transitions and atomic conditional updates.
   */
  updateInteractionState(
    id: string,
    state: SlackInteractionState,
    outcome?: Record<string, unknown>,
    errorMessage?: string,
    optionsOrNowIso?:
      | string
      | {
          nowIso?: string;
          expectedCurrentState?: SlackInteractionState | SlackInteractionState[];
          force?: boolean;
        },
    legacyOptions?: {
      nowIso?: string;
      expectedCurrentState?: SlackInteractionState | SlackInteractionState[];
      force?: boolean;
    }
  ): boolean {
    const existing = this.getInteraction(id);
    if (!existing) {
      return false;
    }

    const options =
      typeof optionsOrNowIso === "object" && optionsOrNowIso !== null
        ? optionsOrNowIso
        : legacyOptions;

    const nowIso =
      typeof optionsOrNowIso === "string"
        ? optionsOrNowIso
        : options?.nowIso;

    if (!options?.force) {
      if (existing.state === state) {
        return true; // Idempotent no-op
      }

      // If expectedCurrentState specified, enforce it
      if (options?.expectedCurrentState) {
        const allowed = Array.isArray(options.expectedCurrentState)
          ? options.expectedCurrentState
          : [options.expectedCurrentState];
        if (!allowed.includes(existing.state)) {
          return false;
        }
      }

      // Check transition map
      const legalTransitions = LEGAL_INTERACTION_TRANSITIONS[existing.state];
      if (!legalTransitions || !legalTransitions.includes(state)) {
        return false;
      }
    }

    const now = nowIso ?? new Date().toISOString();
    const outcomeJson = outcome ? JSON.stringify(outcome) : null;

    let stmt;
    let result;
    if (options?.force) {
      stmt = this.storage.db.prepare(`
        UPDATE slack_interactions
        SET state = ?,
            response_outcome_json = COALESCE(?, response_outcome_json),
            error_message = ?,
            processed_at = ?
        WHERE id = ?;
      `);
      result = stmt.run(state, outcomeJson, errorMessage ?? null, now, id);
    } else {
      stmt = this.storage.db.prepare(`
        UPDATE slack_interactions
        SET state = ?,
            response_outcome_json = COALESCE(?, response_outcome_json),
            error_message = ?,
            processed_at = ?
        WHERE id = ? AND state = ?;
      `);
      result = stmt.run(state, outcomeJson, errorMessage ?? null, now, id, existing.state);
    }

    return Number(result.changes) > 0;
  }

  getRecentInteractions(limit = 50): SlackInteractionRecord[] {
    const stmt = this.storage.db.prepare(`
      SELECT * FROM slack_interactions
      ORDER BY created_at DESC
      LIMIT ?;
    `);
    const rows = stmt.all(limit) as any[];
    return rows.map(mapRowToInteraction);
  }
}

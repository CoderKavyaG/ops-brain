import { z } from "zod";

// ---------------------------------------------------------------------------
// 1. Slack Permissions & Roles
// ---------------------------------------------------------------------------

export const SlackPermissionSchema = z.enum([
  "VIEW_OPERATIONAL_CONTEXT",
  "ACKNOWLEDGE_RISK",
  "APPROVE_ACTION",
  "REJECT_ACTION",
  "REQUEST_RECONCILIATION",
  "VIEW_AUDIT_HISTORY",
]);
export type SlackPermission = z.infer<typeof SlackPermissionSchema>;

export const SlackRoleSchema = z.enum(["ADMIN", "APPROVER", "OPERATOR", "VIEWER"]);
export type SlackRole = z.infer<typeof SlackRoleSchema>;

export const ROLE_DEFAULT_PERMISSIONS: Record<SlackRole, SlackPermission[]> = {
  ADMIN: [
    "VIEW_OPERATIONAL_CONTEXT",
    "ACKNOWLEDGE_RISK",
    "APPROVE_ACTION",
    "REJECT_ACTION",
    "REQUEST_RECONCILIATION",
    "VIEW_AUDIT_HISTORY",
  ],
  APPROVER: [
    "VIEW_OPERATIONAL_CONTEXT",
    "ACKNOWLEDGE_RISK",
    "APPROVE_ACTION",
    "REJECT_ACTION",
    "VIEW_AUDIT_HISTORY",
  ],
  OPERATOR: [
    "VIEW_OPERATIONAL_CONTEXT",
    "ACKNOWLEDGE_RISK",
    "REQUEST_RECONCILIATION",
    "VIEW_AUDIT_HISTORY",
  ],
  VIEWER: ["VIEW_OPERATIONAL_CONTEXT"],
};

// ---------------------------------------------------------------------------
// 2. Interaction States & Entity Types
// ---------------------------------------------------------------------------

export const SlackInteractionStateSchema = z.enum([
  "RECEIVED",
  "PROCESSING",
  "APPROVAL_RECORDED",
  "EXECUTION_QUEUED",
  "EXECUTING",
  "VERIFIED",
  "APPROVED",
  "REJECTED",
  "ACKNOWLEDGED",
  "SUPERSEDED",
  "INVALIDATED",
  "FAILED",
  "DELIVERY_UNCERTAIN",
  "RECONCILIATION_REQUIRED",
]);
export type SlackInteractionState = z.infer<typeof SlackInteractionStateSchema>;

export const TargetEntityTypeSchema = z.enum([
  "OPERATIONAL_ACTION",
  "RISK_ASSESSMENT",
  "OPERATIONAL_NOTIFICATION",
]);
export type TargetEntityType = z.infer<typeof TargetEntityTypeSchema>;

// ---------------------------------------------------------------------------
// 3. Persistent Record Contracts
// ---------------------------------------------------------------------------

export interface SlackInteractionRecord {
  id: string;
  triggerId: string | null;
  workspaceId: string;
  channelId: string;
  messageTs: string;
  interactionType: string;
  actionId: string;
  actionValue: Record<string, unknown> | null;
  targetEntityType: TargetEntityType;
  targetEntityId: string;
  targetVersion: number | null;
  slackUserId: string;
  actorId: string | null;
  state: SlackInteractionState;
  idempotencyKey: string;
  responseOutcomeJson: Record<string, unknown> | null;
  errorMessage: string | null;
  createdAt: string;
  processedAt: string | null;
  expiresAt: string | null;
}

export interface SlackAuthorizationRecord {
  id: string;
  workspaceId: string;
  slackUserId: string;
  actorId: string;
  roles: SlackRole[];
  permissions: SlackPermission[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// 4. Inbound Slack Payloads
// ---------------------------------------------------------------------------

export interface SlackActionBlockPayload {
  action_id: string;
  block_id?: string;
  value?: string;
  type?: string;
  action_ts?: string;
}

export interface SlackInteractivePayload {
  type: "block_actions" | "view_submission" | "interactive_message";
  trigger_id?: string;
  team: { id: string; domain?: string };
  user: { id: string; username?: string; name?: string; team_id?: string };
  channel?: { id: string; name?: string };
  message?: {
    ts: string;
    text?: string;
    blocks?: Array<Record<string, unknown>>;
  };
  actions?: SlackActionBlockPayload[];
  response_url?: string;
}

export interface SlackVerifiedRequest {
  workspaceId: string;
  slackUserId: string;
  channelId: string;
  messageTs: string;
  actionId: string;
  actionValue: Record<string, unknown>;
  triggerId?: string;
  responseUrl?: string;
  rawPayload: SlackInteractivePayload;
}

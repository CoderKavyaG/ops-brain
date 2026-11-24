import { z } from "zod";
import { RiskSeveritySchema } from "./risk-engine.js";

// ---------------------------------------------------------------------------
// Notification Event Types & Severity
// ---------------------------------------------------------------------------

export const NotificationEventTypeSchema = z.enum([
  "NEW_CRITICAL_RISK",
  "NEW_HIGH_RISK",
  "SEVERITY_ESCALATION",
  "BLOCKER_CASCADE",
  "BLOCKER_RESOLVED",
  "OVERDUE_COMMITMENT",
  "DEADLINE_APPROACHING",
  "DECISION_CONFLICT",
  "OWNERSHIP_GAP",
  "GOAL_DRIFT",
  "WORKLOAD_COLLISION",
  "RISK_ACKNOWLEDGED",
  "MITIGATION_UPDATE",
  "RISK_RESOLVED",
  "DIGEST_BRIEFING",
  "ESCALATION_REMINDER",
]);
export type NotificationEventType = z.infer<typeof NotificationEventTypeSchema>;

export const NotificationLifecycleStatusSchema = z.enum([
  "PROPOSED",
  "PENDING_APPROVAL",
  "APPROVED",
  "SUPPRESSED",
  "DISPATCH_PENDING",
  "PROCESSING",
  "DISPATCHED",
  "DELIVERY_UNCERTAIN",
  "FAILED",
  "REJECTED",
  "CANCELLED",
]);
export type NotificationLifecycleStatus = z.infer<typeof NotificationLifecycleStatusSchema>;

// ---------------------------------------------------------------------------
// Recipient Routing
// ---------------------------------------------------------------------------

export const RecipientRoutingRuleSchema = z.object({
  targetRole: z.enum([
    "TASK_OWNER",
    "BLOCKER_OWNER",
    "PROJECT_OWNER",
    "GOAL_OWNER",
    "ESCALATION_LEAD",
    "CUSTOM_CHANNEL",
    "BROADCAST",
  ]),
  resolvedMemberId: z.string().optional(),
  channel: z.enum(["SLACK", "CONSOLE"]).default("SLACK"),
  customChannelId: z.string().optional(),
  slackUserId: z.string().optional(),
});
export type RecipientRoutingRule = z.infer<typeof RecipientRoutingRuleSchema>;

// ---------------------------------------------------------------------------
// Policy Configuration
// ---------------------------------------------------------------------------

export const QuietHoursConfigSchema = z.object({
  enabled: z.boolean().default(false),
  startHour: z.number().min(0).max(23).default(20), // 8 PM
  endHour: z.number().min(0).max(23).default(8),   // 8 AM
  timezone: z.string().default("UTC"),
  allowCriticalBypass: z.boolean().default(true),
});
export type QuietHoursConfig = z.infer<typeof QuietHoursConfigSchema>;

export const NotificationPolicyConfigSchema = z.object({
  version: z.string().default("1.0"),
  enabledCategories: z.array(NotificationEventTypeSchema).default([
    "NEW_CRITICAL_RISK",
    "NEW_HIGH_RISK",
    "SEVERITY_ESCALATION",
    "BLOCKER_CASCADE",
    "BLOCKER_RESOLVED",
    "OVERDUE_COMMITMENT",
    "DEADLINE_APPROACHING",
    "DECISION_CONFLICT",
    "OWNERSHIP_GAP",
    "GOAL_DRIFT",
    "WORKLOAD_COLLISION",
    "DIGEST_BRIEFING",
    "ESCALATION_REMINDER",
  ]),
  // Auto-approval flags (strictly communication dispatch, never mitigation execution)
  autoApproveCritical: z.boolean().default(true),
  autoApproveHigh: z.boolean().default(false),
  autoApproveDigest: z.boolean().default(true),
  // Minimum severity eligible for standalone alert (vs digest)
  minAlertSeverity: RiskSeveritySchema.default("HIGH"),
  quietHours: QuietHoursConfigSchema.default({}),
  escalationCooldownHours: z.number().min(1).default(24),
  maxNotificationsPerHour: z.number().min(1).default(10),
  defaultFallbackChannel: z.string().default("C_OPS_ALERTS"),
});
export type NotificationPolicyConfig = z.infer<typeof NotificationPolicyConfigSchema>;

// ---------------------------------------------------------------------------
// Operational Notification Entity
// ---------------------------------------------------------------------------

export const OperationalNotificationSchema = z.object({
  id: z.string(),
  eventType: NotificationEventTypeSchema,
  riskId: z.string().nullable().optional(),
  entityId: z.string().nullable().optional(),
  recipientId: z.string(),
  recipientName: z.string().optional(),
  channel: z.enum(["SLACK", "CONSOLE"]).default("SLACK"),
  severity: RiskSeveritySchema,
  title: z.string(),
  messageText: z.string(),
  blocksJson: z.string().nullable().optional(),
  fingerprint: z.string(),
  policyVersion: z.string().default("1.0"),
  status: NotificationLifecycleStatusSchema.default("PROPOSED"),
  suppressionReason: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  rejectedAt: z.string().nullable().optional(),
  rejectedBy: z.string().nullable().optional(),
  dispatchedAt: z.string().nullable().optional(),
  dispatchKey: z.string().nullable().optional(),
  createdAt: z.string(),
  correlationId: z.string().nullable().optional(),
});
export type OperationalNotification = z.infer<typeof OperationalNotificationSchema>;

// ---------------------------------------------------------------------------
// Acknowledgements
// ---------------------------------------------------------------------------

export const HumanAcknowledgementSchema = z.object({
  id: z.string(),
  notificationId: z.string().nullable().optional(),
  riskId: z.string().nullable().optional(),
  actorId: z.string(),
  actorName: z.string().optional(),
  comment: z.string().nullable().optional(),
  acknowledgedAt: z.string(),
});
export type HumanAcknowledgement = z.infer<typeof HumanAcknowledgementSchema>;

// ---------------------------------------------------------------------------
// Escalations
// ---------------------------------------------------------------------------

export const RiskEscalationSchema = z.object({
  id: z.string(),
  riskId: z.string(),
  escalationLevel: z.number().int().min(1).max(3),
  reason: z.string(),
  recipientId: z.string(),
  status: z.enum(["PENDING", "ESCALATED", "SUPPRESSED"]).default("ESCALATED"),
  escalatedAt: z.string(),
});
export type RiskEscalation = z.infer<typeof RiskEscalationSchema>;

// ---------------------------------------------------------------------------
// Mitigation Proposals (Human-Controlled Execution Boundary)
// ---------------------------------------------------------------------------

export const MitigationActionTypeSchema = z.enum([
  "ASSIGN_OWNER",
  "REQUEST_ETA",
  "CONFIRM_DEADLINE",
  "ESCALATE_BLOCKER",
  "REVIEW_DECISION",
  "REASSESS_DATE",
  "REPRIORITIZE_TASK",
]);
export type MitigationActionType = z.infer<typeof MitigationActionTypeSchema>;

export const MitigationApprovalStatusSchema = z.enum([
  "PROPOSED",
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
  "CANCELLED",
]);
export type MitigationApprovalStatus = z.infer<typeof MitigationApprovalStatusSchema>;

export const MitigationExecutionStateSchema = z.enum([
  "UNEXECUTED",
  "EXECUTED",
  "FAILED",
  "BLOCKED",
]);
export type MitigationExecutionState = z.infer<typeof MitigationExecutionStateSchema>;

export const MitigationProposalSchema = z.object({
  id: z.string(),
  riskId: z.string(),
  actionType: MitigationActionTypeSchema,
  proposedAction: z.string(),
  targetEntityType: z.string(),
  targetEntityId: z.string(),
  rationale: z.string(),
  supportingEvidence: z.string().nullable().optional(),
  expectedImpact: z.string(),
  proposedOwnerId: z.string().nullable().optional(),
  approvalStatus: MitigationApprovalStatusSchema.default("PROPOSED"),
  executionState: MitigationExecutionStateSchema.default("UNEXECUTED"),
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  rejectedBy: z.string().nullable().optional(),
  rejectedAt: z.string().nullable().optional(),
  rejectionReason: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type MitigationProposal = z.infer<typeof MitigationProposalSchema>;

// ---------------------------------------------------------------------------
// Scheduled Digest State
// ---------------------------------------------------------------------------

export const ScheduledDigestStateSchema = z.object({
  id: z.string(),
  digestType: z.string(),
  channel: z.string(),
  recipientId: z.string(),
  lastGeneratedAt: z.string(),
  nextScheduledAt: z.string().nullable().optional(),
  summaryJson: z.string().nullable().optional(),
});
export type ScheduledDigestState = z.infer<typeof ScheduledDigestStateSchema>;

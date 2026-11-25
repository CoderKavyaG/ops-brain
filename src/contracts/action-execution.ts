import { z } from "zod";

// ---------------------------------------------------------------------------
// Action Taxonomy & Schemas
// ---------------------------------------------------------------------------

export const ActionTaxonomyTypeSchema = z.enum([
  "CHANGE_OWNER",
  "CHANGE_DEADLINE",
  "CHANGE_STATUS",
  "CHANGE_PRIORITY",
  "UPDATE_DESCRIPTION",
]);
export type ActionTaxonomyType = z.infer<typeof ActionTaxonomyTypeSchema>;

export const ChangeOwnerPayloadSchema = z.object({
  ownerId: z.string().min(1, "Owner ID must not be empty"),
  ownerName: z.string().optional(),
  notionUserId: z.string().optional(),
});
export type ChangeOwnerPayload = z.infer<typeof ChangeOwnerPayloadSchema>;

export const ChangeDeadlinePayloadSchema = z.object({
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Due date must be in YYYY-MM-DD format"),
});
export type ChangeDeadlinePayload = z.infer<typeof ChangeDeadlinePayloadSchema>;

export const ChangeStatusPayloadSchema = z.object({
  status: z.string().min(1, "Status must not be empty"),
});
export type ChangeStatusPayload = z.infer<typeof ChangeStatusPayloadSchema>;

export const ChangePriorityPayloadSchema = z.object({
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]),
});
export type ChangePriorityPayload = z.infer<typeof ChangePriorityPayloadSchema>;

export const UpdateDescriptionPayloadSchema = z.object({
  description: z.string().min(1, "Description must not be empty").max(2000, "Description exceeds 2000 character limit"),
});
export type UpdateDescriptionPayload = z.infer<typeof UpdateDescriptionPayloadSchema>;

export const ActionPayloadSchema = z.union([
  ChangeOwnerPayloadSchema,
  ChangeDeadlinePayloadSchema,
  ChangeStatusPayloadSchema,
  ChangePriorityPayloadSchema,
  UpdateDescriptionPayloadSchema,
]);
export type ActionPayload = z.infer<typeof ActionPayloadSchema>;

// ---------------------------------------------------------------------------
// External Task State Snapshot
// ---------------------------------------------------------------------------

export const ExternalTaskSnapshotSchema = z.object({
  pageId: z.string(),
  title: z.string().nullable().optional(),
  ownerId: z.string().nullable().optional(),
  ownerName: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  priority: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  lastEditedTime: z.string().optional(),
  isArchived: z.boolean().optional(),
});
export type ExternalTaskSnapshot = z.infer<typeof ExternalTaskSnapshotSchema>;

// ---------------------------------------------------------------------------
// Action Lifecycle States
// ---------------------------------------------------------------------------

export const ActionLifecycleStatusSchema = z.enum([
  "PROPOSED",
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
  "EXECUTION_PENDING",
  "EXECUTING",
  "EXECUTED",
  "VERIFICATION_PENDING",
  "VERIFIED",
  "FAILED",
  "DELIVERY_UNCERTAIN",
  "RECONCILIATION_REQUIRED",
  "CANCELLED",
]);
export type ActionLifecycleStatus = z.infer<typeof ActionLifecycleStatusSchema>;

export const ActionExecutionStatusSchema = z.enum([
  "UNEXECUTED",
  "EXECUTING",
  "EXECUTED",
  "FAILED",
  "DELIVERY_UNCERTAIN",
]);
export type ActionExecutionStatus = z.infer<typeof ActionExecutionStatusSchema>;

export const ActionVerificationStatusSchema = z.enum([
  "UNVERIFIED",
  "VERIFICATION_PENDING",
  "VERIFIED",
  "VERIFICATION_FAILED",
]);
export type ActionVerificationStatus = z.infer<typeof ActionVerificationStatusSchema>;

export const ActionReconciliationStatusSchema = z.enum([
  "NONE",
  "RECONCILIATION_REQUIRED",
  "RECONCILED",
  "MANUAL_INTERVENTION_NEEDED",
]);
export type ActionReconciliationStatus = z.infer<typeof ActionReconciliationStatusSchema>;

// ---------------------------------------------------------------------------
// Verification Evidence
// ---------------------------------------------------------------------------

export const VerificationEvidenceSchema = z.object({
  verified: z.boolean(),
  property: z.string(),
  expectedValue: z.any(),
  observedValue: z.any(),
  verifiedAt: z.string(),
  externalObjectId: z.string().optional(),
  error: z.string().optional(),
});
export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;

// ---------------------------------------------------------------------------
// Full Operational Action Entity
// ---------------------------------------------------------------------------

export const OperationalActionSchema = z.object({
  id: z.string(),
  riskId: z.string().nullable().optional(),
  canonicalTaskId: z.string().nullable().optional(),
  externalPageId: z.string(),
  actionType: ActionTaxonomyTypeSchema,
  targetProperty: z.string(),
  beforeState: ExternalTaskSnapshotSchema,
  proposedState: ActionPayloadSchema,
  rationale: z.string(),
  evidenceQuote: z.string().nullable().optional(),
  sourceMeetingId: z.string().nullable().optional(),
  status: ActionLifecycleStatusSchema.default("PROPOSED"),
  version: z.number().int().min(1).default(1),
  proposalHash: z.string(),
  approvedBy: z.string().nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  approvalExpiresAt: z.string().nullable().optional(),
  approvalPayloadHash: z.string().nullable().optional(),
  rejectedBy: z.string().nullable().optional(),
  rejectedAt: z.string().nullable().optional(),
  rejectionReason: z.string().nullable().optional(),
  executionStatus: ActionExecutionStatusSchema.default("UNEXECUTED"),
  executionAttemptCount: z.number().int().min(0).default(0),
  idempotencyKey: z.string(),
  correlationId: z.string().nullable().optional(),
  executedAt: z.string().nullable().optional(),
  verificationStatus: ActionVerificationStatusSchema.default("UNVERIFIED"),
  verificationEvidence: VerificationEvidenceSchema.nullable().optional(),
  verifiedAt: z.string().nullable().optional(),
  reconciliationStatus: ActionReconciliationStatusSchema.default("NONE"),
  reconciliationNotes: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OperationalAction = z.infer<typeof OperationalActionSchema>;

// ---------------------------------------------------------------------------
// Action Execution Attempt Record
// ---------------------------------------------------------------------------

export const ActionExecutionAttemptSchema = z.object({
  id: z.string(),
  actionId: z.string(),
  attemptNumber: z.number().int().min(1),
  claimToken: z.string(),
  startedAt: z.string(),
  completedAt: z.string().nullable().optional(),
  status: z.enum(["SUCCESS", "FAILED", "DELIVERY_UNCERTAIN", "TIMEOUT", "CONFLICT"]),
  externalResponseJson: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
});
export type ActionExecutionAttempt = z.infer<typeof ActionExecutionAttemptSchema>;

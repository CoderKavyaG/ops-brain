import { z } from "zod";
import {
  CanonicalTaskStatusSchema,
  type CanonicalTaskStatus,
  TaskChangeTypeSchema,
  type TaskChangeType,
} from "./operational-memory.js";

// ---------------------------------------------------------------------------
// External Task Observation Schema
// ---------------------------------------------------------------------------

export const ExternalTaskObservationSchema = z.object({
  pageId: z.string().min(1, "Page ID cannot be empty"),
  canonicalTaskId: z.string().optional(),
  title: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  ownerId: z.string().nullable().optional(),
  ownerName: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  priority: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  lastEditedTime: z.string().optional(),
  isArchived: z.boolean().optional().default(false),
  observedAt: z.string().optional(),
  sourceId: z.string().optional(),
});
export type ExternalTaskObservation = z.input<typeof ExternalTaskObservationSchema>;
export type ExternalTaskObservationValidated = z.infer<typeof ExternalTaskObservationSchema>;

// ---------------------------------------------------------------------------
// External Task Snapshot Entity
// ---------------------------------------------------------------------------

export const NotionTaskSnapshotSchema = z.object({
  pageId: z.string(),
  canonicalTaskId: z.string(),
  title: z.string().nullable().default(null),
  status: z.string().nullable().default(null),
  ownerId: z.string().nullable().default(null),
  ownerName: z.string().nullable().default(null),
  dueDate: z.string().nullable().default(null),
  priority: z.string().nullable().default(null),
  description: z.string().nullable().default(null),
  lastEditedTime: z.string().nullable().default(null),
  isArchived: z.boolean().optional().default(false),
  snapshotHash: z.string(),
  observedAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type NotionTaskSnapshot = z.infer<typeof NotionTaskSnapshotSchema>;

// ---------------------------------------------------------------------------
// Field Change and Diff Schemas
// ---------------------------------------------------------------------------

export const ExternalTaskFieldChangeSchema = z.object({
  field: z.enum(["title", "status", "ownerId", "dueDate", "priority", "description", "isArchived"]),
  changeType: TaskChangeTypeSchema,
  oldValue: z.string().nullable(),
  newValue: z.string().nullable(),
  oldDisplay: z.string().nullable().optional(),
  newDisplay: z.string().nullable().optional(),
});
export type ExternalTaskFieldChange = z.infer<typeof ExternalTaskFieldChangeSchema>;

export const ExternalTaskDiffSchema = z.object({
  pageId: z.string(),
  canonicalTaskId: z.string(),
  hasChanges: z.boolean(),
  changes: z.array(ExternalTaskFieldChangeSchema),
  newSnapshotHash: z.string(),
  isNewObservation: z.boolean().default(false),
  observedAt: z.string(),
});
export type ExternalTaskDiff = z.infer<typeof ExternalTaskDiffSchema>;

// ---------------------------------------------------------------------------
// Conflict and Reconciliation Result Schemas
// ---------------------------------------------------------------------------

export const ConflictTypeSchema = z.enum([
  "NONE",
  "PROPOSED_ACTION_STALE",
  "APPROVED_ACTION_INVALIDATED",
  "EXECUTING_ACTION_DRIFT",
  "POST_VERIFIED_SUBSEQUENT_CHANGE",
  "EQUAL_TIMESTAMP_PAYLOAD_MISMATCH",
]);
export type ConflictType = z.infer<typeof ConflictTypeSchema>;

export const ConflictEvaluationSchema = z.object({
  hasConflict: z.boolean(),
  conflictType: ConflictTypeSchema,
  actionId: z.string().optional(),
  actionStatus: z.string().optional(),
  actionType: z.string().optional(),
  affectedField: z.string().optional(),
  explanation: z.string(),
});
export type ConflictEvaluation = z.infer<typeof ConflictEvaluationSchema>;

export const ReconciliationOutcomeSchema = z.object({
  pageId: z.string(),
  canonicalTaskId: z.string(),
  applied: z.boolean(),
  changesApplied: z.array(ExternalTaskFieldChangeSchema),
  conflict: ConflictEvaluationSchema.optional(),
  conflictDetected: z.boolean().optional(),
  conflictReason: z.string().optional(),
  conflictRecordId: z.string().optional(),
  reason: z.string().optional(),
  auditEventId: z.string().optional(),
  error: z.string().optional(),
});
export type ReconciliationOutcome = z.infer<typeof ReconciliationOutcomeSchema>;

import { z } from "zod";

/**
 * Operational Person (Identity) Schema
 */
export const OperationalPersonSchema = z
  .object({
    id: z.string().min(1, "Person ID cannot be empty"),
    displayName: z.string().min(1, "Display name cannot be empty"),
    primaryEmail: z.string().email().nullable().default(null),
    role: z.string().nullable().default(null),
    aliases: z.array(z.string().min(1)).default([]),
    notionUserId: z.string().nullable().default(null),
    slackUserId: z.string().nullable().default(null),
    confidence: z.number().min(0).max(1).default(1.0),
    evidenceSummary: z.string().nullable().default(null),
    status: z.enum(["ACTIVE", "INACTIVE"]).default("ACTIVE"),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export type OperationalPerson = z.infer<typeof OperationalPersonSchema>;

/**
 * Explicit Identity Mapping Schema
 */
export const IdentityMappingSchema = z
  .object({
    id: z.string().min(1),
    rawMention: z.string().min(1),
    canonicalPersonId: z.string().min(1),
    source: z.enum(["MANUAL", "EVIDENCED", "CONFIG"]).default("MANUAL"),
    confidence: z.number().min(0).max(1).default(1.0),
    notes: z.string().nullable().default(null),
    createdAt: z.string(),
  })
  .strict();

export type IdentityMapping = z.infer<typeof IdentityMappingSchema>;

/**
 * Operational Project / Strategic Goal Schema
 */
export const OperationalProjectSchema = z
  .object({
    id: z.string().min(1, "Project ID cannot be empty"),
    name: z.string().min(1, "Project name cannot be empty"),
    code: z.string().nullable().default(null),
    description: z.string().nullable().default(null),
    status: z.enum(["ACTIVE", "COMPLETED", "PAUSED", "PLANNED"]).default("ACTIVE"),
    targetOutcome: z.string().nullable().default(null),
    aliases: z.array(z.string().min(1)).default([]),
    confidence: z.number().min(0).max(1).default(1.0),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export type OperationalProject = z.infer<typeof OperationalProjectSchema>;

/**
 * Operational Task Lifecycle Status
 */
export const CanonicalTaskStatusSchema = z.enum([
  "PROPOSED",
  "READY_FOR_APPROVAL",
  "APPROVED",
  "ACTIVE",
  "IN_PROGRESS",
  "BLOCKED",
  "COMPLETED",
  "CANCELLED",
  "SUPERSEDED",
]);

export type CanonicalTaskStatus = z.infer<typeof CanonicalTaskStatusSchema>;

/**
 * Canonical Task Schema
 * Represents the persistent task entity across multiple meetings.
 */
export const CanonicalTaskSchema = z
  .object({
    id: z.string().min(1, "Canonical task ID cannot be empty"),
    title: z.string().min(1, "Task title cannot be empty"),
    normalizedTitle: z.string().min(1),
    description: z.string().nullable().default(null),
    status: CanonicalTaskStatusSchema.default("PROPOSED"),
    priority: z.enum(["URGENT", "HIGH", "MEDIUM", "LOW"]).default("MEDIUM"),
    primaryOwnerId: z.string().nullable().default(null),
    coOwnerIds: z.array(z.string()).default([]),
    projectId: z.string().nullable().default(null),
    dueDate: z.string().nullable().default(null),
    firstObservedMeetingId: z.string().min(1),
    lastObservedMeetingId: z.string().min(1),
    firstObservedAt: z.string(),
    lastObservedAt: z.string(),
    version: z.number().int().min(1).default(1),
    reviewStatus: z.enum(["IN_REVIEW", "APPROVED", "REJECTED"]).default("IN_REVIEW"),
    supersededByTaskId: z.string().nullable().default(null),
    canonicalFingerprint: z.string().min(1),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export type CanonicalTask = z.infer<typeof CanonicalTaskSchema>;

/**
 * Proposal to Canonical Task Link Schema
 */
export const ProposalCanonicalLinkSchema = z
  .object({
    proposalId: z.string().min(1),
    meetingId: z.string().min(1),
    canonicalTaskId: z.string().min(1),
    matchType: z.string().min(1),
    matchSignals: z.record(z.unknown()).optional(),
    confidence: z.number().min(0).max(1).default(1.0),
    createdAt: z.string(),
  })
  .strict();

export type ProposalCanonicalLink = z.infer<typeof ProposalCanonicalLinkSchema>;

/**
 * Task Change History Types
 */
export const TaskChangeTypeSchema = z.enum([
  "CREATED",
  "STATUS_CHANGE",
  "OWNER_CHANGE",
  "DEADLINE_CHANGE",
  "BLOCKER_ADDED",
  "BLOCKER_RESOLVED",
  "DEPENDENCY_ADDED",
  "DEPENDENCY_REMOVED",
  "PRIORITY_CHANGE",
  "SUPERSEDED",
  "TITLE_CHANGE",
  "DESCRIPTION_CHANGE",
  "ARCHIVED",
  "UNARCHIVED",
]);

export type TaskChangeType = z.infer<typeof TaskChangeTypeSchema>;

export const TaskChangeRecordSchema = z
  .object({
    id: z.number().int().optional(),
    taskId: z.string().min(1),
    changeType: TaskChangeTypeSchema,
    fieldName: z.string().nullable().default(null),
    oldValue: z.string().nullable().default(null),
    newValue: z.string().nullable().default(null),
    sourceMeetingId: z.string().nullable().default(null),
    evidenceQuote: z.string().nullable().default(null),
    actorType: z.enum(["HUMAN", "SYSTEM", "EXTRACTION", "EXTERNAL"]).default("SYSTEM"),
    actorId: z.string().nullable().default(null),
    confidence: z.number().min(0).max(1).default(1.0),
    auditEventId: z.string().nullable().default(null),
    createdAt: z.string(),
  })
  .strict();

export type TaskChangeRecord = z.infer<typeof TaskChangeRecordSchema>;

/**
 * Persistent Cross-Meeting Dependency Edge Schema
 */
export const PersistentDependencyEdgeSchema = z
  .object({
    id: z.string().min(1),
    prerequisiteTaskId: z.string().min(1),
    dependentTaskId: z.string().min(1),
    relationshipType: z.enum(["DEPENDS_ON", "BLOCKS", "RELATED_TO"]).default("DEPENDS_ON"),
    sourceMeetingId: z.string().min(1),
    evidenceQuote: z.string().min(1),
    status: z.enum(["ACTIVE", "RESOLVED", "SUPERSEDED"]).default("ACTIVE"),
    confidence: z.number().min(0).max(1).default(1.0),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export type PersistentDependencyEdge = z.infer<typeof PersistentDependencyEdgeSchema>;

/**
 * Operational Decision Schema
 */
export const OperationalDecisionSchema = z
  .object({
    id: z.string().min(1, "Decision ID cannot be empty"),
    decisionText: z.string().min(1, "Decision text cannot be empty"),
    normalizedText: z.string().min(1),
    status: z.enum(["ACTIVE", "SUPERSEDED", "CONTRADICTED", "AMENDED"]).default("ACTIVE"),
    decisionMakerIds: z.array(z.string()).default([]),
    projectId: z.string().nullable().default(null),
    sourceMeetingId: z.string().min(1),
    evidenceQuote: z.string().min(1),
    decisionDate: z.string().nullable().default(null),
    supersededById: z.string().nullable().default(null),
    conflictWithId: z.string().nullable().default(null),
    confidence: z.number().min(0).max(1).default(1.0),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export type OperationalDecision = z.infer<typeof OperationalDecisionSchema>;

/**
 * Task Continuity Match Outcomes
 */
export const TaskContinuityOutcomeSchema = z.enum([
  "NEW_TASK",
  "EXISTING_TASK_UPDATE",
  "STATUS_UPDATE",
  "OWNER_CHANGE",
  "DEADLINE_CHANGE",
  "BLOCKER_ADDED",
  "BLOCKER_RESOLVED",
  "DEPENDENCY_CHANGE",
  "DUPLICATE_MENTION",
  "POSSIBLE_MATCH_REQUIRES_REVIEW",
  "TASK_SUPERSEDED",
  "INSUFFICIENT_EVIDENCE",
]);

export type TaskContinuityOutcome = z.infer<typeof TaskContinuityOutcomeSchema>;

export interface TaskContinuityMatch {
  proposalTempId: string;
  proposalTitle: string;
  outcome: TaskContinuityOutcome;
  candidateCanonicalTaskId?: string;
  matchSignals: {
    fingerprintExactMatch: boolean;
    titleNormalizedSimilarity: number;
    projectMatch: boolean;
    ownerMatch: boolean;
    dateShiftDetected: boolean;
    statusChangeDetected: boolean;
    blockerDetected: boolean;
  };
  confidence: number;
  reason: string;
  proposedChanges: {
    field: string;
    fromValue: unknown;
    toValue: unknown;
  }[];
  supportingEvidence: string;
  requiresHumanReview: boolean;
}

export interface ContinuityEvaluationResult {
  meetingId: string;
  totalEvaluated: number;
  newTasksCount: number;
  existingUpdatesCount: number;
  reviewRequiredCount: number;
  matches: TaskContinuityMatch[];
}

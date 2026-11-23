import { z } from "zod";

export const GoalStatusSchema = z.enum([
  "ON_TRACK",
  "AT_RISK",
  "OFF_TRACK",
  "ACHIEVED",
  "ABANDONED",
]);
export type GoalStatus = z.infer<typeof GoalStatusSchema>;

export const ContributionTypeSchema = z.enum(["DIRECT", "ENABLER", "MILESTONE"]);
export type ContributionType = z.infer<typeof ContributionTypeSchema>;

export const CanonicalGoalSchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  description: z.string().nullable().default(null),
  projectId: z.string().nullable().default(null),
  targetDate: z.string().nullable().default(null),
  status: GoalStatusSchema.default("ON_TRACK"),
  primaryOwnerId: z.string().nullable().default(null),
  evidenceQuote: z.string().nullable().default(null),
  sourceMeetingId: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CanonicalGoal = z.infer<typeof CanonicalGoalSchema>;

export const GoalTaskLinkSchema = z.object({
  id: z.string(),
  goalId: z.string(),
  taskId: z.string(),
  contributionType: ContributionTypeSchema.default("DIRECT"),
  createdAt: z.string(),
});
export type GoalTaskLink = z.infer<typeof GoalTaskLinkSchema>;

export const RiskTypeSchema = z.enum([
  "OVERDUE_COMMITMENT",
  "DEADLINE_RISK",
  "BLOCKED_TASK",
  "BLOCKER_CASCADE",
  "STALE_COMMITMENT",
  "UNOWNED_WORK",
  "DECISION_CONFLICT",
  "GOAL_DRIFT",
  "WORKLOAD_COLLISION",
]);
export type RiskType = z.infer<typeof RiskTypeSchema>;

export const RiskSeveritySchema = z.enum([
  "CRITICAL",
  "HIGH",
  "MEDIUM",
  "LOW",
  "INFO",
]);
export type RiskSeverity = z.infer<typeof RiskSeveritySchema>;

export const RiskConfidenceSchema = z.enum([
  "VERY_HIGH",
  "HIGH",
  "MEDIUM",
  "LOW",
]);
export type RiskConfidence = z.infer<typeof RiskConfidenceSchema>;

export const RiskStatusSchema = z.enum([
  "OPEN",
  "ACKNOWLEDGED",
  "MITIGATING",
  "RESOLVED",
  "DISMISSED",
]);
export type RiskStatus = z.infer<typeof RiskStatusSchema>;

export const RiskAssessmentSchema = z.object({
  id: z.string(),
  riskType: RiskTypeSchema,
  entityType: z.enum(["TASK", "PROJECT", "GOAL", "DECISION", "PERSON"]),
  entityId: z.string(),
  affectedTaskIds: z.array(z.string()).default([]),
  affectedProjectIds: z.array(z.string()).default([]),
  affectedGoalIds: z.array(z.string()).default([]),
  severity: RiskSeveritySchema,
  confidence: RiskConfidenceSchema,
  score: z.number().min(0).max(100),
  status: RiskStatusSchema.default("OPEN"),
  acknowledgedAt: z.string().nullable().default(null),
  acknowledgedBy: z.string().nullable().default(null),
  mitigationOwnerId: z.string().nullable().default(null),
  mitigationNotes: z.string().nullable().default(null),
  dismissedReason: z.string().nullable().default(null),
  dismissedAt: z.string().nullable().default(null),
  dismissedBy: z.string().nullable().default(null),
  firstDetectedAt: z.string(),
  lastObservedAt: z.string(),
  resolvedAt: z.string().nullable().default(null),
  evidenceQuote: z.string().nullable().default(null),
  explanation: z.string(),
  impactSummary: z.string(),
  recommendedAction: z.string(),
  rootCauseRiskId: z.string().nullable().default(null),
  ruleId: z.string(),
  ruleVersion: z.string().default("1.0"),
  detectionContext: z.record(z.unknown()).default({}),
});
export type RiskAssessment = z.infer<typeof RiskAssessmentSchema>;

export const RiskHistoryRecordSchema = z.object({
  id: z.number().optional(),
  riskId: z.string(),
  changeType: z.enum([
    "DETECTED",
    "SEVERITY_CHANGED",
    "STATUS_CHANGED",
    "ACKNOWLEDGED",
    "MITIGATING",
    "RESOLVED",
    "DISMISSED",
    "REOPENED",
  ]),
  oldSeverity: RiskSeveritySchema.nullable().default(null),
  newSeverity: RiskSeveritySchema.nullable().default(null),
  oldStatus: RiskStatusSchema.nullable().default(null),
  newStatus: RiskStatusSchema.nullable().default(null),
  reason: z.string().nullable().default(null),
  changedBy: z.string().default("SYSTEM"),
  createdAt: z.string(),
});
export type RiskHistoryRecord = z.infer<typeof RiskHistoryRecordSchema>;

export const RiskActionRecordSchema = z.object({
  id: z.number().optional(),
  riskId: z.string(),
  actionType: z.string(),
  performedBy: z.string(),
  actionPayload: z.record(z.unknown()).default({}),
  createdAt: z.string(),
});
export type RiskActionRecord = z.infer<typeof RiskActionRecordSchema>;

export interface RankedRecommendation {
  rank: number;
  riskId: string;
  actionText: string;
  rationale: string;
  accountableOwner: { id: string; name: string } | null;
  affectedEntityIds: string[];
  evidenceQuote: string | null;
  severity: RiskSeverity;
}

export interface RiskSnapshot {
  snapshotId: string;
  generatedAt: string;
  asOfDate: string;
  totalRisks: number;
  activeRisks: RiskAssessment[];
  criticalRisks: RiskAssessment[];
  highRisks: RiskAssessment[];
  overdueTasks: RiskAssessment[];
  deadlineRisks: RiskAssessment[];
  blockedTasks: RiskAssessment[];
  blockerCascades: RiskAssessment[];
  staleCommitments: RiskAssessment[];
  unownedTasks: RiskAssessment[];
  decisionConflicts: RiskAssessment[];
  goalDrifts: RiskAssessment[];
  workloadCollisions: RiskAssessment[];
  recentlyResolvedRisks: RiskAssessment[];
  countsBySeverity: Record<RiskSeverity, number>;
  countsByType: Record<RiskType, number>;
}

export interface BriefingDelta {
  priorSnapshotId: string | null;
  priorGeneratedAt: string | null;
  newRisks: RiskAssessment[];
  escalatedRisks: { risk: RiskAssessment; oldSeverity: RiskSeverity; newSeverity: RiskSeverity }[];
  deescalatedRisks: { risk: RiskAssessment; oldSeverity: RiskSeverity; newSeverity: RiskSeverity }[];
  resolvedRisks: RiskAssessment[];
  newlyBlockedTasks: RiskAssessment[];
  blockersResolved: RiskAssessment[];
  newDeadlinesApproaching: RiskAssessment[];
  newOwnershipGaps: RiskAssessment[];
  newDecisionConflicts: RiskAssessment[];
  netRiskCountChange: number;
}

export interface OperationalBriefing {
  id: string;
  generatedAt: string;
  asOfDate: string;
  snapshot: RiskSnapshot;
  delta: BriefingDelta | null;
  executiveSummary: string;
  recommendations: RankedRecommendation[];
  markdown: string;
  fingerprint: string;
}

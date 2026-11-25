import { z } from "zod";

// ---------------------------------------------------------------------------
// Job Lifecycle Statuses & Types
// ---------------------------------------------------------------------------

export const JobLifecycleStatusSchema = z.enum([
  "PENDING",
  "CLAIMED",
  "PROCESSING",
  "COMPLETED",
  "FAILED",
  "DEAD_LETTER",
  "CANCELLED",
]);
export type JobLifecycleStatus = z.infer<typeof JobLifecycleStatusSchema>;

export const BackgroundJobTypeSchema = z.enum([
  "SOURCE_POLL",
  "MEETING_INGESTION",
  "RISK_REEVALUATION",
  "SCHEDULED_DIGEST",
  "SYSTEM_HEALTH_CHECK",
  "ACTION_EXECUTION",
  "NOTION_TASK_SYNC",
]);
export type BackgroundJobType = z.infer<typeof BackgroundJobTypeSchema>;

// ---------------------------------------------------------------------------
// Background Job Payloads
// ---------------------------------------------------------------------------

export const ActionExecutionPayloadSchema = z.object({
  actionId: z.string().min(1),
  interactionId: z.string().min(1),
  actorId: z.string().min(1),
  workspaceId: z.string().min(1),
  channelId: z.string().optional(),
  responseUrl: z.string().optional(),
  correlationId: z.string().optional(),
});
export type ActionExecutionPayload = z.infer<typeof ActionExecutionPayloadSchema>;

export const SourcePollPayloadSchema = z.object({
  sourceId: z.string().min(1),
  sourceType: z.enum(["NOTION_DATABASE", "NOTION_DATA_SOURCE", "MOCK_SOURCE", "NOTION_TASK_DATABASE"]),
  forceFullScan: z.boolean().optional().default(false),
  correlationId: z.string().optional(),
});
export type SourcePollPayload = z.infer<typeof SourcePollPayloadSchema>;

export const NotionTaskSyncPayloadSchema = z.object({
  sourceId: z.string().optional(),
  pageId: z.string().min(1),
  canonicalTaskId: z.string().optional(),
  sourceUrl: z.string().optional(),
  lastEditedTime: z.string().optional(),
  title: z.string().optional(),
  isArchived: z.boolean().optional(),
  correlationId: z.string().optional(),
});
export type NotionTaskSyncPayload = z.infer<typeof NotionTaskSyncPayloadSchema>;

export const MeetingIngestionPayloadSchema = z.object({
  sourceId: z.string().min(1),
  pageId: z.string().min(1),
  sourceUrl: z.string().optional(),
  lastEditedTime: z.string().optional(),
  correlationId: z.string().optional(),
  sourceVersion: z.number().optional().default(1),
});
export type MeetingIngestionPayload = z.infer<typeof MeetingIngestionPayloadSchema>;

export const RiskReevaluationPayloadSchema = z.object({
  triggerReason: z.string().min(1),
  affectedTaskIds: z.array(z.string()).optional(),
  asOfDate: z.string().optional(),
  correlationId: z.string().optional(),
});
export type RiskReevaluationPayload = z.infer<typeof RiskReevaluationPayloadSchema>;

export const JobPayloadSchema = z.union([
  SourcePollPayloadSchema,
  MeetingIngestionPayloadSchema,
  RiskReevaluationPayloadSchema,
  z.record(z.unknown()),
]);
export type JobPayload = z.infer<typeof JobPayloadSchema>;

// ---------------------------------------------------------------------------
// Background Job Entity
// ---------------------------------------------------------------------------

export const BackgroundJobSchema = z.object({
  id: z.string(),
  jobType: BackgroundJobTypeSchema,
  payload: z.record(z.unknown()),
  status: JobLifecycleStatusSchema,
  priority: z.number().default(50),
  runAt: z.string(),
  claimedBy: z.string().nullable().default(null),
  claimedAt: z.string().nullable().default(null),
  leaseExpiresAt: z.string().nullable().default(null),
  claimToken: z.string().nullable().default(null),
  fencingToken: z.number().default(0),
  attemptCount: z.number().default(0),
  maxAttempts: z.number().default(5),
  backoffBaseMs: z.number().default(1000),
  backoffFactor: z.number().default(2.0),
  idempotencyKey: z.string(),
  correlationId: z.string().nullable().default(null),
  lastErrorCode: z.string().nullable().default(null),
  lastErrorDetails: z.record(z.unknown()).nullable().default(null),
  completedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BackgroundJob = z.infer<typeof BackgroundJobSchema>;

export const BackgroundJobRunSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  attemptNumber: z.number(),
  workerId: z.string(),
  startedAt: z.string(),
  completedAt: z.string().nullable().default(null),
  status: z.enum(["COMPLETED", "FAILED", "TIMED_OUT"]),
  errorCode: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
  durationMs: z.number().nullable().default(null),
});
export type BackgroundJobRun = z.infer<typeof BackgroundJobRunSchema>;

// ---------------------------------------------------------------------------
// Worker Registration & Heartbeats
// ---------------------------------------------------------------------------

export const WorkerStatusSchema = z.enum(["ACTIVE", "STOPPED", "DEAD"]);
export type WorkerStatus = z.infer<typeof WorkerStatusSchema>;

export const BackgroundWorkerSchema = z.object({
  id: z.string(),
  status: WorkerStatusSchema,
  currentJobId: z.string().nullable().default(null),
  lastHeartbeatAt: z.string(),
  startedAt: z.string(),
  concurrencyLimit: z.number().default(1),
  metadata: z.record(z.unknown()).nullable().default(null),
});
export type BackgroundWorker = z.infer<typeof BackgroundWorkerSchema>;

// ---------------------------------------------------------------------------
// Monitored Sources & Checkpoints
// ---------------------------------------------------------------------------

export const SourceHealthStatusSchema = z.enum([
  "HEALTHY",
  "DEGRADED",
  "UNAVAILABLE",
  "STALLED",
]);
export type SourceHealthStatus = z.infer<typeof SourceHealthStatusSchema>;

export const MonitoredSourceSchema = z.object({
  id: z.string(),
  sourceType: z.enum(["NOTION_DATABASE", "NOTION_DATA_SOURCE", "MOCK_SOURCE"]),
  sourceName: z.string(),
  sourceConfig: z.record(z.unknown()),
  pollingIntervalSeconds: z.number().default(60),
  jitterSeconds: z.number().default(15),
  isEnabled: z.boolean().default(true),
  cursorState: z.record(z.unknown()).nullable().default(null),
  pollerLeaseToken: z.string().nullable().default(null),
  pollerLeaseExpiresAt: z.string().nullable().default(null),
  lastPollAttemptAt: z.string().nullable().default(null),
  lastSuccessfulPollAt: z.string().nullable().default(null),
  consecutiveFailureCount: z.number().default(0),
  healthStatus: SourceHealthStatusSchema.default("HEALTHY"),
  lastErrorMessage: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MonitoredSource = z.infer<typeof MonitoredSourceSchema>;

// ---------------------------------------------------------------------------
// Operational Events (Event-Driven Awareness Stream)
// ---------------------------------------------------------------------------

export const OperationalEventTypeSchema = z.enum([
  "SOURCE_RECORD_DISCOVERED",
  "SOURCE_RECORD_UPDATED",
  "INGESTION_COMPLETED",
  "INGESTION_FAILED",
  "TASK_STATE_CHANGED",
  "DEPENDENCY_CHANGED",
  "DECISION_UPDATED",
  "GOAL_UPDATED",
  "RISK_REEVALUATION_REQUESTED",
  "RISK_REEVALUATION_COMPLETED",
  "SOURCE_POLL_FAILED",
  "RECONCILIATION_CONFLICT_RECORDED",
]);
export type OperationalEventType = z.infer<typeof OperationalEventTypeSchema>;

export const OperationalEventSchema = z.object({
  id: z.string(),
  eventType: OperationalEventTypeSchema,
  aggregateId: z.string(),
  payload: z.record(z.unknown()),
  dedupKey: z.string(),
  processed: z.boolean().default(false),
  createdAt: z.string(),
  processedAt: z.string().nullable().default(null),
});
export type OperationalEvent = z.infer<typeof OperationalEventSchema>;

// ---------------------------------------------------------------------------
// System Health Summary
// ---------------------------------------------------------------------------

export const SystemHealthClassificationSchema = z.enum([
  "HEALTHY",
  "DEGRADED",
  "UNAVAILABLE",
  "STALLED",
  "STOPPED",
  "UNKNOWN",
]);
export type SystemHealthClassification = z.infer<typeof SystemHealthClassificationSchema>;

export interface SystemHealthReport {
  generatedAt: string;
  overallStatus: SystemHealthClassification;
  workerSummary: {
    totalWorkers: number;
    activeWorkers: number;
    deadWorkers: number;
    concurrencyCapacity: number;
  };
  queueSummary: {
    pendingJobs: number;
    processingJobs: number;
    completedJobs: number;
    failedJobs: number;
    deadLetterJobs: number;
    stalledJobs: number;
  };
  sourceSummary: {
    totalSources: number;
    enabledSources: number;
    healthySources: number;
    degradedSources: number;
    unavailableSources: number;
    stalledSources: number;
  };
  sources: Array<{
    id: string;
    name: string;
    type: string;
    health: SourceHealthStatus;
    lastSuccessfulPoll: string | null;
    lastAttemptedPoll: string | null;
    failureCount: number;
    lastError: string | null;
  }>;
  recentFailures: Array<{
    jobId: string;
    jobType: string;
    errorCode: string | null;
    errorMessage: string | null;
    occurredAt: string;
  }>;
}

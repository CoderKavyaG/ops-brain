import type { MeetingInput } from "../contracts/input.js";
import type { TaskProposal } from "../contracts/task-proposal.js";
import type { DependencyGraphResult } from "../graph/types.js";
import type { ProposalWriteResult } from "../integrations/notion/types.js";
import type { TransitionResult, UntrustedActorContext } from "../engine/types.js";
import type { NotificationResult } from "../notifications/types.js";
import type { ContinuityEvaluationResult } from "../contracts/operational-memory.js";
import type { RiskSnapshot, OperationalBriefing } from "../contracts/risk-engine.js";

export interface HumanApprovalInput {
  proposalId: string;
  meetingId: string;
  pageId: string;
  expectedVersion: number;
  expectedHash: string;
  actorContext: UntrustedActorContext;
}

export interface HumanRejectionInput extends HumanApprovalInput {
  rejectionReason?: string;
}

export interface TaskActivationInput {
  proposalId: string;
  meetingId: string;
  pageId: string;
  expectedVersion: number;
  expectedHash: string;
  actorContext: UntrustedActorContext;
  notifyAssignee?: boolean;
  proposal?: TaskProposal;
}

export interface TaskActivationResult {
  transitionResult: TransitionResult;
  notificationResult?: NotificationResult;
}

export type WorkflowStage =
  | "INGESTION"
  | "EXTRACTION_VALIDATION"
  | "OPERATIONAL_MEMORY"
  | "RISK_EVALUATION"
  | "PROACTIVE_NOTIFICATIONS"
  | "NOTION_WRITEBACK"
  | "HUMAN_APPROVAL"
  | "TASK_ACTIVATION"
  | "NOTIFICATION";

export interface WorkflowStageEvent {
  stage: WorkflowStage;
  status: "STARTED" | "COMPLETED" | "SKIPPED" | "FAILED" | "WARNING";
  timestamp: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface WorkflowRunInput {
  meetingPageId?: string;
  directMeetingInput?: MeetingInput;
  tasksDatabaseId?: string;
  sourceVersion?: number;
  dryRun?: boolean; // When true, generates write-back preview without updating Notion
  simulationMode?: boolean; // Explicit flag indicating simulated offline execution vs live API
  autoApproveForDemo?: {
    actorId: string;
    actorName: string;
    signature?: string;
  };
  autoActivateForDemo?: boolean;
  notifyActivated?: boolean;
}

export interface WorkflowRunResult {
  runId: string;
  status: "COMPLETED" | "PARTIAL_SUCCESS" | "REJECTED" | "FAILED";
  meetingId: string;
  sourceIdentity: string;
  sourceVersion: number;
  isSimulated: boolean;
  ingestion: {
    status: string;
    sourcePageUrl: string;
    retrievedAt: string;
    title: string;
  };
  extraction: {
    totalProposals: number;
    readyForApproval: number;
    needsClarification: number;
    proposals: TaskProposal[];
    graph: DependencyGraphResult | null;
  };
  continuity?: ContinuityEvaluationResult;
  riskSnapshot?: RiskSnapshot;
  briefing?: OperationalBriefing;
  proactiveNotifications?: {
    evaluated: number;
    approved: number;
    dispatched: number;
    pendingApproval: number;
    suppressed: number;
  };
  writeBack?: {
    databaseId?: string;
    created: number;
    updated: number;
    skippedDuplicate: number;
    conflicts: number;
    failed: number;
    proposals: ProposalWriteResult[];
  };
  approval?: {
    attempted: boolean;
    approvedCount: number;
    rejectedCount: number;
    results: TransitionResult[];
  };
  activation?: {
    attempted: boolean;
    activatedCount: number;
    results: TransitionResult[];
  };
  notifications?: {
    attempted: boolean;
    dispatchedCount: number;
    results: NotificationResult[];
  };
  diagnostics: Array<{
    stage: string;
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
  events: WorkflowStageEvent[];
  observability: {
    startedAt: string;
    completedAt: string;
    durationMs: number;
    costEstimate?: {
      model?: string;
      promptTokens?: number;
      completionTokens?: number;
      estimatedCostUsd?: number;
    };
  };
}

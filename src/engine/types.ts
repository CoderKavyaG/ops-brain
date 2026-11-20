/**
 * Proposal lifecycle state taxonomy for the State Transition Engine.
 */
export type ProposalLifecycleState =
  | "NEEDS_CLARIFICATION"
  | "READY_FOR_APPROVAL"
  | "APPROVED"
  | "ACTIVE"
  | "REJECTED"
  | "CONFLICT"
  | "SUPERSEDED";

/**
 * Represents an authenticated human actor attempting a state transition.
 */
export interface AuthenticatedActor {
  actorId: string;
  actorName: string;
  actorEmail?: string;
  isAuthorizedReviewer: boolean;
  authMethod: "MOCK_TEST_ADAPTER" | "SLACK_SIGNED_INTERACTION" | "OAUTH_SESSION" | "UNAUTHENTICATED";
}

/**
 * Interface for verifying actor authenticity and reviewer permissions.
 */
export interface ActorAuthenticator {
  authenticate(context: {
    actorId?: string;
    signature?: string;
    method?: string;
  }): Promise<AuthenticatedActor>;
}

/**
 * Structured request to approve or reject a task proposal.
 */
export interface ApprovalRequest {
  proposalId: string;
  meetingId: string;
  pageId: string;
  expectedVersion: number;
  expectedHash: string;
  action: "APPROVE" | "REJECT";
  rejectionReason?: string;
  actorContext: {
    actorId?: string;
    signature?: string;
    method?: string;
  };
}

/**
 * Immutable audit log record for every transition attempt.
 */
export interface AuditLogEntry {
  id: string;
  timestamp: string;
  proposalId: string;
  meetingId: string;
  pageId: string;
  fromState: ProposalLifecycleState;
  toState: ProposalLifecycleState;
  expectedVersion: number;
  expectedHash: string;
  actorId: string;
  actorName: string;
  authMethod: string;
  action: "APPROVE" | "REJECT" | "ACTIVATE" | "CONFLICT_DETECTED" | "SUPERSEDE";
  reason?: string;
  success: boolean;
  error?: string;
}

/**
 * Result of executing a state transition.
 */
export interface TransitionResult {
  success: boolean;
  proposalId: string;
  pageId: string;
  previousState: ProposalLifecycleState;
  newState: ProposalLifecycleState;
  version: number;
  auditEntry: AuditLogEntry;
  error?: string;
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
}

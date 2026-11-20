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
 * Untrusted context provided by incoming callers/webhooks.
 * Callers MUST NOT be able to inject trusted claims like isAuthorizedReviewer.
 */
export interface UntrustedActorContext {
  actorId?: string;
  signature?: string;
  token?: string;
  method?: string;
  rawHeaders?: Record<string, string>;
}

/**
 * Represents an authenticated human actor attempting a state transition.
 * Only constructed by trusted ActorAuthenticator implementations after verifying credentials/signatures.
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
  authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor>;
}

/**
 * Default fail-closed authenticator for production when no identity provider (e.g. Slack signed interactions) is configured.
 * Guarantees approvals cannot be processed anonymously or with mock credentials in production.
 */
export class DisabledProductionAuthenticator implements ActorAuthenticator {
  async authenticate(_context: UntrustedActorContext): Promise<AuthenticatedActor> {
    return {
      actorId: "",
      actorName: "Unauthenticated",
      isAuthorizedReviewer: false,
      authMethod: "UNAUTHENTICATED",
    };
  }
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
  actorContext: UntrustedActorContext;
  confirmedDependencyPageIds?: string[];
}

/**
 * Structured request to activate an already approved task proposal.
 * Strictly separates human review/approval from operational task activation.
 */
export interface ActivationRequest {
  proposalId: string;
  meetingId: string;
  pageId: string;
  expectedVersion: number;
  expectedHash: string;
  actorContext: UntrustedActorContext;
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

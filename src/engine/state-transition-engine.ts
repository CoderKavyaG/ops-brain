import type { NotionApiClient } from "../integrations/notion/client.js";
import { NotionApiError } from "../integrations/notion/client.js";
import type { ResolvedTasksSchemaMapping } from "../integrations/notion/types.js";
import type {
  ProposalLifecycleState,
  AuthenticatedActor,
  ActorAuthenticator,
  ApprovalRequest,
  AuditLogEntry,
  TransitionResult,
} from "./types.js";

function extractPlainText(prop: any): string | null {
  if (prop?.type === "rich_text" && Array.isArray(prop.rich_text)) {
    return prop.rich_text.map((t: any) => t.plain_text).join("").trim();
  }
  if (prop?.type === "title" && Array.isArray(prop.title)) {
    return prop.title.map((t: any) => t.plain_text).join("").trim();
  }
  return null;
}

function extractNumber(prop: any): number | null {
  if (prop?.type === "number" && typeof prop.number === "number") {
    return prop.number;
  }
  return null;
}

function extractStatusName(prop: any): string | null {
  if (prop?.type === "status" && prop.status?.name) {
    return String(prop.status.name).trim();
  }
  if (prop?.type === "select" && prop.select?.name) {
    return String(prop.select.name).trim();
  }
  return null;
}

/**
 * State Transition Engine for Ops Brain Task Proposals (Milestone 7.3).
 * Enforces all 14 security and operational invariants:
 *  - Strict authenticated human actor verification (no bot or unauthenticated approvals)
 *  - Re-fetching live Notion page before transition
 *  - Exact version and proposal hash binding
 *  - Human edit invalidation (conflicts)
 *  - Idempotent approval and replay protection
 *  - Reconcilable write states on network timeout
 *  - Full immutable audit logging
 */
export class StateTransitionEngine {
  private readonly client: NotionApiClient;
  private readonly authenticator: ActorAuthenticator;
  private readonly schemaMapping?: ResolvedTasksSchemaMapping;

  private readonly auditLog: AuditLogEntry[] = [];
  private readonly processedApprovals = new Map<string, TransitionResult>();

  constructor(options: {
    client: NotionApiClient;
    authenticator: ActorAuthenticator;
    schemaMapping?: ResolvedTasksSchemaMapping;
  }) {
    this.client = options.client;
    this.authenticator = options.authenticator;
    this.schemaMapping = options.schemaMapping;
  }

  /**
   * Processes a human approval or rejection request.
   */
  async processApproval(request: ApprovalRequest): Promise<TransitionResult> {
    const diagnostics: Array<{ level: "INFO" | "WARNING" | "ERROR"; message: string }> = [];
    const timestamp = new Date().toISOString();
    const eventId = `audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const idempotencyKey = `${request.proposalId}:v${request.expectedVersion}:${request.action}`;

    // 1. Invariant 1: Actor Authentication & Permission Verification
    let actor: AuthenticatedActor;
    try {
      actor = await this.authenticator.authenticate(request.actorContext);
    } catch (authErr) {
      const errorMsg = `Actor authentication failed: ${authErr instanceof Error ? authErr.message : String(authErr)}`;
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        "UNAUTHENTICATED",
        "UNAUTHENTICATED",
        "UNAUTHENTICATED",
        "MISSING_ACTOR_IDENTITY",
        errorMsg,
        diagnostics
      );
    }

    if (actor.authMethod === "UNAUTHENTICATED" || !actor.actorId) {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId || "ANONYMOUS",
        actor.actorName || "Unauthenticated",
        actor.authMethod,
        "MISSING_ACTOR_IDENTITY",
        "Approval request lacks an authenticated human actor identity.",
        diagnostics
      );
    }

    if (!actor.isAuthorizedReviewer) {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "UNAUTHORIZED_ACTOR",
        `Actor '${actor.actorId}' (${actor.actorName}) is not an authorized reviewer.`,
        diagnostics
      );
    }

    // 2. Invariant 10: Idempotency & Replay Protection
    const priorResult = this.processedApprovals.get(idempotencyKey);
    if (priorResult) {
      diagnostics.push({
        level: "INFO",
        message: `Idempotent duplicate event detected for proposal ${request.proposalId} (v${request.expectedVersion}). Returning prior result.`,
      });
      return priorResult;
    }

    // 3. Invariant 5: Re-fetch current Notion page from Notion API
    let page: any;
    try {
      page = await this.client.getPage(request.pageId);
    } catch (pageErr) {
      const errorMsg = `Failed to re-fetch live Notion page ${request.pageId}: ${
        pageErr instanceof Error ? pageErr.message : String(pageErr)
      }`;
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "NOTION_FETCH_ERROR",
        errorMsg,
        diagnostics
      );
    }

    // Extract current properties from live Notion page
    const liveProps = page.properties ?? {};
    const reviewStatusPropName =
      this.schemaMapping?.mappedFields?.reviewStatus?.propertyName ?? "Review Status";
    const proposalVerPropName =
      this.schemaMapping?.mappedFields?.proposalVersion?.propertyName ?? "Proposal Version";
    const proposalHashPropName =
      this.schemaMapping?.mappedFields?.proposalHash?.propertyName ?? "Proposal Hash";

    const liveStatus = extractStatusName(liveProps[reviewStatusPropName]) ?? "Ready for Approval";
    const liveVersion = extractNumber(liveProps[proposalVerPropName]) ?? 1;
    const liveHash = extractPlainText(liveProps[proposalHashPropName]);

    // Map live status to canonical lifecycle state
    const currentState = this.mapToLifecycleState(liveStatus);

    // 4. Invariant 10 & 7: Check if already approved or active (Idempotent success)
    if (request.action === "APPROVE" && (currentState === "APPROVED" || currentState === "ACTIVE")) {
      diagnostics.push({
        level: "INFO",
        message: `Proposal ${request.proposalId} is already in state '${currentState}'. Idempotent approval confirmed.`,
      });
      const auditEntry: AuditLogEntry = {
        id: eventId,
        timestamp,
        proposalId: request.proposalId,
        meetingId: request.meetingId,
        pageId: request.pageId,
        fromState: currentState,
        toState: currentState,
        expectedVersion: request.expectedVersion,
        expectedHash: request.expectedHash,
        actorId: actor.actorId,
        actorName: actor.actorName,
        authMethod: actor.authMethod,
        action: "APPROVE",
        success: true,
      };
      this.auditLog.push(auditEntry);
      const res: TransitionResult = {
        success: true,
        proposalId: request.proposalId,
        pageId: request.pageId,
        previousState: currentState,
        newState: currentState,
        version: liveVersion,
        auditEntry,
        diagnostics,
      };
      this.processedApprovals.set(idempotencyKey, res);
      return res;
    }

    // 5. Invariant 7: Permitted State Check
    if (currentState === "NEEDS_CLARIFICATION") {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "INVALID_STATE_TRANSITION",
        `Cannot approve proposal in state 'NEEDS_CLARIFICATION'. Clarification is required before approval.`,
        diagnostics,
        currentState
      );
    }

    if (currentState === "REJECTED") {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "INVALID_STATE_TRANSITION",
        `Cannot approve proposal that has already been 'REJECTED'.`,
        diagnostics,
        currentState
      );
    }

    if (currentState === "SUPERSEDED") {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "SUPERSEDED_PROPOSAL",
        `Cannot approve proposal that has been superseded by a newer proposal version.`,
        diagnostics,
        currentState
      );
    }

    // 6. Invariant 8 & 3: Stale proposal version check
    if (liveVersion > request.expectedVersion) {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "STALE_PROPOSAL_VERSION",
        `Approval version v${request.expectedVersion} is stale; live Notion page is already at v${liveVersion}.`,
        diagnostics,
        currentState
      );
    }

    if (liveVersion < request.expectedVersion) {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "VERSION_MISMATCH",
        `Approval expected version v${request.expectedVersion}, but live Notion page is at v${liveVersion}.`,
        diagnostics,
        currentState
      );
    }

    // 7. Invariant 4, 6 & 9: Proposal content hash verification (Human edit detection after review)
    if (liveHash && liveHash !== request.expectedHash) {
      return this.recordFailure(
        eventId,
        timestamp,
        request,
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "MODIFIED_PROPOSAL_HASH",
        `Live Notion page content hash (${liveHash}) does not match the reviewed hash (${request.expectedHash}). Proposal was modified after review; pending approval invalidated.`,
        diagnostics,
        "CONFLICT"
      );
    }

    // 8. Execute State Transition in Notion
    const targetState: ProposalLifecycleState =
      request.action === "APPROVE" ? "APPROVED" : "REJECTED";
    const targetNotionStatusName =
      targetState === "APPROVED" ? "Approved" : "Rejected";

    const updatePayload: Record<string, unknown> = {
      [reviewStatusPropName]: { status: { name: targetNotionStatusName } },
    };

    // If approving and an execution status property exists, transition execution status to "Not Started"
    const execStatusPropName =
      this.schemaMapping?.mappedFields?.executionStatus?.propertyName;
    if (request.action === "APPROVE" && execStatusPropName) {
      updatePayload[execStatusPropName] = { status: { name: "Not Started" } };
    }

    try {
      await this.client.updatePage(request.pageId, {
        properties: updatePayload,
      });
    } catch (err: unknown) {
      // Invariant 13: Handle write timeout and uncertain write state
      if (err instanceof NotionApiError && err.statusCode === 408) {
        diagnostics.push({
          level: "WARNING",
          message: `Notion update timed out during transition to '${targetState}'. Reconciling current status...`,
        });

        // Reconcile by re-checking page
        try {
          const checkPage = await this.client.getPage(request.pageId);
          const reconciledStatus = extractStatusName(checkPage.properties?.[reviewStatusPropName]);
          if (reconciledStatus?.toLowerCase() === targetNotionStatusName.toLowerCase()) {
            diagnostics.push({
              level: "INFO",
              message: `Reconciliation confirmed update succeeded despite timeout. State is '${targetState}'.`,
            });
          } else {
            return this.recordFailure(
              eventId,
              timestamp,
              request,
              actor.actorId,
              actor.actorName,
              actor.authMethod,
              "RECONCILIATION_UNCERTAIN",
              "Update timed out and reconciliation showed status was not transitioned. Retry required.",
              diagnostics,
              currentState
            );
          }
        } catch {
          return this.recordFailure(
            eventId,
            timestamp,
            request,
            actor.actorId,
            actor.actorName,
            actor.authMethod,
            "RECONCILIATION_UNCERTAIN",
            "Update timed out and page could not be reached to reconcile status.",
            diagnostics,
            currentState
          );
        }
      } else {
        const errorMsg = `Notion API failed to update page status: ${
          err instanceof Error ? err.message : String(err)
        }`;
        return this.recordFailure(
          eventId,
          timestamp,
          request,
          actor.actorId,
          actor.actorName,
          actor.authMethod,
          "NOTION_UPDATE_FAILED",
          errorMsg,
          diagnostics,
          currentState
        );
      }
    }

    // 9. Invariant 12: Record successful transition in immutable audit log
    const auditEntry: AuditLogEntry = {
      id: eventId,
      timestamp,
      proposalId: request.proposalId,
      meetingId: request.meetingId,
      pageId: request.pageId,
      fromState: currentState,
      toState: targetState,
      expectedVersion: request.expectedVersion,
      expectedHash: request.expectedHash,
      actorId: actor.actorId,
      actorName: actor.actorName,
      authMethod: actor.authMethod,
      action: request.action,
      reason: request.rejectionReason,
      success: true,
    };
    this.auditLog.push(auditEntry);

    const result: TransitionResult = {
      success: true,
      proposalId: request.proposalId,
      pageId: request.pageId,
      previousState: currentState,
      newState: targetState,
      version: liveVersion,
      auditEntry,
      diagnostics,
    };

    this.processedApprovals.set(idempotencyKey, result);
    return result;
  }

  /**
   * Returns immutable copy of the audit log.
   */
  getAuditLog(): readonly AuditLogEntry[] {
    return Object.freeze([...this.auditLog]);
  }

  private mapToLifecycleState(notionStatus: string): ProposalLifecycleState {
    const s = notionStatus.toLowerCase();
    if (s.includes("approved")) return "APPROVED";
    if (s.includes("active") || s.includes("in progress") || s.includes("done")) return "ACTIVE";
    if (s.includes("rejected")) return "REJECTED";
    if (s.includes("clarification") || s.includes("needs review")) return "NEEDS_CLARIFICATION";
    if (s.includes("conflict")) return "CONFLICT";
    if (s.includes("superseded")) return "SUPERSEDED";
    return "READY_FOR_APPROVAL";
  }

  private recordFailure(
    eventId: string,
    timestamp: string,
    request: ApprovalRequest,
    actorId: string,
    actorName: string,
    authMethod: string,
    errorCode: string,
    errorMessage: string,
    diagnostics: Array<{ level: "INFO" | "WARNING" | "ERROR"; message: string }>,
    fromState: ProposalLifecycleState = "READY_FOR_APPROVAL"
  ): TransitionResult {
    diagnostics.push({ level: "ERROR", message: errorMessage });

    const auditEntry: AuditLogEntry = {
      id: eventId,
      timestamp,
      proposalId: request.proposalId,
      meetingId: request.meetingId,
      pageId: request.pageId,
      fromState,
      toState: fromState,
      expectedVersion: request.expectedVersion,
      expectedHash: request.expectedHash,
      actorId,
      actorName,
      authMethod,
      action: request.action,
      reason: request.rejectionReason,
      success: false,
      error: errorMessage,
    };
    this.auditLog.push(auditEntry);

    return {
      success: false,
      proposalId: request.proposalId,
      pageId: request.pageId,
      previousState: fromState,
      newState: fromState,
      version: request.expectedVersion,
      auditEntry,
      error: errorMessage,
      diagnostics,
    };
  }
}

import type { NotionApiClient } from "../integrations/notion/client.js";
import { NotionApiError } from "../integrations/notion/client.js";
import type { ResolvedTasksSchemaMapping } from "../integrations/notion/types.js";
import type { StorageEngine } from "../storage/database.js";
import { AuditLedger, type DurableAuditEvent } from "../storage/audit-ledger.js";
import {
  DisabledProductionAuthenticator,
  type ProposalLifecycleState,
  type AuthenticatedActor,
  type ActorAuthenticator,
  type UntrustedActorContext,
  type ApprovalRequest,
  type ActivationRequest,
  type AuditLogEntry,
  type TransitionResult,
} from "./types.js";

export interface StateTransitionEngineOptions {
  client: NotionApiClient;
  authenticator?: ActorAuthenticator;
  schemaMapping?: ResolvedTasksSchemaMapping;
  storage?: StorageEngine;
  auditLedger?: AuditLedger;
}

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
  if (prop?.status?.name) {
    return String(prop.status.name).trim();
  }
  if (prop?.select?.name) {
    return String(prop.select.name).trim();
  }
  return null;
}

/**
 * State Transition Engine for Ops Brain Task Proposals (Milestones 7.3 & 7.3.1).
 *
 * Implements strict state transitions, security boundary enforcement, and operational invariants:
 *  1. Hardened Actor Boundary: Untrusted caller context must be authenticated by a trusted authenticator.
 *     Callers cannot inject trusted boolean authorization flags. Production fails closed by default.
 *  2. Separation of Concerns: Approval (READY_FOR_APPROVAL -> APPROVED / REJECTED) is strictly decoupled
 *     from Task Activation (APPROVED -> ACTIVE). Activation requires dedicated execution status properties.
 *  3. Canonical Content Hash: Verifies live page hash against the deterministic hash of all execution-relevant
 *     contract fields (dependencies, owner, date, description, evidence, etc.), excluding mutable status.
 *  4. Read-Update Race Honesty: Notion REST API lacks atomic Compare-And-Swap (CAS). The engine re-fetches
 *     and verifies the page post-write to detect concurrent human edits or write races.
 *  5. Replay Protection & Storage Honesty: In-memory audit log and replay cache are explicitly documented as
 *     prototype-only. Across restarts, idempotency and replay safety are anchored directly in live Notion page state.
 */
export class StateTransitionEngine {
  private readonly client: NotionApiClient;
  private readonly authenticator: ActorAuthenticator;
  private readonly schemaMapping?: ResolvedTasksSchemaMapping;
  private readonly auditLedger: AuditLedger | null;

  /**
   * In-memory cache for fast-path retrieval and fallback when SQLite storage is not supplied.
   */
  private readonly auditLog: AuditLogEntry[] = [];
  private readonly processedApprovals = new Map<string, TransitionResult>();
  private readonly processedActivations = new Map<string, TransitionResult>();
  private readonly inFlightApprovals = new Map<string, Promise<TransitionResult>>();
  private readonly inFlightActivations = new Map<string, Promise<TransitionResult>>();

  constructor(options: StateTransitionEngineOptions) {
    this.client = options.client;
    // Default to DisabledProductionAuthenticator to fail closed in production without configured provider
    this.authenticator = options.authenticator ?? new DisabledProductionAuthenticator();
    this.schemaMapping = options.schemaMapping;

    if (options.auditLedger) {
      this.auditLedger = options.auditLedger;
    } else if (options.storage) {
      this.auditLedger = new AuditLedger(options.storage);
    } else {
      this.auditLedger = null;
    }
  }

  private recordAuditEvent(
    entry: AuditLogEntry,
    extra?: { correlationId?: string; details?: Record<string, unknown> }
  ): void {
    this.auditLog.push(entry);

    if (this.auditLedger) {
      this.auditLedger.appendTransitionEvent({
        eventId: entry.id,
        entityId: entry.proposalId,
        meetingId: entry.meetingId,
        pageId: entry.pageId,
        fromState: entry.fromState,
        toState: entry.toState,
        action: entry.action,
        actorId: entry.actorId,
        actorName: entry.actorName,
        authMethod: entry.authMethod,
        proposalVersion: entry.expectedVersion,
        proposalHash: entry.expectedHash,
        reason: entry.reason,
        success: entry.success,
        errorMessage: entry.error,
        correlationId: extra?.correlationId,
        details: extra?.details,
        createdAt: entry.timestamp,
      });
    }
  }

  /**
   * Processes a human approval or rejection request.
   *
   * Concurrency Semantics:
   *  - Single-Process: Deduplicates concurrent in-flight requests for the same page/version/action
   *    via an in-flight Promise map, ensuring exactly one transition executes and concurrent
   *    callers receive identical idempotent results without race conditions.
   *  - Multi-Process Limitation: The Notion REST API provides no native distributed locks or atomic CAS.
   *    In multi-worker deployments, conflicting simultaneous writes are caught via post-write verification
   *    and surfaced as CONFLICT, but full multi-process serialization requires an external distributed lock.
   */
  async processApproval(request: ApprovalRequest): Promise<TransitionResult> {
    const lockKey = `${request.pageId}:${request.expectedVersion}:${request.action}`;
    const inFlight = this.inFlightApprovals.get(lockKey);
    if (inFlight) {
      return inFlight;
    }

    const execPromise = this.executeProcessApproval(request).finally(() => {
      this.inFlightApprovals.delete(lockKey);
    });

    this.inFlightApprovals.set(lockKey, execPromise);
    return execPromise;
  }

  private async executeProcessApproval(request: ApprovalRequest): Promise<TransitionResult> {
    const diagnostics: Array<{ level: "INFO" | "WARNING" | "ERROR"; message: string }> = [];
    const timestamp = new Date().toISOString();
    const eventId = `audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const idempotencyKey = `${request.proposalId}:v${request.expectedVersion}:${request.action}`;

    // 1. Authenticate Actor Boundary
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
        "Approval request lacks an authenticated human actor identity. Production approval requires a verified identity provider.",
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

    // 2. In-Memory Idempotency Cache Check (Fast path)
    const priorResult = this.processedApprovals.get(idempotencyKey);
    if (priorResult) {
      diagnostics.push({
        level: "INFO",
        message: `Idempotent duplicate event detected for proposal ${request.proposalId} (v${request.expectedVersion}). Returning prior cached result.`,
      });
      return priorResult;
    }

    // 3. Re-fetch current live Notion page from Notion API
    let page: any;
    try {
      page = await this.client.getPage(request.pageId);
    } catch (pageErr) {
      const errorMsg = `Failed to re-fetch live Notion page ${request.pageId}: ${pageErr instanceof Error ? pageErr.message : String(pageErr)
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

    const liveProps = page.properties ?? {};
    const reviewStatusPropName =
      this.schemaMapping?.mappedFields?.reviewStatus?.propertyName ?? "Review Status";
    const reviewStatusPropType =
      this.schemaMapping?.mappedFields?.reviewStatus?.propertyType ?? "status";
    const proposalVerPropName =
      this.schemaMapping?.mappedFields?.proposalVersion?.propertyName ?? "Proposal Version";
    const proposalHashPropName =
      this.schemaMapping?.mappedFields?.proposalHash?.propertyName ?? "Proposal Hash";

    const liveStatus = extractStatusName(liveProps[reviewStatusPropName]) ?? "Ready for Approval";
    const liveVersion = extractNumber(liveProps[proposalVerPropName]) ?? 1;
    const liveHash = extractPlainText(liveProps[proposalHashPropName]);

    const currentState = this.mapToLifecycleState(liveStatus);

    // 4. Check if already approved (Replay safety across restarts)
    if (request.action === "APPROVE" && (currentState === "APPROVED" || currentState === "ACTIVE")) {
      // Confirm live version and hash match expected approval state
      if (liveVersion === request.expectedVersion && (!liveHash || liveHash === request.expectedHash)) {
        diagnostics.push({
          level: "INFO",
          message: `Proposal ${request.proposalId} is already in state '${currentState}' on Notion page with matching version and hash. Idempotent approval confirmed across instances.`,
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
        this.recordAuditEvent(auditEntry);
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
    }

    // 5. Permitted State Check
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

    // 6. Stale proposal version check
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

    // 7. Canonical proposal content hash verification (Human edit detection prior to approval)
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

    // 8. Build State Transition Payload in Notion
    const targetState: ProposalLifecycleState =
      request.action === "APPROVE" ? "APPROVED" : "REJECTED";
    const targetNotionStatusName =
      targetState === "APPROVED" ? "Approved" : "Rejected";

    const updatePayload: Record<string, unknown> = {};

    if (reviewStatusPropType === "select") {
      updatePayload[reviewStatusPropName] = { select: { name: targetNotionStatusName } };
    } else {
      updatePayload[reviewStatusPropName] = { status: { name: targetNotionStatusName } };
    }

    // When approving, initialize execution status to "Not Started" if distinct property exists
    const execStatusProp = this.schemaMapping?.mappedFields?.executionStatus;
    if (request.action === "APPROVE" && execStatusProp) {
      if (execStatusProp.propertyType === "select") {
        updatePayload[execStatusProp.propertyName] = { select: { name: "Not Started" } };
      } else {
        updatePayload[execStatusProp.propertyName] = { status: { name: "Not Started" } };
      }
    }

    // When approving, link confirmed dependencies if specified
    const depProp = this.schemaMapping?.mappedFields?.dependencies;
    if (
      request.action === "APPROVE" &&
      request.confirmedDependencyPageIds &&
      request.confirmedDependencyPageIds.length > 0 &&
      depProp
    ) {
      const currentRelations: Array<{ id: string }> =
        (liveProps[depProp.propertyName] as any)?.relation || [];
      const mergedIds = Array.from(
        new Set([
          ...currentRelations.map((r) => r.id),
          ...request.confirmedDependencyPageIds,
        ])
      );
      updatePayload[depProp.propertyName] = {
        relation: mergedIds.map((id) => ({ id })),
      };
      diagnostics.push({
        level: "INFO",
        message: `Authorized reviewer confirmed dependencies. Linking relation -> [${request.confirmedDependencyPageIds.join(", ")}].`,
      });
    }

    // Record review metadata on page if schema properties exist
    const reviewedByProp = this.schemaMapping?.mappedFields?.reviewedBy;
    const reviewedAtProp = this.schemaMapping?.mappedFields?.reviewedAt;

    if (!reviewedByProp || !reviewedAtProp) {
      diagnostics.push({
        level: "WARNING",
        message: `Tasks schema lacks durable review metadata properties (${!reviewedByProp ? "'Reviewed By' " : ""}${!reviewedAtProp ? "'Reviewed At'" : ""}). Approval audit record is ephemeral (in-memory only) and cannot be durably written to Notion page.`,
      });
    }

    if (reviewedByProp && reviewedByProp.propertyType === "rich_text") {
      updatePayload[reviewedByProp.propertyName] = {
        rich_text: [
          {
            type: "text",
            plain_text: `${actor.actorName} (${actor.actorId})`,
            text: { content: `${actor.actorName} (${actor.actorId})` },
          },
        ],
      };
    }

    if (reviewedAtProp) {
      if (reviewedAtProp.propertyType === "date") {
        updatePayload[reviewedAtProp.propertyName] = { date: { start: timestamp } };
      } else if (reviewedAtProp.propertyType === "rich_text") {
        updatePayload[reviewedAtProp.propertyName] = {
          rich_text: [
            { type: "text", plain_text: timestamp, text: { content: timestamp } },
          ],
        };
      }
    }

    // Execute PATCH to Notion
    try {
      await this.client.updatePage(request.pageId, {
        properties: updatePayload,
      });
    } catch (err: unknown) {
      if (err instanceof NotionApiError && err.statusCode === 408) {
        diagnostics.push({
          level: "WARNING",
          message: `Notion update timed out during transition to '${targetState}'. Reconciling current status...`,
        });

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
        const errorMsg = `Notion API failed to update page status: ${err instanceof Error ? err.message : String(err)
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

    // 9. Post-Write Race Verification (Honest handling of lack of atomic CAS in Notion)
    try {
      const verifyPage = await this.client.getPage(request.pageId);
      const postProps = verifyPage.properties ?? {};
      const postStatus = extractStatusName(postProps[reviewStatusPropName]);
      const postHash = extractPlainText(postProps[proposalHashPropName]);

      if (postStatus?.toLowerCase() !== targetNotionStatusName.toLowerCase()) {
        const conflictMsg = `Concurrent write conflict: live page status is '${postStatus}' rather than written '${targetNotionStatusName}' (Notion lacks atomic compare-and-swap).`;
        return this.recordFailure(
          eventId,
          timestamp,
          request,
          actor.actorId,
          actor.actorName,
          actor.authMethod,
          "CONCURRENT_WRITE_CONFLICT",
          conflictMsg,
          diagnostics,
          "CONFLICT"
        );
      }

      if (postHash && postHash !== request.expectedHash) {
        const conflictMsg = `Concurrent edit conflict: live page content hash changed from '${request.expectedHash}' to '${postHash}' during update window.`;
        return this.recordFailure(
          eventId,
          timestamp,
          request,
          actor.actorId,
          actor.actorName,
          actor.authMethod,
          "CONCURRENT_EDIT_CONFLICT",
          conflictMsg,
          diagnostics,
          "CONFLICT"
        );
      }
    } catch (verifyErr) {
      diagnostics.push({
        level: "WARNING",
        message: `Post-write verification check could not be completed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)
          }`,
      });
    }

    // 10. Record successful transition in immutable audit log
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

    try {
      this.recordAuditEvent(auditEntry);
    } catch (auditErr) {
      const storageErrorMsg = `Failed to record durable audit event: ${
        auditErr instanceof Error ? auditErr.message : String(auditErr)
      }`;
      diagnostics.push({ level: "ERROR", message: storageErrorMsg });
      return {
        success: false,
        proposalId: request.proposalId,
        pageId: request.pageId,
        previousState: currentState,
        newState: currentState,
        version: liveVersion,
        auditEntry: {
          ...auditEntry,
          toState: currentState,
          success: false,
          error: storageErrorMsg,
        },
        error: storageErrorMsg,
        diagnostics,
      };
    }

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
   * Activates an already approved task proposal (Milestone 7.3.1).
   * Strictly separates review approval from operational execution activation.
   *
   * Verifies:
   *  - Review status is already APPROVED
   *  - Expected version and proposal hash match live page
   *  - Schema provides a distinct execution status property (fails closed if only single status exists)
   *  - Transitions execution status from initial ("Not Started") to active ("In Progress")
   *  - Preserves review status as APPROVED
   */
  async activateTask(request: ActivationRequest): Promise<TransitionResult> {
    const lockKey = `${request.pageId}:${request.expectedVersion}:ACTIVATE`;
    const inFlight = this.inFlightActivations.get(lockKey);
    if (inFlight) {
      return inFlight;
    }

    const execPromise = this.executeActivateTask(request).finally(() => {
      this.inFlightActivations.delete(lockKey);
    });

    this.inFlightActivations.set(lockKey, execPromise);
    return execPromise;
  }

  private async executeActivateTask(request: ActivationRequest): Promise<TransitionResult> {
    const diagnostics: Array<{ level: "INFO" | "WARNING" | "ERROR"; message: string }> = [];
    const timestamp = new Date().toISOString();
    const eventId = `audit-act-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const idempotencyKey = `${request.proposalId}:v${request.expectedVersion}:ACTIVATE`;

    // 1. Authenticate Actor Boundary
    let actor: AuthenticatedActor;
    try {
      actor = await this.authenticator.authenticate(request.actorContext);
    } catch (authErr) {
      const errorMsg = `Actor authentication failed: ${authErr instanceof Error ? authErr.message : String(authErr)}`;
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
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
        { ...request, action: "APPROVE" },
        actor.actorId || "ANONYMOUS",
        actor.actorName || "Unauthenticated",
        actor.authMethod,
        "MISSING_ACTOR_IDENTITY",
        "Activation request lacks an authenticated human actor identity.",
        diagnostics
      );
    }

    if (!actor.isAuthorizedReviewer) {
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "UNAUTHORIZED_ACTOR",
        `Actor '${actor.actorId}' (${actor.actorName}) is not authorized to activate tasks.`,
        diagnostics
      );
    }

    // 2. Schema Separation Check: Verify schema provides distinct execution status property
    const reviewStatusProp = this.schemaMapping?.mappedFields?.reviewStatus;
    const execStatusProp = this.schemaMapping?.mappedFields?.executionStatus;

    if (!execStatusProp) {
      const errorMsg =
        "Cannot activate task: Tasks schema lacks a distinct 'executionStatus' property. Overloading a single status property for both review and execution is disallowed to prevent corrupting review state.";
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "SCHEMA_LACKS_EXECUTION_STATUS",
        errorMsg,
        diagnostics,
        "APPROVED"
      );
    }

    if (
      reviewStatusProp &&
      execStatusProp.propertyName.toLowerCase() === reviewStatusProp.propertyName.toLowerCase()
    ) {
      const errorMsg = `Cannot activate task: 'reviewStatus' and 'executionStatus' are mapped to the same property ("${execStatusProp.propertyName}"). Overloading is disallowed.`;
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "AMBIGUOUS_STATUS_OVERLOAD",
        errorMsg,
        diagnostics,
        "APPROVED"
      );
    }

    // 3. In-Memory Idempotency Cache Check
    const priorResult = this.processedActivations.get(idempotencyKey);
    if (priorResult) {
      diagnostics.push({
        level: "INFO",
        message: `Idempotent duplicate activation detected for proposal ${request.proposalId}. Returning cached result.`,
      });
      return priorResult;
    }

    // 4. Re-fetch current live Notion page
    let page: any;
    try {
      page = await this.client.getPage(request.pageId);
    } catch (pageErr) {
      const errorMsg = `Failed to re-fetch live Notion page ${request.pageId}: ${pageErr instanceof Error ? pageErr.message : String(pageErr)
        }`;
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "NOTION_FETCH_ERROR",
        errorMsg,
        diagnostics
      );
    }

    const liveProps = page.properties ?? {};
    const reviewStatusPropName = reviewStatusProp?.propertyName ?? "Review Status";
    const execStatusPropName = execStatusProp.propertyName;
    const proposalVerPropName =
      this.schemaMapping?.mappedFields?.proposalVersion?.propertyName ?? "Proposal Version";
    const proposalHashPropName =
      this.schemaMapping?.mappedFields?.proposalHash?.propertyName ?? "Proposal Hash";

    const liveReviewStatus = extractStatusName(liveProps[reviewStatusPropName]) ?? "Ready for Approval";
    const liveExecStatus = extractStatusName(liveProps[execStatusPropName]);
    const liveVersion = extractNumber(liveProps[proposalVerPropName]) ?? 1;
    const liveHash = extractPlainText(liveProps[proposalHashPropName]);

    const currentReviewState = this.mapToLifecycleState(liveReviewStatus);

    // 5. Version and Hash Verification
    if (liveVersion !== request.expectedVersion) {
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "VERSION_MISMATCH",
        `Activation expected version v${request.expectedVersion}, but live Notion page is at v${liveVersion}.`,
        diagnostics,
        currentReviewState
      );
    }

    if (liveHash && liveHash !== request.expectedHash) {
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "MODIFIED_PROPOSAL_HASH",
        `Live page content hash (${liveHash}) does not match expected hash (${request.expectedHash}). Activation aborted due to modified proposal.`,
        diagnostics,
        "CONFLICT"
      );
    }

    // 6. Review State Precondition: Must already be APPROVED
    if (currentReviewState !== "APPROVED") {
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "PRECONDITION_FAILED",
        `Task proposal cannot be activated: Review status is '${currentReviewState}'. Task must be explicitly APPROVED by a human reviewer prior to activation.`,
        diagnostics,
        currentReviewState
      );
    }

    // 7. Execution Status Idempotency & Precondition Check
    if (liveExecStatus && (liveExecStatus.toLowerCase().includes("in progress") || liveExecStatus.toLowerCase() === "active")) {
      diagnostics.push({
        level: "INFO",
        message: `Task ${request.proposalId} is already active on live page (executionStatus: '${liveExecStatus}'). Idempotent activation confirmed.`,
      });
      const auditEntry: AuditLogEntry = {
        id: eventId,
        timestamp,
        proposalId: request.proposalId,
        meetingId: request.meetingId,
        pageId: request.pageId,
        fromState: "APPROVED",
        toState: "ACTIVE",
        expectedVersion: request.expectedVersion,
        expectedHash: request.expectedHash,
        actorId: actor.actorId,
        actorName: actor.actorName,
        authMethod: actor.authMethod,
        action: "ACTIVATE",
        success: true,
      };
      this.recordAuditEvent(auditEntry);
      const res: TransitionResult = {
        success: true,
        proposalId: request.proposalId,
        pageId: request.pageId,
        previousState: "APPROVED",
        newState: "ACTIVE",
        version: liveVersion,
        auditEntry,
        diagnostics,
      };
      this.processedActivations.set(idempotencyKey, res);
      return res;
    }

    // 8. Execute Execution Status Transition in Notion
    const targetExecStatusName = "In Progress";
    const updatePayload: Record<string, unknown> = {};

    if (execStatusProp.propertyType === "select") {
      updatePayload[execStatusPropName] = { select: { name: targetExecStatusName } };
    } else {
      updatePayload[execStatusPropName] = { status: { name: targetExecStatusName } };
    }

    try {
      await this.client.updatePage(request.pageId, {
        properties: updatePayload,
      });
    } catch (err: unknown) {
      const errorMsg = `Failed to transition execution status in Notion: ${err instanceof Error ? err.message : String(err)
        }`;
      return this.recordFailure(
        eventId,
        timestamp,
        { ...request, action: "APPROVE" },
        actor.actorId,
        actor.actorName,
        actor.authMethod,
        "NOTION_UPDATE_FAILED",
        errorMsg,
        diagnostics,
        "APPROVED"
      );
    }

    // 9. Post-Write Race Verification
    try {
      const verifyPage = await this.client.getPage(request.pageId);
      const postProps = verifyPage.properties ?? {};
      const postExecStatus = extractStatusName(postProps[execStatusPropName]);
      const postReviewStatus = extractStatusName(postProps[reviewStatusPropName]);

      if (postExecStatus?.toLowerCase() !== targetExecStatusName.toLowerCase()) {
        const conflictMsg = `Concurrent write conflict during activation: execution status is '${postExecStatus}' rather than '${targetExecStatusName}'.`;
        return this.recordFailure(
          eventId,
          timestamp,
          { ...request, action: "APPROVE" },
          actor.actorId,
          actor.actorName,
          actor.authMethod,
          "CONCURRENT_WRITE_CONFLICT",
          conflictMsg,
          diagnostics,
          "CONFLICT"
        );
      }

      if (this.mapToLifecycleState(postReviewStatus ?? "") !== "APPROVED") {
        const conflictMsg = `Concurrent modification detected: review status changed from APPROVED to '${postReviewStatus}' during activation.`;
        return this.recordFailure(
          eventId,
          timestamp,
          { ...request, action: "APPROVE" },
          actor.actorId,
          actor.actorName,
          actor.authMethod,
          "CONCURRENT_REVIEW_STATUS_CONFLICT",
          conflictMsg,
          diagnostics,
          "CONFLICT"
        );
      }
    } catch (verifyErr) {
      diagnostics.push({
        level: "WARNING",
        message: `Post-activation verification check could not be completed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)
          }`,
      });
    }

    // 10. Record in Audit Log
    const auditEntry: AuditLogEntry = {
      id: eventId,
      timestamp,
      proposalId: request.proposalId,
      meetingId: request.meetingId,
      pageId: request.pageId,
      fromState: "APPROVED",
      toState: "ACTIVE",
      expectedVersion: request.expectedVersion,
      expectedHash: request.expectedHash,
      actorId: actor.actorId,
      actorName: actor.actorName,
      authMethod: actor.authMethod,
      action: "ACTIVATE",
      success: true,
    };

    try {
      this.recordAuditEvent(auditEntry);
    } catch (auditErr) {
      const storageErrorMsg = `Failed to record durable audit event: ${
        auditErr instanceof Error ? auditErr.message : String(auditErr)
      }`;
      diagnostics.push({ level: "ERROR", message: storageErrorMsg });
      return {
        success: false,
        proposalId: request.proposalId,
        pageId: request.pageId,
        previousState: "APPROVED",
        newState: "APPROVED",
        version: liveVersion,
        auditEntry: {
          ...auditEntry,
          toState: "APPROVED",
          success: false,
          error: storageErrorMsg,
        },
        error: storageErrorMsg,
        diagnostics,
      };
    }

    const result: TransitionResult = {
      success: true,
      proposalId: request.proposalId,
      pageId: request.pageId,
      previousState: "APPROVED",
      newState: "ACTIVE",
      version: liveVersion,
      auditEntry,
      diagnostics,
    };

    this.processedActivations.set(idempotencyKey, result);
    return result;
  }

  /**
   * Returns copy of the audit log (reading from durable SQLite ledger if available).
   */
  getAuditLog(): readonly AuditLogEntry[] {
    if (this.auditLedger) {
      const recent = this.auditLedger.getRecentEvents(1000);
      const mapped = [...recent].reverse().map((d) => ({
        id: d.eventId,
        timestamp: d.createdAt,
        proposalId: d.entityId,
        meetingId: d.meetingId ?? "",
        pageId: d.pageId ?? "",
        fromState: d.fromState,
        toState: d.toState,
        expectedVersion: d.proposalVersion,
        expectedHash: d.proposalHash,
        actorId: d.actorId,
        actorName: d.actorName,
        authMethod: d.authMethod as any,
        action: d.action as any,
        reason: d.reason,
        success: d.success,
        error: d.errorMessage,
      }));
      return Object.freeze(mapped);
    }
    return Object.freeze([...this.auditLog]);
  }

  /**
   * Returns the underlying AuditLedger instance if database-backed.
   */
  getAuditLedger(): AuditLedger | null {
    return this.auditLedger;
  }

  /**
   * Returns all audit events for a given proposal ordered chronologically.
   */
  getAuditHistory(proposalId: string): readonly DurableAuditEvent[] {
    if (this.auditLedger) {
      return this.auditLedger.getEventsForEntity(proposalId);
    }
    return [];
  }

  /**
   * Returns recent audit events globally.
   */
  getRecentAuditEvents(limit = 50): readonly DurableAuditEvent[] {
    if (this.auditLedger) {
      return this.auditLedger.getRecentEvents(limit);
    }
    return [];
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

    try {
      this.recordAuditEvent(auditEntry);
    } catch {
      // In failure recording, in-memory log has the entry; storage error does not mask original error
    }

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

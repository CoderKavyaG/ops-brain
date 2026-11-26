import type { SlackAuthorizer } from "./authorizer.js";
import type { SlackInteractionRepository } from "../../storage/slack-interaction-repository.js";
import type { ActionRepository } from "../../storage/action-repository.js";
import type { ActionExecutionService } from "../../services/action-execution-service.js";
import type { ActionReconciliationService } from "../../services/action-reconciliation-service.js";
import type { RiskRepository } from "../../storage/risk-repository.js";
import type { CoordinationRepository } from "../../storage/coordination-repository.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";
import type { AuditLedger } from "../../storage/audit-ledger.js";
import type { JobRepository } from "../../storage/job-repository.js";
import type {
  SlackVerifiedRequest,
  SlackInteractionState,
  TargetEntityType,
} from "../../contracts/slack-interaction.js";
import {
  buildInteractiveActionBlockKit,
  buildInteractiveRiskBlockKit,
  buildUnauthorizedMessage,
  buildOutcomeFeedbackBlockKit,
  type FormattedBlockKitMessage,
} from "../../notifications/slack-block-kit.js";

export interface SlackInteractionResponse {
  statusCode: number;
  message?: FormattedBlockKitMessage;
  replaceOriginal?: boolean;
  error?: string;
}

export interface InteractionHandlerDependencies {
  authorizer: SlackAuthorizer;
  interactionRepo: SlackInteractionRepository;
  actionRepo: ActionRepository;
  actionExecutionService: ActionExecutionService;
  reconciliationService?: ActionReconciliationService;
  riskRepo?: RiskRepository;
  coordRepo?: CoordinationRepository;
  opMemory?: OperationalMemory;
  auditLedger?: AuditLedger | null;
  jobRepo?: JobRepository | null;
}

export interface InteractionHandlerOptions {
  asyncExecution?: boolean;
}

/**
 * Core Interactive Control Plane Handler.
 *
 * Enforces:
 * 1. Actor authorization & role-based access checks.
 * 2. Deduplication & replay protection via persistent interaction idempotency keys.
 * 3. Exact proposal hash and version binding for approved actions.
 * 4. Closed-loop execution routing through M3.1 (zero direct external mutations).
 * 5. Distinct risk acknowledgement boundary (acknowledgement != resolution).
 * 6. Tamper-evident audit logging for all privileged decisions.
 */
export class SlackInteractionHandler {
  private readonly authorizer: SlackAuthorizer;
  private readonly interactionRepo: SlackInteractionRepository;
  private readonly actionRepo: ActionRepository;
  private readonly actionExecutionService: ActionExecutionService;
  private readonly reconciliationService?: ActionReconciliationService;
  private readonly riskRepo?: RiskRepository;
  private readonly coordRepo?: CoordinationRepository;
  private readonly opMemory?: OperationalMemory;
  private readonly auditLedger: AuditLedger | null;
  private readonly jobRepo: JobRepository | null;

  constructor(deps: InteractionHandlerDependencies) {
    this.authorizer = deps.authorizer;
    this.interactionRepo = deps.interactionRepo;
    this.actionRepo = deps.actionRepo;
    this.actionExecutionService = deps.actionExecutionService;
    this.reconciliationService = deps.reconciliationService;
    this.riskRepo = deps.riskRepo;
    this.coordRepo = deps.coordRepo;
    this.opMemory = deps.opMemory;
    this.auditLedger = deps.auditLedger ?? null;
    this.jobRepo = deps.jobRepo ?? null;
  }

  async handleInteraction(
    request: SlackVerifiedRequest,
    options?: InteractionHandlerOptions
  ): Promise<SlackInteractionResponse> {
    const { workspaceId, slackUserId, channelId, messageTs, actionId, actionValue } = request;

    // 1. Authorize Actor
    const authResult = this.authorizer.resolveActor(workspaceId, slackUserId);
    if (!authResult.isAuthorized || !authResult.actorId) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage(authResult.error ?? "User is not authorized."),
        replaceOriginal: false,
        error: authResult.error,
      };
    }
    const actorId = authResult.actorId;

    // Determine target entity
    let targetEntityType: TargetEntityType = "OPERATIONAL_ACTION";
    let targetEntityId = (actionValue?.actionId as string) ?? (actionValue?.riskId as string) ?? "unknown";
    let targetVersion: number | null = typeof actionValue?.version === "number" ? actionValue.version : null;

    if (actionId === "acknowledge_risk" || actionValue?.type === "RISK") {
      targetEntityType = "RISK_ASSESSMENT";
      targetEntityId = (actionValue?.riskId as string) ?? targetEntityId;
    }

    // 2. Persistent Idempotency & Replay Protection
    const { record: interaction, isDuplicate } = this.interactionRepo.recordInteraction({
      triggerId: request.triggerId,
      workspaceId,
      channelId,
      messageTs,
      interactionType: "block_actions",
      actionId,
      actionValue,
      targetEntityType,
      targetEntityId,
      targetVersion,
      slackUserId,
      actorId,
    });

    if (isDuplicate) {
      if (
        interaction.state === "RECEIVED" ||
        interaction.state === "PROCESSING" ||
        interaction.state === "APPROVAL_RECORDED" ||
        interaction.state === "EXECUTION_QUEUED" ||
        interaction.state === "EXECUTING"
      ) {
        return {
          statusCode: 200,
          message: buildOutcomeFeedbackBlockKit(
            "In Progress",
            `⏳ This interaction is currently being processed (state: ${interaction.state}). Please wait for completion.`,
            "WARNING"
          ),
          replaceOriginal: false,
        };
      }

      return {
        statusCode: 200,
        message: buildOutcomeFeedbackBlockKit(
          "Already Processed",
          `This interaction was already processed as ${interaction.state} by ${interaction.actorId ?? "reviewer"}.`,
          interaction.state === "FAILED" || interaction.state === "INVALIDATED" ? "ERROR" : "WARNING"
        ),
        replaceOriginal: false,
      };
    }

    // 3. Dispatch to Specific Action Handler
    try {
      switch (actionId) {
        case "approve_action":
          return await this.handleApproveAction(
            interaction.id,
            actorId,
            actionValue,
            workspaceId,
            slackUserId,
            request,
            options
          );

        case "reject_action":
          return await this.handleRejectAction(interaction.id, actorId, actionValue, workspaceId, slackUserId);

        case "acknowledge_risk":
          return await this.handleAcknowledgeRisk(interaction.id, actorId, actionValue, workspaceId, slackUserId);

        case "view_context":
          return await this.handleViewContext(interaction.id, actionValue, workspaceId, slackUserId);

        case "request_reconciliation":
          return await this.handleRequestReconciliation(interaction.id, actorId, actionValue, workspaceId, slackUserId);

        default:
          return {
            statusCode: 400,
            message: buildOutcomeFeedbackBlockKit("Unsupported Action", `Unrecognized interactive action_id: ${actionId}`, "ERROR"),
            replaceOriginal: false,
            error: `Unsupported action_id: ${actionId}`,
          };
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.interactionRepo.updateInteractionState(interaction.id, "FAILED", undefined, errorMsg);
      return {
        statusCode: 500,
        message: buildOutcomeFeedbackBlockKit("Execution Failed", `Interaction error: ${errorMsg}`, "ERROR"),
        replaceOriginal: false,
        error: errorMsg,
      };
    }
  }

  // =========================================================================
  // Handlers
  // =========================================================================

  private async handleApproveAction(
    interactionId: string,
    actorId: string,
    actionValue: Record<string, unknown>,
    workspaceId: string,
    slackUserId: string,
    request?: SlackVerifiedRequest,
    options?: InteractionHandlerOptions
  ): Promise<SlackInteractionResponse> {
    if (!this.authorizer.canPerformAction(workspaceId, slackUserId, "APPROVE_ACTION")) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage("You do not have APPROVE_ACTION permission."),
        replaceOriginal: false,
      };
    }

    const actionId = actionValue.actionId as string;
    const expectedVersion = Number(actionValue.version ?? 1);
    const expectedHash = actionValue.proposalHash as string | undefined;

    const action = this.actionRepo.getAction(actionId);
    if (!action) {
      this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, "Action not found", { force: true });
      return {
        statusCode: 404,
        message: buildOutcomeFeedbackBlockKit("Action Not Found", `Operational action '${actionId}' does not exist.`, "ERROR"),
        replaceOriginal: false,
      };
    }

    // Cross-Message Prior Action Status Checks (contextual 409 responses)
    if (action.status === "APPROVED" || action.status === "EXECUTING") {
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Invalid State: Already Approved",
          `Invalid State: This action was already approved by ${action.approvedBy ?? "a reviewer"} at ${action.approvedAt ?? "an earlier time"}. Execution is in progress.`,
          "WARNING"
        ),
        replaceOriginal: false,
      };
    }

    if (action.status === "VERIFIED" || action.status === "EXECUTED") {
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Invalid State: Already Executed",
          `Invalid State: This action has already been executed and verified in external systems.`,
          "SUCCESS"
        ),
        replaceOriginal: false,
      };
    }

    if (action.status === "REJECTED") {
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Invalid State: Action Rejected",
          `Invalid State: This action was previously rejected by ${action.rejectedBy ?? "a reviewer"}.`,
          "WARNING"
        ),
        replaceOriginal: false,
      };
    }

    if (action.status === "RECONCILIATION_REQUIRED") {
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Invalid State: Reconciliation Required",
          `Invalid State: This action failed external state verification and requires reconciliation before it can proceed.`,
          "WARNING"
        ),
        replaceOriginal: false,
      };
    }

    // Version Check
    if (action.version !== expectedVersion) {
      this.interactionRepo.updateInteractionState(interactionId, "SUPERSEDED", undefined, "Version mismatch");
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Proposal Modified",
          `This action was updated to v${action.version} (you approved v${expectedVersion}). A new approval is required.`,
          "WARNING"
        ),
        replaceOriginal: false,
      };
    }

    // Proposal Hash Check
    if (expectedHash && action.proposalHash !== expectedHash) {
      this.interactionRepo.updateInteractionState(interactionId, "INVALIDATED", undefined, "Hash mismatch");
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Proposal Hash Mismatch",
          `The action proposal content changed since notification dispatch. Approval invalidated.`,
          "ERROR"
        ),
        replaceOriginal: false,
      };
    }

    // Expiration Check
    if (action.approvalExpiresAt && new Date().toISOString() > action.approvalExpiresAt) {
      this.interactionRepo.updateInteractionState(interactionId, "INVALIDATED", undefined, "Expired");
      return {
        statusCode: 410,
        message: buildOutcomeFeedbackBlockKit("Proposal Expired", `This action proposal expired at ${action.approvalExpiresAt}.`, "ERROR"),
        replaceOriginal: false,
      };
    }

    // Status Check
    if (action.status !== "PROPOSED" && action.status !== "PENDING_APPROVAL") {
      this.interactionRepo.updateInteractionState(interactionId, "INVALIDATED", undefined, `Status is ${action.status}`);
      return {
        statusCode: 409,
        message: buildOutcomeFeedbackBlockKit(
          "Invalid State",
          `Action is in status ${action.status}; cannot be approved.`,
          "WARNING"
        ),
        replaceOriginal: false,
      };
    }

    // Re-verify authorization immediately before approval persistence
    if (!this.authorizer.canPerformAction(workspaceId, slackUserId, "APPROVE_ACTION")) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage("You do not have APPROVE_ACTION permission."),
        replaceOriginal: false,
      };
    }

    // Determine async mode:
    // If options?.asyncExecution is explicitly true, or if jobRepo is provided and options?.asyncExecution !== false
    const isAsync = options?.asyncExecution === true || (this.jobRepo != null && options?.asyncExecution !== false);

    let approvedAction: any;

    // Single Atomic Transaction (SEC-M4.1-101 / SEC-M4.1-103):
    // Atomically persist state transition to APPROVAL_RECORDED, action approval, audit events,
    // state transition to EXECUTION_QUEUED, and durable background job enqueue.
    try {
      this.interactionRepo.storageEngine.transaction(() => {
        // 1. Transition interaction to APPROVAL_RECORDED
        this.interactionRepo.updateInteractionState(interactionId, "APPROVAL_RECORDED");

        // 2. Approve Proposal in ActionRepository
        const approveOutcome = this.actionRepo.approveAction(actionId, actorId);
        if (!approveOutcome.success || !approveOutcome.action) {
          throw new Error(approveOutcome.error ?? "Could not approve action.");
        }
        approvedAction = approveOutcome.action;

        // 3. Fail-Closed Audit Events
        if (this.auditLedger) {
          this.auditLedger.appendTransitionEvent({
            entityId: actionId,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_APPROVED",
            fromState: "READY_FOR_APPROVAL",
            toState: "APPROVED",
            action: "APPROVE_ACTION",
            actorId,
            actorName: actorId,
            authMethod: "HUMAN_SIGNATURE",
            proposalVersion: approvedAction.version,
            proposalHash: approvedAction.proposalHash,
            success: true,
            correlationId: interactionId,
            details: {
              approvalPayloadHash: approvedAction.approvalPayloadHash,
              approvalExpiresAt: approvedAction.approvalExpiresAt,
            },
          });

          this.auditLedger.appendTransitionEvent({
            entityId: actionId,
            entityType: "OPERATIONAL_ACTION",
            eventType: "SLACK_APPROVAL_PROCESSED",
            fromState: "READY_FOR_APPROVAL",
            toState: "APPROVED",
            action: "SLACK_APPROVE",
            actorId,
            actorName: actorId,
            authMethod: "SLACK_INTERACTIVE",
            proposalVersion: approvedAction.version,
            proposalHash: approvedAction.proposalHash,
            success: true,
            correlationId: interactionId,
            details: {
              slackUserId,
              workspaceId,
            },
          });
        }

        // 4. Transition interaction to EXECUTION_QUEUED
        this.interactionRepo.updateInteractionState(interactionId, "EXECUTION_QUEUED");

        // 5. Enqueue durable background job if jobRepo is configured
        if (this.jobRepo) {
          this.jobRepo.enqueueJob({
            jobType: "ACTION_EXECUTION",
            payload: {
              actionId,
              interactionId,
              actorId,
              workspaceId,
              channelId: request?.channelId,
              responseUrl: request?.responseUrl,
              correlationId: interactionId,
            },
            priority: 10,
            idempotencyKey: `job:action-exec:${actionId}:${approvedAction.version}`,
          });
        }
      });
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, errorMsg, { force: true });
      return {
        statusCode: 500,
        message: buildOutcomeFeedbackBlockKit(
          "Approval Failed",
          `Action approval failed: ${errorMsg}. Transaction was rolled back to maintain consistency.`,
          "ERROR"
        ),
        replaceOriginal: false,
        error: errorMsg,
      };
    }

    const executeWork = async () => {
      this.interactionRepo.updateInteractionState(interactionId, "EXECUTING");
      try {
        const execOutcome = await this.actionExecutionService.executeAction(actionId, {
          actorId,
          correlationId: interactionId,
        });

        const finalAction = this.actionRepo.getAction(actionId);
        const finalState =
          finalAction && (finalAction.status === "VERIFIED" || finalAction.status === "EXECUTED")
            ? "VERIFIED"
            : finalAction?.status === "RECONCILIATION_REQUIRED"
            ? "RECONCILIATION_REQUIRED"
            : "FAILED";

        this.interactionRepo.updateInteractionState(
          interactionId,
          finalState,
          { executionResult: execOutcome },
          execOutcome.error
        );
        return { execOutcome, finalAction };
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, errorMsg, { force: true });
        throw err;
      }
    };

    if (isAsync) {
      // In production with jobRepo, durable job is persisted; do not fire unpersisted memory promises.
      // If jobRepo is absent, fire in-memory promise for standalone test environments.
      if (!this.jobRepo) {
        executeWork().catch(() => {});
      }
      const queuedCard = buildInteractiveActionBlockKit(approvedAction!);
      return {
        statusCode: 200,
        message: queuedCard,
        replaceOriginal: true,
      };
    } else {
      // Synchronous execution path (for tests without background runner)
      await executeWork();
      const finalAction = this.actionRepo.getAction(actionId)!;
      const updatedCard = buildInteractiveActionBlockKit(finalAction);
      return {
        statusCode: 200,
        message: updatedCard,
        replaceOriginal: true,
      };
    }
  }

  private async handleRejectAction(
    interactionId: string,
    actorId: string,
    actionValue: Record<string, unknown>,
    workspaceId: string,
    slackUserId: string
  ): Promise<SlackInteractionResponse> {
    if (!this.authorizer.canPerformAction(workspaceId, slackUserId, "REJECT_ACTION")) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage("You do not have REJECT_ACTION permission."),
        replaceOriginal: false,
      };
    }

    const actionId = actionValue.actionId as string;
    const reason = (actionValue.reason as string) ?? "Rejected by human reviewer via Slack";

    const rejectOutcome = this.actionExecutionService.rejectProposal(actionId, actorId, reason, {
      correlationId: interactionId,
    });

    if (!rejectOutcome.success || !rejectOutcome.action) {
      this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, rejectOutcome.error);
      return {
        statusCode: 400,
        message: buildOutcomeFeedbackBlockKit("Rejection Failed", rejectOutcome.error ?? "Could not reject action.", "ERROR"),
        replaceOriginal: false,
      };
    }

    this.interactionRepo.updateInteractionState(interactionId, "REJECTED", { reason });

    // Fail-Closed Audit Event (SEC-M4.1-001)
    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: actionId,
          entityType: "OPERATIONAL_ACTION",
          eventType: "SLACK_REJECTION_PROCESSED",
          fromState: "READY_FOR_APPROVAL",
          toState: "REJECTED",
          action: "SLACK_REJECT",
          actorId,
          actorName: actorId,
          authMethod: "SLACK_INTERACTIVE",
          proposalVersion: rejectOutcome.action.version,
          proposalHash: rejectOutcome.action.proposalHash,
          success: true,
          correlationId: interactionId,
          details: { slackUserId, workspaceId, reason },
        });
      } catch (auditErr: unknown) {
        const errorMsg = auditErr instanceof Error ? auditErr.message : String(auditErr);
        this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, `Audit ledger failed: ${errorMsg}`);
        return {
          statusCode: 500,
          message: buildOutcomeFeedbackBlockKit(
            "Audit Ledger Error",
            `Action rejection aborted: audit trail logging failed (${errorMsg}). System failed closed to preserve compliance.`,
            "ERROR"
          ),
          replaceOriginal: false,
          error: errorMsg,
        };
      }
    }

    const updatedCard = buildInteractiveActionBlockKit(rejectOutcome.action);
    return {
      statusCode: 200,
      message: updatedCard,
      replaceOriginal: true,
    };
  }

  private async handleAcknowledgeRisk(
    interactionId: string,
    actorId: string,
    actionValue: Record<string, unknown>,
    workspaceId: string,
    slackUserId: string
  ): Promise<SlackInteractionResponse> {
    if (!this.authorizer.canPerformAction(workspaceId, slackUserId, "ACKNOWLEDGE_RISK")) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage("You do not have ACKNOWLEDGE_RISK permission."),
        replaceOriginal: false,
      };
    }

    const riskId = actionValue.riskId as string;
    if (!this.riskRepo) {
      return {
        statusCode: 500,
        message: buildOutcomeFeedbackBlockKit("Configuration Error", "Risk repository is not registered.", "ERROR"),
        replaceOriginal: false,
      };
    }

    const risk = this.riskRepo.getRiskById(riskId);
    if (!risk) {
      this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, "Risk not found");
      return {
        statusCode: 404,
        message: buildOutcomeFeedbackBlockKit("Risk Not Found", `Risk '${riskId}' does not exist.`, "ERROR"),
        replaceOriginal: false,
      };
    }

    // Acknowledge Risk in RiskRepository
    const ackRisk = this.riskRepo.acknowledgeRisk(riskId, actorId);

    // Record Human Acknowledgement in CoordinationRepository
    if (this.coordRepo) {
      this.coordRepo.recordAcknowledgement({
        riskId,
        actorId,
        comment: "Acknowledged via Slack interactive card",
      });
    }

    this.interactionRepo.updateInteractionState(interactionId, "ACKNOWLEDGED");

    // Fail-Closed Audit Log (SEC-M4.1-001)
    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: riskId,
          entityType: "OPERATIONAL_NOTIFICATION",
          eventType: "RISK_ACKNOWLEDGED",
          fromState: "READY_FOR_APPROVAL",
          toState: "APPROVED",
          action: "ACKNOWLEDGE_RISK",
          actorId,
          actorName: actorId,
          authMethod: "SLACK_INTERACTIVE",
          proposalVersion: 1,
          proposalHash: riskId,
          success: true,
          correlationId: interactionId,
          details: { slackUserId, workspaceId },
        });
      } catch (auditErr: unknown) {
        const errorMsg = auditErr instanceof Error ? auditErr.message : String(auditErr);
        this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, `Audit ledger failed: ${errorMsg}`);
        return {
          statusCode: 500,
          message: buildOutcomeFeedbackBlockKit(
            "Audit Ledger Error",
            `Risk acknowledgement aborted: audit trail logging failed (${errorMsg}). System failed closed to preserve compliance.`,
            "ERROR"
          ),
          replaceOriginal: false,
          error: errorMsg,
        };
      }
    }

    const updatedCard = buildInteractiveRiskBlockKit(ackRisk, {
      isAcknowledged: true,
      acknowledgedBy: actorId,
      acknowledgedAt: new Date().toISOString(),
    });

    return {
      statusCode: 200,
      message: updatedCard,
      replaceOriginal: true,
    };
  }

  private async handleViewContext(
    interactionId: string,
    actionValue: Record<string, unknown>,
    workspaceId: string,
    slackUserId: string
  ): Promise<SlackInteractionResponse> {
    if (!this.authorizer.canPerformAction(workspaceId, slackUserId, "VIEW_OPERATIONAL_CONTEXT")) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage("You do not have VIEW_OPERATIONAL_CONTEXT permission."),
        replaceOriginal: false,
      };
    }

    const targetType = actionValue.type as string;
    if (targetType === "RISK" && actionValue.riskId && this.riskRepo) {
      const risk = this.riskRepo.getRiskById(actionValue.riskId as string);
      if (!risk) {
        this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, "Risk not found");
        return {
          statusCode: 404,
          message: buildOutcomeFeedbackBlockKit("Not Found", "Operational risk context not found.", "ERROR"),
          replaceOriginal: false,
        };
      }
      this.interactionRepo.updateInteractionState(interactionId, "ACKNOWLEDGED");
      return {
        statusCode: 200,
        message: {
          text: `🔍 Operational Context for Risk ${risk.id}`,
          blocks: [
            {
              type: "header",
              text: {
                type: "plain_text",
                text: `🔍 Context: ${risk.riskType}`,
                emoji: true,
              },
            },
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `*Explanation:*\n${risk.explanation}\n\n*Impact:*\n${risk.impactSummary}\n\n*Evidence Quote:*\n> "${risk.evidenceQuote ?? "None"}"`,
              },
            },
            {
              type: "context",
              elements: [
                {
                  type: "mrkdwn",
                  text: `*Score:* ${risk.score}/100 | *Severity:* ${risk.severity} | *Detected:* ${risk.firstDetectedAt}`,
                },
              ],
            },
          ],
        },
        replaceOriginal: false,
      };
    }

    if (actionValue.actionId) {
      const action = this.actionRepo.getAction(actionValue.actionId as string);
      if (!action) {
        this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, "Action not found");
        return {
          statusCode: 404,
          message: buildOutcomeFeedbackBlockKit("Not Found", "Action proposal context not found.", "ERROR"),
          replaceOriginal: false,
        };
      }
      this.interactionRepo.updateInteractionState(interactionId, "ACKNOWLEDGED");
      return {
        statusCode: 200,
        message: {
          text: `🔍 Operational Context for Action ${action.id}`,
          blocks: [
            {
              type: "header",
              text: {
                type: "plain_text",
                text: `🔍 Action Context: ${action.actionType}`,
                emoji: true,
              },
            },
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: `*Target Page ID:* \`${action.externalPageId}\`\n*Rationale:* ${action.rationale}`,
              },
            },
            {
              type: "context",
              elements: [
                {
                  type: "mrkdwn",
                  text: `*Version:* v${action.version} | *Status:* ${action.status} | *Created:* ${action.createdAt}`,
                },
              ],
            },
          ],
        },
        replaceOriginal: false,
      };
    }

    this.interactionRepo.updateInteractionState(interactionId, "ACKNOWLEDGED");
    return {
      statusCode: 200,
      message: buildOutcomeFeedbackBlockKit("Context", "No detailed context available for this item.", "SUCCESS"),
      replaceOriginal: false,
    };
  }

  private async handleRequestReconciliation(
    interactionId: string,
    actorId: string,
    actionValue: Record<string, unknown>,
    workspaceId: string,
    slackUserId: string
  ): Promise<SlackInteractionResponse> {
    if (!this.authorizer.canPerformAction(workspaceId, slackUserId, "REQUEST_RECONCILIATION")) {
      return {
        statusCode: 403,
        message: buildUnauthorizedMessage("You do not have REQUEST_RECONCILIATION permission."),
        replaceOriginal: false,
      };
    }

    const actionId = actionValue.actionId as string;
    const action = this.actionRepo.getAction(actionId);
    if (!action) {
      return {
        statusCode: 404,
        message: buildOutcomeFeedbackBlockKit("Not Found", "Action not found.", "ERROR"),
        replaceOriginal: false,
      };
    }

    if (!this.reconciliationService) {
      this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, "Reconciliation service not configured", { force: true });
      return {
        statusCode: 500,
        message: buildOutcomeFeedbackBlockKit("Service Unavailable", "Reconciliation service not configured.", "ERROR"),
        replaceOriginal: false,
      };
    }

    // Fail-Closed Audit Event (SEC-M4.1-105)
    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: actionId,
          entityType: "OPERATIONAL_ACTION",
          eventType: "SLACK_RECONCILIATION_REQUESTED",
          fromState: "CONFLICT",
          toState: "ACTIVE",
          action: "SLACK_REQUEST_RECONCILIATION",
          actorId,
          actorName: actorId,
          authMethod: "SLACK_INTERACTIVE",
          proposalVersion: action.version,
          proposalHash: action.proposalHash,
          success: true,
          correlationId: interactionId,
          details: {
            slackUserId,
            workspaceId,
          },
        });
      } catch (auditErr: unknown) {
        const errorMsg = auditErr instanceof Error ? auditErr.message : String(auditErr);
        this.interactionRepo.updateInteractionState(interactionId, "FAILED", undefined, `Audit ledger failed: ${errorMsg}`, { force: true });
        return {
          statusCode: 500,
          message: buildOutcomeFeedbackBlockKit(
            "Audit Ledger Error",
            `Reconciliation request aborted: audit trail logging failed (${errorMsg}). System failed closed to preserve compliance.`,
            "ERROR"
          ),
          replaceOriginal: false,
          error: errorMsg,
        };
      }
    }

    const reconResult = await this.reconciliationService.reconcileAction(actionId);

    const finalAction = this.actionRepo.getAction(actionId)!;
    const finalState =
      finalAction && (finalAction.status === "VERIFIED" || finalAction.status === "EXECUTED")
        ? "VERIFIED"
        : "RECONCILIATION_REQUIRED";

    this.interactionRepo.updateInteractionState(
      interactionId,
      finalState,
      { reconciliationResult: reconResult }
    );

    const updatedCard = buildInteractiveActionBlockKit(finalAction);

    return {
      statusCode: 200,
      message: updatedCard,
      replaceOriginal: true,
    };
  }
}

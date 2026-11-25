import crypto from "crypto";
import type { ActionRepository } from "../storage/action-repository.js";
import type { OperationalMemory } from "../storage/operational-memory.js";
import type { RiskRepository } from "../storage/risk-repository.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { NotionActionAdapter } from "../integrations/notion/action-adapter.js";
import type { RiskAssessment } from "../contracts/risk-engine.js";
import {
  OperationalAction,
  ActionTaxonomyType,
  ActionPayload,
  ChangeOwnerPayloadSchema,
  ChangeDeadlinePayloadSchema,
  ChangeStatusPayloadSchema,
  ChangePriorityPayloadSchema,
  UpdateDescriptionPayloadSchema,
  ExternalTaskSnapshot,
} from "../contracts/action-execution.js";

export interface ProposeActionOptions {
  actionType: ActionTaxonomyType;
  proposedPayload: Record<string, unknown>;
  externalPageId?: string;
  rationale?: string;
  evidenceQuote?: string | null;
  correlationId?: string;
  sourceMeetingId?: string;
  createdAt?: string;
}

export class ActionProposalService {
  constructor(
    private readonly actionRepo: ActionRepository,
    private readonly opMemory: OperationalMemory,
    private readonly riskRepo: RiskRepository | null,
    private readonly adapter: NotionActionAdapter,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Derives a safe, validated operational action proposal from an active operational risk.
   */
  async proposeActionFromRisk(
    risk: RiskAssessment,
    options: {
      actionType?: ActionTaxonomyType;
      proposedPayload?: Record<string, unknown>;
      externalPageId?: string;
      customRationale?: string;
      correlationId?: string;
      createdAt?: string;
    } = {}
  ): Promise<OperationalAction> {
    const canonicalTaskId = risk.entityType === "TASK" ? risk.entityId : null;
    let targetPageId = options.externalPageId;

    if (!targetPageId && canonicalTaskId) {
      const task = this.opMemory.getCanonicalTaskById(canonicalTaskId);
      if (task) {
        // Resolve external Notion page ID (defaulting to task ID or canonical task id)
        targetPageId = task.id;
      }
    }

    if (!targetPageId) {
      throw new Error(
        `Cannot propose action for risk ${risk.id}: target external page ID could not be resolved.`
      );
    }

    // Determine safe action type and default payload from risk type if not provided
    let actionType: ActionTaxonomyType = options.actionType ?? "CHANGE_STATUS";
    let payload = options.proposedPayload;

    if (!options.actionType) {
      switch (risk.riskType) {
        case "UNOWNED_WORK":
          actionType = "CHANGE_OWNER";
          payload = payload ?? { ownerId: "usr-unassigned", ownerName: "Unassigned Engineer" };
          break;
        case "OVERDUE_COMMITMENT":
        case "DEADLINE_RISK":
          actionType = "CHANGE_DEADLINE";
          // Suggest date 7 days in future by default
          const targetDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
            .toISOString()
            .split("T")[0];
          payload = payload ?? { dueDate: targetDate };
          break;
        case "BLOCKER_CASCADE":
        case "BLOCKED_TASK":
          actionType = "CHANGE_STATUS";
          payload = payload ?? { status: "Blocked" };
          break;
        case "GOAL_DRIFT":
          actionType = "CHANGE_PRIORITY";
          payload = payload ?? { priority: "HIGH" };
          break;
        default:
          actionType = "CHANGE_STATUS";
          payload = payload ?? { status: "In Review" };
      }
    }

    const validatedPayload = this.validatePayload(actionType, payload ?? {});

    const rationale =
      options.customRationale ??
      `Intervention for ${risk.severity} risk: ${risk.explanation}. Recommended intervention: ${risk.recommendedAction}`;

    return this.createProposal({
      riskId: risk.id,
      canonicalTaskId,
      externalPageId: targetPageId,
      actionType,
      proposedPayload: validatedPayload,
      rationale,
      evidenceQuote: risk.evidenceQuote,
      correlationId: options.correlationId,
      createdAt: options.createdAt,
    });
  }

  /**
   * Creates a validated action proposal with a verified read-before-write external state snapshot.
   */
  async createProposal(params: {
    riskId?: string | null;
    canonicalTaskId?: string | null;
    externalPageId: string;
    actionType: ActionTaxonomyType;
    proposedPayload: Record<string, unknown>;
    rationale: string;
    evidenceQuote?: string | null;
    sourceMeetingId?: string | null;
    correlationId?: string;
    createdAt?: string;
  }): Promise<OperationalAction> {
    // 1. Strict Taxonomy & Payload Schema Validation
    const validatedPayload = this.validatePayload(params.actionType, params.proposedPayload);

    // 2. Read current external state to record exact before-state snapshot
    let beforeState: ExternalTaskSnapshot;
    try {
      beforeState = await this.adapter.readExternalState(params.externalPageId);
    } catch (err: unknown) {
      throw new Error(
        `Failed to read current external state for target page ${params.externalPageId}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    // Determine target property name
    const targetProperty = this.resolveTargetProperty(params.actionType);

    // 3. Persist proposal in ActionRepository
    const action = this.actionRepo.createAction({
      riskId: params.riskId ?? null,
      canonicalTaskId: params.canonicalTaskId ?? null,
      externalPageId: params.externalPageId,
      actionType: params.actionType,
      targetProperty,
      beforeState,
      proposedState: validatedPayload,
      rationale: params.rationale,
      evidenceQuote: params.evidenceQuote ?? null,
      sourceMeetingId: params.sourceMeetingId ?? null,
      correlationId: params.correlationId ?? null,
      createdAt: params.createdAt,
    });

    // 4. Audit proposal creation
    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: action.id,
          entityType: "OPERATIONAL_ACTION",
          eventType: "ACTION_PROPOSED",
          fromState: "READY_FOR_APPROVAL",
          toState: "READY_FOR_APPROVAL",
          action: "PROPOSE_ACTION",
          actorId: "OPS_BRAIN_PROPOSAL_ENGINE",
          actorName: "Action Proposal Service",
          authMethod: "SYSTEM",
          proposalVersion: action.version,
          proposalHash: action.proposalHash,
          success: true,
          correlationId: params.correlationId ?? undefined,
          details: {
            actionType: action.actionType,
            externalPageId: action.externalPageId,
            targetProperty,
            proposedPayload: validatedPayload,
          },
        });
      } catch (err: unknown) {
        throw new Error(
          `Audit ledger recording failed during action proposal: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    return action;
  }

  private resolveTargetProperty(actionType: ActionTaxonomyType): string {
    switch (actionType) {
      case "CHANGE_OWNER":
        return "Assignee";
      case "CHANGE_DEADLINE":
        return "Due Date";
      case "CHANGE_STATUS":
        return "Status";
      case "CHANGE_PRIORITY":
        return "Priority";
      case "UPDATE_DESCRIPTION":
        return "Description";
    }
  }

  private validatePayload(
    actionType: ActionTaxonomyType,
    payload: Record<string, unknown>
  ): ActionPayload {
    switch (actionType) {
      case "CHANGE_OWNER":
        return ChangeOwnerPayloadSchema.parse(payload);
      case "CHANGE_DEADLINE":
        return ChangeDeadlinePayloadSchema.parse(payload);
      case "CHANGE_STATUS":
        return ChangeStatusPayloadSchema.parse(payload);
      case "CHANGE_PRIORITY":
        return ChangePriorityPayloadSchema.parse(payload);
      case "UPDATE_DESCRIPTION":
        return UpdateDescriptionPayloadSchema.parse(payload);
      default:
        throw new Error(`Unsupported action taxonomy type: ${actionType}`);
    }
  }
}

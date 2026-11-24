import type { CoordinationRepository } from "../storage/coordination-repository.js";
import type { RiskAssessment } from "../contracts/risk-engine.js";
import type {
  MitigationProposal,
  MitigationActionType,
  MitigationApprovalStatus,
} from "../contracts/notification-policy.js";
import type { AuditLedger } from "../storage/audit-ledger.js";

export class MitigationService {
  constructor(
    private readonly coordinationRepo: CoordinationRepository,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Generates a safe, human-reviewed mitigation proposal derived from an active risk.
   */
  proposeMitigationFromRisk(
    risk: RiskAssessment,
    options: {
      actionType?: MitigationActionType;
      proposedOwnerId?: string;
      customRationale?: string;
      createdAt?: string;
      correlationId?: string;
    } = {}
  ): MitigationProposal {
    let actionType: MitigationActionType = options.actionType ?? "CONFIRM_DEADLINE";

    switch (risk.riskType) {
      case "UNOWNED_WORK":
        actionType = "ASSIGN_OWNER";
        break;
      case "BLOCKER_CASCADE":
      case "BLOCKED_TASK":
        actionType = "ESCALATE_BLOCKER";
        break;
      case "DECISION_CONFLICT":
        actionType = "REVIEW_DECISION";
        break;
      case "OVERDUE_COMMITMENT":
        actionType = "REQUEST_ETA";
        break;
      case "DEADLINE_RISK":
        actionType = "CONFIRM_DEADLINE";
        break;
      case "GOAL_DRIFT":
        actionType = "REPRIORITIZE_TASK";
        break;
      default:
        actionType = options.actionType ?? "CONFIRM_DEADLINE";
    }

    const rationale =
      options.customRationale ??
      `Derived from operational risk: ${risk.explanation}. Recommended action: ${risk.recommendedAction}`;

    const proposal = this.coordinationRepo.proposeMitigation({
      riskId: risk.id,
      actionType,
      proposedAction: risk.recommendedAction,
      targetEntityType: risk.entityType,
      targetEntityId: risk.entityId,
      rationale,
      supportingEvidence: risk.evidenceQuote ?? null,
      expectedImpact: risk.impactSummary,
      proposedOwnerId: options.proposedOwnerId ?? null,
      approvalStatus: "PROPOSED",
      createdAt: options.createdAt ?? new Date().toISOString(),
    });

    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: proposal.id,
          entityType: "MITIGATION_PROPOSAL",
          eventType: "MITIGATION_PROPOSED",
          fromState: "READY_FOR_APPROVAL",
          toState: "READY_FOR_APPROVAL",
          action: "PROPOSE_MITIGATION",
          actorId: "OPS_BRAIN_RISK_ENGINE",
          actorName: "Risk Engine",
          authMethod: "SYSTEM",
          proposalVersion: 1,
          proposalHash: proposal.id,
          success: true,
          correlationId: options.correlationId ?? undefined,
          details: {
            riskId: risk.id,
            actionType,
            targetEntityId: risk.entityId,
          },
        });
      } catch {
        // Non-fatal
      }
    }

    return proposal;
  }

  approveMitigation(
    proposalId: string,
    actorId: string
  ): { success: boolean; proposal?: MitigationProposal; error?: string } {
    const res = this.coordinationRepo.approveMitigationProposal(proposalId, actorId);
    if (!res.success) {
      return res;
    }
    if (this.auditLedger && res.proposal) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: proposalId,
          entityType: "MITIGATION_PROPOSAL",
          eventType: "MITIGATION_APPROVED",
          fromState: "READY_FOR_APPROVAL",
          toState: "APPROVED",
          action: "APPROVE_MITIGATION",
          actorId,
          actorName: actorId,
          authMethod: "HUMAN_SIGNATURE",
          proposalVersion: 1,
          proposalHash: proposalId,
          success: true,
          details: {
            riskId: res.proposal.riskId,
            actionType: res.proposal.actionType,
          },
        });
      } catch (err: unknown) {
        return {
          success: false,
          proposal: res.proposal,
          error: `Audit ledger transition failure: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return res;
  }

  rejectMitigation(
    proposalId: string,
    actorId: string,
    reason?: string
  ): { success: boolean; proposal?: MitigationProposal; error?: string } {
    const res = this.coordinationRepo.rejectMitigationProposal(proposalId, actorId, reason);
    if (!res.success) {
      return res;
    }
    if (this.auditLedger && res.proposal) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: proposalId,
          entityType: "MITIGATION_PROPOSAL",
          eventType: "MITIGATION_REJECTED",
          fromState: "READY_FOR_APPROVAL",
          toState: "REJECTED",
          action: "REJECT_MITIGATION",
          actorId,
          actorName: actorId,
          authMethod: "HUMAN_SIGNATURE",
          proposalVersion: 1,
          proposalHash: proposalId,
          success: true,
          reason,
          details: {
            riskId: res.proposal.riskId,
            reason: reason ?? "Rejected by human",
          },
        });
      } catch (err: unknown) {
        return {
          success: false,
          proposal: res.proposal,
          error: `Audit ledger transition failure: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    return res;
  }

  getProposals(filters?: {
    riskId?: string;
    approvalStatus?: MitigationApprovalStatus;
  }): MitigationProposal[] {
    return this.coordinationRepo.getMitigationProposals(filters);
  }
}

import crypto from "crypto";
import type { ActionRepository } from "../storage/action-repository.js";
import type { OperationalMemory } from "../storage/operational-memory.js";
import type { RiskRepository } from "../storage/risk-repository.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { NotionActionAdapter } from "../integrations/notion/action-adapter.js";
import { OperationalRiskEngine } from "../engine/risk-engine.js";
import type { RiskAssessment } from "../contracts/risk-engine.js";
import type {
  OperationalAction,
  ExternalTaskSnapshot,
  VerificationEvidence,
} from "../contracts/action-execution.js";

export interface ExecuteActionOptions {
  actorId?: string;
  asOfDate?: string;
  correlationId?: string;
}

export interface ExecutionResult {
  success: boolean;
  status: string;
  action?: OperationalAction;
  error?: string;
  verificationEvidence?: VerificationEvidence | null;
}

export class ActionExecutionService {
  constructor(
    private readonly actionRepo: ActionRepository,
    private readonly opMemory: OperationalMemory,
    private readonly riskRepo: RiskRepository | null,
    private readonly adapter: NotionActionAdapter,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Approves an action proposal with cryptographic hash binding to the exact proposal payload.
   */
  approveProposal(
    actionId: string,
    actorId: string,
    options: { approvedAt?: string; expiresAt?: string; correlationId?: string } = {}
  ): { success: boolean; action?: OperationalAction; error?: string } {
    const res = this.actionRepo.approveAction(actionId, actorId, options);
    if (!res.success) {
      return res;
    }

    if (this.auditLedger && res.action) {
      try {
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
          proposalVersion: res.action.version,
          proposalHash: res.action.proposalHash,
          success: true,
          correlationId: options.correlationId,
          details: {
            approvalPayloadHash: res.action.approvalPayloadHash,
            approvalExpiresAt: res.action.approvalExpiresAt,
          },
        });
      } catch (err: unknown) {
        return {
          success: false,
          action: res.action,
          error: `Audit ledger transition failure: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    return res;
  }

  /**
   * Explicitly rejects an action proposal.
   */
  rejectProposal(
    actionId: string,
    actorId: string,
    reason?: string,
    options: { rejectedAt?: string; correlationId?: string } = {}
  ): { success: boolean; action?: OperationalAction; error?: string } {
    const res = this.actionRepo.rejectAction(actionId, actorId, reason, options.rejectedAt);
    if (!res.success) {
      return res;
    }

    if (this.auditLedger && res.action) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: actionId,
          entityType: "OPERATIONAL_ACTION",
          eventType: "ACTION_REJECTED",
          fromState: "READY_FOR_APPROVAL",
          toState: "REJECTED",
          action: "REJECT_ACTION",
          actorId,
          actorName: actorId,
          authMethod: "HUMAN_SIGNATURE",
          proposalVersion: res.action.version,
          proposalHash: res.action.proposalHash,
          success: true,
          reason,
          correlationId: options.correlationId,
          details: { reason: reason ?? "Rejected by human reviewer" },
        });
      } catch (err: unknown) {
        return {
          success: false,
          action: res.action,
          error: `Audit ledger transition failure: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    return res;
  }

  /**
   * Executes an approved operational action with precondition validation, atomic claim locking,
   * safe external mutation, read-after-write verification, and operational memory feedback.
   */
  async executeAction(
    actionId: string,
    options: ExecuteActionOptions = {}
  ): Promise<ExecutionResult> {
    const asOfTime = options.asOfDate ?? new Date().toISOString();
    const action = this.actionRepo.getAction(actionId);

    // 1. Initial Validation Gates
    if (!action) {
      return {
        success: false,
        status: "NOT_FOUND",
        error: `Action ${actionId} not found in repository.`,
      };
    }

    if (action.status !== "APPROVED") {
      return {
        success: false,
        status: action.status,
        action,
        error: `Action ${action.id} is in status '${action.status}'; only APPROVED actions can be executed.`,
      };
    }

    // 2. Expiration Gate
    if (action.approvalExpiresAt && new Date(asOfTime) > new Date(action.approvalExpiresAt)) {
      this.actionRepo.expireStaleApprovals(asOfTime);
      const expiredAction = this.actionRepo.getAction(actionId)!;

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: action.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_EXPIRED",
            fromState: "APPROVED",
            toState: "REJECTED",
            action: "EXPIRE_ACTION",
            actorId: "OPS_BRAIN_EXECUTION_ENGINE",
            actorName: "Execution Service",
            authMethod: "SYSTEM",
            proposalVersion: action.version,
            proposalHash: action.proposalHash,
            success: true,
            correlationId: options.correlationId,
            details: { approvalExpiresAt: action.approvalExpiresAt, expiredAt: asOfTime },
          });
        } catch (auditErr: unknown) {
          console.error("[ActionExecutionService] Failed to record ACTION_EXPIRED audit event:", auditErr);
        }
      }

      return {
        success: false,
        status: "EXPIRED",
        action: expiredAction,
        error: `Approval for action ${action.id} expired at ${action.approvalExpiresAt}.`,
      };
    }

    // 3. Payload Integrity / Tamper Gate
    const currentHash = this.actionRepo.computeProposalHash({
      actionType: action.actionType,
      externalPageId: action.externalPageId,
      beforeState: action.beforeState,
      proposedState: action.proposedState,
      version: action.version,
    });

    if (
      (action.approvalPayloadHash && action.approvalPayloadHash !== currentHash) ||
      (action.approvalPayloadHash && action.approvalPayloadHash !== action.proposalHash)
    ) {
      this.actionRepo.markReconciliationRequired(
        action.id,
        "Proposal payload or target was modified after human approval was granted."
      );
      return {
        success: false,
        status: "RECONCILIATION_REQUIRED",
        action: this.actionRepo.getAction(actionId)!,
        error: "APPROVAL_INVALIDATED: Proposal hash does not match approval signature.",
      };
    }

    // 4. Precondition Validation (Read-Before-Write / Optimistic Concurrency)
    let currentExternalState: ExternalTaskSnapshot;
    try {
      currentExternalState = await this.adapter.readExternalState(action.externalPageId);
    } catch (err: unknown) {
      return {
        success: false,
        status: "TARGET_READ_FAILED",
        action,
        error: `Pre-execution read failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const stateConflict = this.detectPreconditionConflict(action, currentExternalState);
    if (stateConflict) {
      this.actionRepo.markReconciliationRequired(action.id, stateConflict);

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: action.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_RECONCILIATION_REQUIRED",
            fromState: "APPROVED",
            toState: "CONFLICT",
            action: "FLAG_CONFLICT",
            actorId: "OPS_BRAIN_EXECUTION_ENGINE",
            actorName: "Execution Service",
            authMethod: "SYSTEM",
            proposalVersion: action.version,
            proposalHash: action.proposalHash,
            success: true,
            correlationId: options.correlationId,
            details: { conflictReason: stateConflict },
          });
        } catch (auditErr: unknown) {
          console.error("[ActionExecutionService] Failed to record ACTION_RECONCILIATION_REQUIRED audit event:", auditErr);
        }
      }

      return {
        success: false,
        status: "RECONCILIATION_REQUIRED",
        action: this.actionRepo.getAction(actionId)!,
        error: `STALE_BEFORE_STATE: ${stateConflict}`,
      };
    }

    // 5. Atomic Claim Lock
    const claimToken = `worker-${crypto.randomUUID()}`;
    const claimed = this.actionRepo.claimActionForExecution(action.id, claimToken);
    if (!claimed) {
      return {
        success: false,
        status: "ALREADY_PROCESSING",
        action: this.actionRepo.getAction(actionId)!,
        error: "Action claim lock could not be acquired (already executing or claimed).",
      };
    }

    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: action.id,
          entityType: "OPERATIONAL_ACTION",
          eventType: "ACTION_EXECUTION_STARTED",
          fromState: "APPROVED",
          toState: "ACTIVE",
          action: "EXECUTE_ACTION",
          actorId: options.actorId ?? "OPS_BRAIN_EXECUTION_ENGINE",
          actorName: options.actorId ?? "Execution Service",
          authMethod: "SYSTEM",
          proposalVersion: action.version,
          proposalHash: action.proposalHash,
          success: true,
          correlationId: options.correlationId,
          details: { claimToken, startedAt: asOfTime },
        });
      } catch (err: unknown) {
        // Fail closed if audit logging fails
        this.actionRepo.markExecutionResult(action.id, {
          status: "FAILED",
          executionStatus: "FAILED",
          errorMessage: `Audit logging failed during execution initiation: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
        return {
          success: false,
          status: "FAILED",
          action: this.actionRepo.getAction(actionId)!,
          error: "Audit failure during execution initiation; failed closed.",
        };
      }
    }

    // 6. External Mutation Attempt
    const attemptId = `att-${crypto.randomUUID()}`;
    const attemptStart = new Date().toISOString();
    let mutationResult;

    try {
      mutationResult = await this.adapter.applyAction(action);
    } catch (err: unknown) {
      mutationResult = {
        success: false,
        status: "DELIVERY_UNCERTAIN" as const,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    const attemptEnd = new Date().toISOString();
    this.actionRepo.recordExecutionAttempt({
      id: attemptId,
      actionId: action.id,
      attemptNumber: action.executionAttemptCount + 1,
      claimToken,
      startedAt: attemptStart,
      completedAt: attemptEnd,
      status: mutationResult.status,
      externalResponseJson: mutationResult.externalResponseJson ?? null,
      errorMessage: mutationResult.errorMessage ?? null,
    });

    // 7. Handle Mutation Result & Ambiguous Delivery
    if (mutationResult.status === "TIMEOUT" || mutationResult.status === "DELIVERY_UNCERTAIN") {
      // Phase 7: Do NOT assume failure! Read external state to check if mutation applied.
      try {
        const verifyCheck = await this.adapter.verifyExternalState(action.externalPageId, action);
        if (verifyCheck.verified) {
          // Mutation actually completed despite socket timeout!
          return this.completeSuccessfulVerification(action, verifyCheck, options);
        }
      } catch {}

      // Cannot confirm: mark DELIVERY_UNCERTAIN. Do not repeat mutation.
      this.actionRepo.markExecutionResult(action.id, {
        status: "DELIVERY_UNCERTAIN",
        executionStatus: "DELIVERY_UNCERTAIN",
        errorMessage: mutationResult.errorMessage,
      });

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: action.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_UNCERTAIN",
            fromState: "ACTIVE",
            toState: "CONFLICT",
            action: "REPORT_UNCERTAIN",
            actorId: "OPS_BRAIN_EXECUTION_ENGINE",
            actorName: "Execution Service",
            authMethod: "SYSTEM",
            proposalVersion: action.version,
            proposalHash: action.proposalHash,
            success: false,
            errorMessage: mutationResult.errorMessage,
            correlationId: options.correlationId,
          });
        } catch (auditErr: unknown) {
          console.error("[ActionExecutionService] Failed to record ACTION_UNCERTAIN audit event:", auditErr);
        }
      }

      return {
        success: false,
        status: "DELIVERY_UNCERTAIN",
        action: this.actionRepo.getAction(actionId)!,
        error: `External transport dropped or timed out: ${mutationResult.errorMessage}`,
      };
    }

    if (!mutationResult.success) {
      this.actionRepo.markExecutionResult(action.id, {
        status: "FAILED",
        executionStatus: "FAILED",
        errorMessage: mutationResult.errorMessage,
      });

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: action.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_FAILED",
            fromState: "ACTIVE",
            toState: "REJECTED",
            action: "REPORT_FAILURE",
            actorId: "OPS_BRAIN_EXECUTION_ENGINE",
            actorName: "Execution Service",
            authMethod: "SYSTEM",
            proposalVersion: action.version,
            proposalHash: action.proposalHash,
            success: false,
            errorMessage: mutationResult.errorMessage,
            correlationId: options.correlationId,
          });
        } catch (auditErr: unknown) {
          console.error("[ActionExecutionService] Failed to record ACTION_UNCERTAIN audit event:", auditErr);
        }
      }

      return {
        success: false,
        status: "FAILED",
        action: this.actionRepo.getAction(actionId)!,
        error: mutationResult.errorMessage,
      };
    }

    // 8. Read-After-Write External State Verification (Phase 8)
    let verification: VerificationEvidence;
    try {
      verification = await this.adapter.verifyExternalState(action.externalPageId, action);
    } catch (err: unknown) {
      verification = {
        verified: false,
        property: action.targetProperty,
        expectedValue: action.proposedState,
        observedValue: null,
        verifiedAt: new Date().toISOString(),
        externalObjectId: action.externalPageId,
        error: `Verification read failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!verification.verified) {
      // API returned 200, but external state does NOT reflect the approved change!
      this.actionRepo.markVerificationResult(action.id, {
        status: "RECONCILIATION_REQUIRED",
        verificationStatus: "VERIFICATION_FAILED",
        evidence: verification,
        errorMessage: verification.error ?? "Observed external state does not match expected state.",
      });

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: action.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_RECONCILIATION_REQUIRED",
            fromState: "ACTIVE",
            toState: "CONFLICT",
            action: "VERIFICATION_FAILED",
            actorId: "OPS_BRAIN_EXECUTION_ENGINE",
            actorName: "Execution Service",
            authMethod: "SYSTEM",
            proposalVersion: action.version,
            proposalHash: action.proposalHash,
            success: false,
            errorMessage: verification.error,
            correlationId: options.correlationId,
            details: { verificationEvidence: verification },
          });
        } catch (auditErr: unknown) {
          console.error("[ActionExecutionService] Failed to record ACTION_RECONCILIATION_REQUIRED audit event:", auditErr);
        }
      }

      return {
        success: false,
        status: "RECONCILIATION_REQUIRED",
        action: this.actionRepo.getAction(actionId)!,
        verificationEvidence: verification,
        error: `VERIFICATION_FAILED: ${verification.error}`,
      };
    }

    return this.completeSuccessfulVerification(action, verification, options);
  }

  private completeSuccessfulVerification(
    action: OperationalAction,
    verification: VerificationEvidence,
    options: ExecuteActionOptions
  ): ExecutionResult {
    // 1. Mark Action VERIFIED (AUD-M4.2-202: Verify affected rows and check persisted status)
    const updateRes = this.actionRepo.markVerificationResult(action.id, {
      status: "VERIFIED",
      verificationStatus: "VERIFIED",
      evidence: verification,
      verifiedAt: verification.verifiedAt,
    });

    const currentAction = this.actionRepo.getAction(action.id);
    if (!updateRes.success || !currentAction || currentAction.status !== "VERIFIED") {
      // Downstream feedback aborted: action was modified concurrently (e.g. marked RECONCILIATION_REQUIRED)
      return {
        success: false,
        status: currentAction?.status ?? "RECONCILIATION_REQUIRED",
        action: currentAction ?? action,
        verificationEvidence: verification,
        error: `CONCURRENT_CONFLICT: Action state modified concurrently to '${currentAction?.status}'. Downstream verification feedback aborted.`,
      };
    }

    const verifiedAction = currentAction;

    // 2. Audit Verification (Fail-Closed Invariant)
    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: action.id,
          entityType: "OPERATIONAL_ACTION",
          eventType: "ACTION_VERIFIED",
          fromState: "ACTIVE",
          toState: "ACTIVE",
          action: "VERIFY_ACTION",
          actorId: options.actorId ?? "OPS_BRAIN_EXECUTION_ENGINE",
          actorName: options.actorId ?? "Execution Service",
          authMethod: "SYSTEM",
          proposalVersion: action.version,
          proposalHash: action.proposalHash,
          success: true,
          correlationId: options.correlationId,
          details: { verificationEvidence: verification },
        });
      } catch (err: unknown) {
        // Fail-closed: do not report verified success if audit ledger fails
        this.actionRepo.markVerificationResult(action.id, {
          status: "FAILED",
          verificationStatus: "VERIFICATION_FAILED",
          evidence: verification,
          errorMessage: `Audit logging failed during verification: ${
            err instanceof Error ? err.message : String(err)
          }`,
        });
        return {
          success: false,
          status: "FAILED",
          action: this.actionRepo.getAction(action.id)!,
          error: `Audit ledger failure during verification: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    // 3. Operational Memory Feedback (Phase 10)
    if (action.canonicalTaskId) {
      const task = this.opMemory.getCanonicalTaskById(action.canonicalTaskId);
      if (task) {
        const updates: any = { ...task, updatedAt: verification.verifiedAt };
        let fieldName = action.targetProperty;
        let oldValue: string | null = null;
        let newValue: string | null = null;

        switch (action.actionType) {
          case "CHANGE_OWNER": {
            const p = action.proposedState as { ownerId: string };
            oldValue = task.primaryOwnerId;
            newValue = p.ownerId;
            updates.primaryOwnerId = p.ownerId;
            break;
          }
          case "CHANGE_DEADLINE": {
            const p = action.proposedState as { dueDate: string };
            oldValue = task.dueDate;
            newValue = p.dueDate;
            updates.dueDate = p.dueDate;
            break;
          }
          case "CHANGE_STATUS": {
            const p = action.proposedState as { status: string };
            oldValue = task.status;
            newValue = p.status;
            updates.status = p.status;
            break;
          }
          case "CHANGE_PRIORITY": {
            const p = action.proposedState as { priority: string };
            oldValue = task.priority;
            newValue = p.priority;
            updates.priority = p.priority;
            break;
          }
          case "UPDATE_DESCRIPTION": {
            const p = action.proposedState as { description: string };
            oldValue = task.description;
            newValue = p.description;
            updates.description = p.description;
            break;
          }
        }

        let changeType:
          | "STATUS_CHANGE"
          | "OWNER_CHANGE"
          | "DEADLINE_CHANGE"
          | "PRIORITY_CHANGE" = "STATUS_CHANGE";

        if (action.actionType === "CHANGE_OWNER") changeType = "OWNER_CHANGE";
        else if (action.actionType === "CHANGE_DEADLINE") changeType = "DEADLINE_CHANGE";
        else if (action.actionType === "CHANGE_PRIORITY") changeType = "PRIORITY_CHANGE";
        else changeType = "STATUS_CHANGE";

        this.opMemory.upsertCanonicalTask(updates);

        this.opMemory.recordTaskChange({
          taskId: task.id,
          changeType,
          fieldName,
          oldValue,
          newValue,
          actorType: "HUMAN",
          actorId: action.approvedBy,
          evidenceQuote: `Verified Notion mutation via action ${action.id}`,
          createdAt: verification.verifiedAt,
        });
      }
    }

    // 4. Independent Risk Reassessment & Verification (Never blindly resolve!)
    if (action.riskId && this.riskRepo) {
      const risk = this.riskRepo.getRiskById(action.riskId);
      if (risk && risk.status === "OPEN") {
        const check = this.verifyRiskConditionCleared(
          risk,
          action,
          options.asOfDate ?? verification.verifiedAt
        );
        if (check.cleared) {
          this.riskRepo.resolveRisk(
            risk.id,
            `Condition confirmed cleared via verified action ${action.id} (${action.actionType}): ${check.reason}`,
            action.approvedBy ?? "HUMAN_OPERATOR"
          );
        } else {
          // Action is verified externally, but the underlying risk remains active!
          if (this.auditLedger) {
            try {
              this.auditLedger.appendTransitionEvent({
                entityId: risk.id,
                entityType: "RISK_ASSESSMENT",
                eventType: "RISK_PERSISTS",
                fromState: "ACTIVE",
                toState: "ACTIVE",
                action: "EVALUATE_RISK_CLEARANCE",
                actorId: "OPS_BRAIN_EXECUTION_ENGINE",
                actorName: "Execution Service",
                authMethod: "SYSTEM",
                proposalVersion: 1,
                proposalHash: "N/A",
                success: true,
                details: {
                  actionId: action.id,
                  actionType: action.actionType,
                  notClearedReason: check.reason,
                },
              });
            } catch (auditErr: unknown) {
              console.error("[ActionExecutionService] Failed to record RISK_NOT_RESOLVED audit event:", auditErr);
            }
          }
        }
      }
    }

    return {
      success: true,
      status: "VERIFIED",
      action: verifiedAction,
      verificationEvidence: verification,
    };
  }

  /**
   * Deterministically and independently verifies whether an action actually cleared an associated risk's condition.
   * A verified action must NOT resolve a risk unless the condition is genuinely cleared.
   */
  private verifyRiskConditionCleared(
    risk: RiskAssessment,
    action: OperationalAction,
    asOfDate: string
  ): { cleared: boolean; reason: string } {
    // 1. Structural Action Relevance Check
    switch (risk.riskType) {
      case "OVERDUE_COMMITMENT": {
        if (action.actionType === "CHANGE_DEADLINE") {
          const payload = action.proposedState as { dueDate?: string };
          if (!payload.dueDate || new Date(payload.dueDate).getTime() < new Date(asOfDate).getTime()) {
            return {
              cleared: false,
              reason: `Proposed deadline '${payload.dueDate}' is still in the past or invalid relative to ${asOfDate}.`,
            };
          }
        } else if (action.actionType === "CHANGE_STATUS") {
          const payload = action.proposedState as { status?: string };
          const s = (payload.status ?? "").toLowerCase();
          if (s !== "completed" && s !== "cancelled" && s !== "done") {
            return {
              cleared: false,
              reason: `Status change to '${payload.status}' does not resolve overdue commitment (must be Completed/Done/Cancelled).`,
            };
          }
        } else {
          return {
            cleared: false,
            reason: `Action type '${action.actionType}' cannot resolve an OVERDUE_COMMITMENT risk.`,
          };
        }
        break;
      }
      case "DEADLINE_RISK": {
        if (action.actionType === "CHANGE_DEADLINE") {
          const payload = action.proposedState as { dueDate?: string };
          if (!payload.dueDate) {
            return { cleared: false, reason: "Missing due date." };
          }
        } else if (action.actionType === "CHANGE_STATUS") {
          const payload = action.proposedState as { status?: string };
          const s = (payload.status ?? "").toLowerCase();
          if (s !== "completed" && s !== "cancelled" && s !== "done") {
            return {
              cleared: false,
              reason: `Status change to '${payload.status}' does not clear deadline risk.`,
            };
          }
        } else {
          return {
            cleared: false,
            reason: `Action type '${action.actionType}' cannot resolve a DEADLINE_RISK.`,
          };
        }
        break;
      }
      case "UNOWNED_WORK": {
        if (action.actionType !== "CHANGE_OWNER") {
          return {
            cleared: false,
            reason: `Action type '${action.actionType}' cannot resolve an UNOWNED_WORK risk.`,
          };
        }
        const payload = action.proposedState as { ownerId?: string };
        if (!payload.ownerId || payload.ownerId === "UNASSIGNED" || payload.ownerId === "usr-unassigned") {
          return {
            cleared: false,
            reason: `Assigned owner '${payload.ownerId}' is unassigned or invalid.`,
          };
        }
        break;
      }
      case "BLOCKED_TASK":
      case "BLOCKER_CASCADE": {
        if (action.actionType === "CHANGE_STATUS") {
          const payload = action.proposedState as { status?: string };
          const s = (payload.status ?? "").toLowerCase();
          if (s !== "completed" && s !== "done" && s !== "in progress" && s !== "not started") {
            return {
              cleared: false,
              reason: `Status change to '${payload.status}' does not unblock the task.`,
            };
          }
        } else {
          return {
            cleared: false,
            reason: `Action type '${action.actionType}' does not resolve blocker dependency.`,
          };
        }
        break;
      }
    }

    // 2. Re-evaluation with OperationalRiskEngine on current memory state
    if (this.riskRepo) {
      try {
        const riskEngine = new OperationalRiskEngine(this.opMemory, this.riskRepo);
        const evalResult = riskEngine.evaluateRisks({ asOfDate, persist: false });
        const stillDetected = evalResult.activeRisks.some(
          (r) => r.id === risk.id || (r.entityId === risk.entityId && r.riskType === risk.riskType)
        );

        if (stillDetected) {
          return {
            cleared: false,
            reason: `OperationalRiskEngine still detected active risk '${risk.riskType}' on entity '${risk.entityId}' after applying mutation.`,
          };
        }
      } catch (err) {
        return {
          cleared: false,
          reason: `Failed to re-evaluate risks with OperationalRiskEngine: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    return { cleared: true, reason: "Condition confirmed cleared by action relevance and RiskEngine re-evaluation." };
  }

  /**
   * Safely recovers an action stuck in EXECUTING status (e.g. after worker crash or process termination).
   * Invariant: Never assumes failure or success without read-after-write verification.
   */
  async recoverStaleExecutingAction(
    actionId: string,
    options: { asOfDate?: string; correlationId?: string } = {}
  ): Promise<{
    recovered: boolean;
    status: string;
    action?: OperationalAction;
    error?: string;
  }> {
    const action = this.actionRepo.getAction(actionId);
    if (!action) {
      return { recovered: false, status: "NOT_FOUND", error: `Action ${actionId} not found.` };
    }

    if (action.status !== "EXECUTING") {
      return {
        recovered: false,
        status: action.status,
        action,
        error: `Action ${actionId} is in status '${action.status}', not 'EXECUTING'. Cannot recover.`,
      };
    }

    // 1. Read external state to inspect if the mutation actually committed on external target
    let verification: VerificationEvidence;
    try {
      verification = await this.adapter.verifyExternalState(action.externalPageId, action);
    } catch (err: unknown) {
      this.actionRepo.markReconciliationRequired(
        action.id,
        `Crash recovery verification read failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return {
        recovered: false,
        status: "RECONCILIATION_REQUIRED",
        action: this.actionRepo.getAction(actionId)!,
        error: "External state could not be verified during crash recovery.",
      };
    }

    if (verification.verified) {
      // External mutation DID commit before crash! Complete verification and update memory.
      const execResult = this.completeSuccessfulVerification(action, verification, options);
      return {
        recovered: true,
        status: "VERIFIED",
        action: execResult.action,
      };
    }

    // 2. Check if external state matches beforeState (mutation never occurred)
    let currentState: ExternalTaskSnapshot | null = null;
    try {
      currentState = await this.adapter.readExternalState(action.externalPageId);
    } catch {}

    const conflict = currentState ? this.detectPreconditionConflict(action, currentState) : null;
    if (!conflict) {
      // External state matches beforeState: mutation did not commit. Reset to APPROVED.
      this.actionRepo.resetStaleExecutingToApproved(action.id);
      const recoveredAction = this.actionRepo.getAction(action.id)!;

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: action.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_APPROVED",
            fromState: "ACTIVE",
            toState: "APPROVED",
            action: "RECOVER_STALE_EXECUTION",
            actorId: "OPS_BRAIN_CRASH_RECOVERY",
            actorName: "Crash Recovery Engine",
            authMethod: "SYSTEM",
            proposalVersion: action.version,
            proposalHash: action.proposalHash,
            success: true,
            correlationId: options.correlationId,
            details: { reason: "Reset uncommitted executing action to APPROVED after verification." },
          });
        } catch (auditErr: unknown) {
          console.error("[ActionExecutionService] Failed to record RECOVER_STALE_EXECUTION audit event:", auditErr);
        }
      }

      return {
        recovered: true,
        status: "APPROVED",
        action: recoveredAction,
      };
    }

    // 3. External state modified independently: flag RECONCILIATION_REQUIRED
    this.actionRepo.markReconciliationRequired(
      action.id,
      `Crash recovery conflict: external target changed independently (${conflict}).`
    );
    return {
      recovered: false,
      status: "RECONCILIATION_REQUIRED",
      action: this.actionRepo.getAction(action.id)!,
      error: `External state drift detected during recovery: ${conflict}`,
    };
  }

  private detectPreconditionConflict(
    action: OperationalAction,
    externalState: ExternalTaskSnapshot
  ): string | null {
    if (externalState.isArchived) {
      return `Target page ${action.externalPageId} is archived or in trash in Notion.`;
    }

    switch (action.actionType) {
      case "CHANGE_DEADLINE": {
        const expectedBefore = action.beforeState.dueDate ?? null;
        const current = externalState.dueDate ?? null;
        if (expectedBefore !== current) {
          return `Target deadline changed independently from '${expectedBefore}' to '${current}'.`;
        }
        break;
      }
      case "CHANGE_STATUS": {
        const expectedBefore = action.beforeState.status ?? null;
        const current = externalState.status ?? null;
        if (expectedBefore && current && expectedBefore.toLowerCase() !== current.toLowerCase()) {
          return `Target status changed independently from '${expectedBefore}' to '${current}'.`;
        }
        break;
      }
      case "CHANGE_OWNER": {
        const expectedBefore = action.beforeState.ownerId ?? null;
        const current = externalState.ownerId ?? null;
        if (expectedBefore !== current) {
          return `Target owner changed independently from '${expectedBefore}' to '${current}'.`;
        }
        break;
      }
      case "CHANGE_PRIORITY": {
        const expectedBefore = action.beforeState.priority ?? null;
        const current = externalState.priority ?? null;
        if (expectedBefore && current && expectedBefore.toUpperCase() !== current.toUpperCase()) {
          return `Target priority changed independently from '${expectedBefore}' to '${current}'.`;
        }
        break;
      }
    }
    return null;
  }
}

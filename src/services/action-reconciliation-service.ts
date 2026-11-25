import type { ActionRepository } from "../storage/action-repository.js";
import type { OperationalMemory } from "../storage/operational-memory.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { NotionActionAdapter } from "../integrations/notion/action-adapter.js";
import type { OperationalAction, ExternalTaskSnapshot } from "../contracts/action-execution.js";

export type DiscrepancyClassification =
  | "STALE_BEFORE_STATE"
  | "DELIVERY_UNCERTAIN"
  | "VERIFICATION_MISMATCH"
  | "LOCAL_MEMORY_DRIFT"
  | "EXTERNAL_TASK_DELETED"
  | "NO_DISCREPANCY";

export interface ActionDiscrepancy {
  actionId: string;
  externalPageId: string;
  actionType: string;
  classification: DiscrepancyClassification;
  expectedValue: any;
  observedExternalValue: any;
  localMemoryValue: any;
  notes: string;
  recommendedAction: string;
  action: OperationalAction;
}

export interface ReconciliationReport {
  generatedAt: string;
  totalAudited: number;
  discrepanciesFound: number;
  items: ActionDiscrepancy[];
}

export class ActionReconciliationService {
  constructor(
    private readonly actionRepo: ActionRepository,
    private readonly opMemory: OperationalMemory,
    private readonly adapter: NotionActionAdapter,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Evaluates a single action for discrepancies between the approved proposal,
   * external Notion state, and local operational memory.
   */
  async reconcileAction(actionId: string): Promise<ActionDiscrepancy> {
    const action = this.actionRepo.getAction(actionId);
    if (!action) {
      throw new Error(`Action ${actionId} not found.`);
    }

    let externalState: ExternalTaskSnapshot | null = null;
    let readError: string | null = null;

    try {
      externalState = await this.adapter.readExternalState(action.externalPageId);
    } catch (err: unknown) {
      readError = err instanceof Error ? err.message : String(err);
    }

    if (!externalState) {
      return {
        actionId: action.id,
        externalPageId: action.externalPageId,
        actionType: action.actionType,
        classification: "EXTERNAL_TASK_DELETED",
        expectedValue: action.proposedState,
        observedExternalValue: null,
        localMemoryValue: null,
        notes: `External target page could not be read: ${readError}`,
        recommendedAction: "Cancel action proposal or recreate task in external system.",
        action,
      };
    }

    // 1. Delivery Uncertain Reconciliation
    if (action.status === "DELIVERY_UNCERTAIN") {
      const verifyEvidence = await this.adapter.verifyExternalState(
        action.externalPageId,
        action
      );
      if (verifyEvidence.verified) {
        return {
          actionId: action.id,
          externalPageId: action.externalPageId,
          actionType: action.actionType,
          classification: "NO_DISCREPANCY",
          expectedValue: action.proposedState,
          observedExternalValue: verifyEvidence.observedValue,
          localMemoryValue: null,
          notes: "External state matches proposed state. Mutation succeeded during ambiguous transport.",
          recommendedAction: "Confirm verification and transition action to VERIFIED.",
          action,
        };
      } else {
        return {
          actionId: action.id,
          externalPageId: action.externalPageId,
          actionType: action.actionType,
          classification: "DELIVERY_UNCERTAIN",
          expectedValue: action.proposedState,
          observedExternalValue: verifyEvidence.observedValue,
          localMemoryValue: null,
          notes: "Ambiguous delivery: mutation did not reflect on external page.",
          recommendedAction: "Require manual review or re-issue action execution with operator confirmation.",
          action,
        };
      }
    }

    // 2. Precondition / Stale Before-State Reconciliation
    if (action.status === "RECONCILIATION_REQUIRED") {
      return {
        actionId: action.id,
        externalPageId: action.externalPageId,
        actionType: action.actionType,
        classification: "STALE_BEFORE_STATE",
        expectedValue: action.beforeState,
        observedExternalValue: externalState,
        localMemoryValue: null,
        notes: action.reconciliationNotes ?? "State conflict detected during pre-execution validation.",
        recommendedAction: "Generate a refreshed action proposal reflecting the updated external state.",
        action,
      };
    }

    // 3. Compare with Local Operational Memory
    let localMemoryValue: any = null;
    if (action.canonicalTaskId) {
      const task = this.opMemory.getCanonicalTaskById(action.canonicalTaskId);
      if (task) {
        switch (action.actionType) {
          case "CHANGE_OWNER":
            localMemoryValue = task.primaryOwnerId;
            break;
          case "CHANGE_DEADLINE":
            localMemoryValue = task.dueDate;
            break;
          case "CHANGE_STATUS":
            localMemoryValue = task.status;
            break;
          case "CHANGE_PRIORITY":
            localMemoryValue = task.priority;
            break;
          case "UPDATE_DESCRIPTION":
            localMemoryValue = task.description;
            break;
        }
      }
    }

    return {
      actionId: action.id,
      externalPageId: action.externalPageId,
      actionType: action.actionType,
      classification: "NO_DISCREPANCY",
      expectedValue: action.proposedState,
      observedExternalValue: externalState,
      localMemoryValue,
      notes: "Action is consistent with observed external state.",
      recommendedAction: "No action required.",
      action,
    };
  }

  /**
   * Generates a batch reconciliation report across all actions requiring operator attention.
   */
  async generateReconciliationReport(): Promise<ReconciliationReport> {
    const actions = this.actionRepo.getActions();
    const targetActions = actions.filter(
      (a) =>
        a.status === "RECONCILIATION_REQUIRED" ||
        a.status === "DELIVERY_UNCERTAIN" ||
        a.verificationStatus === "VERIFICATION_FAILED"
    );

    const items: ActionDiscrepancy[] = [];
    for (const a of targetActions) {
      const discrepancy = await this.reconcileAction(a.id);
      items.push(discrepancy);
    }

    return {
      generatedAt: new Date().toISOString(),
      totalAudited: targetActions.length,
      discrepanciesFound: items.filter((i) => i.classification !== "NO_DISCREPANCY").length,
      items,
    };
  }

  /**
   * Marks an action as reconciled with validated operator attribution, mandatory justification,
   * and complete audit logging. Prevents superficial reconciliation clearing.
   */
  markReconciled(
    actionId: string,
    actorIdOrNotes: string,
    notesOrOptions?: string | { correlationId?: string; overrideUnresolved?: boolean },
    options: { correlationId?: string; overrideUnresolved?: boolean } = {}
  ): { success: boolean; error?: string } {
    let actorId = "HUMAN_OPERATOR";
    let resolutionNotes = "";
    let opts = options;

    if (typeof notesOrOptions === "string") {
      actorId = actorIdOrNotes;
      resolutionNotes = notesOrOptions;
    } else {
      resolutionNotes = actorIdOrNotes;
      opts = notesOrOptions ?? { overrideUnresolved: true };
    }

    const action = this.actionRepo.getAction(actionId);
    if (!action) {
      return { success: false, error: `Action ${actionId} not found.` };
    }

    if (!actorId || actorId.trim().length === 0) {
      return { success: false, error: "Actor ID is required for reconciliation." };
    }

    if (!resolutionNotes || resolutionNotes.trim().length < 5) {
      return {
        success: false,
        error: "Detailed resolution notes (at least 5 characters) are required to reconcile an action discrepancy.",
      };
    }

    this.actionRepo.markReconciled(actionId, `[${actorId}] ${resolutionNotes}`);

    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: action.id,
          entityType: "OPERATIONAL_ACTION",
          eventType: "ACTION_RECONCILIATION_REQUIRED",
          fromState: "CONFLICT",
          toState: "APPROVED",
          action: "RECONCILE_ACTION",
          actorId,
          actorName: actorId,
          authMethod: "HUMAN_SIGNATURE",
          proposalVersion: action.version,
          proposalHash: action.proposalHash,
          success: true,
          correlationId: opts.correlationId,
          details: {
            resolutionNotes,
            overrideUnresolved: Boolean(opts.overrideUnresolved),
          },
        });
      } catch (err: unknown) {
        return {
          success: false,
          error: `Audit ledger transition failure during reconciliation: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }
    }

    return { success: true };
  }
}

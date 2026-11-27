import crypto from "crypto";
import type { StorageEngine } from "../storage/database.js";
import type { OperationalMemory } from "../storage/operational-memory.js";
import type { NotionSnapshotRepository } from "../storage/notion-snapshot-repository.js";
import type { ActionRepository } from "../storage/action-repository.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { SourceRepository } from "../storage/source-repository.js";
import type { JobRepository } from "../storage/job-repository.js";
import type { OperationalRiskEngine } from "../engine/risk-engine.js";
import type { NotionActionAdapter } from "../integrations/notion/action-adapter.js";
import { NotionChangeDetector } from "../engine/notion-change-detector.js";
import { ReconciliationConflictRepository } from "../storage/reconciliation-conflict-repository.js";
import type {
  ExternalTaskObservation,
  ReconciliationOutcome,
  ConflictEvaluation,
  ExternalTaskFieldChange,
} from "../contracts/notion-sync.js";
import type { CanonicalTask, CanonicalTaskStatus } from "../contracts/operational-memory.js";

export interface WorkerFencingOptions {
  jobId: string;
  workerId: string;
  claimToken: string;
}

export interface ReconcileOptions {
  sourceId?: string;
  nowIso?: string;
  reevaluateRisks?: boolean;
  isArchived?: boolean;
  fencing?: WorkerFencingOptions;
}

export class StaleWorkerFencingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleWorkerFencingError";
  }
}

export class NotionTaskReconciliationService {
  private readonly changeDetector: NotionChangeDetector;
  private readonly conflictRepo: ReconciliationConflictRepository;

  constructor(
    private readonly storage: StorageEngine,
    private readonly opMemory: OperationalMemory,
    private readonly snapshotRepo: NotionSnapshotRepository,
    private readonly actionRepo: ActionRepository,
    private readonly adapter: NotionActionAdapter,
    private readonly auditLedger: AuditLedger | null = null,
    private readonly sourceRepo: SourceRepository | null = null,
    private readonly jobRepo: JobRepository | null = null,
    private readonly riskEngine: OperationalRiskEngine | null = null,
    changeDetector?: NotionChangeDetector,
    conflictRepo?: ReconciliationConflictRepository
  ) {
    this.changeDetector = changeDetector ?? new NotionChangeDetector();
    this.conflictRepo = conflictRepo ?? new ReconciliationConflictRepository(this.storage);
  }

  /**
   * Reconciles an external Notion task page by reading its current state from the adapter,
   * diffing against persistent snapshot history, checking for action conflicts,
   * updating canonical operational memory with provenance, and triggering risk reevaluation.
   */
  async reconcilePage(
    pageId: string,
    options: ReconcileOptions & { canonicalTaskId?: string } = {}
  ): Promise<ReconciliationOutcome> {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const externalSnapshot = await this.adapter.readExternalState(pageId);

    // Resolve canonicalTaskId: explicit option > existing snapshot > pageId
    const existingSnapshot = this.snapshotRepo.getSnapshot(pageId);
    const resolvedCanonicalTaskId = options.canonicalTaskId ?? existingSnapshot?.canonicalTaskId ?? pageId;

    const observation: ExternalTaskObservation = {
      pageId,
      canonicalTaskId: resolvedCanonicalTaskId,
      title: externalSnapshot.title,
      status: externalSnapshot.status,
      ownerId: externalSnapshot.ownerId,
      ownerName: externalSnapshot.ownerName,
      dueDate: externalSnapshot.dueDate,
      priority: externalSnapshot.priority,
      description: externalSnapshot.description,
      lastEditedTime: externalSnapshot.lastEditedTime,
      isArchived: options.isArchived ?? externalSnapshot.isArchived ?? false,
      observedAt: nowIso,
      sourceId: options.sourceId ?? "NOTION_SYNC",
    };

    return this.reconcileObservation(observation, options);
  }

  /**
   * Reconciles multiple monitored external pages in batch.
   */
  async reconcilePages(
    pageIds: string[],
    options: ReconcileOptions = {}
  ): Promise<ReconciliationOutcome[]> {
    const outcomes: ReconciliationOutcome[] = [];
    for (const pid of pageIds) {
      const outcome = await this.reconcilePage(pid, options);
      outcomes.push(outcome);
    }
    return outcomes;
  }

  /**
   * Core reconciliation engine: evaluates diffs, handles conflict policy,
   * applies transactional updates to canonical memory, appends change history,
   * logs audit events, and triggers debounced risk reevaluation.
   */
  async reconcileObservation(
    observation: ExternalTaskObservation,
    options: ReconcileOptions = {}
  ): Promise<ReconciliationOutcome> {
    const nowIso = observation.observedAt ?? options.nowIso ?? new Date().toISOString();
    const canonicalTaskId = observation.canonicalTaskId ?? observation.pageId;

    // 0. Identity Integrity Check (AUD-M4.2-010)
    const previousSnapshot = this.snapshotRepo.getSnapshot(observation.pageId);
    if (previousSnapshot && previousSnapshot.canonicalTaskId !== canonicalTaskId) {
      throw new Error(
        `Identity collision: Notion page ${observation.pageId} is already mapped to canonical task ${previousSnapshot.canonicalTaskId}, cannot remap to ${canonicalTaskId}.`
      );
    }
    const existingForCanonical = this.snapshotRepo.getSnapshotByCanonicalTaskId(canonicalTaskId);
    if (existingForCanonical && existingForCanonical.pageId !== observation.pageId) {
      throw new Error(
        `Identity collision: Canonical task ${canonicalTaskId} is already linked to Notion page ${existingForCanonical.pageId}, cannot link to ${observation.pageId}.`
      );
    }

    // 1. Fetch current canonical task
    let task = this.opMemory.getCanonicalTaskById(canonicalTaskId);

    // If canonical task does not exist yet, initialize it
    if (!task) {
      const normalizedStatus = this.changeDetector.normalizeStatus(observation.status);
      const normalizedDue = this.changeDetector.normalizeDueDate(observation.dueDate);
      const normalizedPriority = this.changeDetector.normalizePriority(observation.priority);
      const normalizedTitle = this.changeDetector.normalizeTitle(observation.title) || `Task ${observation.pageId}`;
      const { ownerId } = this.changeDetector.resolveOwner(observation.ownerId, observation.ownerName);

      task = this.opMemory.upsertCanonicalTask({
        id: canonicalTaskId,
        title: normalizedTitle,
        status: normalizedStatus,
        priority: normalizedPriority,
        primaryOwnerId: ownerId,
        dueDate: normalizedDue,
        description: this.changeDetector.normalizeDescription(observation.description),
        firstObservedAt: nowIso,
        lastObservedAt: nowIso,
        firstObservedMeetingId: "notion-sync",
        lastObservedMeetingId: "notion-sync",
      });
    }

    // 2. Monotonic timestamp validation & Equal-Timestamp Conflict detection (AUD-M4.2-203 & Scope 1):
    // When baseline source lastEditedTime exists, incoming observation MUST have a valid lastEditedTime
    // strictly >= baseline. Never fall back to client arrival time (observedAt).
    if (previousSnapshot?.lastEditedTime) {
      if (!observation.lastEditedTime) {
        // Missing source timestamp when baseline has one: reject as unverifiable
        return {
          pageId: observation.pageId,
          canonicalTaskId,
          applied: false,
          changesApplied: [],
          reason: "MISSING_TIMESTAMP_WHEN_BASELINE_EXISTS",
        };
      }
      const incomingTime = new Date(observation.lastEditedTime).getTime();
      const prevTime = new Date(previousSnapshot.lastEditedTime).getTime();
      if (isNaN(incomingTime) || (!isNaN(prevTime) && incomingTime < prevTime)) {
        // Stale or unparseable source timestamp: reject out of order observation
        return {
          pageId: observation.pageId,
          canonicalTaskId,
          applied: false,
          changesApplied: [],
          reason: "STALE_TIMESTAMP",
        };
      }

      // Equal source timestamp check:
      if (!isNaN(incomingTime) && !isNaN(prevTime) && incomingTime === prevTime) {
        const incomingHash = this.changeDetector.computeSnapshotHash(observation, previousSnapshot);
        if (incomingHash !== previousSnapshot.snapshotHash) {
          // Equal source timestamp but conflicting normalized payload hashes!
          // Fail closed: do NOT treat arrival order as authoritative, do NOT mutate canonical state,
          // persist conflict record idempotently, and record audit/operational events.
          const conflictRecord = this.conflictRepo.recordConflict({
            pageId: observation.pageId,
            canonicalTaskId,
            conflictType: "EQUAL_TIMESTAMP_PAYLOAD_MISMATCH",
            sourceTimestamp: observation.lastEditedTime!,
            baselineHash: previousSnapshot.snapshotHash,
            incomingHash,
            baselinePayload: {
              title: previousSnapshot.title,
              status: previousSnapshot.status,
              ownerId: previousSnapshot.ownerId,
              dueDate: previousSnapshot.dueDate,
              priority: previousSnapshot.priority,
              description: previousSnapshot.description,
              isArchived: previousSnapshot.isArchived,
            },
            incomingPayload: {
              title: observation.title,
              status: observation.status,
              ownerId: observation.ownerId,
              dueDate: observation.dueDate,
              priority: observation.priority,
              description: observation.description,
              isArchived: observation.isArchived,
            },
            nowIso,
          });

          if (this.auditLedger) {
            try {
              this.auditLedger.appendTransitionEvent({
                entityId: canonicalTaskId,
                entityType: "CANONICAL_TASK",
                eventType: "TASK_STATE_RECONCILED",
                fromState: previousSnapshot.status ?? "UNKNOWN",
                toState: "RECONCILIATION_REQUIRED",
                action: "EQUAL_TIMESTAMP_CONFLICT_DETECTED",
                actorId: observation.ownerId ?? "NOTION_EXTERNAL",
                actorName: observation.ownerName ?? "Notion External User",
                authMethod: "NOTION_EXTERNAL_OBSERVATION",
                proposalVersion: task?.version ?? 1,
                proposalHash: incomingHash,
                success: true,
                details: {
                  pageId: observation.pageId,
                  sourceTimestamp: observation.lastEditedTime,
                  baselineHash: previousSnapshot.snapshotHash,
                  incomingHash,
                  conflictId: conflictRecord.id,
                },
              });
            } catch (auditErr: unknown) {
              console.error("[NotionTaskReconciliationService] Failed to record conflict audit event:", auditErr);
            }
          }

          if (this.sourceRepo) {
            this.sourceRepo.appendOperationalEvent({
              eventType: "RECONCILIATION_CONFLICT_RECORDED",
              aggregateId: canonicalTaskId,
              payload: {
                pageId: observation.pageId,
                canonicalTaskId,
                sourceTimestamp: observation.lastEditedTime,
                conflictId: conflictRecord.id,
                incomingHash,
              },
              dedupKey: `evt:conflict:${observation.pageId}:${observation.lastEditedTime}:${incomingHash}`,
              nowIso,
            });
          }

          return {
            pageId: observation.pageId,
            canonicalTaskId,
            applied: false,
            changesApplied: [],
            conflictDetected: true,
            conflictReason: "EQUAL_TIMESTAMP_PAYLOAD_MISMATCH",
            conflictRecordId: conflictRecord.id,
            reason: "EQUAL_TIMESTAMP_PAYLOAD_MISMATCH",
          };
        }
      }
    } else if (previousSnapshot) {
      // Baseline has no lastEditedTime, only observedAt.
      // If incoming observation also lacks lastEditedTime, compare arrival observedAt monotonically.
      if (!observation.lastEditedTime && observation.observedAt && previousSnapshot.observedAt) {
        const prevTime = new Date(previousSnapshot.observedAt).getTime();
        const incomingTime = new Date(observation.observedAt).getTime();
        if (!isNaN(prevTime) && !isNaN(incomingTime) && incomingTime < prevTime) {
          return {
            pageId: observation.pageId,
            canonicalTaskId,
            applied: false,
            changesApplied: [],
            reason: "STALE_TIMESTAMP",
          };
        }
      }
    }

    const diff = this.changeDetector.diffObservation(observation, previousSnapshot, canonicalTaskId, task);

    // If no field changes exist: update checkpoint or establish baseline snapshot (AUD-M4.2-005)
    if (!diff.hasChanges) {
      if (previousSnapshot) {
        this.snapshotRepo.upsertSnapshot({
          ...previousSnapshot,
          observedAt: nowIso,
          updatedAt: nowIso,
        });
      } else {
        // Initial baseline snapshot when first observed state matches existing canonical task
        this.snapshotRepo.upsertSnapshot({
          pageId: observation.pageId,
          canonicalTaskId,
          title: task.title,
          status: task.status,
          ownerId: task.primaryOwnerId,
          ownerName: observation.ownerName ?? null,
          dueDate: task.dueDate,
          priority: task.priority,
          description: task.description,
          lastEditedTime: observation.lastEditedTime ?? null,
          isArchived: Boolean(observation.isArchived),
          snapshotHash: diff.newSnapshotHash,
          observedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      return {
        pageId: observation.pageId,
        canonicalTaskId,
        applied: false,
        changesApplied: [],
      };
    }

    let auditEventId: string | undefined;
    let conflict: ConflictEvaluation | undefined;

    // 3 & 4. Atomic SQLite transaction encompassing Action Conflict evaluation,
    // memory updates, snapshot checkpointing, and audit ledger entry (AUD-M4.2-006)
    this.storage.transaction(() => {
      // 2b. Worker Lease Fencing Gate (Scope 2):
      // Validates that the executing worker still holds a valid unexpired claim on this job
      // directly inside the SQLite transaction boundary.
      if (options.fencing && this.jobRepo) {
        const fenceCheck = this.jobRepo.verifyJobFencing(
          options.fencing.jobId,
          options.fencing.workerId,
          options.fencing.claimToken,
          nowIso
        );
        if (!fenceCheck.valid) {
          throw new StaleWorkerFencingError(
            `Fencing rejected for worker '${options.fencing.workerId}' on job '${options.fencing.jobId}': ${fenceCheck.reason}`
          );
        }
      }

      // 3. Conflict Detection Policy (Phase 5: Cases A-E)
      conflict = this.evaluateActionConflicts(canonicalTaskId, diff.changes);

      // Pre-generate audit event ID to link provenance in task_change_history (AUD-M4.2-008)
      const generatedAuditEventId = `audit-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

      const updates: {
        title?: string;
        description?: string | null;
        status?: CanonicalTaskStatus;
        priority?: "URGENT" | "HIGH" | "MEDIUM" | "LOW";
        primaryOwnerId?: string | null;
        dueDate?: string | null;
        version?: number;
        lastObservedAt?: string;
        updatedAt?: string;
      } = {
        version: task!.version + 1,
        lastObservedAt: nowIso,
        updatedAt: nowIso,
      };

      for (const change of diff.changes) {
        switch (change.field) {
          case "title":
            updates.title = change.newValue!;
            break;
          case "status":
            updates.status = change.newValue as CanonicalTaskStatus;
            break;
          case "ownerId":
            updates.primaryOwnerId = change.newValue;
            break;
          case "dueDate":
            updates.dueDate = change.newValue;
            break;
          case "priority":
            updates.priority = change.newValue as any;
            break;
          case "description":
            updates.description = change.newValue;
            break;
          case "isArchived":
            if (change.newValue === "true") {
              updates.status = "CANCELLED";
            }
            break;
        }

        // Append to immutable task_change_history with EXTERNAL provenance and linked audit event ID (AUD-M4.2-008)
        this.opMemory.recordTaskChange({
          taskId: canonicalTaskId,
          changeType: change.changeType,
          fieldName: change.field,
          oldValue: change.oldValue,
          newValue: change.newValue,
          sourceMeetingId: observation.sourceId ?? "NOTION_SYNC",
          evidenceQuote: `External update observed from Notion page ${observation.pageId}`,
          actorType: "EXTERNAL",
          actorId: observation.ownerId ?? "NOTION_EXTERNAL",
          auditEventId: generatedAuditEventId,
          createdAt: nowIso,
        });
      }

      // Update canonical task
      this.opMemory.updateCanonicalTask(canonicalTaskId, updates);

      // Upsert persistent snapshot
      const finalStatus = updates.status !== undefined ? updates.status : task!.status;
      const finalOwnerId = updates.primaryOwnerId !== undefined ? updates.primaryOwnerId : task!.primaryOwnerId;
      const finalDue = updates.dueDate !== undefined ? updates.dueDate : task!.dueDate;
      const finalPriority = updates.priority !== undefined ? updates.priority : task!.priority;
      const finalDesc = updates.description !== undefined ? updates.description : task!.description;

      this.snapshotRepo.upsertSnapshot({
        pageId: observation.pageId,
        canonicalTaskId,
        title: updates.title !== undefined ? updates.title : task!.title,
        status: finalStatus,
        ownerId: finalOwnerId,
        ownerName: observation.ownerName ?? null,
        dueDate: finalDue,
        priority: finalPriority,
        description: finalDesc,
        lastEditedTime: observation.lastEditedTime ?? null,
        isArchived: Boolean(observation.isArchived),
        snapshotHash: diff.newSnapshotHash,
        observedAt: nowIso,
        createdAt: previousSnapshot?.createdAt ?? nowIso,
        updatedAt: nowIso,
      });

      // 5. Append Audit Ledger Event (AUD-M4.2-008 & fail-closed)
      if (this.auditLedger) {
        try {
          const auditRes = this.auditLedger.appendTransitionEvent({
            eventId: generatedAuditEventId,
            entityId: canonicalTaskId,
            entityType: "CANONICAL_TASK",
            eventType: "TASK_STATE_RECONCILED",
            fromState: previousSnapshot?.status ?? task!.status,
            toState: finalStatus,
            action: "RECONCILE_EXTERNAL_NOTION_CHANGE",
            actorId: observation.ownerId ?? "NOTION_EXTERNAL",
            actorName: observation.ownerName ?? "Notion External User",
            authMethod: "NOTION_EXTERNAL_OBSERVATION",
            proposalVersion: updates.version ?? 1,
            proposalHash: diff.newSnapshotHash,
            success: true,
            details: {
              pageId: observation.pageId,
              changes: diff.changes,
              conflict,
              lastEditedTime: observation.lastEditedTime,
            },
          });
          auditEventId = auditRes ? String(auditRes.eventId ?? auditRes.id) : generatedAuditEventId;
        } catch (auditErr: unknown) {
          throw new Error(`Audit ledger write failure during external reconciliation: ${auditErr}`);
        }
      } else {
        auditEventId = generatedAuditEventId;
      }

      // 6. Emit Operational Event with monotonic version in dedup key (AUD-M4.2-004)
      if (this.sourceRepo) {
        this.sourceRepo.appendOperationalEvent({
          eventType: "TASK_STATE_CHANGED",
          aggregateId: canonicalTaskId,
          payload: {
            canonicalTaskId,
            pageId: observation.pageId,
            changes: diff.changes,
            sourceId: observation.sourceId ?? "NOTION_SYNC",
            observedAt: nowIso,
          },
          dedupKey: `evt:task-changed:${canonicalTaskId}:v${updates.version}:${diff.newSnapshotHash}`,
          nowIso,
        });
      }

      // 7. Enqueue Debounced Risk Re-evaluation Job
      if (this.jobRepo) {
        const bucket = Math.floor(Date.now() / 10000);
        this.jobRepo.enqueueJob({
          jobType: "RISK_REEVALUATION",
          payload: {
            triggerReason: `External Notion change on task ${canonicalTaskId}`,
            affectedTaskIds: [canonicalTaskId],
            asOfDate: nowIso,
          },
          priority: 30,
          idempotencyKey: `job:risk-eval:task-${canonicalTaskId}:${bucket}`,
        });
      }
    });

    // 8. Immediate Risk Reevaluation (if requested)
    if (options.reevaluateRisks && this.riskEngine) {
      this.riskEngine.evaluateRisks({ asOfDate: nowIso, persist: true });
    }

    return {
      pageId: observation.pageId,
      canonicalTaskId,
      applied: true,
      changesApplied: diff.changes,
      conflict,
      auditEventId,
    };
  }

  /**
   * Conflict Detection Engine (Phase 5: Cases A-E).
   * Ensures that external changes safely interact with pending, approved, executing,
   * or verified actions without corrupting state or triggering blind compensating mutations.
   */
  private evaluateActionConflicts(
    canonicalTaskId: string,
    changes: ExternalTaskFieldChange[]
  ): ConflictEvaluation {
    const actions = this.actionRepo.getActions({ canonicalTaskId });

    if (actions.length === 0) {
      return {
        hasConflict: false,
        conflictType: "NONE",
        explanation: "No pending or historical actions associated with task.",
      };
    }

    let primaryConflict: ConflictEvaluation = {
      hasConflict: false,
      conflictType: "NONE",
      explanation: "No conflicting active actions.",
    };

    // Case B: External change while action(s) are PROPOSED or PENDING_APPROVAL
    const proposedActions = actions.filter((a) => a.status === "PROPOSED" || a.status === "PENDING_APPROVAL");
    for (const proposed of proposedActions) {
      const explanation = `Proposal invalidated: External Notion state changed on field(s) [${changes
        .map((c) => c.field)
        .join(", ")}] while proposal was awaiting review.`;

      this.actionRepo.markInvalidated(proposed.id, explanation);

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: proposed.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_INVALIDATED",
            fromState: proposed.status,
            toState: "INVALIDATED",
            action: "INVALIDATE_PROPOSAL_EXTERNAL_CHANGE",
            actorId: "NOTION_EXTERNAL",
            actorName: "External Notion User",
            authMethod: "SYSTEM",
            proposalVersion: proposed.version,
            proposalHash: proposed.proposalHash,
            success: true,
            details: { reason: explanation, changes },
          });
        } catch (auditErr: unknown) {
          throw new Error(`Audit ledger write failure during proposal invalidation: ${auditErr}`);
        }
      }

      if (!primaryConflict.hasConflict) {
        primaryConflict = {
          hasConflict: true,
          conflictType: "PROPOSED_ACTION_STALE",
          actionId: proposed.id,
          actionStatus: proposed.status,
          actionType: proposed.actionType,
          explanation,
        };
      }
    }

    // Case C: External change while action(s) are APPROVED or EXECUTION_PENDING but not executed
    const approvedActions = actions.filter((a) => a.status === "APPROVED" || a.status === "EXECUTION_PENDING");
    for (const approved of approvedActions) {
      const explanation = `Approval invalidated: External Notion state changed on field(s) [${changes
        .map((c) => c.field)
        .join(", ")}] after human approval was granted. Fresh approval is required.`;

      this.actionRepo.markReconciliationRequired(approved.id, explanation);

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: approved.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_RECONCILIATION_REQUIRED",
            fromState: approved.status,
            toState: "RECONCILIATION_REQUIRED",
            action: "INVALIDATE_APPROVAL_EXTERNAL_CHANGE",
            actorId: "NOTION_EXTERNAL",
            actorName: "External Notion User",
            authMethod: "SYSTEM",
            proposalVersion: approved.version,
            proposalHash: approved.proposalHash,
            success: true,
            details: { reason: explanation, changes },
          });
        } catch (auditErr: unknown) {
          throw new Error(`Audit ledger write failure during approval reconciliation requirement: ${auditErr}`);
        }
      }

      primaryConflict = {
        hasConflict: true,
        conflictType: "APPROVED_ACTION_INVALIDATED",
        actionId: approved.id,
        actionStatus: approved.status,
        actionType: approved.actionType,
        explanation,
      };
    }

    // Case D: External change during EXECUTING
    const executingActions = actions.filter((a) => a.status === "EXECUTING");
    for (const executing of executingActions) {
      const explanation = `Concurrent external change detected while action was executing. Action flagged for reconciliation.`;
      this.actionRepo.markReconciliationRequired(executing.id, explanation);

      if (this.auditLedger) {
        try {
          this.auditLedger.appendTransitionEvent({
            entityId: executing.id,
            entityType: "OPERATIONAL_ACTION",
            eventType: "ACTION_RECONCILIATION_REQUIRED",
            fromState: "EXECUTING",
            toState: "RECONCILIATION_REQUIRED",
            action: "FLAG_EXECUTING_DRIFT_EXTERNAL_CHANGE",
            actorId: "NOTION_EXTERNAL",
            actorName: "External Notion User",
            authMethod: "SYSTEM",
            proposalVersion: executing.version,
            proposalHash: executing.proposalHash,
            success: true,
            details: { reason: explanation, changes },
          });
        } catch (auditErr: unknown) {
          throw new Error(`Audit ledger write failure during executing action reconciliation flag: ${auditErr}`);
        }
      }

      primaryConflict = {
        hasConflict: true,
        conflictType: "EXECUTING_ACTION_DRIFT",
        actionId: executing.id,
        actionStatus: "EXECUTING",
        actionType: executing.actionType,
        explanation,
      };
    }

    // Case E: External change after action VERIFIED
    if (!primaryConflict.hasConflict) {
      const verified = actions.find((a) => a.status === "VERIFIED");
      if (verified) {
        return {
          hasConflict: false,
          conflictType: "POST_VERIFIED_SUBSEQUENT_CHANGE",
          actionId: verified.id,
          actionStatus: "VERIFIED",
          actionType: verified.actionType,
          explanation: "Subsequent external change observed after prior action was verified.",
        };
      }
    }

    return primaryConflict;
  }
}

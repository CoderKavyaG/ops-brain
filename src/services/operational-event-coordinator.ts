import type { SourceRepository } from "../storage/source-repository.js";
import type { JobRepository } from "../storage/job-repository.js";
import type { AuditLedger } from "../storage/audit-ledger.js";
import type { OperationalEvent } from "../contracts/background-jobs.js";

export class OperationalEventCoordinator {
  constructor(
    private readonly sourceRepo: SourceRepository,
    private readonly jobRepo: JobRepository,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Processes pending operational events in order, triggering appropriate downstream actions
   * while coalescing duplicates and avoiding re-evaluation storms.
   */
  async processPendingEvents(batchSize = 50): Promise<{
    processedCount: number;
    dispatchedJobsCount: number;
  }> {
    const events = this.sourceRepo.getUnprocessedEvents(batchSize);
    let processedCount = 0;
    let dispatchedJobsCount = 0;

    for (const evt of events) {
      await this.handleEvent(evt);
      this.sourceRepo.markEventProcessed(evt.id);
      processedCount++;
    }

    return { processedCount, dispatchedJobsCount };
  }

  private async handleEvent(evt: OperationalEvent): Promise<void> {
    switch (evt.eventType) {
      case "SOURCE_RECORD_DISCOVERED":
      case "SOURCE_RECORD_UPDATED": {
        // Enqueue Ingestion Job if not already enqueued
        const pageId = evt.payload.pageId as string;
        const sourceId = evt.payload.sourceId as string;
        const lastEditedTime = (evt.payload.lastEditedTime as string) ?? "init";

        if (pageId && sourceId) {
          const idempotencyKey = `job:ingest:${sourceId}:${pageId}:${lastEditedTime}`;
          this.jobRepo.enqueueJob({
            jobType: "MEETING_INGESTION",
            payload: {
              sourceId,
              pageId,
              lastEditedTime,
              sourceUrl: evt.payload.sourceUrl as string,
            },
            priority: 20,
            idempotencyKey,
            correlationId: `evt-${evt.id}`,
          });
        }
        break;
      }

      case "INGESTION_COMPLETED":
      case "TASK_STATE_CHANGED":
      case "DEPENDENCY_CHANGED":
      case "DECISION_UPDATED":
      case "GOAL_UPDATED": {
        // Coalesce into debounced risk re-evaluation
        const bucket = Math.floor(Date.now() / 10000);
        const idempotencyKey = `job:risk-eval:bucket-${bucket}`;

        this.jobRepo.enqueueJob({
          jobType: "RISK_REEVALUATION",
          payload: {
            triggerReason: `Triggered by ${evt.eventType} for ${evt.aggregateId}`,
            asOfDate: new Date().toISOString(),
          },
          priority: 30,
          idempotencyKey,
          correlationId: `evt-${evt.id}`,
        });
        break;
      }

      case "SOURCE_POLL_FAILED": {
        // Diagnostic audit log
        if (this.auditLedger) {
          try {
            this.auditLedger.appendTransitionEvent({
              entityId: evt.aggregateId,
              entityType: "MONITORED_SOURCE",
              eventType: "SOURCE_POLL_FAILED",
              fromState: "ACTIVE",
              toState: "CONFLICT",
              action: "SOURCE_POLL_FAILURE",
              actorId: "OPS_BRAIN_BACKGROUND_ENGINE",
              actorName: "Background Engine",
              authMethod: "SYSTEM",
              proposalVersion: 1,
              proposalHash: "N/A",
              success: false,
              errorMessage: evt.payload.error as string,
              details: evt.payload,
            });
          } catch {}
        }
        break;
      }

      default:
        break;
    }
  }
}

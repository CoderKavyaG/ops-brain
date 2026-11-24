import crypto from "crypto";
import type { CoordinationRepository } from "../storage/coordination-repository.js";
import type { NotificationOutbox, EnqueueResult } from "../notifications/outbox.js";
import type { NotificationService, NotificationResult } from "../notifications/types.js";
import type { OperationalNotification } from "../contracts/notification-policy.js";
import type { AuditLedger } from "../storage/audit-ledger.js";

export interface DispatchSummary {
  attempted: number;
  dispatched: number;
  suppressed: number;
  uncertain: number;
  failed: number;
  results: Array<{
    notificationId: string;
    dispatchKey: string;
    success: boolean;
    status: string;
    recipient: string;
  }>;
}

export class ProactiveDispatchService {
  constructor(
    private readonly coordinationRepo: CoordinationRepository,
    private readonly outbox: NotificationOutbox | null,
    private readonly notificationService: NotificationService,
    private readonly auditLedger: AuditLedger | null = null
  ) {}

  /**
   * Dispatches a single approved operational notification.
   */
  async dispatchNotification(
    notification: OperationalNotification,
    options: { asOfDate?: string; correlationId?: string } = {}
  ): Promise<{ success: boolean; status: string; error?: string }> {
    if (notification.status !== "APPROVED") {
      return {
        success: false,
        status: notification.status,
        error: `Notification ${notification.id} is not APPROVED (status: ${notification.status}); cannot dispatch.`,
      };
    }

    const dispatchKey = `op-notif:${notification.id}:${notification.fingerprint}`;
    const asOfTime = options.asOfDate ?? new Date().toISOString();

    // Audit proposal / approval before dispatch if not yet audited
    if (this.auditLedger) {
      try {
        this.auditLedger.appendTransitionEvent({
          entityId: notification.id,
          entityType: "OPERATIONAL_NOTIFICATION",
          eventType: "NOTIFICATION_DISPATCH_ATTEMPTED",
          fromState: "READY_FOR_APPROVAL",
          toState: "ACTIVE",
          action: "DISPATCH_NOTIFICATION",
          actorId: "OPS_BRAIN_DISPATCHER",
          actorName: "Dispatcher",
          authMethod: "SYSTEM",
          proposalVersion: 1,
          proposalHash: notification.fingerprint,
          success: true,
          correlationId: options.correlationId ?? notification.correlationId ?? undefined,
          details: {
            eventType: notification.eventType,
            recipientId: notification.recipientId,
            severity: notification.severity,
            dispatchKey,
          },
        });
      } catch (err: unknown) {
        return {
          success: false,
          status: "FAILED",
          error: `Audit ledger write failure during dispatch initiation: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    // 1. Durable Outbox Enqueue and Atomic Locking
    if (this.outbox) {
      const enqueueRes = this.outbox.enqueue({
        dispatchKey,
        taskId: notification.entityId ?? notification.riskId ?? "OP_NOTIF",
        channel: notification.channel,
        recipientId: notification.recipientId,
        notificationType: notification.eventType,
        payload: {
          notificationId: notification.id,
          title: notification.title,
          message: notification.messageText,
          severity: notification.severity,
        },
      });

      if (enqueueRes.action === "ALREADY_SENT") {
        this.coordinationRepo.markDispatched(notification.id, dispatchKey, asOfTime);
        return {
          success: true,
          status: "ALREADY_SENT",
        };
      }

      if (enqueueRes.action === "DELIVERY_UNCERTAIN") {
        return {
          success: false,
          status: "DELIVERY_UNCERTAIN",
          error: "Previous delivery was uncertain; automatic resend suppressed.",
        };
      }

      if (enqueueRes.action === "ALREADY_PROCESSING") {
        return {
          success: false,
          status: "ALREADY_PROCESSING",
          error: "Notification is currently claimed by another active worker.",
        };
      }

      const claimToken = `worker-${crypto.randomUUID()}`;
      const claimed = this.outbox.claim(dispatchKey, claimToken);
      if (!claimed) {
        return {
          success: false,
          status: "CLAIM_FAILED",
          error: "Could not acquire atomic claim lock on outbox dispatch.",
        };
      }
    }

    // 2. Transport Delivery
    try {
      const deliveryPayload = {
        taskId: notification.entityId ?? notification.riskId ?? notification.id,
        title: notification.title,
        evidenceQuote: notification.messageText,
        assignedTeammateId: notification.recipientId,
        assignedTeammateName: notification.recipientName ?? notification.recipientId,
        dueDate: null,
        projectId: null,
        reasonCreated: `Operational alert (${notification.severity})`,
        notionPageUrl: `https://notion.so/ops-brain/risk/${notification.riskId ?? "alert"}`,
        proposalVersion: 1,
        meetingId: "ops-brain-risk-engine",
      };

      const result: NotificationResult = await this.notificationService.sendTaskNotification(deliveryPayload);

      if (result.success) {
        if (this.outbox) {
          this.outbox.markSent(dispatchKey, {
            deliveredAt: asOfTime,
            responseMetadata: { channel: notification.channel, recipient: notification.recipientId },
          });
        }
        this.coordinationRepo.markDispatched(notification.id, dispatchKey, asOfTime);

        if (this.auditLedger) {
          try {
            this.auditLedger.appendTransitionEvent({
              entityId: notification.id,
              entityType: "OPERATIONAL_NOTIFICATION",
              eventType: "NOTIFICATION_DISPATCHED",
              fromState: "ACTIVE",
              toState: "ACTIVE",
              action: "MARK_DISPATCHED",
              actorId: "OPS_BRAIN_DISPATCHER",
              actorName: "Dispatcher",
              authMethod: "SYSTEM",
              proposalVersion: 1,
              proposalHash: notification.fingerprint,
              success: true,
              correlationId: options.correlationId ?? notification.correlationId ?? undefined,
              details: { dispatchKey, recipientId: notification.recipientId },
            });
          } catch (err: unknown) {
            return {
              success: false,
              status: "AUDIT_FAILED",
              error: `Notification delivered but audit recording failed: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }

        return { success: true, status: "DISPATCHED" };
      } else {
        if (this.outbox) {
          if (result.error?.includes("DELIVERY_UNCERTAIN")) {
            this.outbox.markDeliveryUncertain(dispatchKey, {
              errorMessage: result.error ?? "Transport uncertainty",
            });
            return { success: false, status: "DELIVERY_UNCERTAIN", error: result.error };
          } else {
            this.outbox.markFailed(dispatchKey, {
              errorMessage: result.error ?? result.statusMessage ?? "Delivery rejected",
            });
          }
        }
        return { success: false, status: "FAILED", error: result.error ?? result.statusMessage };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.outbox) {
        this.outbox.markDeliveryUncertain(dispatchKey, {
          errorMessage: `Transport exception: ${msg}`,
        });
      }
      return { success: false, status: "DELIVERY_UNCERTAIN", error: msg };
    }
  }

  /**
   * Dispatches all currently approved notifications in the repository.
   */
  async dispatchApproved(options: { asOfDate?: string; correlationId?: string } = {}): Promise<DispatchSummary> {
    const approvedNotifs = this.coordinationRepo.getNotifications({ status: "APPROVED" });

    const summary: DispatchSummary = {
      attempted: approvedNotifs.length,
      dispatched: 0,
      suppressed: 0,
      uncertain: 0,
      failed: 0,
      results: [],
    };

    for (const notif of approvedNotifs) {
      const dispatchKey = `op-notif:${notif.id}:${notif.fingerprint}`;
      const outcome = await this.dispatchNotification(notif, options);

      if (outcome.success) {
        summary.dispatched++;
      } else if (outcome.status === "DELIVERY_UNCERTAIN") {
        summary.uncertain++;
      } else if (outcome.status === "ALREADY_SENT") {
        summary.suppressed++;
      } else {
        summary.failed++;
      }

      summary.results.push({
        notificationId: notif.id,
        dispatchKey,
        success: outcome.success,
        status: outcome.status,
        recipient: notif.recipientId,
      });
    }

    return summary;
  }
}

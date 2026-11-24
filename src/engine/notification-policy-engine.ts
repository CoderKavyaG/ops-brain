import crypto from "crypto";
import type { RiskAssessment, RiskSeverity } from "../contracts/risk-engine.js";
import type {
  NotificationEventType,
  NotificationPolicyConfig,
  OperationalNotification,
} from "../contracts/notification-policy.js";
import { NotificationPolicyConfigSchema } from "../contracts/notification-policy.js";
import type { CoordinationRepository } from "../storage/coordination-repository.js";
import type { OperationalMemory } from "../storage/operational-memory.js";
import {
  formatCriticalRiskAlert,
  formatHighPriorityAlert,
  escapeSlackMrkdwn,
} from "../notifications/slack-formatter.js";

export interface RecipientResolution {
  recipientId: string;
  recipientName: string;
  channel: "SLACK" | "CONSOLE";
  routingError?: string;
}

export type PolicyEvaluationAction =
  | "APPROVED"
  | "PROPOSED"
  | "PENDING_APPROVAL"
  | "SUPPRESSED"
  | "INELIGIBLE_SEVERITY"
  | "CATEGORY_DISABLED"
  | "ROUTING_FAILED";

export interface PolicyEvaluationResult {
  action: PolicyEvaluationAction;
  notification?: OperationalNotification;
  suppressionReason?: string;
  recipient?: RecipientResolution;
}

const SEVERITY_RANK: Record<RiskSeverity, number> = {
  INFO: 1,
  LOW: 2,
  MEDIUM: 3,
  HIGH: 4,
  CRITICAL: 5,
};

export class NotificationPolicyEngine {
  private readonly config: NotificationPolicyConfig;

  constructor(
    config: Partial<NotificationPolicyConfig> = {},
    private readonly coordinationRepo: CoordinationRepository,
    private readonly operationalMemory: OperationalMemory | null = null,
    private readonly teamDirectory: Array<{ id: string; name: string }> = []
  ) {
    this.config = NotificationPolicyConfigSchema.parse(config);
  }

  getConfig(): NotificationPolicyConfig {
    return this.config;
  }

  /**
   * Deterministically computes a unique fingerprint for a notification attempt.
   */
  computeFingerprint(params: {
    eventType: NotificationEventType;
    riskId: string;
    recipientId: string;
    severity: RiskSeverity;
    stateHash: string;
  }): string {
    const raw = `${params.eventType}:${params.riskId}:${params.recipientId}:${params.severity}:${params.stateHash}:${this.config.version}`;
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
  }

  /**
   * Resolves the appropriate recipient for a given risk assessment.
   */
  resolveRecipient(risk: RiskAssessment): RecipientResolution {
    // 1. Task-associated risks: resolve primary owner or co-owner
    if (risk.entityType === "TASK" && this.operationalMemory) {
      const task = this.operationalMemory.getCanonicalTaskById(risk.entityId);
      if (task) {
        const ownerId = task.primaryOwnerId || task.coOwnerIds?.[0];
        if (ownerId) {
          const member = this.teamDirectory.find((m) => m.id === ownerId);
          return {
            recipientId: ownerId,
            recipientName: member?.name ?? ownerId,
            channel: "SLACK",
          };
        }
      }
    }

    // 2. Goal-associated risks: route to fallback or channel
    if (risk.entityType === "GOAL") {
      if (this.config.defaultFallbackChannel) {
        return {
          recipientId: this.config.defaultFallbackChannel,
          recipientName: "Ops Leadership Channel",
          channel: "SLACK",
        };
      }
    }

    // 3. Fallback to channel or default routing
    if (this.config.defaultFallbackChannel) {
      return {
        recipientId: this.config.defaultFallbackChannel,
        recipientName: "Ops Leadership Channel",
        channel: "SLACK",
      };
    }

    return {
      recipientId: "",
      recipientName: "Unresolved",
      channel: "SLACK",
      routingError: `ROUTING_FAILED: Cannot resolve accountable recipient for risk ${risk.id} (${risk.entityType}:${risk.entityId}).`,
    };
  }

  /**
   * Checks whether the given date falls within configured quiet hours.
   */
  isQuietHours(date: Date): boolean {
    if (!this.config.quietHours.enabled) return false;

    let hour = date.getUTCHours();
    try {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: this.config.quietHours.timezone,
        hour: "numeric",
        hourCycle: "h23",
      });
      const parts = formatter.formatToParts(date);
      const hourPart = parts.find((p) => p.type === "hour");
      if (hourPart) {
        hour = parseInt(hourPart.value, 10);
      }
    } catch {
      // Fallback to UTC if timezone is invalid
      hour = date.getUTCHours();
    }

    const { startHour, endHour } = this.config.quietHours;
    if (startHour > endHour) {
      return hour >= startHour || hour < endHour;
    } else {
      return hour >= startHour && hour < endHour;
    }
  }

  /**
   * Maps a RiskAssessment to a specific NotificationEventType.
   */
  mapRiskToEventType(risk: RiskAssessment): NotificationEventType {
    if (risk.status === "RESOLVED") return "RISK_RESOLVED";
    if (risk.severity === "CRITICAL") return "NEW_CRITICAL_RISK";
    switch (risk.riskType) {
      case "BLOCKER_CASCADE":
        return "BLOCKER_CASCADE";
      case "OVERDUE_COMMITMENT":
        return "OVERDUE_COMMITMENT";
      case "DEADLINE_RISK":
        return "DEADLINE_APPROACHING";
      case "DECISION_CONFLICT":
        return "DECISION_CONFLICT";
      case "UNOWNED_WORK":
        return "OWNERSHIP_GAP";
      case "GOAL_DRIFT":
        return "GOAL_DRIFT";
      case "WORKLOAD_COLLISION":
        return "WORKLOAD_COLLISION";
      default:
        return "NEW_HIGH_RISK";
    }
  }

  /**
   * Evaluates a risk assessment against policy rules to determine if a notification
   * should be proposed, approved, or suppressed.
   */
  evaluateRisk(
    risk: RiskAssessment,
    options: { asOfDate?: string; correlationId?: string } = {}
  ): PolicyEvaluationResult {
    const asOfTime = options.asOfDate ? new Date(options.asOfDate) : new Date();
    const eventType = this.mapRiskToEventType(risk);

    // 1. Severity filter: Does it meet the minimum standalone alert threshold?
    const riskSeverityRank = SEVERITY_RANK[risk.severity] ?? 0;
    const minSeverityRank = SEVERITY_RANK[this.config.minAlertSeverity] ?? 4;
    if (riskSeverityRank < minSeverityRank) {
      return {
        action: "INELIGIBLE_SEVERITY",
        suppressionReason: `Severity ${risk.severity} is below standalone alert threshold (${this.config.minAlertSeverity}); deferred to digest.`,
      };
    }

    // 2. Category filter: Is this event category enabled?
    if (!this.config.enabledCategories.includes(eventType)) {
      return {
        action: "CATEGORY_DISABLED",
        suppressionReason: `Notification category ${eventType} is disabled in policy.`,
      };
    }

    // 3. Recipient resolution
    const recipient = this.resolveRecipient(risk);
    if (recipient.routingError || !recipient.recipientId) {
      return {
        action: "ROUTING_FAILED",
        suppressionReason: recipient.routingError ?? "No recipient ID resolved.",
        recipient,
      };
    }

    // 4. Noise Control: Check if risk has already been acknowledged by a human
    const isAcknowledged = this.coordinationRepo.isRiskAcknowledged(risk.id);
    if (isAcknowledged && risk.severity !== "CRITICAL") {
      return {
        action: "SUPPRESSED",
        suppressionReason: `Risk ${risk.id} was acknowledged by a team member; routine notifications suppressed.`,
        recipient,
      };
    }

    // 5. Deduplication: Compute stable fingerprint
    const taskIdsStr = (risk.affectedTaskIds ?? []).slice().sort().join(",");
    const stateHash = `${risk.severity}:${risk.status}:${taskIdsStr}`;
    const fingerprint = this.computeFingerprint({
      eventType,
      riskId: risk.id,
      recipientId: recipient.recipientId,
      severity: risk.severity,
      stateHash,
    });

    const existing = this.coordinationRepo.getNotificationByFingerprint(fingerprint);
    if (existing) {
      const activeStates = ["PROPOSED", "PENDING_APPROVAL", "APPROVED", "DISPATCH_PENDING", "DISPATCHED"];
      if (activeStates.includes(existing.status)) {
        return {
          action: "SUPPRESSED",
          suppressionReason: `ALREADY_NOTIFIED: Notification with fingerprint ${fingerprint} is already ${existing.status}.`,
          recipient,
        };
      }
    }

    // 6. Quiet Hours Filter
    const inQuietHours = this.isQuietHours(asOfTime);
    if (inQuietHours) {
      const allowBypass = risk.severity === "CRITICAL" && this.config.quietHours.allowCriticalBypass;
      if (!allowBypass) {
        return {
          action: "SUPPRESSED",
          suppressionReason: `QUIET_HOURS_ACTIVE: Notifications suppressed during quiet hours (${this.config.quietHours.startHour}:00 - ${this.config.quietHours.endHour}:00).`,
          recipient,
        };
      }
    }

    // 7. Rate Limiting Filter: Check recent dispatches in the last hour
    const oneHourAgo = new Date(asOfTime.getTime() - 60 * 60 * 1000).toISOString();
    const recentNotifs = this.coordinationRepo.getNotifications({
      status: "DISPATCHED",
      recipientId: recipient.recipientId,
    }).filter((n) => n.createdAt >= oneHourAgo);

    if (recentNotifs.length >= this.config.maxNotificationsPerHour && risk.severity !== "CRITICAL") {
      return {
        action: "SUPPRESSED",
        suppressionReason: `RATE_LIMIT_EXCEEDED: Hourly notification limit (${this.config.maxNotificationsPerHour}/hr) reached for ${recipient.recipientId}.`,
        recipient,
      };
    }

    // 8. Format Message
    const formatted =
      risk.severity === "CRITICAL"
        ? formatCriticalRiskAlert(risk, recipient.recipientName)
        : formatHighPriorityAlert(risk, recipient.recipientName);

    // 9. Lifecycle Approval Assignment
    let initialStatus: "APPROVED" | "PENDING_APPROVAL" = "PENDING_APPROVAL";
    if (risk.severity === "CRITICAL" && this.config.autoApproveCritical) {
      initialStatus = "APPROVED";
    } else if (risk.severity === "HIGH" && this.config.autoApproveHigh) {
      initialStatus = "APPROVED";
    }

    const created = this.coordinationRepo.proposeNotification({
      eventType,
      riskId: risk.id,
      entityId: risk.entityId,
      recipientId: recipient.recipientId,
      channel: recipient.channel,
      severity: risk.severity,
      title: risk.explanation,
      messageText: formatted.text,
      blocksJson: formatted.blocks ? JSON.stringify(formatted.blocks) : null,
      fingerprint,
      policyVersion: this.config.version,
      status: initialStatus,
      createdAt: asOfTime.toISOString(),
      correlationId: options.correlationId ?? null,
    });

    return {
      action: initialStatus === "APPROVED" ? "APPROVED" : "PENDING_APPROVAL",
      notification: created,
      recipient,
    };
  }

  /**
   * Evaluates a batch of risk assessments.
   */
  evaluateBatch(
    risks: RiskAssessment[],
    options: { asOfDate?: string; correlationId?: string } = {}
  ): {
    evaluated: number;
    approved: OperationalNotification[];
    pendingApproval: OperationalNotification[];
    suppressed: Array<{ riskId: string; reason: string }>;
    routingFailures: Array<{ riskId: string; reason: string }>;
  } {
    const approved: OperationalNotification[] = [];
    const pendingApproval: OperationalNotification[] = [];
    const suppressed: Array<{ riskId: string; reason: string }> = [];
    const routingFailures: Array<{ riskId: string; reason: string }> = [];

    for (const r of risks) {
      const res = this.evaluateRisk(r, options);
      if (res.action === "APPROVED" && res.notification) {
        approved.push(res.notification);
      } else if (res.action === "PENDING_APPROVAL" && res.notification) {
        pendingApproval.push(res.notification);
      } else if (res.action === "ROUTING_FAILED") {
        routingFailures.push({ riskId: r.id, reason: res.suppressionReason ?? "Routing failed" });
      } else if (res.suppressionReason) {
        suppressed.push({ riskId: r.id, reason: res.suppressionReason });
      }
    }

    return {
      evaluated: risks.length,
      approved,
      pendingApproval,
      suppressed,
      routingFailures,
    };
  }
}

import crypto from "crypto";
import type { CoordinationRepository } from "../storage/coordination-repository.js";
import type { RiskRepository } from "../storage/risk-repository.js";
import type { NotificationPolicyConfig, OperationalNotification } from "../contracts/notification-policy.js";
import { formatDigestMessage } from "../notifications/slack-formatter.js";

export interface GenerateDigestOptions {
  asOfDate?: string;
  recipientId?: string;
  channel?: "SLACK" | "CONSOLE";
  force?: boolean;
  correlationId?: string;
}

export class ScheduledDigestService {
  constructor(
    private readonly coordinationRepo: CoordinationRepository,
    private readonly riskRepo: RiskRepository,
    private readonly policyConfig: NotificationPolicyConfig
  ) {}

  /**
   * Generates a scheduled operational digest if one has not already been generated for the target date.
   */
  async generateDigest(
    options: GenerateDigestOptions = {}
  ): Promise<{ generated: boolean; notification?: OperationalNotification; reason?: string }> {
    const asOfTime = options.asOfDate ? new Date(options.asOfDate) : new Date();
    const asOfIso = asOfTime.toISOString();
    const timezone = this.policyConfig.quietHours?.timezone || "UTC";
    let asOfDay: string;
    try {
      asOfDay = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(asOfTime);
    } catch {
      asOfDay = asOfIso.split("T")[0];
    }

    const recipientId = options.recipientId ?? this.policyConfig.defaultFallbackChannel ?? "C_OPS_ALERTS";
    const channel = options.channel ?? "SLACK";

    // 1. Idempotency Check: Was a digest already generated for this calendar date?
    if (!options.force) {
      const priorState = this.coordinationRepo.getLatestDigestState("DAILY_DIGEST");
      if (priorState) {
        let priorDay: string;
        try {
          priorDay = new Intl.DateTimeFormat("en-CA", {
            timeZone: timezone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date(priorState.lastGeneratedAt));
        } catch {
          priorDay = priorState.lastGeneratedAt.split("T")[0];
        }
        if (priorDay === asOfDay) {
          return {
            generated: false,
            reason: `DIGEST_ALREADY_GENERATED: Daily digest for ${asOfDay} already exists (generated at ${priorState.lastGeneratedAt}).`,
          };
        }
      }
    }

    // 2. Aggregate active risks
    const activeRisks = this.riskRepo.getActiveRisks();
    const criticalRisks = activeRisks.filter((r) => r.severity === "CRITICAL");
    const highRisks = activeRisks.filter((r) => r.severity === "HIGH");
    const blockerCount = activeRisks.filter(
      (r) => r.riskType === "BLOCKER_CASCADE" || r.riskType === "BLOCKED_TASK"
    ).length;
    const upcomingCount = activeRisks.filter((r) => r.riskType === "DEADLINE_RISK").length;

    // Collect top recommended actions
    const topRecs: string[] = [];
    for (const r of [...criticalRisks, ...highRisks]) {
      if (r.recommendedAction && !topRecs.includes(r.recommendedAction)) {
        topRecs.push(r.recommendedAction);
      }
      if (topRecs.length >= 5) break;
    }

    // 3. Format message
    const formatted = formatDigestMessage({
      title: "Ops Brain Daily Operational Intelligence Digest",
      asOfDate: asOfIso,
      criticalRisks,
      highRisks,
      blockerCount,
      upcomingCount,
      topRecommendations: topRecs,
    });

    const fingerprint = crypto
      .createHash("sha256")
      .update(`DIGEST:${asOfDay}:${recipientId}:${criticalRisks.length}:${highRisks.length}`)
      .digest("hex")
      .slice(0, 32);

    const initialStatus = this.policyConfig.autoApproveDigest ? "APPROVED" : "PENDING_APPROVAL";

    // 4. Propose / Record Notification
    const notif = this.coordinationRepo.proposeNotification({
      eventType: "DIGEST_BRIEFING",
      riskId: null,
      entityId: `digest-${asOfDay}`,
      recipientId,
      channel,
      severity: criticalRisks.length > 0 ? "CRITICAL" : highRisks.length > 0 ? "HIGH" : "INFO",
      title: `Daily Operational Digest (${asOfDay})`,
      messageText: formatted.text,
      blocksJson: formatted.blocks ? JSON.stringify(formatted.blocks) : null,
      fingerprint,
      policyVersion: this.policyConfig.version,
      status: initialStatus,
      createdAt: asOfIso,
      correlationId: options.correlationId ?? null,
    });

    // 5. Checkpoint scheduled digest state
    this.coordinationRepo.recordDigestState({
      digestType: "DAILY_DIGEST",
      channel,
      recipientId,
      lastGeneratedAt: asOfIso,
      summaryJson: JSON.stringify({
        criticalCount: criticalRisks.length,
        highCount: highRisks.length,
        totalActive: activeRisks.length,
      }),
    });

    return {
      generated: true,
      notification: notif,
    };
  }
}

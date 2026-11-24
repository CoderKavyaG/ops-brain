import crypto from "crypto";
import type { RiskAssessment } from "../contracts/risk-engine.js";
import type { RiskEscalation, OperationalNotification, NotificationPolicyConfig } from "../contracts/notification-policy.js";
import type { CoordinationRepository } from "../storage/coordination-repository.js";
import type { RiskRepository } from "../storage/risk-repository.js";
import type { OperationalMemory } from "../storage/operational-memory.js";
import { formatEscalationAlert } from "../notifications/slack-formatter.js";

export interface EscalationEvaluationResult {
  evaluatedCount: number;
  escalatedCount: number;
  suppressedCount: number;
  escalations: Array<{
    riskId: string;
    level: number;
    reason: string;
    recipientId: string;
    notification?: OperationalNotification;
    suppressedReason?: string;
  }>;
}

export class EscalationEngine {
  constructor(
    private readonly coordinationRepo: CoordinationRepository,
    private readonly riskRepo: RiskRepository,
    private readonly operationalMemory: OperationalMemory | null,
    private readonly policyConfig: NotificationPolicyConfig,
    private readonly teamDirectory: Array<{ id: string; name: string }> = []
  ) {}

  /**
   * Evaluates active risks for required escalations based on aging, lack of acknowledgement,
   * or persistent blocker conditions.
   */
  evaluateEscalations(options: { asOfDate?: string; correlationId?: string } = {}): EscalationEvaluationResult {
    const asOfTime = options.asOfDate ? new Date(options.asOfDate) : new Date();
    const activeRisks = this.riskRepo.getActiveRisks();

    const result: EscalationEvaluationResult = {
      evaluatedCount: activeRisks.length,
      escalatedCount: 0,
      suppressedCount: 0,
      escalations: [],
    };

    const cooldownMs = this.policyConfig.escalationCooldownHours * 60 * 60 * 1000;

    for (const risk of activeRisks) {
      // 1. Only escalate active risks
      if (risk.status !== "OPEN") {
        continue;
      }

      // 2. Check if risk has been acknowledged
      const isAcknowledged = this.coordinationRepo.isRiskAcknowledged(risk.id);
      if (isAcknowledged) {
        continue;
      }

      // Check age since detection
      const detectedTime = new Date(risk.firstDetectedAt).getTime();
      const ageHours = (asOfTime.getTime() - detectedTime) / (60 * 60 * 1000);

      // Eligibility conditions for escalation:
      // Condition A: Critical risk unacknowledged after 24h
      // Condition B: Blocker cascade or Overdue high risk unaddressed after 48h
      let eligible = false;
      let reason = "";

      if (risk.severity === "CRITICAL" && ageHours >= 24) {
        eligible = true;
        reason = `Critical risk unacknowledged for ${Math.floor(ageHours)} hours.`;
      } else if (risk.riskType === "BLOCKER_CASCADE" && ageHours >= 48) {
        eligible = true;
        reason = `Root blocker cascade unresolved for ${Math.floor(ageHours)} hours.`;
      } else if (risk.riskType === "OVERDUE_COMMITMENT" && risk.severity === "HIGH" && ageHours >= 48) {
        eligible = true;
        reason = `High-severity commitment overdue and unaddressed for ${Math.floor(ageHours)} hours.`;
      }

      if (!eligible) {
        continue;
      }

      // 3. Inspect existing escalation history for this risk
      const priorEscalations = this.coordinationRepo.getEscalationsForRisk(risk.id);
      const latestEscalation = priorEscalations[priorEscalations.length - 1];

      let targetLevel = 1;
      if (latestEscalation) {
        const lastEscTime = new Date(latestEscalation.escalatedAt).getTime();
        const timeSinceLastEsc = asOfTime.getTime() - lastEscTime;

        // Escalation storm prevention: respect cooldown
        if (timeSinceLastEsc < cooldownMs) {
          result.suppressedCount++;
          result.escalations.push({
            riskId: risk.id,
            level: latestEscalation.escalationLevel,
            reason,
            recipientId: latestEscalation.recipientId,
            suppressedReason: `ESCALATION_COOLDOWN_ACTIVE: Last escalated ${Math.floor(timeSinceLastEsc / (60 * 60 * 1000))}h ago; cooldown is ${this.policyConfig.escalationCooldownHours}h.`,
          });
          continue;
        }

        // Bounded levels (1 -> 2 -> 3 max)
        if (latestEscalation.escalationLevel >= 3) {
          result.suppressedCount++;
          result.escalations.push({
            riskId: risk.id,
            level: 3,
            reason,
            recipientId: latestEscalation.recipientId,
            suppressedReason: "MAX_ESCALATION_LEVEL_REACHED: Risk has already reached Level 3 (maximum escalation).",
          });
          continue;
        }

        targetLevel = latestEscalation.escalationLevel + 1;
      }

      // 4. Resolve Escalation Recipient based on Level
      let recipientId = this.policyConfig.defaultFallbackChannel ?? "C_OPS_ALERTS";
      let recipientName = "Ops Leadership";

      if (targetLevel === 1) {
        // Level 1: Direct owner reminder
        if (risk.entityType === "TASK" && this.operationalMemory) {
          const task = this.operationalMemory.getCanonicalTaskById(risk.entityId);
          if (task?.primaryOwnerId) {
            recipientId = task.primaryOwnerId;
            const member = this.teamDirectory.find((m) => m.id === task.primaryOwnerId);
            recipientName = member?.name ?? task.primaryOwnerId;
          }
        }
      } else if (targetLevel === 2) {
        // Level 2: Project Owner / Team Lead
        recipientId = "usr-lead";
        recipientName = "Project Operations Lead";
      } else {
        // Level 3: Leadership channel
        recipientId = this.policyConfig.defaultFallbackChannel ?? "C_OPS_LEADERSHIP";
        recipientName = "Executive Leadership";
      }

      // 5. Record Escalation in persistent repository
      this.coordinationRepo.recordEscalation({
        riskId: risk.id,
        escalationLevel: targetLevel,
        reason,
        recipientId,
        status: "ESCALATED",
        escalatedAt: asOfTime.toISOString(),
      });

      // 6. Propose Escalation Notification
      const formatted = formatEscalationAlert(risk, targetLevel, reason, recipientName);
      const fingerprint = crypto
        .createHash("sha256")
        .update(`ESC:${risk.id}:L${targetLevel}:${recipientId}`)
        .digest("hex")
        .slice(0, 32);

      const notif = this.coordinationRepo.proposeNotification({
        eventType: "ESCALATION_REMINDER",
        riskId: risk.id,
        entityId: risk.entityId,
        recipientId,
        channel: "SLACK",
        severity: "CRITICAL",
        title: `[ESCALATION L${targetLevel}] ${risk.explanation}`,
        messageText: formatted.text,
        blocksJson: null,
        fingerprint,
        policyVersion: this.policyConfig.version,
        status: this.policyConfig.autoApproveCritical ? "APPROVED" : "PENDING_APPROVAL",
        createdAt: asOfTime.toISOString(),
        correlationId: options.correlationId ?? null,
      });

      result.escalatedCount++;
      result.escalations.push({
        riskId: risk.id,
        level: targetLevel,
        reason,
        recipientId,
        notification: notif,
      });
    }

    return result;
  }
}

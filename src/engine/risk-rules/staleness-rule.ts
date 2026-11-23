import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";

export interface StalenessConfig {
  staleDaysThreshold: number; // default: 7 days
  prolongedDaysThreshold: number; // default: 14 days
}

export function evaluateStalenessRisks(
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory,
  config: StalenessConfig = { staleDaysThreshold: 7, prolongedDaysThreshold: 14 }
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  for (const task of tasks) {
    if (task.status === "COMPLETED" || task.status === "CANCELLED" || task.status === "SUPERSEDED") {
      continue;
    }

    const lastObservedTime = new Date(task.lastObservedAt).getTime();
    if (isNaN(lastObservedTime)) continue;

    const daysSinceObservation = Math.max(0, Math.floor((asOfTime - lastObservedTime) / (24 * 60 * 60 * 1000)));
    if (daysSinceObservation < config.staleDaysThreshold) continue;

    const history = memory.getTaskHistory(task.id);
    const observationLinks = memory.getProposalsForCanonicalTask(task.id);

    let stalenessPattern: "NEVER_UPDATED_APPROACHING_DEADLINE" | "PROLONGED_INACTIVITY" | "REPEATED_WITHOUT_PROGRESS" = "PROLONGED_INACTIVITY";
    let severity: RiskAssessment["severity"] = "LOW";
    let score = 40;

    let daysUntilDue = Infinity;
    if (task.dueDate) {
      const dueTime = new Date(task.dueDate).getTime();
      if (!isNaN(dueTime)) {
        daysUntilDue = Math.floor((dueTime - asOfTime) / (24 * 60 * 60 * 1000));
      }
    }

    if (daysUntilDue >= 0 && daysUntilDue <= 3) {
      stalenessPattern = "NEVER_UPDATED_APPROACHING_DEADLINE";
      severity = "HIGH";
      score = 75;
    } else if (daysSinceObservation >= config.prolongedDaysThreshold) {
      stalenessPattern = "PROLONGED_INACTIVITY";
      severity = "MEDIUM";
      score = 60;
    } else if (observationLinks.length >= 3 && history.length <= 1) {
      stalenessPattern = "REPEATED_WITHOUT_PROGRESS";
      severity = "MEDIUM";
      score = 55;
    }

    const owner = task.primaryOwnerId ? memory.getPersonById(task.primaryOwnerId) : null;
    const ownerName = owner?.displayName ?? "Unassigned";

    const riskId = `risk-stale-${crypto.createHash("sha256").update(task.id).digest("hex").slice(0, 10)}`;

    risks.push({
      id: riskId,
      riskType: "STALE_COMMITMENT",
      entityType: "TASK",
      entityId: task.id,
      affectedTaskIds: [task.id],
      affectedProjectIds: task.projectId ? [task.projectId] : [],
      affectedGoalIds: [],
      severity,
      confidence: "MEDIUM", // Note: Staleness reflects lack of recent confirmation, not certain failure
      score,
      status: "OPEN",
      acknowledgedAt: null,
      acknowledgedBy: null,
      mitigationOwnerId: null,
      mitigationNotes: null,
      dismissedReason: null,
      dismissedAt: null,
      dismissedBy: null,
      firstDetectedAt: asOfDateIso,
      lastObservedAt: asOfDateIso,
      resolvedAt: null,
      evidenceQuote: null,
      explanation: `Stale commitment (${stalenessPattern}): Task '${task.title}' (owner: ${ownerName}) has had no updates or meeting confirmations for ${daysSinceObservation} days. Due date: ${task.dueDate ?? "unset"}.`,
      impactSummary: `Lack of recent operational updates creates blind spots. Task may be blocked, neglected, or completed without notification.`,
      recommendedAction: `Ask ${ownerName} for a quick status update to confirm whether '${task.title}' is on track or requires assistance.`,
      rootCauseRiskId: null,
      ruleId: "RULE_STALENESS_05",
      ruleVersion: "1.0",
      detectionContext: {
        daysSinceObservation,
        stalenessPattern,
        observationCount: observationLinks.length,
        historyCount: history.length,
        dueDate: task.dueDate,
      },
    });
  }

  return risks;
}

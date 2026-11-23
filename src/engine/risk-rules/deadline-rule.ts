import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";

export interface DeadlineWarningConfig {
  criticalHours: number; // default: 24h
  highDays: number; // default: 3 days
  mediumDays: number; // default: 7 days
}

export function evaluateDeadlineRisks(
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory,
  config: DeadlineWarningConfig = { criticalHours: 24, highDays: 3, mediumDays: 7 }
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  for (const task of tasks) {
    if (task.status === "COMPLETED" || task.status === "CANCELLED" || task.status === "SUPERSEDED") {
      continue;
    }
    if (!task.dueDate) continue;

    const dueTime = new Date(task.dueDate).getTime();
    if (isNaN(dueTime) || dueTime < asOfTime) continue; // Past due handled by overdue rule

    const msUntilDue = dueTime - asOfTime;
    const hoursUntilDue = Math.max(0, Math.floor(msUntilDue / (60 * 60 * 1000)));
    const daysUntilDue = Math.max(0, Math.floor(msUntilDue / (24 * 60 * 60 * 1000)));

    let severity: RiskAssessment["severity"] | null = null;
    let score = 30;

    if (hoursUntilDue <= config.criticalHours) {
      severity = task.status === "BLOCKED" || !task.primaryOwnerId ? "CRITICAL" : "HIGH";
      score = severity === "CRITICAL" ? 90 : 75;
    } else if (daysUntilDue <= config.highDays) {
      severity = task.status === "BLOCKED" ? "HIGH" : "MEDIUM";
      score = severity === "HIGH" ? 70 : 55;
    } else if (daysUntilDue <= config.mediumDays) {
      severity = "LOW";
      score = 35;
    }

    if (severity) {
      const owner = task.primaryOwnerId ? memory.getPersonById(task.primaryOwnerId) : null;
      const ownerName = owner?.displayName ?? "Unassigned";
      const project = task.projectId ? memory.getProjectById(task.projectId) : null;
      const projectName = project?.name ?? "No Project";

      const riskId = `risk-deadline-${crypto.createHash("sha256").update(task.id).digest("hex").slice(0, 10)}`;

      risks.push({
        id: riskId,
        riskType: "DEADLINE_RISK",
        entityType: "TASK",
        entityId: task.id,
        affectedTaskIds: [task.id],
        affectedProjectIds: task.projectId ? [task.projectId] : [],
        affectedGoalIds: [],
        severity,
        confidence: "HIGH",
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
        explanation: `Task '${task.title}' is due in ${hoursUntilDue} hour(s) (${daysUntilDue} day(s)) on ${task.dueDate}. Status is currently '${task.status}' and owner is ${ownerName}.`,
        impactSummary: `Upcoming delivery window requires proactive focus. If delayed, will slip past agreed schedule.`,
        recommendedAction: `Verify that ${ownerName} has all requirements and is actively progressing task towards ${task.dueDate} delivery.`,
        rootCauseRiskId: null,
        ruleId: "RULE_DEADLINE_02",
        ruleVersion: "1.0",
        detectionContext: {
          hoursUntilDue,
          daysUntilDue,
          dueDate: task.dueDate,
          asOfDate: asOfDateIso,
          ownerId: task.primaryOwnerId,
          projectId: task.projectId,
        },
      });
    }
  }

  return risks;
}

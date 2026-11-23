import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";

export function evaluateOverdueRisks(
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  for (const task of tasks) {
    if (task.status === "COMPLETED" || task.status === "CANCELLED" || task.status === "SUPERSEDED") {
      continue;
    }
    if (!task.dueDate) continue;

    const dueTime = new Date(task.dueDate).getTime();
    if (isNaN(dueTime)) continue;

    if (dueTime < asOfTime) {
      const msOverdue = asOfTime - dueTime;
      const daysOverdue = Math.max(1, Math.floor(msOverdue / (24 * 60 * 60 * 1000)));

      let severity: RiskAssessment["severity"] = "MEDIUM";
      let score = 65;

      if (daysOverdue > 7) {
        severity = "CRITICAL";
        score = 95;
      } else if (daysOverdue >= 3) {
        severity = "HIGH";
        score = 85;
      } else if (daysOverdue >= 1) {
        severity = "HIGH";
        score = 75;
      }

      const owner = task.primaryOwnerId ? memory.getPersonById(task.primaryOwnerId) : null;
      const ownerName = owner?.displayName ?? "Unassigned";
      const project = task.projectId ? memory.getProjectById(task.projectId) : null;
      const projectName = project?.name ?? "No Project";

      const riskId = `risk-overdue-${crypto.createHash("sha256").update(task.id).digest("hex").slice(0, 10)}`;

      risks.push({
        id: riskId,
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: task.id,
        affectedTaskIds: [task.id],
        affectedProjectIds: task.projectId ? [task.projectId] : [],
        affectedGoalIds: [],
        severity,
        confidence: "VERY_HIGH",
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
        explanation: `Task '${task.title}' is overdue by ${daysOverdue} day(s) (due ${task.dueDate}, current status: ${task.status}). Assigned to ${ownerName} (${projectName}).`,
        impactSummary: `Delivery commitment has slipped. Potential delay to project milestones and dependent downstream work.`,
        recommendedAction: `Contact ${ownerName} to confirm completion status, remove blockers, or adjust the official due date with team consensus.`,
        rootCauseRiskId: null,
        ruleId: "RULE_OVERDUE_01",
        ruleVersion: "1.0",
        detectionContext: {
          daysOverdue,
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

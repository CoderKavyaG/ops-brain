import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";
import type { PersistentDependencyGraph } from "../../graph/persistent-dependency-graph.js";

export function evaluateBlockerRisks(
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory,
  depGraph: PersistentDependencyGraph
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  for (const task of tasks) {
    if (task.status === "COMPLETED" || task.status === "CANCELLED" || task.status === "SUPERSEDED") {
      continue;
    }

    const blockerStatus = depGraph.getTaskBlockerStatus(task.id);
    const isExplicitlyBlocked = task.status === "BLOCKED";
    const isInferredBlocked = blockerStatus.isBlocked && !isExplicitlyBlocked;

    if (!isExplicitlyBlocked && !isInferredBlocked) continue;

    const history = memory.getTaskHistory(task.id);
    const blockerHistory = history.filter((h) => h.changeType === "BLOCKER_ADDED" || h.newValue === "BLOCKED");
    const latestBlockerEntry = blockerHistory.length > 0 ? blockerHistory[blockerHistory.length - 1] : null;

    let blockerAgeDays = 0;
    if (latestBlockerEntry?.createdAt) {
      const blockedTime = new Date(latestBlockerEntry.createdAt).getTime();
      if (!isNaN(blockedTime) && asOfTime > blockedTime) {
        blockerAgeDays = Math.floor((asOfTime - blockedTime) / (24 * 60 * 60 * 1000));
      }
    }

    // Determine severity
    let severity: RiskAssessment["severity"] = "MEDIUM";
    let score = 65;

    let daysUntilDue = Infinity;
    if (task.dueDate) {
      const dueTime = new Date(task.dueDate).getTime();
      if (!isNaN(dueTime)) {
        daysUntilDue = Math.floor((dueTime - asOfTime) / (24 * 60 * 60 * 1000));
      }
    }

    if (daysUntilDue < 0 || daysUntilDue <= 3) {
      severity = "CRITICAL";
      score = 95;
    } else if (daysUntilDue <= 7 || blockerAgeDays >= 5) {
      severity = "HIGH";
      score = 80;
    }

    const owner = task.primaryOwnerId ? memory.getPersonById(task.primaryOwnerId) : null;
    const ownerName = owner?.displayName ?? "Unassigned";

    const prereqDetails = blockerStatus.blockedBy.map((b) => {
      const pTask = memory.getCanonicalTaskById(b.taskId);
      const pOwner = b.ownerId ? memory.getPersonById(b.ownerId) : null;
      return {
        id: b.taskId,
        title: pTask?.title ?? b.title,
        status: pTask?.status ?? b.status,
        owner: pOwner?.displayName ?? "Unassigned",
      };
    });

    const prereqSummary = prereqDetails
      .map((p) => `'${p.title}' (${p.status}, owner: ${p.owner})`)
      .join(", ");

    const riskId = `risk-blocker-${crypto.createHash("sha256").update(task.id).digest("hex").slice(0, 10)}`;

    const blockerType = isExplicitlyBlocked ? "Explicitly blocked" : "Inferred blocker (waiting on prerequisites)";
    const quote = latestBlockerEntry?.evidenceQuote ?? null;

    risks.push({
      id: riskId,
      riskType: "BLOCKED_TASK",
      entityType: "TASK",
      entityId: task.id,
      affectedTaskIds: [task.id, ...prereqDetails.map((p) => p.id)],
      affectedProjectIds: task.projectId ? [task.projectId] : [],
      affectedGoalIds: [],
      severity,
      confidence: isExplicitlyBlocked ? "VERY_HIGH" : "HIGH",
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
      evidenceQuote: quote,
      explanation: `${blockerType}: Task '${task.title}' (owner: ${ownerName}) has been blocked for ${blockerAgeDays} day(s). ${prereqDetails.length > 0 ? `Waiting on prerequisites: ${prereqSummary}.` : ""}${quote ? ` Evidence: "${quote}".` : ""}`,
      impactSummary: `Delivery is halted. If prerequisites are not cleared, delivery will slip past deadline (${task.dueDate ?? "unset"}).`,
      recommendedAction: prereqDetails.length > 0
        ? `Coordinate with ${prereqDetails[0].owner} to expedite '${prereqDetails[0].title}' to unblock ${ownerName}.`
        : `Intervene to resolve blocking dependency reported for '${task.title}'.`,
      rootCauseRiskId: null,
      ruleId: "RULE_BLOCKER_03",
      ruleVersion: "1.0",
      detectionContext: {
        isExplicitlyBlocked,
        isInferredBlocked,
        blockerAgeDays,
        prerequisiteCount: prereqDetails.length,
        dueDate: task.dueDate,
        asOfDate: asOfDateIso,
      },
    });
  }

  return risks;
}

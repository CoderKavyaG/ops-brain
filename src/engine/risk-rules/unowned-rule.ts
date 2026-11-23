import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";
import type { PersistentDependencyGraph } from "../../graph/persistent-dependency-graph.js";

export function evaluateUnownedRisks(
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

    if (task.primaryOwnerId !== null) continue;

    // Check if task has downstream dependents
    const downstream = depGraph.getDownstreamDependents(task.id);
    const hasDownstream = downstream.some(
      (d) => d.status !== "COMPLETED" && d.status !== "CANCELLED" && d.status !== "SUPERSEDED"
    );

    let daysUntilDue = Infinity;
    if (task.dueDate) {
      const dueTime = new Date(task.dueDate).getTime();
      if (!isNaN(dueTime)) {
        daysUntilDue = Math.floor((dueTime - asOfTime) / (24 * 60 * 60 * 1000));
      }
    }

    let ownershipType: "EXPLICITLY_UNASSIGNED" | "COLLECTIVE_ASSIGNMENT" | "AMBIGUOUS_IDENTITY" = "EXPLICITLY_UNASSIGNED";
    let severity: RiskAssessment["severity"] = "MEDIUM";
    let score = 55;

    if (task.description?.toLowerCase().includes("team") || task.title.toLowerCase().includes("team")) {
      ownershipType = "COLLECTIVE_ASSIGNMENT";
    }

    if (daysUntilDue < 0 || daysUntilDue <= 3) {
      severity = "CRITICAL";
      score = 90;
    } else if (hasDownstream || daysUntilDue <= 7) {
      severity = "HIGH";
      score = 75;
    }

    const project = task.projectId ? memory.getProjectById(task.projectId) : null;
    const projectName = project?.name ?? "No Project";

    const riskId = `risk-unowned-${crypto.createHash("sha256").update(task.id).digest("hex").slice(0, 10)}`;

    risks.push({
      id: riskId,
      riskType: "UNOWNED_WORK",
      entityType: "TASK",
      entityId: task.id,
      affectedTaskIds: [task.id, ...downstream.map((d) => d.id)],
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
      explanation: `Ownership gap (${ownershipType}): Active task '${task.title}' (${projectName}) has no accountable individual owner. Due date: ${task.dueDate ?? "unset"}.${hasDownstream ? ` Blocks ${downstream.length} downstream deliverables.` : ""}`,
      impactSummary: `Unowned work risks falling through the cracks, causing delivery failures or unaddressed critical path dependencies.`,
      recommendedAction: `Explicitly assign an individual owner to '${task.title}' in the project tracking system.`,
      rootCauseRiskId: null,
      ruleId: "RULE_UNOWNED_06",
      ruleVersion: "1.0",
      detectionContext: {
        ownershipType,
        hasDownstream,
        downstreamCount: downstream.length,
        dueDate: task.dueDate,
        projectId: task.projectId,
      },
    });
  }

  return risks;
}

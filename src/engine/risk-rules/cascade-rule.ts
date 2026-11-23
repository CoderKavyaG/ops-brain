import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";
import type { PersistentDependencyGraph } from "../../graph/persistent-dependency-graph.js";

export function evaluateCascadeRisks(
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory,
  depGraph: PersistentDependencyGraph
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  // Identify root blockers: tasks that are incomplete and have >= 2 downstream dependents
  for (const rootTask of tasks) {
    if (rootTask.status === "COMPLETED" || rootTask.status === "CANCELLED" || rootTask.status === "SUPERSEDED") {
      continue;
    }

    // Direct and transitive downstream dependents
    const downstreamTasks = depGraph.getDownstreamDependents(rootTask.id);
    const activeDownstream = downstreamTasks.filter(
      (t) => t.status !== "COMPLETED" && t.status !== "CANCELLED" && t.status !== "SUPERSEDED"
    );

    if (activeDownstream.length < 2) continue;

    // Check if downstream tasks have approaching or past deadlines
    let hasOverdueOrCriticalDownstream = false;
    for (const d of activeDownstream) {
      if (d.dueDate) {
        const dTime = new Date(d.dueDate).getTime();
        if (!isNaN(dTime) && (dTime < asOfTime || dTime - asOfTime <= 3 * 24 * 60 * 60 * 1000)) {
          hasOverdueOrCriticalDownstream = true;
          break;
        }
      }
    }

    let severity: RiskAssessment["severity"] = "HIGH";
    let score = 80;

    if (activeDownstream.length >= 3 || hasOverdueOrCriticalDownstream || rootTask.status === "BLOCKED") {
      severity = "CRITICAL";
      score = 95;
    }

    const rootOwner = rootTask.primaryOwnerId ? memory.getPersonById(rootTask.primaryOwnerId) : null;
    const rootOwnerName = rootOwner?.displayName ?? "Unassigned";

    const downstreamTitles = activeDownstream.map((t) => `'${t.title}' (${t.status})`).join(", ");
    const affectedTaskIds = [rootTask.id, ...activeDownstream.map((t) => t.id)];
    const affectedProjectIds = Array.from(
      new Set(
        [rootTask.projectId, ...activeDownstream.map((t) => t.projectId)].filter((p): p is string => Boolean(p))
      )
    );

    const riskId = `risk-cascade-${crypto.createHash("sha256").update(rootTask.id).digest("hex").slice(0, 10)}`;

    risks.push({
      id: riskId,
      riskType: "BLOCKER_CASCADE",
      entityType: "TASK",
      entityId: rootTask.id,
      affectedTaskIds,
      affectedProjectIds,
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
      explanation: `Root bottleneck detected: Unresolved task '${rootTask.title}' (status: ${rootTask.status}, owner: ${rootOwnerName}) is cascading delays to ${activeDownstream.length} downstream deliverables: ${downstreamTitles}.`,
      impactSummary: `Multiple critical work streams are blocked or stalled waiting on this single prerequisite. Unblocking this will unblock ${activeDownstream.length} team deliverables simultaneously.`,
      recommendedAction: `Prioritize immediate completion of '${rootTask.title}' with ${rootOwnerName} to relieve bottleneck on ${activeDownstream.length} downstream deliverables.`,
      rootCauseRiskId: null,
      ruleId: "RULE_CASCADE_04",
      ruleVersion: "1.0",
      detectionContext: {
        rootTaskId: rootTask.id,
        downstreamCount: activeDownstream.length,
        hasOverdueOrCriticalDownstream,
        downstreamTaskIds: activeDownstream.map((t) => t.id),
      },
    });
  }

  return risks;
}

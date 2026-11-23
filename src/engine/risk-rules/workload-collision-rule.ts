import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";

export function evaluateWorkloadCollisionRisks(
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  // Group active incomplete tasks by owner
  const tasksByOwner = new Map<string, CanonicalTask[]>();

  for (const task of tasks) {
    if (task.status === "COMPLETED" || task.status === "CANCELLED" || task.status === "SUPERSEDED") {
      continue;
    }
    if (!task.primaryOwnerId) continue;

    const list = tasksByOwner.get(task.primaryOwnerId) ?? [];
    list.push(task);
    tasksByOwner.set(task.primaryOwnerId, list);
  }

  for (const [ownerId, ownerTasks] of tasksByOwner.entries()) {
    if (ownerTasks.length < 3) continue;

    // Check for clustering of deadlines within a 3-day window
    const tasksWithDates = ownerTasks
      .filter((t) => Boolean(t.dueDate))
      .map((t) => ({ task: t, time: new Date(t.dueDate!).getTime() }))
      .filter((t) => !isNaN(t.time) && t.time >= asOfTime)
      .sort((a, b) => a.time - b.time);

    let collidingCluster: CanonicalTask[] = [];

    for (let i = 0; i < tasksWithDates.length; i++) {
      const windowStart = tasksWithDates[i].time;
      const windowEnd = windowStart + 3 * 24 * 60 * 60 * 1000;

      const cluster = tasksWithDates
        .filter((t) => t.time >= windowStart && t.time <= windowEnd)
        .map((t) => t.task);

      if (cluster.length >= 3 && cluster.length > collidingCluster.length) {
        collidingCluster = cluster;
      }
    }

    // Check for multiple critical or blocked deliverables on the same owner
    const blockedOrCriticalTasks = ownerTasks.filter(
      (t) => t.status === "BLOCKED" || t.priority === "HIGH" || t.priority === "URGENT"
    );

    if (collidingCluster.length >= 3 || blockedOrCriticalTasks.length >= 3) {
      const owner = memory.getPersonById(ownerId);
      const ownerName = owner?.displayName ?? ownerId;

      const affected = collidingCluster.length >= 3 ? collidingCluster : blockedOrCriticalTasks;
      const titles = affected.map((t) => `'${t.title}' (${t.dueDate ?? "no date"})`).join(", ");

      const severity: RiskAssessment["severity"] = affected.length >= 4 ? "HIGH" : "MEDIUM";
      const score = affected.length >= 4 ? 75 : 60;

      const riskId = `risk-workload-${crypto.createHash("sha256").update(`${ownerId}:${asOfDateIso.slice(0, 10)}`).digest("hex").slice(0, 10)}`;

      risks.push({
        id: riskId,
        riskType: "WORKLOAD_COLLISION",
        entityType: "PERSON",
        entityId: ownerId,
        affectedTaskIds: affected.map((t) => t.id),
        affectedProjectIds: Array.from(new Set(affected.map((t) => t.projectId).filter((p): p is string => Boolean(p)))),
        affectedGoalIds: [],
        severity,
        confidence: "MEDIUM", // Note: Labeled as workload collision indicator (exact task durations unextracted)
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
        explanation: `Workload collision indicator: ${ownerName} is assigned ${affected.length} concurrent deliverables with overlapping deadlines or critical status: ${titles}.`,
        impactSummary: `High cognitive load and delivery contention increases the probability of slippage or quality degradation across all ${affected.length} deliverables.`,
        recommendedAction: `Review workload distribution with ${ownerName} and consider reassigning 1-2 deliverables to teammates.`,
        rootCauseRiskId: null,
        ruleId: "RULE_WORKLOAD_12",
        ruleVersion: "1.0",
        detectionContext: {
          ownerId,
          concurrentTaskCount: affected.length,
          collidingTaskIds: affected.map((t) => t.id),
        },
      });
    }
  }

  return risks;
}

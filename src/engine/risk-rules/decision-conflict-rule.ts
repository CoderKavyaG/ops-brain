import crypto from "crypto";
import type { OperationalDecision, CanonicalTask } from "../../contracts/operational-memory.js";
import type { RiskAssessment } from "../../contracts/risk-engine.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";

export function evaluateDecisionConflictRisks(
  decisions: OperationalDecision[],
  tasks: CanonicalTask[],
  asOfDateIso: string,
  memory: OperationalMemory
): RiskAssessment[] {
  const risks: RiskAssessment[] = [];

  for (const decision of decisions) {
    // 1. Contradictory active decisions
    if (decision.conflictWithId) {
      const prior = memory.getDecisionById(decision.conflictWithId);
      if (prior) {
        const riskId = `risk-decision-conflict-${crypto.createHash("sha256").update(`${decision.id}:${prior.id}`).digest("hex").slice(0, 10)}`;

        risks.push({
          id: riskId,
          riskType: "DECISION_CONFLICT",
          entityType: "DECISION",
          entityId: decision.id,
          affectedTaskIds: [],
          affectedProjectIds: decision.projectId ? [decision.projectId] : [],
          affectedGoalIds: [],
          severity: "HIGH",
          confidence: "HIGH",
          score: 85,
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
          evidenceQuote: decision.evidenceQuote,
          explanation: `Contradicting organizational decisions detected between meeting '${prior.sourceMeetingId}' and '${decision.sourceMeetingId}'. Prior: "${prior.decisionText}" vs New: "${decision.decisionText}".`,
          impactSummary: `Team members may execute against conflicting targets or obsolete plans, creating wasted effort or misalignment.`,
          recommendedAction: `Align team leadership on the definitive decision and confirm that all project plans reflect the updated direction.`,
          rootCauseRiskId: null,
          ruleId: "RULE_DECISION_CONFLICT_07",
          ruleVersion: "1.0",
          detectionContext: {
            decisionId: decision.id,
            conflictingDecisionId: prior.id,
            priorText: prior.decisionText,
            newText: decision.decisionText,
            sourceMeetings: [prior.sourceMeetingId, decision.sourceMeetingId],
          },
        });
      }
    }

    // 2. Active tasks following superseded decisions
    if (decision.status === "SUPERSEDED" && decision.supersededById) {
      const supersedingDecision = memory.getDecisionById(decision.supersededById);
      if (supersedingDecision) {
        // Find tasks in the same project created before or during the old decision
        const relatedTasks = tasks.filter(
          (t) =>
            t.projectId === decision.projectId &&
            t.status !== "COMPLETED" &&
            t.status !== "CANCELLED" &&
            t.status !== "SUPERSEDED"
        );

        for (const task of relatedTasks) {
          // Check if task mentions the old decision terms (e.g. old launch date)
          const taskText = `${task.title} ${task.description ?? ""}`.toLowerCase();
          const oldDecisionWords = decision.decisionText.toLowerCase().split(/\s+/).filter((w) => w.length > 4);
          const hasOverlap = oldDecisionWords.some((w) => taskText.includes(w));

          if (hasOverlap) {
            const riskId = `risk-task-superseded-decision-${crypto.createHash("sha256").update(`${task.id}:${decision.id}`).digest("hex").slice(0, 10)}`;

            risks.push({
              id: riskId,
              riskType: "DECISION_CONFLICT",
              entityType: "TASK",
              entityId: task.id,
              affectedTaskIds: [task.id],
              affectedProjectIds: task.projectId ? [task.projectId] : [],
              affectedGoalIds: [],
              severity: "HIGH",
              confidence: "MEDIUM",
              score: 75,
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
              evidenceQuote: decision.evidenceQuote,
              explanation: `Active task '${task.title}' may be following superseded decision "${decision.decisionText}" which was replaced by "${supersedingDecision.decisionText}".`,
              impactSummary: `Task may be optimizing for an obsolete target date or superseded architecture.`,
              recommendedAction: `Verify whether task '${task.title}' requires scope or deadline adjustments under the new decision.`,
              rootCauseRiskId: null,
              ruleId: "RULE_DECISION_SUPERSEDED_TASK_08",
              ruleVersion: "1.0",
              detectionContext: {
                taskId: task.id,
                supersededDecisionId: decision.id,
                supersedingDecisionId: supersedingDecision.id,
              },
            });
          }
        }
      }
    }
  }

  return risks;
}

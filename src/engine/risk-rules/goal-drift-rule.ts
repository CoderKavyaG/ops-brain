import crypto from "crypto";
import type { CanonicalTask } from "../../contracts/operational-memory.js";
import type { CanonicalGoal, RiskAssessment } from "../../contracts/risk-engine.js";
import type { RiskRepository } from "../../storage/risk-repository.js";
import type { OperationalMemory } from "../../storage/operational-memory.js";

export function evaluateGoalDriftRisks(
  goals: CanonicalGoal[],
  tasks: CanonicalTask[],
  asOfDateIso: string,
  riskRepo: RiskRepository,
  memory: OperationalMemory
): RiskAssessment[] {
  const asOfTime = new Date(asOfDateIso).getTime();
  const risks: RiskAssessment[] = [];

  for (const goal of goals) {
    if (goal.status === "ACHIEVED" || goal.status === "ABANDONED") continue;

    const links = riskRepo.getGoalLinksForGoal(goal.id);
    const linkedTaskIds = new Set(links.map((l) => l.taskId));
    const linkedTasks = tasks.filter((t) => linkedTaskIds.has(t.id));

    // 1. Goal with zero linked tasks
    if (linkedTasks.length === 0) {
      const riskId = `risk-goal-notasks-${crypto.createHash("sha256").update(goal.id).digest("hex").slice(0, 10)}`;

      risks.push({
        id: riskId,
        riskType: "GOAL_DRIFT",
        entityType: "GOAL",
        entityId: goal.id,
        affectedTaskIds: [],
        affectedProjectIds: goal.projectId ? [goal.projectId] : [],
        affectedGoalIds: [goal.id],
        severity: "MEDIUM",
        confidence: "VERY_HIGH",
        score: 60,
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
        evidenceQuote: goal.evidenceQuote,
        explanation: `Strategic goal '${goal.title}' has zero actionable tasks linked to it. Target date: ${goal.targetDate ?? "unset"}.`,
        impactSummary: `Without concrete owned work packages, this strategic outcome lacks operational momentum and cannot be tracked.`,
        recommendedAction: `Break goal '${goal.title}' down into specific owned milestones and link corresponding tasks.`,
        rootCauseRiskId: null,
        ruleId: "RULE_GOAL_DRIFT_09",
        ruleVersion: "1.0",
        detectionContext: {
          goalId: goal.id,
          targetDate: goal.targetDate,
          linkedTaskCount: 0,
        },
      });
      continue;
    }

    // 2. Goal with blocked critical deliverables
    const blockedLinkedTasks = linkedTasks.filter(
      (t) => t.status === "BLOCKED" || t.status === "CANCELLED"
    );

    if (blockedLinkedTasks.length > 0) {
      const riskId = `risk-goal-blocked-${crypto.createHash("sha256").update(goal.id).digest("hex").slice(0, 10)}`;
      const blockedTitles = blockedLinkedTasks.map((t) => `'${t.title}'`).join(", ");

      risks.push({
        id: riskId,
        riskType: "GOAL_DRIFT",
        entityType: "GOAL",
        entityId: goal.id,
        affectedTaskIds: blockedLinkedTasks.map((t) => t.id),
        affectedProjectIds: goal.projectId ? [goal.projectId] : [],
        affectedGoalIds: [goal.id],
        severity: "CRITICAL",
        confidence: "HIGH",
        score: 95,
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
        evidenceQuote: goal.evidenceQuote,
        explanation: `Strategic goal '${goal.title}' is actively threatened by ${blockedLinkedTasks.length} blocked deliverable(s): ${blockedTitles}.`,
        impactSummary: `Prerequisite blockers on supporting deliverables jeopardize achieving target outcome by ${goal.targetDate ?? "target date"}.`,
        recommendedAction: `Focus operational attention on clearing blockers for ${blockedTitles} to preserve goal trajectory.`,
        rootCauseRiskId: null,
        ruleId: "RULE_GOAL_BLOCKED_10",
        ruleVersion: "1.0",
        detectionContext: {
          goalId: goal.id,
          blockedTaskCount: blockedLinkedTasks.length,
          blockedTaskIds: blockedLinkedTasks.map((t) => t.id),
        },
      });
    }

    // 3. Goal target date passed without completion
    if (goal.targetDate) {
      const targetTime = new Date(goal.targetDate).getTime();
      if (!isNaN(targetTime) && targetTime < asOfTime) {
        const incompleteTasks = linkedTasks.filter((t) => t.status !== "COMPLETED");
        if (incompleteTasks.length > 0) {
          const riskId = `risk-goal-overdue-${crypto.createHash("sha256").update(goal.id).digest("hex").slice(0, 10)}`;

          risks.push({
            id: riskId,
            riskType: "GOAL_DRIFT",
            entityType: "GOAL",
            entityId: goal.id,
            affectedTaskIds: incompleteTasks.map((t) => t.id),
            affectedProjectIds: goal.projectId ? [goal.projectId] : [],
            affectedGoalIds: [goal.id],
            severity: "CRITICAL",
            confidence: "VERY_HIGH",
            score: 98,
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
            evidenceQuote: goal.evidenceQuote,
            explanation: `Strategic goal '${goal.title}' target date ${goal.targetDate} has elapsed with ${incompleteTasks.length} uncompleted deliverables remaining.`,
            impactSummary: `Major strategic commitment missed target window. Goal status requires immediate review.`,
            recommendedAction: `Conduct an executive retro on goal '${goal.title}' to either re-baseline target date or adjust scope.`,
            rootCauseRiskId: null,
            ruleId: "RULE_GOAL_OVERDUE_11",
            ruleVersion: "1.0",
            detectionContext: {
              goalId: goal.id,
              targetDate: goal.targetDate,
              incompleteTaskCount: incompleteTasks.length,
            },
          });
        }
      }
    }
  }

  return risks;
}

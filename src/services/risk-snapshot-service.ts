import crypto from "crypto";
import type { RiskSnapshot, RiskAssessment, RiskSeverity, RiskType } from "../contracts/risk-engine.js";
import type { OperationalRiskEngine } from "../engine/risk-engine.js";
import type { RiskRepository } from "../storage/risk-repository.js";

export class RiskSnapshotService {
  constructor(
    private riskEngine: OperationalRiskEngine,
    private riskRepo: RiskRepository
  ) {}

  /**
   * Generates a comprehensive operational risk snapshot as of a specified evaluation timestamp.
   */
  generateSnapshot(asOfDate?: string): RiskSnapshot {
    const asOf = asOfDate ?? new Date().toISOString();
    const evalResult = this.riskEngine.evaluateRisks({ asOfDate: asOf, persist: true });

    const activeRisks = evalResult.activeRisks;
    const resolvedRisks = this.riskRepo.getAllRisks({ status: ["RESOLVED"] });

    // Filter recently resolved risks (resolved within last 7 days of asOf)
    const asOfTime = new Date(asOf).getTime();
    const recentlyResolved = resolvedRisks.filter((r) => {
      if (!r.resolvedAt) return false;
      const resTime = new Date(r.resolvedAt).getTime();
      return !isNaN(resTime) && asOfTime - resTime <= 7 * 24 * 60 * 60 * 1000;
    });

    const criticalRisks = activeRisks.filter((r) => r.severity === "CRITICAL");
    const highRisks = activeRisks.filter((r) => r.severity === "HIGH");

    const overdueTasks = activeRisks.filter((r) => r.riskType === "OVERDUE_COMMITMENT");
    const deadlineRisks = activeRisks.filter((r) => r.riskType === "DEADLINE_RISK");
    const blockedTasks = activeRisks.filter((r) => r.riskType === "BLOCKED_TASK");
    const blockerCascades = activeRisks.filter((r) => r.riskType === "BLOCKER_CASCADE");
    const staleCommitments = activeRisks.filter((r) => r.riskType === "STALE_COMMITMENT");
    const unownedTasks = activeRisks.filter((r) => r.riskType === "UNOWNED_WORK");
    const decisionConflicts = activeRisks.filter((r) => r.riskType === "DECISION_CONFLICT");
    const goalDrifts = activeRisks.filter((r) => r.riskType === "GOAL_DRIFT");
    const workloadCollisions = activeRisks.filter((r) => r.riskType === "WORKLOAD_COLLISION");

    const countsBySeverity: Record<RiskSeverity, number> = {
      CRITICAL: criticalRisks.length,
      HIGH: highRisks.length,
      MEDIUM: activeRisks.filter((r) => r.severity === "MEDIUM").length,
      LOW: activeRisks.filter((r) => r.severity === "LOW").length,
      INFO: activeRisks.filter((r) => r.severity === "INFO").length,
    };

    const countsByType: Record<RiskType, number> = {
      OVERDUE_COMMITMENT: overdueTasks.length,
      DEADLINE_RISK: deadlineRisks.length,
      BLOCKED_TASK: blockedTasks.length,
      BLOCKER_CASCADE: blockerCascades.length,
      STALE_COMMITMENT: staleCommitments.length,
      UNOWNED_WORK: unownedTasks.length,
      DECISION_CONFLICT: decisionConflicts.length,
      GOAL_DRIFT: goalDrifts.length,
      WORKLOAD_COLLISION: workloadCollisions.length,
    };

    const snapshotId = `snap-${crypto.createHash("sha256").update(`${asOf}:${activeRisks.length}`).digest("hex").slice(0, 10)}`;

    return {
      snapshotId,
      generatedAt: new Date().toISOString(),
      asOfDate: asOf,
      totalRisks: activeRisks.length,
      activeRisks,
      criticalRisks,
      highRisks,
      overdueTasks,
      deadlineRisks,
      blockedTasks,
      blockerCascades,
      staleCommitments,
      unownedTasks,
      decisionConflicts,
      goalDrifts,
      workloadCollisions,
      recentlyResolvedRisks: recentlyResolved,
      countsBySeverity,
      countsByType,
    };
  }
}

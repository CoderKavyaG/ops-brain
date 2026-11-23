import type { OperationalMemory } from "../storage/operational-memory.js";
import type { RiskRepository } from "../storage/risk-repository.js";
import { PersistentDependencyGraph } from "../graph/persistent-dependency-graph.js";
import type { RiskAssessment } from "../contracts/risk-engine.js";

import { evaluateOverdueRisks } from "./risk-rules/overdue-rule.js";
import { evaluateDeadlineRisks } from "./risk-rules/deadline-rule.js";
import { evaluateBlockerRisks } from "./risk-rules/blocker-rule.js";
import { evaluateCascadeRisks } from "./risk-rules/cascade-rule.js";
import { evaluateStalenessRisks } from "./risk-rules/staleness-rule.js";
import { evaluateUnownedRisks } from "./risk-rules/unowned-rule.js";
import { evaluateDecisionConflictRisks } from "./risk-rules/decision-conflict-rule.js";
import { evaluateGoalDriftRisks } from "./risk-rules/goal-drift-rule.js";
import { evaluateWorkloadCollisionRisks } from "./risk-rules/workload-collision-rule.js";

export interface RiskEvaluationOptions {
  asOfDate?: string;
  persist?: boolean;
}

export interface RiskEvaluationResult {
  asOfDate: string;
  totalEvaluatedRisks: number;
  newRisksCount: number;
  resolvedRisksCount: number;
  activeRisks: RiskAssessment[];
  rootCauses: { rootRisk: RiskAssessment; downstreamRisks: RiskAssessment[] }[];
}

export class OperationalRiskEngine {
  private depGraph: PersistentDependencyGraph;

  constructor(
    private memory: OperationalMemory,
    private riskRepo: RiskRepository
  ) {
    this.depGraph = new PersistentDependencyGraph(memory);
  }

  /**
   * Deterministically evaluates all operational risks across persistent memory.
   */
  evaluateRisks(options?: RiskEvaluationOptions): RiskEvaluationResult {
    const asOfDate = options?.asOfDate ?? new Date().toISOString();
    const shouldPersist = options?.persist ?? true;

    const allTasks = this.memory.getAllCanonicalTasks();
    const allDecisions = this.memory.getAllDecisions();
    const allGoals = this.riskRepo.getAllGoals();

    const detectedRisks: RiskAssessment[] = [];

    // 1. Overdue Commitments
    detectedRisks.push(...evaluateOverdueRisks(allTasks, asOfDate, this.memory));

    // 2. Deadline Proximity Risk
    detectedRisks.push(...evaluateDeadlineRisks(allTasks, asOfDate, this.memory));

    // 3. Blocked Tasks (Explicit & Inferred)
    detectedRisks.push(...evaluateBlockerRisks(allTasks, asOfDate, this.memory, this.depGraph));

    // 4. Blocker Cascades & Bottlenecks
    detectedRisks.push(...evaluateCascadeRisks(allTasks, asOfDate, this.memory, this.depGraph));

    // 5. Stale Commitments
    detectedRisks.push(...evaluateStalenessRisks(allTasks, asOfDate, this.memory));

    // 6. Ownership Gaps
    detectedRisks.push(...evaluateUnownedRisks(allTasks, asOfDate, this.memory, this.depGraph));

    // 7. Decision Conflicts & Superseded Plan Drift
    detectedRisks.push(...evaluateDecisionConflictRisks(allDecisions, allTasks, asOfDate, this.memory));

    // 8. Goal Drift & Unowned Strategic Outcomes
    detectedRisks.push(...evaluateGoalDriftRisks(allGoals, allTasks, asOfDate, this.riskRepo, this.memory));

    // 9. Workload Collisions & Delivery Contention
    detectedRisks.push(...evaluateWorkloadCollisionRisks(allTasks, asOfDate, this.memory));

    // Prioritize and sort detected risks
    const sortedRisks = this.prioritizeRisks(detectedRisks);

    // Root-Cause Aggregation: Link downstream risks to root blocker cascades
    const rootCauses = this.aggregateRootCauses(sortedRisks);

    let newRisksCount = 0;
    let resolvedRisksCount = 0;

    if (shouldPersist) {
      const activeInDb = this.riskRepo.getActiveRisks();
      const detectedIds = new Set(sortedRisks.map((r) => r.id));

      // 1. Upsert all currently detected risks into register
      for (const risk of sortedRisks) {
        const { isNew } = this.riskRepo.upsertRiskAssessment(risk);
        if (isNew) newRisksCount++;
      }

      // 2. Auto-resolve previously active risks that are no longer detected
      for (const priorRisk of activeInDb) {
        if (!detectedIds.has(priorRisk.id)) {
          // If condition cleared, resolve
          this.riskRepo.resolveRisk(priorRisk.id, "Underlying risk condition cleared in operational memory.", "SYSTEM");
          resolvedRisksCount++;
        }
      }
    }

    return {
      asOfDate,
      totalEvaluatedRisks: sortedRisks.length,
      newRisksCount,
      resolvedRisksCount,
      activeRisks: sortedRisks,
      rootCauses,
    };
  }

  /**
   * Deterministic multi-factor risk prioritization:
   * Considers severity, score, downstream impact, and critical path presence.
   */
  private prioritizeRisks(risks: RiskAssessment[]): RiskAssessment[] {
    const severityWeight: Record<RiskAssessment["severity"], number> = {
      CRITICAL: 1000,
      HIGH: 500,
      MEDIUM: 200,
      LOW: 50,
      INFO: 10,
    };

    return [...risks].sort((a, b) => {
      const weightA = (severityWeight[a.severity] ?? 0) + a.score + (a.affectedTaskIds.length * 10);
      const weightB = (severityWeight[b.severity] ?? 0) + b.score + (b.affectedTaskIds.length * 10);
      return weightB - weightA;
    });
  }

  /**
   * Identifies root causes and groups cascading child risks under their root.
   */
  private aggregateRootCauses(risks: RiskAssessment[]): { rootRisk: RiskAssessment; downstreamRisks: RiskAssessment[] }[] {
    const cascadeRisks = risks.filter((r) => r.riskType === "BLOCKER_CASCADE");
    const results: { rootRisk: RiskAssessment; downstreamRisks: RiskAssessment[] }[] = [];

    for (const root of cascadeRisks) {
      const downstreamIds = new Set(root.affectedTaskIds);
      const children = risks.filter(
        (r) => r.id !== root.id && (downstreamIds.has(r.entityId) || r.affectedTaskIds.some((id) => downstreamIds.has(id)))
      );

      for (const child of children) {
        child.rootCauseRiskId = root.id;
      }

      results.push({
        rootRisk: root,
        downstreamRisks: children,
      });
    }

    return results;
  }
}

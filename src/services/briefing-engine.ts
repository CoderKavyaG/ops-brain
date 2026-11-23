import crypto from "crypto";
import type {
  RiskSnapshot,
  BriefingDelta,
  RankedRecommendation,
  OperationalBriefing,
  RiskAssessment,
} from "../contracts/risk-engine.js";
import type { RiskRepository } from "../storage/risk-repository.js";
import type { OperationalMemory } from "../storage/operational-memory.js";

export class BriefingEngine {
  constructor(
    private riskRepo: RiskRepository,
    private memory: OperationalMemory
  ) {}

  /**
   * Generates a structured operational briefing with change tracking against the last briefing.
   */
  generateBriefing(snapshot: RiskSnapshot): OperationalBriefing {
    const priorBriefing = this.riskRepo.getLatestBriefingSnapshot();
    const delta = this.computeDelta(snapshot, priorBriefing);

    const recommendations = this.generateRecommendations(snapshot);
    const executiveSummary = this.composeExecutiveSummary(snapshot, delta);
    const markdown = this.renderMarkdownBriefing(snapshot, delta, executiveSummary, recommendations);

    const fingerprint = crypto.createHash("sha256").update(markdown).digest("hex");
    const briefingId = `brief-${crypto.createHash("sha256").update(`${snapshot.asOfDate}:${fingerprint}`).digest("hex").slice(0, 10)}`;

    const briefing: OperationalBriefing = {
      id: briefingId,
      generatedAt: snapshot.generatedAt,
      asOfDate: snapshot.asOfDate,
      snapshot,
      delta,
      executiveSummary,
      recommendations,
      markdown,
      fingerprint,
    };

    // Persist briefing snapshot
    this.riskRepo.saveBriefingSnapshot({
      id: briefingId,
      generatedAt: snapshot.generatedAt,
      asOfDate: snapshot.asOfDate,
      briefingMarkdown: markdown,
      summaryJson: JSON.stringify({
        executiveSummary,
        activeRiskIds: snapshot.activeRisks.map((r) => r.id),
      }),
      riskCountsJson: JSON.stringify(snapshot.countsBySeverity),
      fingerprint,
    });

    return briefing;
  }

  private computeDelta(
    current: RiskSnapshot,
    prior: { id: string; generatedAt: string; summaryJson: string; riskCountsJson: string } | null
  ): BriefingDelta | null {
    if (!prior) return null;

    let priorRiskIds = new Set<string>();
    try {
      const parsed = JSON.parse(prior.summaryJson || "{}");
      if (Array.isArray(parsed.activeRiskIds)) {
        priorRiskIds = new Set(parsed.activeRiskIds);
      }
    } catch {}

    const newRisks: RiskAssessment[] = [];
    const escalatedRisks: { risk: RiskAssessment; oldSeverity: any; newSeverity: any }[] = [];
    const deescalatedRisks: { risk: RiskAssessment; oldSeverity: any; newSeverity: any }[] = [];
    const resolvedRisks: RiskAssessment[] = [];

    const priorGeneratedTime = new Date(prior.generatedAt).getTime();

    for (const risk of current.activeRisks) {
      if (!priorRiskIds.has(risk.id)) {
        newRisks.push(risk);
      }

      const history = this.riskRepo.getRiskHistory(risk.id);
      const recentSeverityChanges = history.filter((h) => {
        const hTime = new Date(h.createdAt).getTime();
        return h.changeType === "SEVERITY_CHANGED" && hTime > priorGeneratedTime;
      });

      for (const h of recentSeverityChanges) {
        if (h.oldSeverity && h.newSeverity) {
          const rank = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, INFO: 0 };
          if (rank[h.newSeverity] > rank[h.oldSeverity]) {
            escalatedRisks.push({ risk, oldSeverity: h.oldSeverity, newSeverity: h.newSeverity });
          } else {
            deescalatedRisks.push({ risk, oldSeverity: h.oldSeverity, newSeverity: h.newSeverity });
          }
        }
      }
    }

    // Detect resolved risks that were active in prior briefing but now resolved or absent
    const currentActiveIds = new Set(current.activeRisks.map((r) => r.id));
    for (const priorId of priorRiskIds) {
      if (!currentActiveIds.has(priorId)) {
        const r = this.riskRepo.getRiskById(priorId);
        if (r) {
          resolvedRisks.push(r);
        }
      }
    }

    const newlyBlockedTasks = newRisks.filter((r) => r.riskType === "BLOCKED_TASK");
    const blockersResolved = resolvedRisks.filter((r) => r.riskType === "BLOCKED_TASK");
    const newDeadlinesApproaching = newRisks.filter((r) => r.riskType === "DEADLINE_RISK");
    const newOwnershipGaps = newRisks.filter((r) => r.riskType === "UNOWNED_WORK");
    const newDecisionConflicts = newRisks.filter((r) => r.riskType === "DECISION_CONFLICT");

    let priorCount = 0;
    try {
      const counts = JSON.parse(prior.riskCountsJson || "{}");
      priorCount = Object.values(counts).reduce((a: any, b: any) => a + b, 0) as number;
    } catch {}

    const netRiskCountChange = current.totalRisks - priorCount;

    return {
      priorSnapshotId: prior.id,
      priorGeneratedAt: prior.generatedAt,
      newRisks,
      escalatedRisks,
      deescalatedRisks,
      resolvedRisks,
      newlyBlockedTasks,
      blockersResolved,
      newDeadlinesApproaching,
      newOwnershipGaps,
      newDecisionConflicts,
      netRiskCountChange,
    };
  }

  private generateRecommendations(snapshot: RiskSnapshot): RankedRecommendation[] {
    const recommendations: RankedRecommendation[] = [];
    let rank = 1;

    // Prioritize cascades and blockers first
    for (const cascade of snapshot.blockerCascades) {
      const rootTask = this.memory.getCanonicalTaskById(cascade.entityId);
      const owner = rootTask?.primaryOwnerId ? this.memory.getPersonById(rootTask.primaryOwnerId) : null;

      recommendations.push({
        rank: rank++,
        riskId: cascade.id,
        actionText: cascade.recommendedAction,
        rationale: cascade.impactSummary,
        accountableOwner: owner ? { id: owner.id, name: owner.displayName } : null,
        affectedEntityIds: cascade.affectedTaskIds,
        evidenceQuote: cascade.evidenceQuote,
        severity: cascade.severity,
      });
      if (rank > 5) break;
    }

    // Next prioritize overdue critical work
    for (const overdue of snapshot.overdueTasks) {
      if (rank > 5) break;
      const task = this.memory.getCanonicalTaskById(overdue.entityId);
      const owner = task?.primaryOwnerId ? this.memory.getPersonById(task.primaryOwnerId) : null;

      recommendations.push({
        rank: rank++,
        riskId: overdue.id,
        actionText: overdue.recommendedAction,
        rationale: overdue.explanation,
        accountableOwner: owner ? { id: owner.id, name: owner.displayName } : null,
        affectedEntityIds: overdue.affectedTaskIds,
        evidenceQuote: overdue.evidenceQuote,
        severity: overdue.severity,
      });
    }

    // Next prioritize ownership gaps
    for (const unowned of snapshot.unownedTasks) {
      if (rank > 5) break;
      recommendations.push({
        rank: rank++,
        riskId: unowned.id,
        actionText: unowned.recommendedAction,
        rationale: unowned.impactSummary,
        accountableOwner: null,
        affectedEntityIds: unowned.affectedTaskIds,
        evidenceQuote: unowned.evidenceQuote,
        severity: unowned.severity,
      });
    }

    return recommendations;
  }

  private composeExecutiveSummary(snapshot: RiskSnapshot, delta: BriefingDelta | null): string {
    const { CRITICAL, HIGH, MEDIUM } = snapshot.countsBySeverity;
    const parts: string[] = [];

    if (CRITICAL > 0) {
      parts.push(`⚠️ **${CRITICAL} Critical risk(s)** require immediate attention.`);
    } else {
      parts.push(`✅ Zero critical operational failures detected.`);
    }

    if (snapshot.blockerCascades.length > 0) {
      parts.push(`Found **${snapshot.blockerCascades.length} root bottleneck cascade(s)** stalling downstream deliverables.`);
    }

    if (snapshot.overdueTasks.length > 0) {
      parts.push(`**${snapshot.overdueTasks.length} task(s)** are currently overdue.`);
    }

    if (delta) {
      if (delta.newRisks.length > 0) {
        parts.push(`Since last briefing: **${delta.newRisks.length} new risk(s)** detected.`);
      }
      if (delta.resolvedRisks.length > 0) {
        parts.push(`**${delta.resolvedRisks.length} risk(s)** were successfully resolved.`);
      }
    }

    return parts.join(" ");
  }

  private renderMarkdownBriefing(
    snapshot: RiskSnapshot,
    delta: BriefingDelta | null,
    summary: string,
    recommendations: RankedRecommendation[]
  ): string {
    const lines: string[] = [];

    lines.push(`# 🧠 Ops Brain — Operational Risk Briefing`);
    lines.push(`**As of**: ${snapshot.asOfDate.slice(0, 10)} | **Total Active Risks**: ${snapshot.totalRisks} (${snapshot.countsBySeverity.CRITICAL} Critical, ${snapshot.countsBySeverity.HIGH} High, ${snapshot.countsBySeverity.MEDIUM} Medium)\n`);

    lines.push(`## 1. Executive Summary`);
    lines.push(summary + "\n");

    if (delta && (delta.newRisks.length > 0 || delta.resolvedRisks.length > 0 || delta.escalatedRisks.length > 0)) {
      lines.push(`## 2. What Changed Since Last Briefing`);
      if (delta.newRisks.length > 0) {
        lines.push(`- **New Risks (${delta.newRisks.length})**: ` + delta.newRisks.map((r) => r.explanation).join("; "));
      }
      if (delta.escalatedRisks.length > 0) {
        lines.push(`- **Escalated (${delta.escalatedRisks.length})**: ` + delta.escalatedRisks.map((e) => `'${e.risk.explanation}' (${e.oldSeverity} → ${e.newSeverity})`).join("; "));
      }
      if (delta.resolvedRisks.length > 0) {
        lines.push(`- **Resolved (${delta.resolvedRisks.length})**: ` + delta.resolvedRisks.map((r) => r.explanation).join("; "));
      }
      lines.push("");
    }

    if (snapshot.criticalRisks.length > 0) {
      lines.push(`## 3. Critical Attention Required`);
      for (const r of snapshot.criticalRisks) {
        lines.push(`- 🔴 **[${r.riskType}]**: ${r.explanation}`);
        lines.push(`  *Impact*: ${r.impactSummary}`);
      }
      lines.push("");
    }

    if (snapshot.blockerCascades.length > 0) {
      lines.push(`## 4. Root Blockers & Downstream Impact`);
      for (const c of snapshot.blockerCascades) {
        lines.push(`- ⚡ **${c.explanation}**`);
        lines.push(`  *Cascade Impact*: ${c.impactSummary}`);
      }
      lines.push("");
    }

    if (snapshot.deadlineRisks.length > 0 || snapshot.overdueTasks.length > 0) {
      lines.push(`## 5. Deadlines & Overdue Work`);
      for (const o of snapshot.overdueTasks) {
        lines.push(`- ⏰ **[OVERDUE]**: ${o.explanation}`);
      }
      for (const d of snapshot.deadlineRisks) {
        lines.push(`- ⏳ **[UPCOMING]**: ${d.explanation}`);
      }
      lines.push("");
    }

    if (snapshot.unownedTasks.length > 0) {
      lines.push(`## 6. Ownership Gaps`);
      for (const u of snapshot.unownedTasks) {
        lines.push(`- 👤 **[UNOWNED]**: ${u.explanation}`);
      }
      lines.push("");
    }

    if (snapshot.staleCommitments.length > 0) {
      lines.push(`## 7. Stale Commitments (Needs Confirmation)`);
      for (const s of snapshot.staleCommitments) {
        lines.push(`- 💤 **[STALE]**: ${s.explanation}`);
      }
      lines.push("");
    }

    if (snapshot.decisionConflicts.length > 0) {
      lines.push(`## 8. Decision Conflicts & Superseded Direction`);
      for (const d of snapshot.decisionConflicts) {
        lines.push(`- ⚖️ **[CONFLICT]**: ${d.explanation}`);
      }
      lines.push("");
    }

    if (snapshot.goalDrifts.length > 0) {
      lines.push(`## 9. Strategic Goal Health`);
      for (const g of snapshot.goalDrifts) {
        lines.push(`- 🎯 **[GOAL RISK]**: ${g.explanation}`);
      }
      lines.push("");
    }

    if (recommendations.length > 0) {
      lines.push(`## 10. Ranked Recommended Actions`);
      for (const rec of recommendations) {
        lines.push(`${rec.rank}. **${rec.actionText}**`);
        lines.push(`   - *Why*: ${rec.rationale}`);
        lines.push(`   - *Accountable*: ${rec.accountableOwner ? rec.accountableOwner.name : "Unassigned"}`);
        if (rec.evidenceQuote) {
          lines.push(`   - *Evidence*: "${rec.evidenceQuote}"`);
        }
      }
      lines.push("");
    }

    lines.push(`---`);
    lines.push(`*Note: Briefing distinguishes verified facts from inference indicators. No external notifications or Notion mutations have occurred.*`);

    return lines.join("\n");
  }
}

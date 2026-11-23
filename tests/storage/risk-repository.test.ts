import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import type { CanonicalGoal, RiskAssessment } from "../../src/contracts/risk-engine.js";

describe("RiskRepository (TASK-M2.2)", () => {
  let storage: StorageEngine;
  let repo: RiskRepository;
  let tempDbPath: string | null = null;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    repo = new RiskRepository(storage.db);
  });

  afterEach(() => {
    if (storage.isOpen) storage.close();
    if (tempDbPath && fs.existsSync(tempDbPath)) {
      try {
        fs.unlinkSync(tempDbPath);
      } catch {}
    }
  });

  it("persists and retrieves canonical strategic goals", () => {
    const goal: CanonicalGoal = {
      id: "goal-rev-q4",
      title: "Achieve $500k Holiday Revenue",
      description: "Hit Q4 holiday revenue target across D2C channels",
      projectId: "proj-holiday",
      targetDate: "2026-12-31",
      status: "ON_TRACK",
      primaryOwnerId: "usr-maya",
      evidenceQuote: "Agreed target is $500k by December 31.",
      sourceMeetingId: "meet-1",
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-01T10:00:00Z",
    };

    repo.upsertGoal(goal);

    const fetched = repo.getGoalById("goal-rev-q4");
    expect(fetched).not.toBeNull();
    expect(fetched?.title).toBe(goal.title);
    expect(fetched?.targetDate).toBe("2026-12-31");
    expect(fetched?.status).toBe("ON_TRACK");

    const all = repo.getAllGoals();
    expect(all).toHaveLength(1);
  });

  it("persists goal to task relational links", () => {
    const goal: CanonicalGoal = {
      id: "goal-1",
      title: "Launch Holiday Bundle",
      description: null,
      projectId: "proj-holiday",
      targetDate: "2026-12-15",
      status: "ON_TRACK",
      primaryOwnerId: "usr-leo",
      evidenceQuote: null,
      sourceMeetingId: "meet-1",
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-01T10:00:00Z",
    };
    repo.upsertGoal(goal);

    repo.linkTaskToGoal({
      id: "link-1",
      goalId: "goal-1",
      taskId: "task-photo",
      contributionType: "DIRECT",
      createdAt: "2026-11-01T10:00:00Z",
    });

    const links = repo.getGoalLinksForGoal("goal-1");
    expect(links).toHaveLength(1);
    expect(links[0].taskId).toBe("task-photo");
  });

  it("idempotently upserts risk assessments without duplicate active records", () => {
    const risk: RiskAssessment = {
      id: "risk-overdue-1",
      riskType: "OVERDUE_COMMITMENT",
      entityType: "TASK",
      entityId: "task-101",
      affectedTaskIds: ["task-101"],
      affectedProjectIds: ["proj-1"],
      affectedGoalIds: [],
      severity: "HIGH",
      confidence: "VERY_HIGH",
      score: 85,
      status: "OPEN",
      acknowledgedAt: null,
      acknowledgedBy: null,
      mitigationOwnerId: null,
      mitigationNotes: null,
      dismissedReason: null,
      dismissedAt: null,
      dismissedBy: null,
      firstDetectedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      resolvedAt: null,
      evidenceQuote: "Due yesterday",
      explanation: "Task is overdue by 1 day",
      impactSummary: "Schedule slip",
      recommendedAction: "Check with assignee",
      rootCauseRiskId: null,
      ruleId: "RULE_OVERDUE_01",
      ruleVersion: "1.0",
      detectionContext: { daysOverdue: 1 },
    };

    const res1 = repo.upsertRiskAssessment(risk);
    expect(res1.isNew).toBe(true);

    // Re-evaluating same risk does NOT duplicate it
    const res2 = repo.upsertRiskAssessment({
      ...risk,
      lastObservedAt: "2026-11-21T10:00:00Z",
    });
    expect(res2.isNew).toBe(false);

    const all = repo.getAllRisks();
    expect(all).toHaveLength(1);
  });

  it("records severity adjustments in risk_history", () => {
    const risk: RiskAssessment = {
      id: "risk-overdue-1",
      riskType: "OVERDUE_COMMITMENT",
      entityType: "TASK",
      entityId: "task-101",
      affectedTaskIds: ["task-101"],
      affectedProjectIds: [],
      affectedGoalIds: [],
      severity: "MEDIUM",
      confidence: "HIGH",
      score: 65,
      status: "OPEN",
      acknowledgedAt: null,
      acknowledgedBy: null,
      mitigationOwnerId: null,
      mitigationNotes: null,
      dismissedReason: null,
      dismissedAt: null,
      dismissedBy: null,
      firstDetectedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      resolvedAt: null,
      evidenceQuote: null,
      explanation: "Task is 1 day overdue",
      impactSummary: "Minor delay",
      recommendedAction: "Contact owner",
      rootCauseRiskId: null,
      ruleId: "RULE_OVERDUE_01",
      ruleVersion: "1.0",
      detectionContext: {},
    };

    repo.upsertRiskAssessment(risk);

    // Severity increases to CRITICAL after 7 days
    repo.upsertRiskAssessment({
      ...risk,
      severity: "CRITICAL",
      score: 95,
      lastObservedAt: "2026-11-28T10:00:00Z",
    });

    const history = repo.getRiskHistory("risk-overdue-1");
    expect(history.length).toBeGreaterThanOrEqual(2);
    const severityChange = history.find((h) => h.changeType === "SEVERITY_CHANGED");
    expect(severityChange).toBeDefined();
    expect(severityChange?.oldSeverity).toBe("MEDIUM");
    expect(severityChange?.newSeverity).toBe("CRITICAL");
  });

  it("handles human lifecycle actions (acknowledge, mitigate, resolve, dismiss, reopen)", () => {
    const risk: RiskAssessment = {
      id: "risk-cascade-1",
      riskType: "BLOCKER_CASCADE",
      entityType: "TASK",
      entityId: "task-bottleneck",
      affectedTaskIds: ["task-bottleneck", "task-2", "task-3"],
      affectedProjectIds: [],
      affectedGoalIds: [],
      severity: "CRITICAL",
      confidence: "VERY_HIGH",
      score: 95,
      status: "OPEN",
      acknowledgedAt: null,
      acknowledgedBy: null,
      mitigationOwnerId: null,
      mitigationNotes: null,
      dismissedReason: null,
      dismissedAt: null,
      dismissedBy: null,
      firstDetectedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      resolvedAt: null,
      evidenceQuote: null,
      explanation: "Bottleneck affects 3 tasks",
      impactSummary: "Delays launch",
      recommendedAction: "Expedite bottleneck",
      rootCauseRiskId: null,
      ruleId: "RULE_CASCADE_04",
      ruleVersion: "1.0",
      detectionContext: {},
    };

    repo.upsertRiskAssessment(risk);

    // 1. Acknowledge
    const acked = repo.acknowledgeRisk("risk-cascade-1", "Maya");
    expect(acked.status).toBe("ACKNOWLEDGED");
    expect(acked.acknowledgedBy).toBe("Maya");

    // 2. Mitigate
    const mitigated = repo.mitigateRisk("risk-cascade-1", "usr-leo", "ShipBob rep contacted directly", "Maya");
    expect(mitigated.status).toBe("MITIGATING");
    expect(mitigated.mitigationOwnerId).toBe("usr-leo");

    // 3. Resolve
    const resolved = repo.resolveRisk("risk-cascade-1", "Warehouse contract signed", "Maya");
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.resolvedAt).not.toBeNull();

    // 4. Reopen if condition recurs
    const reopened = repo.reopenRisk("risk-cascade-1", "ShipBob contract was rejected on indemnity", "Maya");
    expect(reopened.status).toBe("OPEN");

    // 5. Dismiss false positive
    const dismissed = repo.dismissRisk("risk-cascade-1", "Duplicate test fixture", "Maya");
    expect(dismissed.status).toBe("DISMISSED");
    expect(dismissed.dismissedReason).toBe("Duplicate test fixture");
  });

  it("persists risk records across connection close and restart (file database)", () => {
    tempDbPath = path.join(os.tmpdir(), `ops-risk-test-${Date.now()}.sqlite`);
    const fileStorage1 = createStorageEngine({ dbPath: tempDbPath });
    const fileRepo1 = new RiskRepository(fileStorage1.db);

    fileRepo1.upsertRiskAssessment({
      id: "risk-stale-restart",
      riskType: "STALE_COMMITMENT",
      entityType: "TASK",
      entityId: "task-restart",
      affectedTaskIds: ["task-restart"],
      affectedProjectIds: [],
      affectedGoalIds: [],
      severity: "MEDIUM",
      confidence: "HIGH",
      score: 60,
      status: "OPEN",
      acknowledgedAt: null,
      acknowledgedBy: null,
      mitigationOwnerId: null,
      mitigationNotes: null,
      dismissedReason: null,
      dismissedAt: null,
      dismissedBy: null,
      firstDetectedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      resolvedAt: null,
      evidenceQuote: null,
      explanation: "Restart survival test",
      impactSummary: "Testing durability",
      recommendedAction: "Verify persistence",
      rootCauseRiskId: null,
      ruleId: "RULE_STALENESS_05",
      ruleVersion: "1.0",
      detectionContext: {},
    });

    fileStorage1.close();

    // Reopen from disk
    const fileStorage2 = createStorageEngine({ dbPath: tempDbPath });
    const fileRepo2 = new RiskRepository(fileStorage2.db);

    const fetched = fileRepo2.getRiskById("risk-stale-restart");
    expect(fetched).not.toBeNull();
    expect(fetched?.explanation).toBe("Restart survival test");
    expect(fetched?.status).toBe("OPEN");

    fileStorage2.close();
  });
});

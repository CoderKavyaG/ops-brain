import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { EscalationEngine } from "../../src/engine/escalation-engine.js";
import { NotificationPolicyConfigSchema } from "../../src/contracts/notification-policy.js";

describe("EscalationEngine (Milestone 2, Task M2.3)", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let riskRepo: RiskRepository;
  let opMemory: OperationalMemory;
  let engine: EscalationEngine;
  const teamDirectory = [{ id: "usr-leo", name: "Leo Chen" }];

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    riskRepo = new RiskRepository(storage.db);
    opMemory = new OperationalMemory(storage);
    const policyConfig = NotificationPolicyConfigSchema.parse({
      escalationCooldownHours: 24,
      autoApproveCritical: true,
    });
    engine = new EscalationEngine(coordRepo, riskRepo, opMemory, policyConfig, teamDirectory);

    opMemory.upsertPerson({ id: "usr-leo", displayName: "Leo Chen" });
    opMemory.upsertCanonicalTask({
      id: "task-esc-1",
      title: "Sample Approval",
      primaryOwnerId: "usr-leo",
      reviewStatus: "APPROVED",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-24T10:00:00Z",
      createdAt: "2026-11-20T10:00:00Z",
      updatedAt: "2026-11-24T10:00:00Z",
    });

    riskRepo.upsertRiskAssessment({
      id: "risk-esc-crit",
      riskType: "DEADLINE_RISK",
      entityType: "TASK",
      entityId: "task-esc-1",
      affectedTaskIds: ["task-esc-1"],
      affectedProjectIds: [],
      affectedGoalIds: [],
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
      firstDetectedAt: "2026-11-24T10:00:00Z", // 48h before eval date
      lastObservedAt: "2026-11-24T10:00:00Z",
      resolvedAt: null,
      explanation: "Sample approval is overdue",
      impactSummary: "Blocks downstream manufacturing",
      recommendedAction: "Escalate to team lead",
      evidenceQuote: "Samples not yet approved",
      rootCauseRiskId: null,
      ruleId: "DEADLINE_PROXIMITY_RULE",
      ruleVersion: "1.0",
      detectionContext: {},
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("triggers Level 1 escalation for unacknowledged critical risks after 24h", () => {
    const res = engine.evaluateEscalations({ asOfDate: "2026-11-26T10:00:00Z" });

    expect(res.escalatedCount).toBe(1);
    expect(res.escalations[0].level).toBe(1);
    expect(res.escalations[0].recipientId).toBe("usr-leo");
    expect(res.escalations[0].notification).toBeDefined();
    expect(res.escalations[0].notification?.title).toContain("[ESCALATION L1]");

    // Verify stored escalation history
    const history = coordRepo.getEscalationsForRisk("risk-esc-crit");
    expect(history.length).toBe(1);
    expect(history[0].escalationLevel).toBe(1);
  });

  it("suppresses repeated escalation within cooldown window to prevent escalation storms", () => {
    // First escalation at 2026-11-26T10:00:00Z
    engine.evaluateEscalations({ asOfDate: "2026-11-26T10:00:00Z" });

    // Second evaluation 4 hours later (within 24h cooldown)
    const res2 = engine.evaluateEscalations({ asOfDate: "2026-11-26T14:00:00Z" });
    expect(res2.escalatedCount).toBe(0);
    expect(res2.suppressedCount).toBe(1);
    expect(res2.escalations[0].suppressedReason).toContain("ESCALATION_COOLDOWN_ACTIVE");
  });

  it("escalates to Level 2 (Project Lead) after cooldown elapses if still unacknowledged", () => {
    // First escalation at Day 1
    engine.evaluateEscalations({ asOfDate: "2026-11-26T10:00:00Z" });

    // Second escalation 26 hours later (cooldown elapsed)
    const res2 = engine.evaluateEscalations({ asOfDate: "2026-11-27T12:00:00Z" });
    expect(res2.escalatedCount).toBe(1);
    expect(res2.escalations[0].level).toBe(2);
    expect(res2.escalations[0].recipientId).toBe("usr-lead");
  });

  it("does not escalate risks that have been acknowledged or resolved", () => {
    // Mark risk acknowledged
    coordRepo.recordAcknowledgement({
      riskId: "risk-esc-crit",
      actorId: "usr-leo",
      comment: "On top of this",
    });

    const res = engine.evaluateEscalations({ asOfDate: "2026-11-26T10:00:00Z" });
    expect(res.escalatedCount).toBe(0);
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { NotificationPolicyEngine } from "../../src/engine/notification-policy-engine.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

function makeMockRisk(overrides: Partial<RiskAssessment> = {}): RiskAssessment {
  return {
    id: "risk-mock-1",
    riskType: "DEADLINE_RISK",
    entityType: "TASK",
    entityId: "task-1",
    affectedTaskIds: ["task-1"],
    affectedProjectIds: [],
    affectedGoalIds: [],
    severity: "CRITICAL",
    confidence: "HIGH",
    score: 90,
    status: "OPEN",
    acknowledgedAt: null,
    acknowledgedBy: null,
    mitigationOwnerId: null,
    mitigationNotes: null,
    dismissedReason: null,
    dismissedAt: null,
    dismissedBy: null,
    firstDetectedAt: "2026-11-26T10:00:00Z",
    lastObservedAt: "2026-11-26T10:00:00Z",
    resolvedAt: null,
    explanation: "Deliverable deadline in 12 hours",
    impactSummary: "Threatens milestone delivery",
    recommendedAction: "Confirm completion ETA immediately",
    evidenceQuote: "Leo will deliver by tomorrow morning.",
    rootCauseRiskId: null,
    ruleId: "DEADLINE_PROXIMITY_RULE",
    ruleVersion: "1.0",
    detectionContext: {},
    ...overrides,
  };
}

describe("NotificationPolicyEngine & Noise Control (Milestone 2, Task M2.3)", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let opMemory: OperationalMemory;
  const teamDirectory = [
    { id: "usr-leo", name: "Leo Chen" },
    { id: "usr-maya", name: "Maya Patel" },
  ];

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    opMemory = new OperationalMemory(storage);

    opMemory.upsertPerson({ id: "usr-leo", displayName: "Leo Chen" });
    opMemory.upsertCanonicalTask({
      id: "task-1",
      title: "Deliverable 1",
      primaryOwnerId: "usr-leo",
      reviewStatus: "APPROVED",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-26T10:00:00Z",
      createdAt: "2026-11-20T10:00:00Z",
      updatedAt: "2026-11-26T10:00:00Z",
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("Severity & Category Policies", () => {
    it("auto-approves critical risks for immediate alert dispatch by default", () => {
      const engine = new NotificationPolicyEngine(
        { autoApproveCritical: true },
        coordRepo,
        opMemory,
        teamDirectory
      );

      const risk = makeMockRisk({ severity: "CRITICAL" });
      const res = engine.evaluateRisk(risk);

      expect(res.action).toBe("APPROVED");
      expect(res.notification?.status).toBe("APPROVED");
      expect(res.recipient?.recipientId).toBe("usr-leo");
    });

    it("requires human approval for high severity when autoApproveHigh is false", () => {
      const engine = new NotificationPolicyEngine(
        { autoApproveHigh: false },
        coordRepo,
        opMemory,
        teamDirectory
      );

      const risk = makeMockRisk({ severity: "HIGH" });
      const res = engine.evaluateRisk(risk);

      expect(res.action).toBe("PENDING_APPROVAL");
      expect(res.notification?.status).toBe("PENDING_APPROVAL");
    });

    it("filters out medium/low severity risks from standalone alerts", () => {
      const engine = new NotificationPolicyEngine(
        { minAlertSeverity: "HIGH" },
        coordRepo,
        opMemory,
        teamDirectory
      );

      const risk = makeMockRisk({ severity: "MEDIUM" });
      const res = engine.evaluateRisk(risk);

      expect(res.action).toBe("INELIGIBLE_SEVERITY");
      expect(res.suppressionReason).toContain("below standalone alert threshold");
    });

    it("respects category disabling", () => {
      const engine = new NotificationPolicyEngine(
        { enabledCategories: ["NEW_CRITICAL_RISK"] },
        coordRepo,
        opMemory,
        teamDirectory
      );

      const risk = makeMockRisk({ severity: "HIGH", riskType: "DEADLINE_RISK" });
      const res = engine.evaluateRisk(risk);

      expect(res.action).toBe("CATEGORY_DISABLED");
    });
  });

  describe("Deduplication & Noise Control", () => {
    it("suppresses repeated evaluation of the same unchanged risk condition", () => {
      const engine = new NotificationPolicyEngine({}, coordRepo, opMemory, teamDirectory);
      const risk = makeMockRisk({ severity: "CRITICAL" });

      const first = engine.evaluateRisk(risk);
      expect(first.action).toBe("APPROVED");

      // Repeated evaluation without state change
      const second = engine.evaluateRisk(risk);
      expect(second.action).toBe("SUPPRESSED");
      expect(second.suppressionReason).toContain("ALREADY_NOTIFIED");
    });

    it("suppresses routine notifications if human has acknowledged the risk", () => {
      const engine = new NotificationPolicyEngine({}, coordRepo, opMemory, teamDirectory);
      const risk = makeMockRisk({ id: "risk-ack-test", severity: "HIGH" });

      // Human acknowledges the risk
      coordRepo.recordAcknowledgement({
        riskId: "risk-ack-test",
        actorId: "usr-leo",
        comment: "Working on it",
      });

      const res = engine.evaluateRisk(risk);
      expect(res.action).toBe("SUPPRESSED");
      expect(res.suppressionReason).toContain("acknowledged by a team member");
    });

    it("suppresses notifications during quiet hours unless critical bypass is permitted", () => {
      const engine = new NotificationPolicyEngine(
        {
          quietHours: {
            enabled: true,
            startHour: 20,
            endHour: 8,
            timezone: "UTC",
            allowCriticalBypass: true,
          },
        },
        coordRepo,
        opMemory,
        teamDirectory
      );

      // Night time (22:00 UTC)
      const nightDate = "2026-11-26T22:00:00Z";

      // High risk during quiet hours -> Suppressed
      const highRisk = makeMockRisk({ id: "risk-night-high", severity: "HIGH" });
      const resHigh = engine.evaluateRisk(highRisk, { asOfDate: nightDate });
      expect(resHigh.action).toBe("SUPPRESSED");
      expect(resHigh.suppressionReason).toContain("QUIET_HOURS_ACTIVE");

      // Critical risk during quiet hours -> Allowed by critical bypass
      const critRisk = makeMockRisk({ id: "risk-night-crit", severity: "CRITICAL" });
      const resCrit = engine.evaluateRisk(critRisk, { asOfDate: nightDate });
      expect(resCrit.action).toBe("APPROVED");
    });

    it("enforces hourly rate limits per recipient", () => {
      const engine = new NotificationPolicyEngine(
        { maxNotificationsPerHour: 2 },
        coordRepo,
        opMemory,
        teamDirectory
      );

      // Seed 2 dispatched notifications for usr-leo
      coordRepo.proposeNotification({
        id: "n1",
        eventType: "NEW_HIGH_RISK",
        recipientId: "usr-leo",
        severity: "HIGH",
        title: "T1",
        messageText: "M1",
        fingerprint: "f1",
        status: "DISPATCHED",
        createdAt: "2026-11-26T10:10:00Z",
      });
      coordRepo.proposeNotification({
        id: "n2",
        eventType: "NEW_HIGH_RISK",
        recipientId: "usr-leo",
        severity: "HIGH",
        title: "T2",
        messageText: "M2",
        fingerprint: "f2",
        status: "DISPATCHED",
        createdAt: "2026-11-26T10:20:00Z",
      });

      // 3rd notification at 10:30Z should be rate-limited
      const highRisk = makeMockRisk({ id: "risk-rate-test", severity: "HIGH" });
      const res = engine.evaluateRisk(highRisk, { asOfDate: "2026-11-26T10:30:00Z" });

      expect(res.action).toBe("SUPPRESSED");
      expect(res.suppressionReason).toContain("RATE_LIMIT_EXCEEDED");
    });
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { ScheduledDigestService } from "../../src/services/scheduled-digest-service.js";
import { NotificationPolicyConfigSchema } from "../../src/contracts/notification-policy.js";

describe("ScheduledDigestService (Milestone 2, Task M2.3)", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let riskRepo: RiskRepository;
  let digestService: ScheduledDigestService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    riskRepo = new RiskRepository(storage.db);
    const config = NotificationPolicyConfigSchema.parse({ autoApproveDigest: true });
    digestService = new ScheduledDigestService(coordRepo, riskRepo, config);

    // Seed active risks
    riskRepo.upsertRiskAssessment({
      id: "risk-crit-1",
      riskType: "BLOCKER_CASCADE",
      entityType: "TASK",
      entityId: "task-root",
      affectedTaskIds: ["task-root", "task-down1"],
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
      firstDetectedAt: "2026-11-26T08:00:00Z",
      lastObservedAt: "2026-11-26T08:00:00Z",
      resolvedAt: null,
      explanation: "Root bottleneck blocks launch tracks",
      impactSummary: "2 downstream tasks blocked",
      recommendedAction: "Escalate root supplier contract",
      evidenceQuote: "Contract stalled",
      rootCauseRiskId: null,
      ruleId: "BLOCKER_CASCADE_RULE",
      ruleVersion: "1.0",
      detectionContext: {},
    });
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("generates a daily digest summarizing active critical and high risks", async () => {
    const res = await digestService.generateDigest({
      asOfDate: "2026-11-26T09:00:00Z",
      recipientId: "C_OPS_ALERTS",
    });

    expect(res.generated).toBe(true);
    expect(res.notification).toBeDefined();
    expect(res.notification?.status).toBe("APPROVED");
    expect(res.notification?.messageText).toContain("Root bottleneck blocks launch tracks");
    expect(res.notification?.messageText).toContain("Escalate root supplier contract");

    // Verify scheduled digest checkpoint was stored
    const checkpoint = coordRepo.getLatestDigestState("DAILY_DIGEST");
    expect(checkpoint).not.toBeNull();
    expect(checkpoint?.lastGeneratedAt).toBe("2026-11-26T09:00:00.000Z");
  });

  it("enforces scheduling idempotency: skips duplicate digest generation for same day", async () => {
    // First run
    const first = await digestService.generateDigest({ asOfDate: "2026-11-26T09:00:00Z" });
    expect(first.generated).toBe(true);

    // Second run on the same day without force
    const second = await digestService.generateDigest({ asOfDate: "2026-11-26T14:00:00Z" });
    expect(second.generated).toBe(false);
    expect(second.reason).toContain("DIGEST_ALREADY_GENERATED");

    // With force: true, re-generation succeeds
    const forced = await digestService.generateDigest({ asOfDate: "2026-11-26T14:00:00Z", force: true });
    expect(forced.generated).toBe(true);
  });
});

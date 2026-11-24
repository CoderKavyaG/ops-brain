import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { NotificationOutbox } from "../../src/notifications/outbox.js";
import { ConsoleNotificationAdapter } from "../../src/notifications/notification-service.js";
import { EscalationEngine } from "../../src/engine/escalation-engine.js";
import { NotificationPolicyEngine } from "../../src/engine/notification-policy-engine.js";
import { ProactiveDispatchService } from "../../src/services/proactive-dispatch-service.js";
import { MitigationService } from "../../src/services/mitigation-service.js";
import { ScheduledDigestService } from "../../src/services/scheduled-digest-service.js";
import { NotificationPolicyConfigSchema } from "../../src/contracts/notification-policy.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

describe("Adversarial Coordination Architecture Review (TASK-M2.3-REVIEW)", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let riskRepo: RiskRepository;
  let memory: OperationalMemory;
  let auditLedger: AuditLedger;
  let outbox: NotificationOutbox;
  let consoleAdapter: ConsoleNotificationAdapter;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    riskRepo = new RiskRepository(storage.db);
    memory = new OperationalMemory(storage);
    auditLedger = new AuditLedger(storage);
    outbox = new NotificationOutbox(storage);
    consoleAdapter = new ConsoleNotificationAdapter(() => {});
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("A. Escalation & Acknowledgement Boundaries", () => {
    it("escalates unacknowledged critical risks past 24 hours, but suppresses escalation when acknowledged", () => {
      const policyConfig = NotificationPolicyConfigSchema.parse({
        escalationCooldownHours: 24,
        autoApproveCritical: true,
      });
      const escalationEngine = new EscalationEngine(coordRepo, riskRepo, memory, policyConfig, [
        { id: "usr-sarah", name: "Sarah Connor" },
      ]);

      // 1. Create an unacknowledged critical risk detected 30 hours ago
      const unackRisk: RiskAssessment = {
        id: "risk-crit-unack",
        riskType: "DEADLINE_RISK",
        entityType: "TASK",
        entityId: "task-infra-1",
        affectedTaskIds: ["task-infra-1"],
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
        firstDetectedAt: "2026-11-24T10:00:00Z",
        lastObservedAt: "2026-11-24T10:00:00Z",
        resolvedAt: null,
        explanation: "Database migration blocked",
        impactSummary: "Stops platform launch",
        recommendedAction: "Resolve migration blockers",
        evidenceQuote: "DB migration failing",
        rootCauseRiskId: null,
        ruleId: "DEADLINE_RISK_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(unackRisk);

      // Check at 30 hours: 2026-11-25T16:00:00Z -> Must escalate because unacknowledged!
      const res30h = escalationEngine.evaluateEscalations({ asOfDate: "2026-11-25T16:00:00Z" });
      expect(res30h.escalatedCount).toBe(1);
      expect(res30h.escalations[0].level).toBe(1);
      expect(res30h.escalations[0].reason).toContain("unacknowledged");

      // 2. Now acknowledge the risk
      coordRepo.recordAcknowledgement({
        riskId: "risk-crit-unack",
        actorId: "usr-sarah",
        acknowledgedAt: "2026-11-25T17:00:00Z",
      });

      // Check at 50 hours: 2026-11-26T12:00:00Z -> Acknowledged risk must not escalate
      const res50h = escalationEngine.evaluateEscalations({ asOfDate: "2026-11-26T12:00:00Z" });
      expect(res50h.escalatedCount).toBe(0);
    });

    it("never escalates resolved or dismissed risks", () => {
      const policyConfig = NotificationPolicyConfigSchema.parse({});
      const escalationEngine = new EscalationEngine(coordRepo, riskRepo, memory, policyConfig, []);

      const resolvedRisk: RiskAssessment = {
        id: "risk-resolved",
        riskType: "DEADLINE_RISK",
        entityType: "TASK",
        entityId: "task-res-1",
        affectedTaskIds: ["task-res-1"],
        affectedProjectIds: [],
        affectedGoalIds: [],
        severity: "CRITICAL",
        confidence: "HIGH",
        score: 95,
        status: "RESOLVED",
        acknowledgedAt: null,
        acknowledgedBy: null,
        mitigationOwnerId: null,
        mitigationNotes: null,
        dismissedReason: null,
        dismissedAt: null,
        dismissedBy: null,
        firstDetectedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
        resolvedAt: "2026-11-25T10:00:00Z",
        explanation: "Resolved migration",
        impactSummary: "Fixed",
        recommendedAction: "None",
        evidenceQuote: "All good",
        rootCauseRiskId: null,
        ruleId: "DEADLINE_RISK_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(resolvedRisk);

      const res = escalationEngine.evaluateEscalations({ asOfDate: "2026-11-26T12:00:00Z" });
      expect(res.escalatedCount).toBe(0);
    });
  });

  describe("B. Notification Policy Deduplication & Fingerprint Stability", () => {
    it("suppresses notifications when only cosmetic prose in impact summary changes", () => {
      const policyEngine = new NotificationPolicyEngine(
        { autoApproveHigh: true },
        coordRepo,
        memory,
        [{ id: "usr-dev", name: "Dev Engineer" }]
      );

      const baseRisk: RiskAssessment = {
        id: "risk-dedup-1",
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: "task-100",
        affectedTaskIds: ["task-100"],
        affectedProjectIds: [],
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
        firstDetectedAt: "2026-11-26T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
        resolvedAt: null,
        explanation: "Overdue by 3 days",
        impactSummary: "Impact summary version 1",
        recommendedAction: "Complete task",
        evidenceQuote: "Due yesterday",
        rootCauseRiskId: null,
        ruleId: "OVERDUE_COMMITMENT_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };

      // Ingest task with owner
      memory.upsertCanonicalTask({
        id: "task-100",
        title: "Database schema migration",
        primaryOwnerId: "usr-dev",
        dueDate: "2026-11-23",
        status: "IN_PROGRESS",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
      });

      // 1. Initial evaluation proposes notification
      const eval1 = policyEngine.evaluateRisk(baseRisk, { asOfDate: "2026-11-26T14:00:00Z" });
      expect(eval1.action).toBe("APPROVED");
      expect(eval1.notification).toBeDefined();

      // 2. Cosmetic rewording of impact summary (different length and text)
      const cosmeticallyEditedRisk: RiskAssessment = {
        ...baseRisk,
        impactSummary: "A completely rewritten impact summary text with much longer wording that explains details",
      };

      const eval2 = policyEngine.evaluateRisk(cosmeticallyEditedRisk, { asOfDate: "2026-11-26T14:05:00Z" });
      // Should be SUPPRESSED because operational state (severity, status, affected tasks) did not change
      expect(eval2.action).toBe("SUPPRESSED");
      expect(eval2.suppressionReason).toContain("ALREADY_NOTIFIED");
    });

    it("triggers a new notification when structural dependencies change (material change)", () => {
      const policyEngine = new NotificationPolicyEngine(
        {},
        coordRepo,
        memory,
        [{ id: "usr-dev", name: "Dev Engineer" }]
      );

      memory.upsertCanonicalTask({
        id: "task-101",
        title: "Auth service rollout",
        primaryOwnerId: "usr-dev",
        dueDate: "2026-11-23",
        status: "IN_PROGRESS",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
      });

      const risk1: RiskAssessment = {
        id: "risk-struct-1",
        riskType: "BLOCKER_CASCADE",
        entityType: "TASK",
        entityId: "task-101",
        affectedTaskIds: ["task-101"],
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
        firstDetectedAt: "2026-11-26T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
        resolvedAt: null,
        explanation: "Auth service is blocking API",
        impactSummary: "Blocks 1 task",
        recommendedAction: "Unblock auth",
        evidenceQuote: "Auth blocked",
        rootCauseRiskId: null,
        ruleId: "BLOCKER_CASCADE_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };

      const eval1 = policyEngine.evaluateRisk(risk1, { asOfDate: "2026-11-26T14:00:00Z" });
      expect(eval1.action).toBe("APPROVED");

      // Material change: cascade expanded to affect another downstream task
      const expandedRisk: RiskAssessment = {
        ...risk1,
        affectedTaskIds: ["task-101", "task-downstream-2"],
      };

      const eval2 = policyEngine.evaluateRisk(expandedRisk, { asOfDate: "2026-11-26T14:15:00Z" });
      expect(eval2.action).toBe("APPROVED");
      expect(eval2.notification?.id).not.toBe(eval1.notification?.id);
    });

    it("correctly maps resolved critical risks to RISK_RESOLVED instead of NEW_CRITICAL_RISK", () => {
      const policyEngine = new NotificationPolicyEngine({}, coordRepo, memory, []);

      const resolvedRisk: RiskAssessment = {
        id: "risk-crit-resolved",
        riskType: "BLOCKER_CASCADE",
        entityType: "TASK",
        entityId: "task-102",
        affectedTaskIds: ["task-102"],
        affectedProjectIds: [],
        affectedGoalIds: [],
        severity: "CRITICAL",
        confidence: "HIGH",
        score: 95,
        status: "RESOLVED",
        acknowledgedAt: null,
        acknowledgedBy: null,
        mitigationOwnerId: null,
        mitigationNotes: null,
        dismissedReason: null,
        dismissedAt: null,
        dismissedBy: null,
        firstDetectedAt: "2026-11-26T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
        resolvedAt: "2026-11-26T11:00:00Z",
        explanation: "Blocker cleared",
        impactSummary: "Unblocked",
        recommendedAction: "None",
        evidenceQuote: "Unblocked now",
        rootCauseRiskId: null,
        ruleId: "BLOCKER_CASCADE_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };

      const eventType = policyEngine.mapRiskToEventType(resolvedRisk);
      expect(eventType).toBe("RISK_RESOLVED");
    });
  });

  describe("C. Recipient Routing & Batch Telemetry", () => {
    it("routes to co-owner if primary owner is missing", () => {
      const policyEngine = new NotificationPolicyEngine(
        {},
        coordRepo,
        memory,
        [{ id: "usr-coowner", name: "Co Owner" }]
      );

      memory.upsertCanonicalTask({
        id: "task-coowner-test",
        title: "API contract update",
        primaryOwnerId: null,
        coOwnerIds: ["usr-coowner"],
        dueDate: "2026-11-23",
        status: "IN_PROGRESS",
        firstObservedMeetingId: "m1",
        lastObservedMeetingId: "m1",
        firstObservedAt: "2026-11-20T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
      });

      const risk: RiskAssessment = {
        id: "risk-coowner",
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: "task-coowner-test",
        affectedTaskIds: ["task-coowner-test"],
        affectedProjectIds: [],
        affectedGoalIds: [],
        severity: "HIGH",
        confidence: "HIGH",
        score: 80,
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
        explanation: "Overdue",
        impactSummary: "Blocked",
        recommendedAction: "Fix",
        evidenceQuote: "Overdue",
        rootCauseRiskId: null,
        ruleId: "OVERDUE_COMMITMENT_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };

      const recipient = policyEngine.resolveRecipient(risk);
      expect(recipient.recipientId).toBe("usr-coowner");
      expect(recipient.recipientName).toBe("Co Owner");
    });

    it("distinguishes ROUTING_FAILED from routine policy suppressions in evaluateBatch", () => {
      // Policy engine without fallback channel
      const policyEngine = new NotificationPolicyEngine(
        { defaultFallbackChannel: "" },
        coordRepo,
        memory,
        []
      );

      const unroutableRisk: RiskAssessment = {
        id: "risk-unroutable",
        riskType: "UNOWNED_WORK",
        entityType: "TASK",
        entityId: "task-no-entity",
        affectedTaskIds: [],
        affectedProjectIds: [],
        affectedGoalIds: [],
        severity: "HIGH",
        confidence: "HIGH",
        score: 80,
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
        explanation: "No owner",
        impactSummary: "Unowned",
        recommendedAction: "Assign",
        evidenceQuote: "Unassigned",
        rootCauseRiskId: null,
        ruleId: "UNOWNED_WORK_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };

      const batchRes = policyEngine.evaluateBatch([unroutableRisk], { asOfDate: "2026-11-26T14:00:00Z" });
      expect(batchRes.routingFailures.length).toBe(1);
      expect(batchRes.routingFailures[0].riskId).toBe("risk-unroutable");
      expect(batchRes.suppressed.length).toBe(0);
    });
  });

  describe("D. Audit Ledger Table Isolation & Fail-Closed Behavior", () => {
    it("does not pollute task_proposals table with notification or mitigation audit events", () => {
      // 1. Log an operational notification transition
      auditLedger.appendTransitionEvent({
        entityId: "op-notif-99",
        entityType: "OPERATIONAL_NOTIFICATION",
        eventType: "NOTIFICATION_DISPATCHED",
        fromState: "READY_FOR_APPROVAL",
        toState: "ACTIVE",
        action: "DISPATCH_NOTIFICATION",
        actorId: "OPS_BRAIN_DISPATCHER",
        actorName: "Dispatcher",
        authMethod: "SYSTEM",
        proposalVersion: 1,
        proposalHash: "hash-notif-99",
        success: true,
      });

      // 2. Log a mitigation proposal transition
      auditLedger.appendTransitionEvent({
        entityId: "mit-prop-99",
        entityType: "MITIGATION_PROPOSAL",
        eventType: "MITIGATION_APPROVED",
        fromState: "READY_FOR_APPROVAL",
        toState: "APPROVED",
        action: "APPROVE_MITIGATION",
        actorId: "usr-admin",
        actorName: "Admin User",
        authMethod: "HUMAN_SIGNATURE",
        proposalVersion: 1,
        proposalHash: "hash-mit-99",
        success: true,
      });

      // Verify that task_proposals table remains completely empty
      const rows = storage.db.prepare("SELECT * FROM task_proposals;").all();
      expect(rows.length).toBe(0);
    });

    it("fails closed when audit ledger write fails during mitigation approval", () => {
      const failingLedger = {
        appendTransitionEvent: vi.fn().mockImplementation(() => {
          throw new Error("Disk quota exceeded / ledger corrupted");
        }),
      } as unknown as AuditLedger;

      const mitigationService = new MitigationService(coordRepo, failingLedger);

      coordRepo.proposeMitigation({
        id: "mit-audit-fail-1",
        riskId: "risk-x",
        actionType: "ASSIGN_OWNER",
        proposedAction: "Assign owner to task",
        targetEntityType: "TASK",
        targetEntityId: "task-x",
        rationale: "Unblock",
        expectedImpact: "High",
        approvalStatus: "PROPOSED",
      });

      const res = mitigationService.approveMitigation("mit-audit-fail-1", "usr-admin");
      expect(res.success).toBe(false);
      expect(res.error).toContain("Audit ledger transition failure");
    });

    it("fails closed when audit ledger write fails during notification dispatch initiation", async () => {
      const failingLedger = {
        appendTransitionEvent: vi.fn().mockImplementation(() => {
          throw new Error("Cryptographic hash chain broken");
        }),
      } as unknown as AuditLedger;

      const dispatchService = new ProactiveDispatchService(coordRepo, outbox, consoleAdapter, failingLedger);

      const notif = coordRepo.proposeNotification({
        id: "notif-audit-fail",
        eventType: "NEW_CRITICAL_RISK",
        recipientId: "usr-dev",
        severity: "CRITICAL",
        title: "Critical Alert",
        messageText: "Critical",
        fingerprint: "fp-fail",
        status: "APPROVED",
      });

      const res = await dispatchService.dispatchNotification(notif);
      expect(res.success).toBe(false);
      expect(res.status).toBe("FAILED");
      expect(res.error).toContain("Audit ledger write failure");
    });
  });

  describe("E. Timezone-Aware Digest Calendar Date", () => {
    it("correctly identifies the local calendar date when UTC has rolled over past midnight", async () => {
      const config = NotificationPolicyConfigSchema.parse({
        quietHours: {
          enabled: true,
          startHour: 22,
          endHour: 8,
          timezone: "America/New_York", // UTC-5
        },
        autoApproveDigest: true,
      });

      const digestService = new ScheduledDigestService(
        coordRepo,
        riskRepo,
        config
      );

      // In UTC, this is 2026-11-26T01:30:00Z.
      // In America/New_York (UTC-5), this is 2026-11-25 20:30 (8:30 PM on Nov 25).
      const res = await digestService.generateDigest({
        asOfDate: "2026-11-26T01:30:00Z",
        channel: "SLACK",
      });

      expect(res.generated).toBe(true);
      expect(res.notification?.title).toContain("2026-11-25");
      expect(res.notification?.entityId).toBe("digest-2026-11-25");

      // Running again with another time on the same local day (e.g. 2026-11-26T03:00:00Z = 22:00 Nov 25)
      // must detect DIGEST_ALREADY_GENERATED
      const resDuplicate = await digestService.generateDigest({
        asOfDate: "2026-11-26T03:00:00Z",
        channel: "SLACK",
      });
      expect(resDuplicate.generated).toBe(false);
      expect(resDuplicate.reason).toContain("DIGEST_ALREADY_GENERATED");
    });
  });
});

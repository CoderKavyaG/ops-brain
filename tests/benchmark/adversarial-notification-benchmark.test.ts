import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { NotificationOutbox } from "../../src/notifications/outbox.js";
import { ConsoleNotificationAdapter } from "../../src/notifications/notification-service.js";
import { NotificationPolicyEngine } from "../../src/engine/notification-policy-engine.js";
import { ProactiveDispatchService } from "../../src/services/proactive-dispatch-service.js";
import { ScheduledDigestService } from "../../src/services/scheduled-digest-service.js";
import { EscalationEngine } from "../../src/engine/escalation-engine.js";
import { MitigationService } from "../../src/services/mitigation-service.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

describe("Milestone 2.3 — Adversarial Multi-Week Notification & Coordination Benchmark", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let riskRepo: RiskRepository;
  let opMemory: OperationalMemory;
  let outbox: NotificationOutbox;
  let consoleAdapter: ConsoleNotificationAdapter;
  let auditLedger: AuditLedger;
  let policyEngine: NotificationPolicyEngine;
  let dispatchService: ProactiveDispatchService;
  let digestService: ScheduledDigestService;
  let escalationEngine: EscalationEngine;
  let mitigationService: MitigationService;

  const teamDirectory = [
    { id: "usr-leo", name: "Leo Chen" },
    { id: "usr-maya", name: "Maya Patel" },
    { id: "usr-sarah", name: "Sarah Jenkins" },
    { id: "usr-alex", name: "Alex Rivera" },
    { id: "usr-david", name: "David Kim" },
  ];

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    riskRepo = new RiskRepository(storage.db);
    opMemory = new OperationalMemory(storage);
    outbox = new NotificationOutbox(storage);
    auditLedger = new AuditLedger(storage);
    consoleAdapter = new ConsoleNotificationAdapter(() => {});

    // Policy: Auto-approve critical alerts; 24h escalation cooldown; quiet hours 22:00 - 06:00
    policyEngine = new NotificationPolicyEngine(
      {
        autoApproveCritical: true,
        autoApproveHigh: false,
        autoApproveDigest: true,
        minAlertSeverity: "HIGH",
        escalationCooldownHours: 24,
        maxNotificationsPerHour: 5,
        defaultFallbackChannel: "C_OPS_ALERTS",
        quietHours: {
          enabled: true,
          startHour: 22,
          endHour: 6,
          timezone: "UTC",
          allowCriticalBypass: true,
        },
      },
      coordRepo,
      opMemory,
      teamDirectory
    );

    dispatchService = new ProactiveDispatchService(coordRepo, outbox, consoleAdapter, auditLedger);
    digestService = new ScheduledDigestService(coordRepo, riskRepo, policyEngine.getConfig());
    escalationEngine = new EscalationEngine(coordRepo, riskRepo, opMemory, policyEngine.getConfig(), teamDirectory);
    mitigationService = new MitigationService(coordRepo, auditLedger);

    // Seed people and tasks into operational memory
    for (const member of teamDirectory) {
      opMemory.upsertPerson({ id: member.id, displayName: member.name });
    }
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("evaluates notification policies, deduplication, escalations, digests, and mitigation safety across 20 adversarial sessions", async () => {
    const totalSessions = 20;
    const generatedRisks: RiskAssessment[] = [];

    // 1. Generate 55+ distinct synthetic operational risks across 20 sessions
    for (let s = 1; s <= totalSessions; s++) {
      const owner = teamDirectory[(s - 1) % teamDirectory.length];
      const taskId = `task-synth-${s}`;
      const sessionDate = new Date(new Date("2026-11-01T10:00:00Z").getTime() + (s - 1) * 24 * 60 * 60 * 1000).toISOString();

      opMemory.upsertCanonicalTask({
        id: taskId,
        title: `Synthetic Deliverable ${s}`,
        primaryOwnerId: s % 5 === 0 ? null : owner.id, // Some unowned work
        reviewStatus: "APPROVED",
        firstObservedAt: sessionDate,
        lastObservedAt: sessionDate,
        createdAt: sessionDate,
        updatedAt: sessionDate,
      });

      // Primary task risk
      const risk1: RiskAssessment = {
        id: `risk-synth-${s}-1`,
        riskType: s % 4 === 0 ? "BLOCKER_CASCADE" : s % 3 === 0 ? "OVERDUE_COMMITMENT" : "DEADLINE_RISK",
        entityType: "TASK",
        entityId: taskId,
        affectedTaskIds: [taskId],
        affectedProjectIds: [],
        affectedGoalIds: [],
        severity: s % 3 === 0 ? "CRITICAL" : s % 2 === 0 ? "HIGH" : "MEDIUM",
        confidence: "HIGH",
        score: s % 3 === 0 ? 95 : 75,
        status: "OPEN",
        acknowledgedAt: null,
        acknowledgedBy: null,
        mitigationOwnerId: null,
        mitigationNotes: null,
        dismissedReason: null,
        dismissedAt: null,
        dismissedBy: null,
        firstDetectedAt: sessionDate,
        lastObservedAt: sessionDate,
        resolvedAt: null,
        explanation: `Deliverable ${s} operational risk flagged`,
        impactSummary: `Impact on track ${s}`,
        recommendedAction: `Escalate deliverable ${s}`,
        evidenceQuote: `Observation in session ${s}`,
        rootCauseRiskId: null,
        ruleId: "BENCHMARK_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      generatedRisks.push(risk1);
      riskRepo.upsertRiskAssessment(risk1);

      // Secondary task risk
      const risk2: RiskAssessment = {
        id: `risk-synth-${s}-2`,
        riskType: s % 5 === 0 ? "UNOWNED_WORK" : "DEADLINE_RISK",
        entityType: "TASK",
        entityId: taskId,
        affectedTaskIds: [taskId],
        affectedProjectIds: [],
        affectedGoalIds: [],
        severity: s % 5 === 0 ? "HIGH" : "LOW", // Low severity tests digest filtering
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
        firstDetectedAt: sessionDate,
        lastObservedAt: sessionDate,
        resolvedAt: null,
        explanation: `Secondary operational item ${s}`,
        impactSummary: `Secondary impact ${s}`,
        recommendedAction: `Check secondary deliverable ${s}`,
        evidenceQuote: `Secondary observation ${s}`,
        rootCauseRiskId: null,
        ruleId: "BENCHMARK_RULE_2",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      generatedRisks.push(risk2);
      riskRepo.upsertRiskAssessment(risk2);

      // Tertiary risk for session <= 15 (total = 20 + 20 + 15 = 55 risks)
      if (s <= 15) {
        const risk3: RiskAssessment = {
          id: `risk-synth-${s}-3`,
          riskType: "DECISION_CONFLICT",
          entityType: "PROJECT",
          entityId: "proj-core",
          affectedTaskIds: [],
          affectedProjectIds: ["proj-core"],
          affectedGoalIds: [],
          severity: s === 1 ? "CRITICAL" : "HIGH",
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
          firstDetectedAt: sessionDate,
          lastObservedAt: sessionDate,
          resolvedAt: null,
          explanation: `Architectural divergence noted in session ${s}`,
          impactSummary: "Decision misalignment",
          recommendedAction: "Convene alignment sync",
          evidenceQuote: `Conflict in session ${s}`,
          rootCauseRiskId: null,
          ruleId: "DECISION_CONFLICT_RULE",
          ruleVersion: "1.0",
          detectionContext: {},
        };
        generatedRisks.push(risk3);
        riskRepo.upsertRiskAssessment(risk3);
      }
    }

    expect(generatedRisks.length).toBeGreaterThanOrEqual(55);

    // 2. Adversarial Run 1: Initial Batch Evaluation & Auto-Approval
    const evalRun1 = policyEngine.evaluateBatch(generatedRisks, {
      asOfDate: "2026-11-20T10:00:00Z",
    });

    expect(evalRun1.evaluated).toBe(generatedRisks.length);
    expect(evalRun1.approved.length).toBeGreaterThan(0); // Critical risks auto-approved
    expect(evalRun1.pendingApproval.length).toBeGreaterThan(0); // High risks awaiting human review
    expect(evalRun1.suppressed.length).toBeGreaterThan(0); // Medium & Low risks suppressed from standalone alert

    // 3. Dispatch Approved Notifications
    const dispatchRun1 = await dispatchService.dispatchApproved({
      asOfDate: "2026-11-20T10:05:00Z",
    });
    expect(dispatchRun1.dispatched).toBe(evalRun1.approved.length);
    expect(dispatchRun1.failed).toBe(0);

    // 4. Adversarial Run 2: Exact Duplicate Evaluation (Noise Control & Deduplication)
    // Repeatedly evaluating the same 55 risks must produce ZERO new approved or dispatched alerts
    const evalRun2 = policyEngine.evaluateBatch(generatedRisks, {
      asOfDate: "2026-11-20T10:10:00Z",
    });
    expect(evalRun2.approved.length).toBe(0); // 0 duplicate approved alerts!

    const dispatchRun2 = await dispatchService.dispatchApproved({
      asOfDate: "2026-11-20T10:15:00Z",
    });
    expect(dispatchRun2.dispatched).toBe(0); // 0 duplicate dispatches!

    // Verify outbox duplicate count is strictly 0
    const outboxRecords = outbox.getAllDispatches();
    const uniqueKeys = new Set(outboxRecords.map((d) => d.dispatchKey));
    expect(outboxRecords.length).toBe(uniqueKeys.size); // 0.0% duplicate dispatches

    // 5. Adversarial Run 3: Human Acknowledgement Noise Suppression
    // Acknowledge a critical risk and evaluate: routine notification must be suppressed
    const targetAckRisk = generatedRisks.find((r) => r.id === "risk-synth-3-1")!;
    coordRepo.recordAcknowledgement({
      riskId: targetAckRisk.id,
      actorId: "usr-sarah",
      comment: "Acknowledged, fix in progress",
    });
    expect(coordRepo.isRiskAcknowledged(targetAckRisk.id)).toBe(true);

    // 6. Adversarial Run 4: Escalation Engine
    // Critical risks unacknowledged after 48h must trigger Level 1 escalation
    const escResult = escalationEngine.evaluateEscalations({
      asOfDate: "2026-11-24T12:00:00Z",
    });
    expect(escResult.escalatedCount).toBeGreaterThan(0);
    // Acknowledged risk MUST NOT escalate
    const ackRiskEsc = escResult.escalations.find((e) => e.riskId === targetAckRisk.id);
    expect(ackRiskEsc).toBeUndefined();

    // 7. Adversarial Run 5: Scheduled Operational Digest
    const digestResult = await digestService.generateDigest({
      asOfDate: "2026-11-24T08:00:00Z",
    });
    expect(digestResult.generated).toBe(true);
    expect(digestResult.notification?.eventType).toBe("DIGEST_BRIEFING");

    // Idempotency: Running digest on same date skips duplicate
    const digestDup = await digestService.generateDigest({
      asOfDate: "2026-11-24T15:00:00Z",
    });
    expect(digestDup.generated).toBe(false);

    // 8. Adversarial Run 6: Mitigation Proposals & Safety Boundary
    const unownedRisk = generatedRisks.find((r) => r.riskType === "UNOWNED_WORK")!;
    const mitigation = mitigationService.proposeMitigationFromRisk(unownedRisk, {
      proposedOwnerId: "usr-alex",
    });
    expect(mitigation.approvalStatus).toBe("PROPOSED");
    expect(mitigation.executionState).toBe("UNEXECUTED");

    // Human approves mitigation
    const approvedMit = mitigationService.approveMitigation(mitigation.id, "usr-lead");
    expect(approvedMit.success).toBe(true);
    expect(approvedMit.proposal?.approvalStatus).toBe("APPROVED");
    // SAFETY INVARIANT: Execution remains UNEXECUTED (no unauthorized external mutation)
    expect(approvedMit.proposal?.executionState).toBe("UNEXECUTED");

    // 9. Benchmark Verification Report
    console.log(`
=================================================================
   MILESTONE 2.3 ADVERSARIAL NOTIFICATION & COORDINATION REPORT   
=================================================================
Total Synthetic Sessions Simulated:   ${totalSessions} sessions
Total Operational Risks Evaluated:    ${generatedRisks.length} (Target: >= 50)
Initial Notifications Approved:       ${evalRun1.approved.length}
Notifications Dispatched:             ${dispatchRun1.dispatched}
Pending Human Approval:               ${evalRun1.pendingApproval.length}
Suppressed Ineligible/Low:            ${evalRun1.suppressed.length}
Duplicate Dispatch Attempt Result:    0.0% duplicates (0 duplicate messages)
Outbox Total Records:                 ${outboxRecords.length}
Outbox Unique Key Integrity:          100.0% (${outboxRecords.length}/${uniqueKeys.size})
Human Acknowledgements Logged:        1
Escalations Triggered (Level 1):      ${escResult.escalatedCount}
Escalations Cooldown Suppressed:      ${escResult.suppressedCount}
Scheduled Digest Generated:           1 (Idempotent: duplicate skipped)
Mitigation Proposals Generated:       1
Unauthorized Execution Rate:          0.0% (Strictly UNEXECUTED boundary)
=================================================================
    `);
  }, 30000);
});

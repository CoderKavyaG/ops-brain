import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { MitigationService } from "../../src/services/mitigation-service.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

describe("MitigationService & Human Execution Boundary (Milestone 2, Task M2.3)", () => {
  let storage: StorageEngine;
  let coordRepo: CoordinationRepository;
  let auditLedger: AuditLedger;
  let service: MitigationService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    coordRepo = new CoordinationRepository(storage);
    auditLedger = new AuditLedger(storage);
    service = new MitigationService(coordRepo, auditLedger);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("proposes safe mitigation actions derived from active operational risks", () => {
    const risk: RiskAssessment = {
      id: "risk-mit-1",
      riskType: "UNOWNED_WORK",
      entityType: "TASK",
      entityId: "task-99",
      affectedTaskIds: ["task-99"],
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
      explanation: "Deliverable has no assigned owner",
      impactSummary: "Work is stalled without clear ownership",
      recommendedAction: "Assign an accountable primary owner",
      evidenceQuote: "Needs an owner",
      rootCauseRiskId: null,
      ruleId: "UNOWNED_WORK_RULE",
      ruleVersion: "1.0",
      detectionContext: {},
    };

    const proposal = service.proposeMitigationFromRisk(risk, { proposedOwnerId: "usr-maya" });
    expect(proposal.actionType).toBe("ASSIGN_OWNER");
    expect(proposal.proposedAction).toBe("Assign an accountable primary owner");
    expect(proposal.targetEntityId).toBe("task-99");
    expect(proposal.proposedOwnerId).toBe("usr-maya");
    expect(proposal.approvalStatus).toBe("PROPOSED");
    expect(proposal.executionState).toBe("UNEXECUTED");
  });

  it("enforces human approval gate and prevents autonomous side-effect execution", () => {
    const prop = coordRepo.proposeMitigation({
      id: "mit-gate-1",
      riskId: "risk-blocker",
      actionType: "ESCALATE_BLOCKER",
      proposedAction: "Notify vendor about delayed shipment",
      targetEntityType: "TASK",
      targetEntityId: "task-vendor",
      rationale: "Stops production line",
      expectedImpact: "Saves 3 days",
      approvalStatus: "PROPOSED",
    });

    // Human approves the proposal
    const apprRes = service.approveMitigation(prop.id, "usr-lead");
    expect(apprRes.success).toBe(true);
    expect(apprRes.proposal?.approvalStatus).toBe("APPROVED");
    expect(apprRes.proposal?.approvedBy).toBe("usr-lead");

    // SAFETY GUARANTEE: Approval does NOT mutate Notion or perform external execution
    expect(apprRes.proposal?.executionState).toBe("UNEXECUTED");
  });

  it("supports human rejection with explanation", () => {
    const prop = coordRepo.proposeMitigation({
      id: "mit-rej-1",
      riskId: "risk-date",
      actionType: "REASSESS_DATE",
      proposedAction: "Push deadline by 2 weeks",
      targetEntityType: "PROJECT",
      targetEntityId: "proj-core",
      rationale: "Behind schedule",
      expectedImpact: "More breathing room",
      approvalStatus: "PROPOSED",
    });

    const rejRes = service.rejectMitigation(prop.id, "usr-lead", "Deadline is fixed for marketing contract");
    expect(rejRes.success).toBe(true);
    expect(rejRes.proposal?.approvalStatus).toBe("REJECTED");
    expect(rejRes.proposal?.rejectionReason).toBe("Deadline is fixed for marketing contract");
  });
});

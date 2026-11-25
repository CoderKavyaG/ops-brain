import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { ActionRepository } from "../../src/storage/action-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { MockNotionActionAdapter, LiveNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import { ActionProposalService } from "../../src/services/action-proposal-service.js";
import { ActionExecutionService } from "../../src/services/action-execution-service.js";
import { ActionReconciliationService } from "../../src/services/action-reconciliation-service.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

describe("TASK-M3.1-REVIEW: Adversarial Audit of Closed-Loop Execution", () => {
  let storage: StorageEngine;
  let actionRepo: ActionRepository;
  let opMemory: OperationalMemory;
  let riskRepo: RiskRepository;
  let auditLedger: AuditLedger;
  let adapter: MockNotionActionAdapter;
  let proposalService: ActionProposalService;
  let executionService: ActionExecutionService;
  let reconciliationService: ActionReconciliationService;

  const AS_OF_DATE = "2026-11-26T10:00:00Z";

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    actionRepo = new ActionRepository(storage);
    opMemory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    auditLedger = new AuditLedger(storage);

    adapter = new MockNotionActionAdapter([
      {
        pageId: "notion-task-review-1",
        title: "Core Payment Pipeline Refactor",
        ownerId: "usr-unassigned",
        ownerName: "Unassigned",
        dueDate: "2026-11-20", // Overdue relative to 2026-11-26
        status: "Not Started",
        priority: "MEDIUM",
        description: "Initial description",
      },
    ]);

    opMemory.upsertCanonicalTask({
      id: "notion-task-review-1",
      title: "Core Payment Pipeline Refactor",
      primaryOwnerId: "usr-unassigned",
      dueDate: "2026-11-20",
      status: "PROPOSED",
      priority: "MEDIUM",
      description: "Initial description",
      firstObservedMeetingId: "m1",
      lastObservedMeetingId: "m1",
      firstObservedAt: "2026-11-15T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
    });

    proposalService = new ActionProposalService(
      actionRepo,
      opMemory,
      riskRepo,
      adapter,
      auditLedger
    );
    executionService = new ActionExecutionService(
      actionRepo,
      opMemory,
      riskRepo,
      adapter,
      auditLedger
    );
    reconciliationService = new ActionReconciliationService(
      actionRepo,
      opMemory,
      adapter,
      auditLedger
    );
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  // =========================================================================
  // 1. RISK RESOLUTION CORRECTNESS (HIGHEST PRIORITY)
  // =========================================================================
  describe("1. Risk Resolution Correctness (Highest Priority)", () => {
    it("does NOT resolve an OVERDUE_COMMITMENT risk when action is merely an UPDATE_DESCRIPTION", async () => {
      const overdueRisk: RiskAssessment = {
        id: "risk-overdue-rev-1",
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: "notion-task-review-1",
        affectedTaskIds: ["notion-task-review-1"],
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
        firstDetectedAt: "2026-11-21T10:00:00Z",
        lastObservedAt: AS_OF_DATE,
        resolvedAt: null,
        explanation: "Task is 6 days overdue",
        impactSummary: "Delays payment gateway integration",
        recommendedAction: "Extend deadline or complete task",
        evidenceQuote: "Due on Nov 20",
        rootCauseRiskId: null,
        ruleId: "OVERDUE_COMMITMENT_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(overdueRisk);

      // Create UPDATE_DESCRIPTION action linked to this overdue risk
      const action = await proposalService.createProposal({
        riskId: "risk-overdue-rev-1",
        canonicalTaskId: "notion-task-review-1",
        externalPageId: "notion-task-review-1",
        actionType: "UPDATE_DESCRIPTION",
        proposedPayload: { description: "Updated with clarifying implementation notes" },
        rationale: "Clarify scope",
      });

      executionService.approveProposal(action.id, "usr-lead");
      const execResult = await executionService.executeAction(action.id, { asOfDate: AS_OF_DATE });

      expect(execResult.success).toBe(true);
      expect(execResult.status).toBe("VERIFIED");

      // INVARIANT: Risk MUST NOT be resolved because updating description did NOT clear overdue status!
      const riskAfter = riskRepo.getRiskById("risk-overdue-rev-1");
      expect(riskAfter?.status).toBe("OPEN");
      expect(riskAfter?.resolvedAt).toBeNull();
    });

    it("does NOT resolve an OVERDUE_COMMITMENT risk when CHANGE_DEADLINE sets a date still in the past", async () => {
      const overdueRisk: RiskAssessment = {
        id: "risk-overdue-rev-2",
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: "notion-task-review-1",
        affectedTaskIds: ["notion-task-review-1"],
        affectedProjectIds: [],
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
        firstDetectedAt: "2026-11-21T10:00:00Z",
        lastObservedAt: AS_OF_DATE,
        resolvedAt: null,
        explanation: "Task is overdue",
        impactSummary: "Impact",
        recommendedAction: "Fix",
        evidenceQuote: "Overdue quote",
        rootCauseRiskId: null,
        ruleId: "OVERDUE_COMMITMENT_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(overdueRisk);

      // Propose moving deadline to 2026-11-22 (which is STILL in the past relative to 2026-11-26)
      const action = await proposalService.createProposal({
        riskId: "risk-overdue-rev-2",
        canonicalTaskId: "notion-task-review-1",
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_DEADLINE",
        proposedPayload: { dueDate: "2026-11-22" },
        rationale: "Adjust deadline slightly",
      });

      executionService.approveProposal(action.id, "usr-lead");
      const execResult = await executionService.executeAction(action.id, { asOfDate: AS_OF_DATE });

      expect(execResult.success).toBe(true);
      expect(execResult.status).toBe("VERIFIED");

      // INVARIANT: Risk MUST remain OPEN because 2026-11-22 is still overdue relative to 2026-11-26
      const riskAfter = riskRepo.getRiskById("risk-overdue-rev-2");
      expect(riskAfter?.status).toBe("OPEN");
      expect(riskAfter?.resolvedAt).toBeNull();
    });

    it("DOES resolve an OVERDUE_COMMITMENT risk when CHANGE_DEADLINE sets a future date", async () => {
      const overdueRisk: RiskAssessment = {
        id: "risk-overdue-rev-3",
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: "notion-task-review-1",
        affectedTaskIds: ["notion-task-review-1"],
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
        firstDetectedAt: "2026-11-21T10:00:00Z",
        lastObservedAt: AS_OF_DATE,
        resolvedAt: null,
        explanation: "Task is overdue",
        impactSummary: "Impact",
        recommendedAction: "Fix",
        evidenceQuote: "Overdue quote",
        rootCauseRiskId: null,
        ruleId: "OVERDUE_COMMITMENT_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(overdueRisk);

      // Propose moving deadline to 2026-12-15 (future)
      const action = await proposalService.createProposal({
        riskId: "risk-overdue-rev-3",
        canonicalTaskId: "notion-task-review-1",
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_DEADLINE",
        proposedPayload: { dueDate: "2026-12-15" },
        rationale: "Realigned delivery milestone with team capacity",
      });

      executionService.approveProposal(action.id, "usr-lead");
      const execResult = await executionService.executeAction(action.id, { asOfDate: AS_OF_DATE });

      expect(execResult.success).toBe(true);
      expect(execResult.status).toBe("VERIFIED");

      // INVARIANT: Condition is genuinely cleared -> risk is RESOLVED
      const riskAfter = riskRepo.getRiskById("risk-overdue-rev-3");
      expect(riskAfter?.status).toBe("RESOLVED");
      expect(riskAfter?.resolvedAt).toBeDefined();
    });

    it("does NOT resolve an UNOWNED_WORK risk if reassigning to usr-unassigned", async () => {
      const unownedRisk: RiskAssessment = {
        id: "risk-unowned-rev-1",
        riskType: "UNOWNED_WORK",
        entityType: "TASK",
        entityId: "notion-task-review-1",
        affectedTaskIds: ["notion-task-review-1"],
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
        firstDetectedAt: "2026-11-21T10:00:00Z",
        lastObservedAt: AS_OF_DATE,
        resolvedAt: null,
        explanation: "No owner",
        impactSummary: "Impact",
        recommendedAction: "Assign owner",
        evidenceQuote: "Unassigned",
        rootCauseRiskId: null,
        ruleId: "UNOWNED_WORK_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(unownedRisk);

      const action = await proposalService.createProposal({
        riskId: "risk-unowned-rev-1",
        canonicalTaskId: "notion-task-review-1",
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_OWNER",
        proposedPayload: { ownerId: "usr-unassigned", ownerName: "Unassigned Placeholder" },
        rationale: "Placeholder owner",
      });

      executionService.approveProposal(action.id, "usr-lead");
      const execResult = await executionService.executeAction(action.id, { asOfDate: AS_OF_DATE });

      expect(execResult.success).toBe(true);
      // Risk must remain OPEN
      expect(riskRepo.getRiskById("risk-unowned-rev-1")?.status).toBe("OPEN");
    });
  });

  // =========================================================================
  // 2. APPROVAL INTEGRITY & CANONICAL HASH DETERMINISM
  // =========================================================================
  describe("2. Approval Integrity & Canonical Hash Determinism", () => {
    it("computes deterministic proposal hashes regardless of object key insertion order", () => {
      const beforeState1 = { title: "Refactor", status: "In Progress", dueDate: "2026-12-01" };
      const beforeState2 = { dueDate: "2026-12-01", title: "Refactor", status: "In Progress" };

      const proposedState1 = { ownerId: "usr-maya", ownerName: "Maya Patel" };
      const proposedState2 = { ownerName: "Maya Patel", ownerId: "usr-maya" };

      const hash1 = actionRepo.computeProposalHash({
        actionType: "CHANGE_OWNER",
        externalPageId: "page-1",
        beforeState: beforeState1 as any,
        proposedState: proposedState1 as any,
        version: 1,
      });

      const hash2 = actionRepo.computeProposalHash({
        actionType: "CHANGE_OWNER",
        externalPageId: "page-1",
        beforeState: beforeState2 as any,
        proposedState: proposedState2 as any,
        version: 1,
      });

      expect(hash1).toBe(hash2);
    });

    it("rejects execution if action is in REJECTED status", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_PRIORITY",
        proposedPayload: { priority: "URGENT" },
        rationale: "Test rejection",
      });

      executionService.rejectProposal(action.id, "usr-lead", "Not needed");
      const res = await executionService.executeAction(action.id);
      expect(res.success).toBe(false);
      expect(res.error).toContain("only APPROVED actions can be executed");
    });
  });

  // =========================================================================
  // 3. CRASH RECOVERY FOR STALE EXECUTING ACTIONS
  // =========================================================================
  describe("3. Execution Concurrency, Leases & Crash Recovery", () => {
    it("recovers stale EXECUTING action when external mutation already committed before crash", async () => {
      const action = await proposalService.createProposal({
        canonicalTaskId: "notion-task-review-1",
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_STATUS",
        proposedPayload: { status: "In Progress" },
        rationale: "Start work",
      });

      executionService.approveProposal(action.id, "usr-lead");

      // Claim action
      actionRepo.claimActionForExecution(action.id, "worker-crashed-1");
      expect(actionRepo.getAction(action.id)?.status).toBe("EXECUTING");

      // Simulate external mutation committed in Notion before process crashed
      adapter.setPage({
        ...adapter.getPage("notion-task-review-1")!,
        status: "In Progress",
      });

      // Run crash recovery
      const recovery = await executionService.recoverStaleExecutingAction(action.id);
      expect(recovery.recovered).toBe(true);
      expect(recovery.status).toBe("VERIFIED");

      // Local canonical memory is updated
      expect(opMemory.getCanonicalTaskById("notion-task-review-1")?.status).toBe("In Progress");
    });

    it("safely resets stale EXECUTING action back to APPROVED if external mutation never committed", async () => {
      const action = await proposalService.createProposal({
        canonicalTaskId: "notion-task-review-1",
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_STATUS",
        proposedPayload: { status: "In Progress" },
        rationale: "Start work",
      });

      executionService.approveProposal(action.id, "usr-lead");

      // Claim action
      actionRepo.claimActionForExecution(action.id, "worker-crashed-2");
      expect(actionRepo.getAction(action.id)?.status).toBe("EXECUTING");

      // External page was NEVER touched (still "Not Started")
      expect(adapter.getPage("notion-task-review-1")?.status).toBe("Not Started");

      // Run crash recovery
      const recovery = await executionService.recoverStaleExecutingAction(action.id);
      expect(recovery.recovered).toBe(true);
      expect(recovery.status).toBe("APPROVED");

      // Action can now be claimed and executed normally by another worker
      expect(actionRepo.getAction(action.id)?.status).toBe("APPROVED");
    });
  });

  // =========================================================================
  // 4. FAIL-CLOSED AUDIT LEDGER INVARIANT
  // =========================================================================
  describe("4. Fail-Closed Audit Invariant", () => {
    it("fails closed and marks FAILED if audit ledger throws during verification", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_PRIORITY",
        proposedPayload: { priority: "HIGH" },
        rationale: "Audit test",
      });

      executionService.approveProposal(action.id, "usr-lead");

      // Break audit ledger to simulate disk/trigger failure during verification
      const brokenAuditLedger = new AuditLedger(storage);
      const originalAppend = brokenAuditLedger.appendTransitionEvent.bind(brokenAuditLedger);
      brokenAuditLedger.appendTransitionEvent = (params: any) => {
        if (params.eventType === "ACTION_VERIFIED") {
          throw new Error("Disk I/O error on audit storage");
        }
        return originalAppend(params);
      };

      const failingExecutionService = new ActionExecutionService(
        actionRepo,
        opMemory,
        riskRepo,
        adapter,
        brokenAuditLedger
      );

      const res = await failingExecutionService.executeAction(action.id);
      expect(res.success).toBe(false);
      expect(res.status).toBe("FAILED");
      expect(res.error).toContain("Audit ledger failure during verification");
    });
  });

  // =========================================================================
  // 5. RECONCILIATION CORRECTNESS & VALIDATION
  // =========================================================================
  describe("5. Reconciliation Correctness & Validation", () => {
    it("rejects superficial reconciliation if notes or actor are missing", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-review-1",
        actionType: "CHANGE_DEADLINE",
        proposedPayload: { dueDate: "2026-12-01" },
        rationale: "Recon test",
      });

      actionRepo.markReconciliationRequired(action.id, "Simulated conflict");

      // Missing actorId
      const resNoActor = reconciliationService.markReconciled(action.id, "", "Some notes");
      expect(resNoActor.success).toBe(false);
      expect(resNoActor.error).toContain("Actor ID is required");

      // Too short notes
      const resShortNotes = reconciliationService.markReconciled(action.id, "usr-lead", "ok");
      expect(resShortNotes.success).toBe(false);
      expect(resShortNotes.error).toContain("Detailed resolution notes");
    });
  });

  // =========================================================================
  // 6. LIVE NOTION ACTION ADAPTER VALIDATION
  // =========================================================================
  describe("6. Live Notion Action Adapter Safety", () => {
    it("verifies UPDATE_DESCRIPTION correctly without falling into unsupported error", async () => {
      const mockClient = {
        getPage: async () => ({
          properties: {
            Description: {
              type: "rich_text",
              rich_text: [{ plain_text: "Updated live description" }],
            },
          },
          last_edited_time: "2026-11-26T10:00:00Z",
        }),
        updatePage: async () => ({ id: "page-1" }),
      } as any;

      const liveAdapter = new LiveNotionActionAdapter(mockClient, false);
      const action = {
        actionType: "UPDATE_DESCRIPTION",
        targetProperty: "Description",
        proposedState: { description: "Updated live description" },
      } as any;

      const evidence = await liveAdapter.verifyExternalState("page-1", action);
      expect(evidence.verified).toBe(true);
      expect(evidence.property).toBe("description");
      expect(evidence.observedValue).toBe("Updated live description");
      expect(evidence.error).toBeUndefined();
    });
  });
});

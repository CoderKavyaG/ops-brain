import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { ActionRepository } from "../../src/storage/action-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { MockNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import { ActionProposalService } from "../../src/services/action-proposal-service.js";
import { ActionExecutionService } from "../../src/services/action-execution-service.js";
import { ActionReconciliationService } from "../../src/services/action-reconciliation-service.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

describe("ActionExecutionService & Closed-Loop Verification (Milestone 3, Task M3.1)", () => {
  let storage: StorageEngine;
  let actionRepo: ActionRepository;
  let opMemory: OperationalMemory;
  let riskRepo: RiskRepository;
  let auditLedger: AuditLedger;
  let adapter: MockNotionActionAdapter;
  let proposalService: ActionProposalService;
  let executionService: ActionExecutionService;
  let reconciliationService: ActionReconciliationService;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    actionRepo = new ActionRepository(storage);
    opMemory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    auditLedger = new AuditLedger(storage);

    // Initial mock external task page
    adapter = new MockNotionActionAdapter([
      {
        pageId: "notion-task-1",
        title: "Database Index Optimization",
        ownerId: "usr-unassigned",
        ownerName: "Unassigned",
        dueDate: "2026-11-20",
        status: "Not Started",
        priority: "MEDIUM",
        description: "Initial task description",
      },
    ]);

    // Initial canonical task in operational memory
    opMemory.upsertCanonicalTask({
      id: "notion-task-1",
      title: "Database Index Optimization",
      primaryOwnerId: "usr-unassigned",
      dueDate: "2026-11-20",
      status: "PROPOSED",
      priority: "MEDIUM",
      description: "Initial task description",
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
      adapter
    );
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("1. Action Proposal Lifecycle & Validation", () => {
    it("proposes a structured action intervention derived from an unowned work risk", async () => {
      const risk: RiskAssessment = {
        id: "risk-unowned-1",
        riskType: "UNOWNED_WORK",
        entityType: "TASK",
        entityId: "notion-task-1",
        affectedTaskIds: ["notion-task-1"],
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
        explanation: "Task lacks an accountable primary owner",
        impactSummary: "Delays platform rollout",
        recommendedAction: "Assign an accountable engineer",
        evidenceQuote: "Who is owning the index optimization?",
        rootCauseRiskId: null,
        ruleId: "UNOWNED_WORK_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(risk);

      const action = await proposalService.proposeActionFromRisk(risk, {
        actionType: "CHANGE_OWNER",
        proposedPayload: { ownerId: "usr-sarah", ownerName: "Sarah Connor" },
      });

      expect(action.id).toBeDefined();
      expect(action.actionType).toBe("CHANGE_OWNER");
      expect(action.externalPageId).toBe("notion-task-1");
      expect(action.status).toBe("PROPOSED");
      expect(action.executionStatus).toBe("UNEXECUTED");
      expect(action.beforeState.ownerId).toBe("usr-unassigned");
      expect((action.proposedState as any).ownerId).toBe("usr-sarah");
      expect(action.proposalHash).toBeDefined();
    });

    it("rejects proposal creation if target page does not exist in external system", async () => {
      await expect(
        proposalService.createProposal({
          externalPageId: "non-existent-page",
          actionType: "CHANGE_STATUS",
          proposedPayload: { status: "Done" },
          rationale: "Complete deliverable",
        })
      ).rejects.toThrow("Failed to read current external state for target page");
    });

    it("rejects invalid payload schemas that violate the strict action taxonomy", async () => {
      await expect(
        proposalService.createProposal({
          externalPageId: "notion-task-1",
          actionType: "CHANGE_DEADLINE",
          proposedPayload: { dueDate: "invalid-date-format" }, // Must be YYYY-MM-DD
          rationale: "Move deadline",
        })
      ).rejects.toThrow();
    });
  });

  describe("2. Approval Safety & Hash Binding", () => {
    it("approves action proposal and binds cryptographic payload signature", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_DEADLINE",
        proposedPayload: { dueDate: "2026-12-05" },
        rationale: "Extend deadline to accommodate QA testing",
      });

      const res = executionService.approveProposal(action.id, "usr-tech-lead");
      expect(res.success).toBe(true);
      expect(res.action?.status).toBe("APPROVED");
      expect(res.action?.approvedBy).toBe("usr-tech-lead");
      expect(res.action?.approvalPayloadHash).toBe(action.proposalHash);
      expect(res.action?.approvalExpiresAt).toBeDefined();
    });

    it("rejects proposal and prevents execution", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_STATUS",
        proposedPayload: { status: "Cancelled" },
        rationale: "Cancel redundant work",
      });

      const rej = executionService.rejectProposal(action.id, "usr-tech-lead", "Deliverable is still required");
      expect(rej.success).toBe(true);
      expect(rej.action?.status).toBe("REJECTED");

      // Execution attempt must fail
      const exec = await executionService.executeAction(action.id);
      expect(exec.success).toBe(false);
      expect(exec.error).toContain("only APPROVED actions can be executed");
    });

    it("invalidates execution if approval has expired past TTL", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_PRIORITY",
        proposedPayload: { priority: "HIGH" },
        rationale: "Escalate priority",
      });

      // Approve with expiration at 2026-11-20
      executionService.approveProposal(action.id, "usr-tech-lead", {
        approvedAt: "2026-11-19T10:00:00Z",
        expiresAt: "2026-11-20T10:00:00Z",
      });

      // Execute at 2026-11-21 (after expiration)
      const res = await executionService.executeAction(action.id, {
        asOfDate: "2026-11-21T12:00:00Z",
      });

      expect(res.success).toBe(false);
      expect(res.status).toBe("EXPIRED");
      expect(res.error).toContain("expired");
    });
  });

  describe("3. Precondition Validation & Conflict Detection (Optimistic Concurrency)", () => {
    it("detects stale before-state and marks RECONCILIATION_REQUIRED when external state changed independently", async () => {
      // 1. Propose deadline change from 2026-11-20 to 2026-12-01
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_DEADLINE",
        proposedPayload: { dueDate: "2026-12-01" },
        rationale: "Extend deadline",
      });

      executionService.approveProposal(action.id, "usr-tech-lead");

      // 2. Simulate independent external edit in Notion: someone changed the deadline to 2026-11-25
      adapter.setPage({
        ...adapter.getPage("notion-task-1")!,
        dueDate: "2026-11-25",
      });

      // 3. Execution attempt should detect conflict and halt without overwriting!
      const exec = await executionService.executeAction(action.id);
      expect(exec.success).toBe(false);
      expect(exec.status).toBe("RECONCILIATION_REQUIRED");
      expect(exec.error).toContain("STALE_BEFORE_STATE");

      // Verify action status in repository
      const updatedAction = actionRepo.getAction(action.id);
      expect(updatedAction?.status).toBe("RECONCILIATION_REQUIRED");
      expect(updatedAction?.reconciliationNotes).toContain("changed independently");
    });
  });

  describe("4. Closed-Loop Execution, Verification & Memory Feedback", () => {
    it("executes approved change, verifies external Notion state, updates canonical task, and resolves risk", async () => {
      // 1. Create active risk in repository
      const risk: RiskAssessment = {
        id: "risk-overdue-1",
        riskType: "OVERDUE_COMMITMENT",
        entityType: "TASK",
        entityId: "notion-task-1",
        affectedTaskIds: ["notion-task-1"],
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
        firstDetectedAt: "2026-11-21T10:00:00Z",
        lastObservedAt: "2026-11-26T10:00:00Z",
        resolvedAt: null,
        explanation: "Task is overdue",
        impactSummary: "Stops launch",
        recommendedAction: "Move deadline",
        evidenceQuote: "Due on Nov 20",
        rootCauseRiskId: null,
        ruleId: "OVERDUE_COMMITMENT_RULE",
        ruleVersion: "1.0",
        detectionContext: {},
      };
      riskRepo.upsertRiskAssessment(risk);

      // 2. Propose deadline extension
      const action = await proposalService.createProposal({
        riskId: "risk-overdue-1",
        canonicalTaskId: "notion-task-1",
        externalPageId: "notion-task-1",
        actionType: "CHANGE_DEADLINE",
        proposedPayload: { dueDate: "2026-12-15" },
        rationale: "Realigned delivery milestone with team capacity",
      });

      // 3. Approve proposal
      executionService.approveProposal(action.id, "usr-lead");

      // 4. Execute action
      const execResult = await executionService.executeAction(action.id);
      expect(execResult.success).toBe(true);
      expect(execResult.status).toBe("VERIFIED");
      expect(execResult.verificationEvidence?.verified).toBe(true);
      expect(execResult.verificationEvidence?.observedValue).toBe("2026-12-15");

      // 5. Verify external Notion adapter state
      const externalPage = adapter.getPage("notion-task-1");
      expect(externalPage?.dueDate).toBe("2026-12-15");

      // 6. Verify Operational Memory Feedback: canonical task updated
      const canonical = opMemory.getCanonicalTaskById("notion-task-1");
      expect(canonical?.dueDate).toBe("2026-12-15");

      // 7. Verify Task Change History recorded
      const changes = opMemory.getTaskHistory("notion-task-1");
      expect(changes.length).toBeGreaterThan(0);
      expect(changes[0].changeType).toBe("DEADLINE_CHANGE");
      expect(changes[0].newValue).toBe("2026-12-15");

      // 8. Verify Risk Reassessment: risk automatically resolved
      const updatedRisk = riskRepo.getRiskById("risk-overdue-1");
      expect(updatedRisk?.status).toBe("RESOLVED");
      expect(updatedRisk?.resolvedAt).toBeDefined();
    });

    it("halts and flags RECONCILIATION_REQUIRED when mutation API reports success but external verification fails", async () => {
      // 1. Propose status change
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_STATUS",
        proposedPayload: { status: "Done" },
        rationale: "Mark task complete",
      });

      executionService.approveProposal(action.id, "usr-lead");

      // 2. Simulate adversarial verification discrepancy (e.g. Notion dropped the field)
      adapter.simulateVerificationMismatch = true;

      const execResult = await executionService.executeAction(action.id);
      expect(execResult.success).toBe(false);
      expect(execResult.status).toBe("RECONCILIATION_REQUIRED");
      expect(execResult.error).toContain("VERIFICATION_FAILED");

      // Verify canonical task was NOT updated prematurely!
      const canonical = opMemory.getCanonicalTaskById("notion-task-1");
      expect(canonical?.status).toBe("PROPOSED"); // Preserved!
    });
  });

  describe("5. Ambiguous Delivery & Timeout Recovery", () => {
    it("recovers and marks VERIFIED when socket times out but external mutation actually succeeded", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_PRIORITY",
        proposedPayload: { priority: "URGENT" },
        rationale: "Urgent fix required",
      });

      executionService.approveProposal(action.id, "usr-lead");

      // Simulate timeout where the mutation actually applied externally
      adapter.simulateTimeoutWithSuccess = true;

      const execResult = await executionService.executeAction(action.id);
      expect(execResult.success).toBe(true);
      expect(execResult.status).toBe("VERIFIED");
      expect(execResult.verificationEvidence?.observedValue).toBe("URGENT");
    });

    it("marks DELIVERY_UNCERTAIN without blind retries when socket times out and mutation did not apply", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_PRIORITY",
        proposedPayload: { priority: "URGENT" },
        rationale: "Urgent fix required",
      });

      executionService.approveProposal(action.id, "usr-lead");

      // Simulate timeout without mutation
      adapter.simulateTimeout = true;

      const execResult = await executionService.executeAction(action.id);
      expect(execResult.success).toBe(false);
      expect(execResult.status).toBe("DELIVERY_UNCERTAIN");

      // Run reconciliation service on the uncertain action
      const recon = await reconciliationService.reconcileAction(action.id);
      expect(recon.classification).toBe("DELIVERY_UNCERTAIN");
      expect(recon.recommendedAction).toContain("manual review");
    });
  });

  describe("6. Audit Integrity & Table Isolation", () => {
    it("fails closed when audit ledger write throws during action approval", () => {
      const failingLedger = {
        appendTransitionEvent: vi.fn().mockImplementation(() => {
          throw new Error("Disk quota exceeded / ledger corrupted");
        }),
      } as unknown as AuditLedger;

      const failingExecService = new ActionExecutionService(
        actionRepo,
        opMemory,
        riskRepo,
        adapter,
        failingLedger
      );

      const action = actionRepo.createAction({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_PRIORITY",
        targetProperty: "Priority",
        beforeState: { pageId: "notion-task-1", priority: "MEDIUM" },
        proposedState: { priority: "HIGH" },
        rationale: "Escalate",
      });

      const res = failingExecService.approveProposal(action.id, "usr-lead");
      expect(res.success).toBe(false);
      expect(res.error).toContain("Audit ledger transition failure");
    });

    it("does not pollute task_proposals table with action audit events", async () => {
      const action = await proposalService.createProposal({
        externalPageId: "notion-task-1",
        actionType: "CHANGE_STATUS",
        proposedPayload: { status: "In Progress" },
        rationale: "Start task",
      });

      executionService.approveProposal(action.id, "usr-lead");
      await executionService.executeAction(action.id);

      // Verify that task_proposals table remains completely empty
      const rows = storage.db.prepare("SELECT * FROM task_proposals;").all();
      expect(rows.length).toBe(0);
    });
  });
});

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";

describe("CoordinationRepository (Milestone 2, Task M2.3)", () => {
  let storage: StorageEngine;
  let repo: CoordinationRepository;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    repo = new CoordinationRepository(storage);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("Operational Notifications Lifecycle", () => {
    it("proposes, retrieves, approves, and marks notifications as dispatched", () => {
      const notif = repo.proposeNotification({
        id: "notif-1",
        eventType: "NEW_CRITICAL_RISK",
        riskId: "risk-101",
        entityId: "task-abc",
        recipientId: "usr-maya",
        channel: "SLACK",
        severity: "CRITICAL",
        title: "Launch deliverable is blocked",
        messageText: "🚨 Launch deliverable blocked by sample approval",
        fingerprint: "fp-123",
        status: "PENDING_APPROVAL",
        createdAt: "2026-11-26T10:00:00Z",
      });

      expect(notif.id).toBe("notif-1");
      expect(notif.status).toBe("PENDING_APPROVAL");

      // Retrieve by fingerprint
      const byFp = repo.getNotificationByFingerprint("fp-123");
      expect(byFp?.id).toBe("notif-1");

      // Approve notification
      const apprRes = repo.approveNotification("notif-1", "usr-lead", "2026-11-26T10:05:00Z");
      expect(apprRes.success).toBe(true);
      expect(apprRes.notification?.status).toBe("APPROVED");
      expect(apprRes.notification?.approvedBy).toBe("usr-lead");

      // Mark dispatched
      repo.markDispatched("notif-1", "disp-key-999", "2026-11-26T10:06:00Z");
      const dispatched = repo.getNotification("notif-1");
      expect(dispatched?.status).toBe("DISPATCHED");
      expect(dispatched?.dispatchKey).toBe("disp-key-999");
      expect(dispatched?.dispatchedAt).toBe("2026-11-26T10:06:00Z");
    });

    it("rejects notifications with human rationale", () => {
      repo.proposeNotification({
        id: "notif-rej",
        eventType: "NEW_HIGH_RISK",
        recipientId: "usr-leo",
        severity: "HIGH",
        title: "Test risk",
        messageText: "Testing reject",
        fingerprint: "fp-rej",
        status: "PENDING_APPROVAL",
      });

      const rejRes = repo.rejectNotification("notif-rej", "usr-lead", "Unnecessary noise for this track");
      expect(rejRes.success).toBe(true);
      expect(rejRes.notification?.status).toBe("REJECTED");
      expect(rejRes.notification?.suppressionReason).toBe("Unnecessary noise for this track");
    });
  });

  describe("Human Acknowledgements", () => {
    it("records acknowledgements for notifications and risks distinctly", () => {
      const ack1 = repo.recordAcknowledgement({
        notificationId: "notif-1",
        actorId: "usr-maya",
        comment: "Saw the message, checking now",
      });
      expect(ack1.notificationId).toBe("notif-1");
      expect(repo.isRiskAcknowledged("risk-999")).toBe(false);

      const ack2 = repo.recordAcknowledgement({
        riskId: "risk-999",
        actorId: "usr-leo",
        comment: "I own this blocker",
      });
      expect(ack2.riskId).toBe("risk-999");
      expect(repo.isRiskAcknowledged("risk-999")).toBe(true);
    });
  });

  describe("Risk Escalation History", () => {
    it("tracks bounded escalation records per risk", () => {
      repo.recordEscalation({
        riskId: "risk-cascade",
        escalationLevel: 1,
        reason: "Overdue 24h",
        recipientId: "usr-owner",
      });

      repo.recordEscalation({
        riskId: "risk-cascade",
        escalationLevel: 2,
        reason: "Overdue 48h and unaddressed",
        recipientId: "usr-lead",
      });

      const escalations = repo.getEscalationsForRisk("risk-cascade");
      expect(escalations.length).toBe(2);
      expect(escalations[0].escalationLevel).toBe(1);
      expect(escalations[1].escalationLevel).toBe(2);

      const latest = repo.getLatestEscalation("risk-cascade");
      expect(latest?.escalationLevel).toBe(2);
      expect(latest?.recipientId).toBe("usr-lead");
    });
  });

  describe("Mitigation Proposals", () => {
    it("persists mitigation proposals with strict human approval gates", () => {
      const prop = repo.proposeMitigation({
        id: "mit-1",
        riskId: "risk-101",
        actionType: "ESCALATE_BLOCKER",
        proposedAction: "Request updated ETA from supplier",
        targetEntityType: "TASK",
        targetEntityId: "task-xyz",
        rationale: "Blocks launch",
        expectedImpact: "Unblocks 3 tasks",
        proposedOwnerId: "usr-leo",
        approvalStatus: "PROPOSED",
      });

      expect(prop.approvalStatus).toBe("PROPOSED");
      expect(prop.executionState).toBe("UNEXECUTED");

      const appr = repo.approveMitigationProposal("mit-1", "usr-lead");
      expect(appr.success).toBe(true);
      expect(appr.proposal?.approvalStatus).toBe("APPROVED");
      // Safety guarantee: approval does NOT execute side effects
      expect(appr.proposal?.executionState).toBe("UNEXECUTED");
    });
  });

  describe("Scheduled Digest State", () => {
    it("checkpoints digest generation history idempotently", () => {
      repo.recordDigestState({
        digestType: "DAILY_DIGEST",
        channel: "SLACK",
        recipientId: "C_OPS_ALERTS",
        lastGeneratedAt: "2026-11-26T08:00:00Z",
        summaryJson: JSON.stringify({ criticalCount: 2 }),
      });

      const state = repo.getLatestDigestState("DAILY_DIGEST");
      expect(state).not.toBeNull();
      expect(state?.recipientId).toBe("C_OPS_ALERTS");
      expect(state?.lastGeneratedAt).toBe("2026-11-26T08:00:00Z");
    });
  });
});

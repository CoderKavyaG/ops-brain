import { describe, it, expect, beforeEach } from "vitest";
import crypto from "crypto";
import { createStorageEngine } from "../../../src/storage/index.js";
import { SlackInteractionRepository } from "../../../src/storage/slack-interaction-repository.js";
import { SlackAuthorizer } from "../../../src/integrations/slack/authorizer.js";
import { SlackInteractionHandler } from "../../../src/integrations/slack/interaction-handler.js";
import { SlackInteractionReceiver } from "../../../src/integrations/slack/receiver.js";
import { SlackSignatureVerifier } from "../../../src/integrations/slack/signature-verifier.js";
import { ActionRepository } from "../../../src/storage/action-repository.js";
import { OperationalMemory } from "../../../src/storage/operational-memory.js";
import { RiskRepository } from "../../../src/storage/risk-repository.js";
import { CoordinationRepository } from "../../../src/storage/coordination-repository.js";
import { AuditLedger } from "../../../src/storage/audit-ledger.js";
import { MockNotionActionAdapter } from "../../../src/integrations/notion/action-adapter.js";
import { ActionExecutionService } from "../../../src/services/action-execution-service.js";
import { ActionReconciliationService } from "../../../src/services/action-reconciliation-service.js";
import { JobRepository } from "../../../src/storage/job-repository.js";
import { BackgroundEngine } from "../../../src/services/background-engine.js";
import { SourceRepository } from "../../../src/storage/source-repository.js";
import { SourcePollerService, MockSourceAdapter } from "../../../src/services/source-poller-service.js";
import type { RiskAssessment } from "../../../src/contracts/risk-engine.js";

function signRequest(secret: string, timestamp: number, body: string): Record<string, string> {
  const hash = crypto
    .createHmac("sha256", secret)
    .update(`v0:${timestamp}:${body}`, "utf8")
    .digest("hex");
  return {
    "x-slack-signature": `v0=${hash}`,
    "x-slack-request-timestamp": String(timestamp),
  };
}

describe("Slack Interaction Handlers & Receiver (Task M4.1)", () => {
  const signingSecret = "test-slack-secret-1234567890abcdef";
  const workspaceId = "T01234567";
  const adminSlackId = "U_ADMIN_01";
  const observerSlackId = "U_OBSERVER_01";

  let storage: ReturnType<typeof createStorageEngine>;
  let interactionRepo: SlackInteractionRepository;
  let authorizer: SlackAuthorizer;
  let actionRepo: ActionRepository;
  let opMemory: OperationalMemory;
  let riskRepo: RiskRepository;
  let coordRepo: CoordinationRepository;
  let auditLedger: AuditLedger;
  let adapter: MockNotionActionAdapter;
  let executionService: ActionExecutionService;
  let reconciliationService: ActionReconciliationService;
  let handler: SlackInteractionHandler;
  let receiver: SlackInteractionReceiver;

  beforeEach(() => {
    SlackSignatureVerifier.clearCache();
    storage = createStorageEngine({ dbPath: ":memory:" });
    interactionRepo = new SlackInteractionRepository(storage);
    authorizer = new SlackAuthorizer(interactionRepo, {
      allowedWorkspaceIds: [workspaceId],
    });
    actionRepo = new ActionRepository(storage);
    opMemory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    coordRepo = new CoordinationRepository(storage);
    auditLedger = new AuditLedger(storage);

    adapter = new MockNotionActionAdapter([
      {
        pageId: "task-notion-101",
        title: "Migrate Postgres Schema",
        ownerId: "usr-old-owner",
        ownerName: "Alice",
        dueDate: "2026-11-20",
        status: "In Progress",
        priority: "HIGH",
        description: "Postgres schema migration",
      },
    ]);

    opMemory.upsertCanonicalTask({
      id: "task-notion-101",
      title: "Migrate Postgres Schema",
      primaryOwnerId: "usr-old-owner",
      dueDate: "2026-11-20",
      status: "IN_PROGRESS",
      priority: "HIGH",
      firstObservedAt: "2026-11-15T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      firstObservedMeetingId: "m1",
      lastObservedMeetingId: "m1",
    });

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

    handler = new SlackInteractionHandler({
      authorizer,
      interactionRepo,
      actionRepo,
      actionExecutionService: executionService,
      reconciliationService,
      riskRepo,
      coordRepo,
      opMemory,
      auditLedger,
    });

    receiver = new SlackInteractionReceiver(handler, {
      signingSecret,
      toleranceSeconds: 300,
    });

    // Seed authorizations
    interactionRepo.authorizeActor({
      workspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice-ops",
      roles: ["ADMIN", "APPROVER"],
    });

    interactionRepo.authorizeActor({
      workspaceId,
      slackUserId: observerSlackId,
      actorId: "actor-bob-observer",
      roles: ["VIEWER"],
    });
  });

  it("rejects interactions from non-allowlisted workspaces", async () => {
    const response = await handler.handleInteraction({
      workspaceId: "T_UNKNOWN_WORKSPACE",
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(403);
    expect(response.message?.text).toContain("Access Denied");
  });

  it("rejects interactions from unregistered Slack users", async () => {
    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: "U_STRANGER",
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(403);
    expect(response.message?.text).toContain("Access Denied");
  });

  it("rejects interactions from revoked Slack users", async () => {
    interactionRepo.revokeAuthorization(workspaceId, adminSlackId);

    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(403);
    expect(response.message?.text).toContain("revoked");
  });

  it("rejects action approval from users lacking APPROVE_ACTION permission", async () => {
    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: observerSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(403);
    expect(response.message?.text).toContain("APPROVE_ACTION");
  });

  it("executes an approved action through M3.1 closed-loop execution and records verification", async () => {
    // 1. Create proposal directly
    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Reassign postgres migration to Bob",
      targetProperty: "ownerId",
    });

    const actionId = action.id;
    const actionVersion = action.version;
    const proposalHash = action.proposalHash;

    // 2. Submit approval via Slack
    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: {
        actionId,
        version: actionVersion,
        proposalHash,
      },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(200);

    // 3. Verify external Notion adapter changed
    const externalTask = await adapter.readExternalState("task-notion-101");
    expect(externalTask?.ownerId).toBe("usr-new-owner");

    // 4. Verify Action in ActionRepository is VERIFIED
    const updatedAction = actionRepo.getAction(actionId)!;
    expect(updatedAction.status).toBe("VERIFIED");
    expect(updatedAction.verificationStatus).toBe("VERIFIED");
    expect(updatedAction.approvedBy).toBe("actor-alice-ops");

    // 5. Verify Operational Memory updated
    const canonical = opMemory.getCanonicalTaskById("task-notion-101");
    expect(canonical?.primaryOwnerId).toBe("usr-new-owner");

    // 6. Verify Slack Interaction record
    const recent = interactionRepo.getRecentInteractions(10);
    expect(recent.length).toBeGreaterThan(0);
    const interRecord = recent.find((r) => r.actionId === "approve_action");
    expect(interRecord?.state).toBe("VERIFIED");
    expect(interRecord?.actorId).toBe("actor-alice-ops");

    // 7. Verify Audit Ledger
    const events = auditLedger.getEventsForEntity(actionId);
    expect(events.some((e) => e.eventType === "SLACK_APPROVAL_PROCESSED")).toBe(true);
  });

  it("rejects approval if proposal version has been superseded", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Reassign to Bob",
      targetProperty: "ownerId",
    });
    const actionId = action.id;

    // Simulate update to version 2
    storage.db.prepare("UPDATE operational_actions SET version = ? WHERE id = ?").run(2, actionId);

    // Submit approval expecting v1
    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: {
        actionId,
        version: 1,
        proposalHash: action.proposalHash,
      },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(409);
    expect(response.message?.text).toContain("Proposal Modified");

    // Verify action was NOT executed
    const unchanged = actionRepo.getAction(actionId)!;
    expect(unchanged.status).toBe("PROPOSED");
  });

  it("rejects approval if proposal cryptographic hash does not match", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Reassign to Bob",
      targetProperty: "ownerId",
    });
    const actionId = action.id;

    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: {
        actionId,
        version: 1,
        proposalHash: "tampered-proposal-hash-ffffffff",
      },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(409);
    expect(response.message?.text).toContain("Proposal Hash Mismatch");
  });

  it("handles action proposal rejection cleanly", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Reassign to Bob",
      targetProperty: "ownerId",
    });
    const actionId = action.id;

    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "reject_action",
      actionValue: {
        actionId,
        version: 1,
        reason: "Bob is already overbooked this sprint",
      },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(200);

    const rejected = actionRepo.getAction(actionId)!;
    expect(rejected.status).toBe("REJECTED");
    expect(rejected.rejectionReason).toBe("Bob is already overbooked this sprint");
    expect(rejected.rejectedBy).toBe("actor-alice-ops");
  });

  it("handles risk acknowledgement without falsely resolving the risk condition", async () => {
    const risk: RiskAssessment = {
      id: "risk-overdue-1",
      riskType: "OVERDUE_COMMITMENT",
      entityType: "TASK",
      entityId: "task-notion-101",
      affectedTaskIds: ["task-notion-101"],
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
      firstDetectedAt: new Date().toISOString(),
      lastObservedAt: new Date().toISOString(),
      resolvedAt: null,
      evidenceQuote: "Migration past due",
      explanation: "Postgres schema migration past due",
      impactSummary: "Delays milestone",
      recommendedAction: "Escalate to lead",
      rootCauseRiskId: null,
      ruleId: "RULE_OVERDUE",
      ruleVersion: "1.0",
      detectionContext: {},
    };
    riskRepo.upsertRiskAssessment(risk);

    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "acknowledge_risk",
      actionValue: {
        riskId: "risk-overdue-1",
      },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(200);

    // Verify risk in RiskRepository is ACKNOWLEDGED (NOT RESOLVED)
    const storedRisk = riskRepo.getRiskById("risk-overdue-1")!;
    expect(storedRisk.status).toBe("ACKNOWLEDGED");
    expect(storedRisk.acknowledgedBy).toBe("actor-alice-ops");

    // Invariant: it must still appear in active risks because condition has not cleared
    const activeRisks = riskRepo.getActiveRisks();
    expect(activeRisks.some((r) => r.id === "risk-overdue-1")).toBe(true);

    // CoordinationRepository has record
    const acks = coordRepo.getAcknowledgements({ riskId: "risk-overdue-1" });
    expect(acks.length).toBe(1);
    expect(acks[0].actorId).toBe("actor-alice-ops");
  });

  it("processes inbound HTTP requests via SlackInteractionReceiver with URL-encoded payload", async () => {
    const payload = {
      type: "block_actions",
      team: { id: workspaceId },
      user: { id: adminSlackId },
      channel: { id: "C999" },
      message: { ts: "1700000000.123456" },
      actions: [
        {
          action_id: "view_context",
          value: JSON.stringify({ actionId: "non-existent-action", type: "ACTION" }),
        },
      ],
    };

    const rawBody = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const nowMs = 1700000000000;
    const nowSec = Math.floor(nowMs / 1000);
    const headers = signRequest(signingSecret, nowSec, rawBody);

    const httpResponse = await receiver.handleRequest({
      headers,
      rawBody,
      nowMs,
    });

    expect(httpResponse.statusCode).toBe(404);
    const parsedBody = JSON.parse(httpResponse.body);
    expect(parsedBody.text).toContain("Not Found");
  });

  it("rejects unauthorized HTTP requests via SlackInteractionReceiver with 401", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const nowMs = 1700000000000;

    const httpResponse = await receiver.handleRequest({
      headers: {
        "x-slack-signature": "v0=badbadbadbadbadbadbadbadbadbad",
        "x-slack-request-timestamp": String(Math.floor(nowMs / 1000)),
      },
      rawBody,
      nowMs,
    });

    expect(httpResponse.statusCode).toBe(401);
    const parsed = JSON.parse(httpResponse.body);
    expect(parsed.error).toBe("Unauthorized");
  });

  it("fails closed with 500 when audit ledger write fails during approval (SEC-M4.1-001)", async () => {
    // Inject failure into audit ledger
    auditLedger.appendTransitionEvent = () => {
      throw new Error("Audit ledger disk failure (injected)");
    };

    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Reassign postgres migration",
      targetProperty: "ownerId",
    });

    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: {
        actionId: action.id,
        version: action.version,
        proposalHash: action.proposalHash,
      },
      rawPayload: {} as any,
    });

    // Invariant: must fail closed with 500 and not report success
    expect(response.statusCode).toBe(500);
    expect(response.error).toContain("Audit ledger");
    expect(response.message?.text).toContain("Approval Failed");

    // Interaction repository must record failure
    const recent = interactionRepo.getRecentInteractions(5);
    const failedInteraction = recent.find((r) => r.actionId === "approve_action");
    expect(failedInteraction?.state).toBe("FAILED");
  });

  it("supports fast HTTP 200 acknowledgment with decoupled asynchronous execution (SEC-M4.1-003)", async () => {
    // Simulate slow external Notion adapter
    const origApply = adapter.applyAction.bind(adapter);
    adapter.applyAction = async (action) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return origApply(action);
    };

    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Fast ack test",
      targetProperty: "ownerId",
    });

    const start = Date.now();
    const response = await handler.handleInteraction(
      {
        workspaceId,
        slackUserId: adminSlackId,
        channelId: "C123",
        messageTs: "1700000.001",
        actionId: "approve_action",
        actionValue: {
          actionId: action.id,
          version: action.version,
          proposalHash: action.proposalHash,
        },
        rawPayload: {} as any,
      },
      { asyncExecution: true }
    );
    const duration = Date.now() - start;

    // Fast ack returns well before the 150ms adapter execution finishes
    expect(duration).toBeLessThan(120);
    expect(response.statusCode).toBe(200);

    // Wait for decoupled background execution to settle
    await new Promise((resolve) => setTimeout(resolve, 200));
    const finalAction = actionRepo.getAction(action.id)!;
    expect(finalAction.status).toBe("VERIFIED");
  });

  it("returns safe In-Progress status for in-flight concurrent duplicates (SEC-M4.1-005)", async () => {
    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "In-flight concurrency test",
      targetProperty: "ownerId",
    });

    // Pre-seed an interaction in PROCESSING state
    const { record } = interactionRepo.recordInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice-ops",
      channelId: "C123",
      messageTs: "1700000.001",
      interactionType: "block_actions",
      actionId: "approve_action",
      actionValue: { actionId: action.id, version: 1 },
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: action.id,
      targetVersion: 1,
    });
    interactionRepo.updateInteractionState(record.id, "PROCESSING");

    // Second incoming request with the same trigger/message
    const dupResponse = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.001",
      actionId: "approve_action",
      actionValue: { actionId: action.id, version: 1 },
      rawPayload: {} as any,
    });

    expect(dupResponse.statusCode).toBe(200);
    expect(dupResponse.message?.text).toContain("In Progress");
  });

  // =========================================================================
  // TASK-M4.1.3 Hardening Tests
  // =========================================================================

  it("atomically enqueues durable background job on Slack approval (SEC-M4.1-101)", async () => {
    const jobRepo = new JobRepository(storage);
    const sourceRepo = new SourceRepository(storage);
    const sourcePoller = new SourcePollerService(sourceRepo, jobRepo, new MockSourceAdapter(), auditLedger);
    const engine = new BackgroundEngine(
      jobRepo,
      sourceRepo,
      sourcePoller,
      null,
      null,
      null,
      null,
      auditLedger,
      {
        actionExecutionService: executionService,
        interactionRepo,
        actionRepo,
      }
    );

    const handlerWithJobs = new SlackInteractionHandler({
      authorizer,
      interactionRepo,
      actionRepo,
      actionExecutionService: executionService,
      reconciliationService,
      riskRepo,
      coordRepo,
      opMemory,
      auditLedger,
      jobRepo,
    });

    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Durable job test",
      targetProperty: "ownerId",
    });

    // 1. Approve via Slack with async mode
    const response = await handlerWithJobs.handleInteraction(
      {
        workspaceId,
        slackUserId: adminSlackId,
        channelId: "C123",
        messageTs: "1700000.999",
        actionId: "approve_action",
        actionValue: { actionId: action.id, version: 1, proposalHash: action.proposalHash },
        rawPayload: {} as any,
      },
      { asyncExecution: true }
    );

    // Fast HTTP 200 returned immediately
    expect(response.statusCode).toBe(200);

    // Operational action is approved in SQLite
    const approvedAction = actionRepo.getAction(action.id)!;
    expect(approvedAction.status).toBe("APPROVED");

    // Interaction state is EXECUTION_QUEUED
    const recent = interactionRepo.getRecentInteractions(5);
    const interaction = recent.find((r) => r.targetEntityId === action.id);
    expect(interaction?.state).toBe("EXECUTION_QUEUED");

    // Durable job is stored in background_jobs table
    const pendingJobs = storage.db.prepare("SELECT * FROM background_jobs WHERE job_type = 'ACTION_EXECUTION'").all() as any[];
    expect(pendingJobs.length).toBe(1);
    const parsedPayload = JSON.parse(pendingJobs[0].payload_json);
    expect(parsedPayload.actionId).toBe(action.id);
    expect(parsedPayload.interactionId).toBe(interaction?.id);

    // 2. Background engine processes the job
    const stepResult = await engine.step();
    expect(stepResult).not.toBeNull();
    expect(stepResult?.status).toBe("COMPLETED");

    // 3. Final state is VERIFIED in both repos and external adapter
    const finalAction = actionRepo.getAction(action.id)!;
    expect(finalAction.status).toBe("VERIFIED");
    const finalInteraction = interactionRepo.getInteraction(interaction!.id)!;
    expect(finalInteraction.state).toBe("VERIFIED");

    const external = await adapter.readExternalState("task-notion-101");
    expect(external.ownerId).toBe("usr-new-owner");
  });

  it("rolls back approval atomically when audit ledger fails, leaving no stranded approved actions (SEC-M4.1-101)", async () => {
    const jobRepo = new JobRepository(storage);
    const handlerWithJobs = new SlackInteractionHandler({
      authorizer,
      interactionRepo,
      actionRepo,
      actionExecutionService: executionService,
      reconciliationService,
      riskRepo,
      coordRepo,
      opMemory,
      auditLedger,
      jobRepo,
    });

    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Audit rollback test",
      targetProperty: "ownerId",
    });

    // Sabotage audit ledger
    auditLedger.appendTransitionEvent = () => {
      throw new Error("Simulated disk full / corruption in audit ledger");
    };

    const response = await handlerWithJobs.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.888",
      actionId: "approve_action",
      actionValue: { actionId: action.id, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(500);
    expect(response.error).toContain("Simulated disk full");

    // Action MUST remain PROPOSED (not APPROVED)
    const rolledBackAction = actionRepo.getAction(action.id)!;
    expect(rolledBackAction.status).toBe("PROPOSED");

    // Zero background jobs enqueued
    const pendingJobs = storage.db.prepare("SELECT * FROM background_jobs WHERE job_type = 'ACTION_EXECUTION'").all() as any[];
    expect(pendingJobs.length).toBe(0);

    // Interaction marked FAILED
    const recent = interactionRepo.getRecentInteractions(5);
    const interaction = recent.find((r) => r.targetEntityId === action.id);
    expect(interaction?.state).toBe("FAILED");
  });

  it("survives process restart: enqueued job executes correctly on new engine instance (SEC-M4.1-101)", async () => {
    const jobRepo = new JobRepository(storage);
    const handlerWithJobs = new SlackInteractionHandler({
      authorizer,
      interactionRepo,
      actionRepo,
      actionExecutionService: executionService,
      reconciliationService,
      riskRepo,
      coordRepo,
      opMemory,
      auditLedger,
      jobRepo,
    });

    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Restart durability test",
      targetProperty: "ownerId",
    });

    await handlerWithJobs.handleInteraction(
      {
        workspaceId,
        slackUserId: adminSlackId,
        channelId: "C123",
        messageTs: "1700000.777",
        actionId: "approve_action",
        actionValue: { actionId: action.id, version: 1, proposalHash: action.proposalHash },
        rawPayload: {} as any,
      },
      { asyncExecution: true }
    );

    // Simulate process termination and restart with a fresh BackgroundEngine
    const freshSourceRepo = new SourceRepository(storage);
    const freshJobRepo = new JobRepository(storage);
    const freshPoller = new SourcePollerService(freshSourceRepo, freshJobRepo, new MockSourceAdapter(), auditLedger);
    const restartedEngine = new BackgroundEngine(
      freshJobRepo,
      freshSourceRepo,
      freshPoller,
      null,
      null,
      null,
      null,
      auditLedger,
      {
        actionExecutionService: executionService,
        interactionRepo,
        actionRepo,
      }
    );

    const stepResult = await restartedEngine.step();
    expect(stepResult).not.toBeNull();
    expect(stepResult?.status).toBe("COMPLETED");

    const updated = actionRepo.getAction(action.id)!;
    expect(updated.status).toBe("VERIFIED");
  });

  it("rejects invalid Content-Type with HTTP 415 Unsupported Media Type (SEC-M4.1-106)", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const nowMs = 1700000000000;
    const nowSec = Math.floor(nowMs / 1000);
    const headers = signRequest(signingSecret, nowSec, rawBody);

    // 1. Text plain
    const resText = await receiver.handleRequest({
      headers: { ...headers, "content-type": "text/plain" },
      rawBody,
      nowMs,
    });
    expect(resText.statusCode).toBe(415);
    expect(JSON.parse(resText.body).error).toBe("Unsupported Media Type");

    // 2. Application XML
    const resXml = await receiver.handleRequest({
      headers: { ...headers, "content-type": "application/xml" },
      rawBody,
      nowMs,
    });
    expect(resXml.statusCode).toBe(415);

    // 3. Valid content types with parameters are accepted
    const validBody = `payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", team: { id: "T_UNKNOWN" }, user: { id: "U_STRANGER" }, actions: [{ action_id: "view_context" }] }))}`;
    const validHeaders = signRequest(signingSecret, nowSec, validBody);
    const resValidForm = await receiver.handleRequest({
      headers: { ...validHeaders, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      rawBody: validBody,
      nowMs,
    });
    // Signature verified; fails authorization cleanly with 403 (not 415)
    expect(resValidForm.statusCode).toBe(403);
  });

  it("prevents TOCTOU race condition: cannot reject an action that was already approved (SEC-M4.1-103)", async () => {
    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Race test",
      targetProperty: "ownerId",
    });

    // 1. Approve action
    const appResult = actionRepo.approveAction(action.id, "actor-alice-ops");
    expect(appResult.success).toBe(true);

    // 2. Reject action should fail because status is APPROVED
    const rejResult = actionRepo.rejectAction(action.id, "actor-bob-ops", "Too late");
    expect(rejResult.success).toBe(false);
    expect(rejResult.error).toContain("cannot be rejected");

    // Verify status remained APPROVED
    expect(actionRepo.getAction(action.id)?.status).toBe("APPROVED");
  });

  it("enforces legal state transitions and prevents terminal state tampering (SEC-M4.1-104)", () => {
    const { record } = interactionRepo.recordInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice-ops",
      channelId: "C123",
      messageTs: "1700000.111",
      interactionType: "block_actions",
      actionId: "approve_action",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: "act_101",
      targetVersion: 1,
    });

    // Valid transition: RECEIVED -> PROCESSING
    const t1 = interactionRepo.updateInteractionState(record.id, "PROCESSING");
    expect(t1).toBe(true);

    // Valid transition: PROCESSING -> APPROVAL_RECORDED
    const t2 = interactionRepo.updateInteractionState(record.id, "APPROVAL_RECORDED");
    expect(t2).toBe(true);

    // Valid transition: APPROVAL_RECORDED -> EXECUTION_QUEUED
    const t3 = interactionRepo.updateInteractionState(record.id, "EXECUTION_QUEUED");
    expect(t3).toBe(true);

    // Valid transition: EXECUTION_QUEUED -> EXECUTING
    const t4 = interactionRepo.updateInteractionState(record.id, "EXECUTING");
    expect(t4).toBe(true);

    // Valid transition: EXECUTING -> VERIFIED (terminal)
    const t5 = interactionRepo.updateInteractionState(record.id, "VERIFIED");
    expect(t5).toBe(true);

    // Illegal transition from terminal state: VERIFIED -> EXECUTING must fail
    const illegal = interactionRepo.updateInteractionState(record.id, "EXECUTING");
    expect(illegal).toBe(false);

    // State remains VERIFIED
    expect(interactionRepo.getInteraction(record.id)?.state).toBe("VERIFIED");
  });

  it("synchronizes crash recovery with underlying operational action status (SEC-M4.1-104)", () => {
    // 1. Create an action that is VERIFIED
    const actVerified = actionRepo.createAction({
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Recovery test",
      targetProperty: "ownerId",
    });
    actionRepo.approveAction(actVerified.id, "actor-alice");
    actionRepo.markVerificationResult(actVerified.id, {
      status: "VERIFIED",
      verificationStatus: "VERIFIED",
      evidence: { verified: true, externalObjectId: "task-notion-101", property: "ownerId", expectedValue: { ownerId: "usr-new-owner" }, observedValue: "usr-new-owner", verifiedAt: new Date().toISOString() },
    });

    // 2. Interaction left in EXECUTING state prior to crash
    const { record } = interactionRepo.recordInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      channelId: "C123",
      messageTs: "1700000.222",
      interactionType: "block_actions",
      actionId: "approve_action",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: actVerified.id,
      targetVersion: 1,
    });
    interactionRepo.updateInteractionState(record.id, "EXECUTING");

    // Wind back clock
    storage.db.prepare("UPDATE slack_interactions SET processed_at = ? WHERE id = ?").run(
      new Date(Date.now() - 3600 * 1000).toISOString(),
      record.id
    );

    // Run recovery with actionRepo synchronization
    const { recoveredCount, interactions } = interactionRepo.recoverStaleInteractions(300, {
      actionRepo,
    });
    expect(recoveredCount).toBe(1);
    expect(interactions[0].state).toBe("VERIFIED");
    expect(interactions[0].errorMessage).toContain("Action was verified");
  });

  it("records SLACK_RECONCILIATION_REQUESTED audit event on manual reconciliation (SEC-M4.1-105)", async () => {
    const action = actionRepo.createAction({
      canonicalTaskId: "task-notion-101",
      externalPageId: "task-notion-101",
      actionType: "CHANGE_OWNER",
      beforeState: { pageId: "task-notion-101", ownerId: "usr-old-owner" },
      proposedState: { ownerId: "usr-new-owner", ownerName: "Bob" },
      rationale: "Recon test",
      targetProperty: "ownerId",
    });

    // Mark as RECONCILIATION_REQUIRED
    actionRepo.markReconciliationRequired(action.id, "Verification mismatch");

    // In adapter, simulate the external state matching proposed state now
    adapter.setPage({
      pageId: "task-notion-101",
      title: "Migrate Postgres Schema",
      ownerId: "usr-new-owner",
    });

    // Request reconciliation via Slack
    const response = await handler.handleInteraction({
      workspaceId,
      slackUserId: adminSlackId,
      channelId: "C123",
      messageTs: "1700000.333",
      actionId: "request_reconciliation",
      actionValue: { actionId: action.id },
      rawPayload: {} as any,
    });

    expect(response.statusCode).toBe(200);

    // Audit event must be appended
    const events = auditLedger.getEventsForEntity(action.id);
    const reconEvent = events.find((e) => e.eventType === "SLACK_RECONCILIATION_REQUESTED");
    expect(reconEvent).toBeDefined();
    expect(reconEvent?.action).toBe("SLACK_REQUEST_RECONCILIATION");
    expect(reconEvent?.actorId).toBe("actor-alice-ops");

    // Interaction state transitions to RECONCILIATION_REQUIRED
    const recent = interactionRepo.getRecentInteractions(5);
    const inter = recent.find((r) => r.actionId === "request_reconciliation");
    expect(inter?.state).toBe("RECONCILIATION_REQUIRED");
  });
});

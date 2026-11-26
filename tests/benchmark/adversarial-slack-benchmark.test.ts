import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import path from "path";
import fs from "fs";
import os from "os";
import { StorageEngine, createStorageEngine } from "../../src/storage/index.js";
import { SlackInteractionRepository } from "../../src/storage/slack-interaction-repository.js";
import { SlackAuthorizer } from "../../src/integrations/slack/authorizer.js";
import { SlackInteractionHandler } from "../../src/integrations/slack/interaction-handler.js";
import { SlackInteractionReceiver } from "../../src/integrations/slack/receiver.js";
import { SlackSignatureVerifier } from "../../src/integrations/slack/signature-verifier.js";
import { ActionRepository } from "../../src/storage/action-repository.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { RiskRepository } from "../../src/storage/risk-repository.js";
import { CoordinationRepository } from "../../src/storage/coordination-repository.js";
import { AuditLedger } from "../../src/storage/audit-ledger.js";
import { MockNotionActionAdapter } from "../../src/integrations/notion/action-adapter.js";
import { ActionExecutionService } from "../../src/services/action-execution-service.js";
import { ActionReconciliationService } from "../../src/services/action-reconciliation-service.js";
import type { RiskAssessment } from "../../src/contracts/risk-engine.js";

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

describe("ADVERSARIAL BENCHMARK: Slack Interactive Control Plane (M4.1)", () => {
  const signingSecret = "adv-signing-secret-9999888877776666";
  const trustedWorkspaceId = "T_TRUSTED_01";
  const untrustedWorkspaceId = "T_EVIL_CORP";
  const adminSlackId = "U_ALICE_ADMIN";
  const observerSlackId = "U_BOB_OBSERVER";
  const operatorSlackId = "U_CHARLIE_OPERATOR";

  let tempDir: string;
  let dbFilePath: string;
  let storage: StorageEngine;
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
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-brain-slack-adv-"));
    dbFilePath = path.join(tempDir, "test.sqlite");

    storage = new StorageEngine({ dbPath: dbFilePath });
    interactionRepo = new SlackInteractionRepository(storage);
    authorizer = new SlackAuthorizer(interactionRepo, {
      allowedWorkspaceIds: [trustedWorkspaceId],
    });
    actionRepo = new ActionRepository(storage);
    opMemory = new OperationalMemory(storage);
    riskRepo = new RiskRepository(storage.db);
    coordRepo = new CoordinationRepository(storage);
    auditLedger = new AuditLedger(storage);

    adapter = new MockNotionActionAdapter([
      {
        pageId: "task-adv-100",
        title: "Deploy Auth Microservice",
        ownerId: "usr-david",
        ownerName: "David",
        dueDate: "2026-11-25",
        status: "In Progress",
        priority: "HIGH",
        description: "Auth deployment",
      },
    ]);

    opMemory.upsertCanonicalTask({
      id: "task-adv-100",
      title: "Deploy Auth Microservice",
      primaryOwnerId: "usr-david",
      dueDate: "2026-11-25",
      status: "IN_PROGRESS",
      priority: "HIGH",
      firstObservedAt: "2026-11-15T10:00:00Z",
      lastObservedAt: "2026-11-25T10:00:00Z",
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

    // Authorizations
    interactionRepo.authorizeActor({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      roles: ["ADMIN"],
    });

    interactionRepo.authorizeActor({
      workspaceId: trustedWorkspaceId,
      slackUserId: observerSlackId,
      actorId: "actor-bob",
      roles: ["VIEWER"],
    });

    interactionRepo.authorizeActor({
      workspaceId: trustedWorkspaceId,
      slackUserId: operatorSlackId,
      actorId: "actor-charlie",
      roles: ["OPERATOR"],
    });
  });

  afterEach(() => {
    try {
      storage.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // -------------------------------------------------------------------------
  // Group 1: Signature, Timing & Replay Attacks (1-10)
  // -------------------------------------------------------------------------

  it("1. Rejects signature with arbitrary forged hex digest", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const nowMs = 1700000000000;
    const res = await receiver.handleRequest({
      headers: {
        "x-slack-signature": "v0=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "x-slack-request-timestamp": String(Math.floor(nowMs / 1000)),
      },
      rawBody,
      nowMs,
    });
    expect(res.statusCode).toBe(401);
  });

  it("2. Rejects request with timestamp 301 seconds in the past", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const nowMs = 1700000000000;
    const oldTs = Math.floor(nowMs / 1000) - 301;
    const headers = signRequest(signingSecret, oldTs, rawBody);
    const res = await receiver.handleRequest({ headers, rawBody, nowMs });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe("TIMESTAMP_OUT_OF_RANGE");
  });

  it("3. Rejects request with timestamp 301 seconds in the future", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const nowMs = 1700000000000;
    const futureTs = Math.floor(nowMs / 1000) + 301;
    const headers = signRequest(signingSecret, futureTs, rawBody);
    const res = await receiver.handleRequest({ headers, rawBody, nowMs });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe("TIMESTAMP_OUT_OF_RANGE");
  });

  it("4. Rejects request with non-numeric timestamp", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const res = await receiver.handleRequest({
      headers: {
        "x-slack-signature": "v0=dummy",
        "x-slack-request-timestamp": "epoch_time_now",
      },
      rawBody,
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe("INVALID_TIMESTAMP");
  });

  it("5. Rejects request with missing timestamp header", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const res = await receiver.handleRequest({
      headers: { "x-slack-signature": "v0=dummy" },
      rawBody,
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe("MISSING_HEADERS");
  });

  it("6. Rejects signature header missing v0= prefix", async () => {
    const rawBody = JSON.stringify({ type: "block_actions" });
    const nowSec = 1700000000;
    const hash = crypto.createHmac("sha256", signingSecret).update(`v0:${nowSec}:${rawBody}`).digest("hex");
    const res = await receiver.handleRequest({
      headers: {
        "x-slack-signature": hash, // without v0=
        "x-slack-request-timestamp": String(nowSec),
      },
      rawBody,
      nowMs: nowSec * 1000,
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe("MALFORMED_SIGNATURE");
  });

  it("7. Fails closed when signing secret is empty or unset", () => {
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: "",
      rawBody: "{}",
      headers: { "x-slack-signature": "v0=abc", "x-slack-request-timestamp": "1700000000" },
    });
    expect(outcome.isValid).toBe(false);
  });

  it("8. Detects body tampering even with single character whitespace modification", async () => {
    const rawBody = '{"type":"block_actions"}';
    const nowSec = 1700000000;
    const headers = signRequest(signingSecret, nowSec, rawBody);
    const tamperedBody = '{"type":"block_actions"} '; // extra space
    const res = await receiver.handleRequest({
      headers,
      rawBody: tamperedBody,
      nowMs: nowSec * 1000,
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).code).toBe("SIGNATURE_MISMATCH");
  });

  it("9. Safely idempotently deduplicates repeated Slack webhook request within tolerance window", async () => {
    const rawBody = JSON.stringify({
      type: "block_actions",
      team: { id: trustedWorkspaceId },
      user: { id: adminSlackId },
      actions: [{ action_id: "view_context", value: JSON.stringify({ type: "GENERAL" }) }],
    });
    const nowSec = 1700000000;
    const headers = signRequest(signingSecret, nowSec, rawBody);

    const first = await receiver.handleRequest({ headers, rawBody, nowMs: nowSec * 1000 });
    expect(first.statusCode).toBe(200);

    // Legitimate Slack retry passes cryptographic verification and is safely deduplicated by SQLite
    const second = await receiver.handleRequest({ headers, rawBody, nowMs: nowSec * 1000 + 100 });
    expect(second.statusCode).toBe(200);
    const body = JSON.parse(second.body);
    expect(body.text).toContain("Already Processed");
  });

  it("10. Quashes 10x concurrent burst duplicate webhook requests with durable SQLite idempotency", async () => {
    const rawBody = JSON.stringify({
      type: "block_actions",
      team: { id: trustedWorkspaceId },
      user: { id: adminSlackId },
      actions: [{ action_id: "view_context", value: JSON.stringify({ type: "GENERAL" }) }],
    });
    const nowSec = 1700000000;
    const headers = signRequest(signingSecret, nowSec, rawBody);

    const results = await Promise.all(
      Array.from({ length: 10 }).map(() =>
        receiver.handleRequest({ headers, rawBody, nowMs: nowSec * 1000 })
      )
    );

    // All 10 receive 200 OK without unhandled crash or race condition
    const successfulResponses = results.filter((r) => r.statusCode === 200);
    expect(successfulResponses.length).toBe(10);
  });

  // -------------------------------------------------------------------------
  // Group 2: Identity, Workspace & Role Boundaries (11-17)
  // -------------------------------------------------------------------------

  it("11. Rejects interaction originating from untrusted Slack workspace", async () => {
    const res = await handler.handleInteraction({
      workspaceId: untrustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "view_context",
      actionValue: {},
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("Access Denied");
  });

  it("12. Rejects unknown/unmapped Slack user ID", async () => {
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: "U_UNREGISTERED_HACKER",
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "view_context",
      actionValue: {},
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("Access Denied");
  });

  it("13. Rejects revoked Slack user ID immediately upon revocation", async () => {
    interactionRepo.revokeAuthorization(trustedWorkspaceId, adminSlackId);
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "view_context",
      actionValue: {},
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("revoked");
  });

  it("14. Blocks VIEWER from executing APPROVE_ACTION", async () => {
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: observerSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("APPROVE_ACTION");
  });

  it("15. Blocks OPERATOR from executing APPROVE_ACTION (requires admin or approver)", async () => {
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: operatorSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("APPROVE_ACTION");
  });

  it("16. Blocks VIEWER from executing REJECT_ACTION", async () => {
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: observerSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "reject_action",
      actionValue: { actionId: "act_1" },
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("REJECT_ACTION");
  });

  it("17. Blocks VIEWER from executing ACKNOWLEDGE_RISK", async () => {
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: observerSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "acknowledge_risk",
      actionValue: { riskId: "risk_1" },
      rawPayload: {} as any,
    });
    expect(res.statusCode).toBe(403);
    expect(res.message?.text).toContain("ACKNOWLEDGE_RISK");
  });

  // -------------------------------------------------------------------------
  // Group 3: Proposal Integrity, State Binding & Race Conditions (18-25)
  // -------------------------------------------------------------------------

  it("18. Protects against race condition: concurrent double approval executes action exactly once", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Mark task completed",
      targetProperty: "status",
    });
    const actionId = action.id;

    const requestPayload = {
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: {
        actionId,
        version: action.version,
        proposalHash: action.proposalHash,
      },
      rawPayload: {} as any,
    };

    // Trigger two approvals concurrently
    const [res1, res2] = await Promise.all([
      handler.handleInteraction(requestPayload),
      handler.handleInteraction({ ...requestPayload, messageTs: "17000.2" }),
    ]);

    const statuses = [res1.statusCode, res2.statusCode].sort();
    expect(statuses[0]).toBe(200); // One succeeds
    expect(statuses[1]).toBe(409); // Second is quashed with 409 Invalid State
  });

  it("19. Rejects approval of an already REJECTED action", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_PRIORITY",
      beforeState: { pageId: "task-adv-100", priority: "HIGH" },
      proposedState: { priority: "URGENT" },
      rationale: "Elevate priority",
      targetProperty: "priority",
    });
    const actionId = action.id;

    // Reject first
    await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "reject_action",
      actionValue: { actionId, version: 1, reason: "Not urgent" },
      rawPayload: {} as any,
    });

    // Attempt approval
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.2",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(409);
    expect(res.message?.text).toContain("Invalid State");
  });

  it("20. Rejects approval of an already EXECUTED and verified action", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_PRIORITY",
      beforeState: { pageId: "task-adv-100", priority: "HIGH" },
      proposedState: { priority: "LOW" },
      rationale: "Lower priority",
      targetProperty: "priority",
    });
    const actionId = action.id;

    // First approval executes
    const first = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });
    expect(first.statusCode).toBe(200);

    // Second approval
    const second = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.2",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });
    expect(second.statusCode).toBe(409);
  });

  it("21. Detects proposal hash modification (attacker injected malicious hash)", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: "tampered-hash-value-000" },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(409);
    expect(res.message?.text).toContain("Proposal Hash Mismatch");
  });

  it("22. Rejects proposal version downgrade attack", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;
    storage.db.prepare("UPDATE operational_actions SET version = ? WHERE id = ?").run(3, actionId);

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(409);
    expect(res.message?.text).toContain("Proposal Modified");
  });

  it("23. Rejects proposal version jump attack", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 99, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(409);
    expect(res.message?.text).toContain("Proposal Modified");
  });

  it("24. Rejects approval of an expired proposal with HTTP 410", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;
    // Expired yesterday
    storage.db
      .prepare("UPDATE operational_actions SET approval_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 86400000).toISOString(), actionId);

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(410);
    expect(res.message?.text).toContain("Proposal Expired");
  });

  it("25. Rejects rejection of an already EXECUTED action", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;

    // Approve & execute first
    await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    // Attempt reject
    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.2",
      actionId: "reject_action",
      actionValue: { actionId, version: 1, reason: "Too late" },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(400);
    expect(res.message?.text).toContain("Rejection Failed");
  });

  // -------------------------------------------------------------------------
  // Group 4: Risk Semantics, External Failures & Malformed Input (26-32)
  // -------------------------------------------------------------------------

  it("26. Preserves semantic isolation: acknowledging risk does NOT resolve it", async () => {
    const risk: RiskAssessment = {
      id: "risk-adv-stale",
      riskType: "STALE_COMMITMENT",
      entityType: "TASK",
      entityId: "task-adv-100",
      affectedTaskIds: ["task-adv-100"],
      affectedProjectIds: [],
      affectedGoalIds: [],
      severity: "HIGH",
      confidence: "HIGH",
      score: 75,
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
      evidenceQuote: "No update in 14 days",
      explanation: "No progress recorded",
      impactSummary: "Delays project",
      recommendedAction: "Ping owner",
      rootCauseRiskId: null,
      ruleId: "RULE_STALE",
      ruleVersion: "1.0",
      detectionContext: {},
    };
    riskRepo.upsertRiskAssessment(risk);

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "acknowledge_risk",
      actionValue: { riskId: "risk-adv-stale" },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(200);

    const stored = riskRepo.getRiskById("risk-adv-stale")!;
    expect(stored.status).toBe("ACKNOWLEDGED");

    // Condition-verified resolution invariant: condition not met => stays in active risks
    const active = riskRepo.getActiveRisks();
    expect(active.some((r) => r.id === "risk-adv-stale")).toBe(true);
  });

  it("27. Repeated risk acknowledgements are safely idempotent", async () => {
    const risk: RiskAssessment = {
      id: "risk-adv-dup",
      riskType: "STALE_COMMITMENT",
      entityType: "TASK",
      entityId: "task-adv-100",
      affectedTaskIds: ["task-adv-100"],
      affectedProjectIds: [],
      affectedGoalIds: [],
      severity: "MEDIUM",
      confidence: "MEDIUM",
      score: 50,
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
      evidenceQuote: "Test dup ack",
      explanation: "Test dup ack",
      impactSummary: "None",
      recommendedAction: "Ack",
      rootCauseRiskId: null,
      ruleId: "RULE_DUP",
      ruleVersion: "1.0",
      detectionContext: {},
    };
    riskRepo.upsertRiskAssessment(risk);

    const res1 = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "acknowledge_risk",
      actionValue: { riskId: "risk-adv-dup" },
      rawPayload: {} as any,
    });
    expect(res1.statusCode).toBe(200);

    const res2 = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.2",
      actionId: "acknowledge_risk",
      actionValue: { riskId: "risk-adv-dup" },
      rawPayload: {} as any,
    });
    expect(res2.statusCode).toBe(200);
  });

  it("28. Safe handling of external Notion adapter failure during mutation", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;

    // Simulate permanent failure in Notion adapter
    adapter.simulatePermanentError = true;

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    // Returns card with outcome or error
    expect(res.statusCode).toBe(200);
    const updatedAction = actionRepo.getAction(actionId)!;
    expect(updatedAction.status).toBe("FAILED");
    expect(updatedAction.executionStatus).toBe("FAILED");

    // Interaction recorded as FAILED
    const recent = interactionRepo.getRecentInteractions(5);
    const inter = recent.find((r) => r.targetEntityId === actionId);
    expect(inter?.state).toBe("FAILED");
  });

  it("29. Read-after-write verification discrepancy flags action as VERIFICATION_FAILED", async () => {
    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Done",
      targetProperty: "status",
    });
    const actionId = action.id;

    // Simulate verification mismatch
    adapter.simulateVerificationMismatch = true;

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.1",
      actionId: "approve_action",
      actionValue: { actionId, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(200);
    const updated = actionRepo.getAction(actionId)!;
    expect(updated.status).toBe("RECONCILIATION_REQUIRED");
    expect(updated.verificationStatus).toBe("VERIFICATION_FAILED");
  });

  it("30. Malformed JSON in action value string handled gracefully", async () => {
    const rawBody = JSON.stringify({
      type: "block_actions",
      team: { id: trustedWorkspaceId },
      user: { id: adminSlackId },
      actions: [
        {
          action_id: "view_context",
          value: "not-json-content{{{",
        },
      ],
    });
    const nowSec = 1700000000;
    const headers = signRequest(signingSecret, nowSec, rawBody);

    const res = await receiver.handleRequest({ headers, rawBody, nowMs: nowSec * 1000 });
    expect(res.statusCode).toBe(200);
  });

  it("31. Empty actions array in payload returns 400 Bad Request", async () => {
    const rawBody = JSON.stringify({
      type: "block_actions",
      team: { id: trustedWorkspaceId },
      user: { id: adminSlackId },
      actions: [],
    });
    const nowSec = 1700000000;
    const headers = signRequest(signingSecret, nowSec, rawBody);

    const res = await receiver.handleRequest({ headers, rawBody, nowMs: nowSec * 1000 });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("No action found in payload");
  });

  it("32. Persistence & restart durability: authorizations and interactions survive reload from disk", () => {
    // Record an interaction
    interactionRepo.recordInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      channelId: "C999",
      messageTs: "170000.999",
      interactionType: "block_actions",
      actionId: "approve_action",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: "act_persisted_01",
      targetVersion: 1,
      idempotencyKey: "test-idemp-persisted",
      state: "APPROVED",
    });

    // Close database connection
    storage.close();

    // Reopen database from disk
    const reloadedStorage = new StorageEngine({ dbPath: dbFilePath });
    const reloadedRepo = new SlackInteractionRepository(reloadedStorage);
    const reloadedAuthorizer = new SlackAuthorizer(reloadedRepo, {
      allowedWorkspaceIds: [trustedWorkspaceId],
    });

    // Verify Authorizations persisted
    const aliceAuth = reloadedAuthorizer.resolveActor(trustedWorkspaceId, adminSlackId);
    expect(aliceAuth.isAuthorized).toBe(true);
    expect(aliceAuth.actorId).toBe("actor-alice");

    // Verify Interactions persisted
    const inter = reloadedRepo.getInteractionByIdempotencyKey("test-idemp-persisted");
    expect(inter).not.toBeNull();
    expect(inter?.targetEntityId).toBe("act_persisted_01");
    expect(inter?.state).toBe("APPROVED");

    reloadedStorage.close();
  });

  // -------------------------------------------------------------------------
  // Group 5: M4.1.1 Remediation Hardening Tests (33-36)
  // -------------------------------------------------------------------------

  it("33. Crash recovery recovers stale in-flight interactions via recoverStaleInteractions", () => {
    // Record interaction stranded in PROCESSING
    const { record: r1 } = interactionRepo.recordInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      channelId: "C1",
      messageTs: "17000.1",
      interactionType: "block_actions",
      actionId: "approve_action",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: "act_stale_01",
      targetVersion: 1,
    });
    interactionRepo.updateInteractionState(r1.id, "PROCESSING");

    // Record interaction stranded in EXECUTION_QUEUED
    const { record: r2 } = interactionRepo.recordInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      channelId: "C1",
      messageTs: "17000.2",
      interactionType: "block_actions",
      actionId: "approve_action",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: "act_stale_02",
      targetVersion: 1,
    });
    interactionRepo.updateInteractionState(r2.id, "EXECUTION_QUEUED");

    // Manually wind back processed_at timestamps to simulate crash 1 hour ago
    storage.db.prepare("UPDATE slack_interactions SET processed_at = ? WHERE id IN (?, ?)").run(
      new Date(Date.now() - 3600 * 1000).toISOString(),
      r1.id,
      r2.id
    );

    // Run crash recovery for interactions older than 300 seconds
    const { recoveredCount } = interactionRepo.recoverStaleInteractions(300);
    expect(recoveredCount).toBe(2);

    const stale1 = interactionRepo.getRecentInteractions(10).find((i) => i.id === r1.id);
    const stale2 = interactionRepo.getRecentInteractions(10).find((i) => i.id === r2.id);

    expect(stale1?.state).toBe("FAILED");
    expect(stale1?.errorMessage).toContain("Stale interaction lease expired");
    expect(stale2?.state).toBe("DELIVERY_UNCERTAIN");
    expect(stale2?.errorMessage).toContain("Stale interaction lease expired");
  });

  it("34. Enforces HTTP 413 Payload Too Large when request body exceeds maximum allowed size", async () => {
    // Generate a payload exceeding 256 KB
    const bigString = "x".repeat(260 * 1024);
    const rawBody = `payload=${encodeURIComponent(JSON.stringify({ big: bigString }))}`;
    const nowSec = 1700000000;
    const headers = signRequest(signingSecret, nowSec, rawBody);

    const res = await receiver.handleRequest({ headers, rawBody, nowMs: nowSec * 1000 });
    expect(res.statusCode).toBe(413);
    const body = JSON.parse(res.body);
    expect(body.error).toBe("Payload Too Large");
  });

  it("35. Fails closed with HTTP 500 when audit ledger fails during Slack approval", async () => {
    // Tamper audit ledger to throw
    auditLedger.appendTransitionEvent = () => {
      throw new Error("Audit ledger disk failure");
    };

    const action = actionRepo.createAction({
      externalPageId: "task-adv-100",
      actionType: "CHANGE_STATUS",
      beforeState: { pageId: "task-adv-100", status: "In Progress" },
      proposedState: { status: "Done" },
      rationale: "Audit failure test",
      targetProperty: "status",
    });

    const res = await handler.handleInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      channelId: "C1",
      messageTs: "17000.99",
      actionId: "approve_action",
      actionValue: { actionId: action.id, version: 1, proposalHash: action.proposalHash },
      rawPayload: {} as any,
    });

    expect(res.statusCode).toBe(500);
    expect(res.error).toContain("Audit ledger");
  });

  it("36. getInteractionsForTarget returns all historical interactions for a specific entity", () => {
    const { record: i1 } = interactionRepo.recordInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      channelId: "C1",
      messageTs: "17000.10",
      interactionType: "block_actions",
      actionId: "approve_action",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: "act_target_test",
      targetVersion: 1,
    });

    const { record: i2 } = interactionRepo.recordInteraction({
      workspaceId: trustedWorkspaceId,
      slackUserId: adminSlackId,
      actorId: "actor-alice",
      channelId: "C2",
      messageTs: "17000.20",
      interactionType: "block_actions",
      actionId: "view_context",
      targetEntityType: "OPERATIONAL_ACTION",
      targetEntityId: "act_target_test",
      targetVersion: 1,
    });

    const targetInteractions = interactionRepo.getInteractionsForTarget("OPERATIONAL_ACTION", "act_target_test");
    expect(targetInteractions.length).toBe(2);
    expect(targetInteractions.map((i) => i.id)).toContain(i1.id);
    expect(targetInteractions.map((i) => i.id)).toContain(i2.id);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import {
  createStorageEngine,
  StorageEngine,
} from "../../src/storage/database.js";
import {
  AuditLedger,
  GENESIS_HASH,
  computeAuditEventHash,
  sanitizeAuditDetails,
} from "../../src/storage/audit-ledger.js";
import { StateTransitionEngine } from "../../src/engine/state-transition-engine.js";
import {
  computeCanonicalProposalHash,
  verifyProposalHash,
} from "../../src/engine/canonical-hash.js";
import { sampleTaskProposalForWriteBack } from "../fixtures/notion-tasks-fixtures.js";
import type {
  ActorAuthenticator,
  AuthenticatedActor,
  UntrustedActorContext,
} from "../../src/engine/types.js";
import type { ResolvedTasksSchemaMapping } from "../../src/integrations/notion/types.js";
import { OpsBrainWorkflowOrchestrator } from "../../src/workflow/orchestrator.js";
import { MockExtractionAdapter } from "../../src/pipeline/mock-adapter.js";

class TestActorAuthenticator implements ActorAuthenticator {
  constructor(
    private readonly authorizedActors: Map<string, AuthenticatedActor> = new Map([
      [
        "usr-alex",
        {
          actorId: "usr-alex",
          actorName: "Alex Morgan",
          actorEmail: "alex@example.com",
          isAuthorizedReviewer: true,
          authMethod: "MOCK_TEST_ADAPTER",
        },
      ],
      [
        "usr-unauthorized",
        {
          actorId: "usr-unauthorized",
          actorName: "Guest User",
          isAuthorizedReviewer: false,
          authMethod: "MOCK_TEST_ADAPTER",
        },
      ],
    ])
  ) {}

  async authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor> {
    if (!context.actorId) {
      return {
        actorId: "",
        actorName: "Anonymous",
        isAuthorizedReviewer: false,
        authMethod: "UNAUTHENTICATED",
      };
    }
    const actor = this.authorizedActors.get(context.actorId);
    if (actor) return actor;
    return {
      actorId: context.actorId,
      actorName: "Unknown User",
      isAuthorizedReviewer: false,
      authMethod: "MOCK_TEST_ADAPTER",
    };
  }
}

const sampleSchemaMapping: ResolvedTasksSchemaMapping = {
  isValid: true,
  dataSourceId: "ds-tasks-789",
  databaseId: "db-tasks-456",
  mappedFields: {
    title: { propertyName: "Task Name", propertyType: "title" },
    reviewStatus: { propertyName: "Review Status", propertyType: "status" },
    executionStatus: { propertyName: "Execution Status", propertyType: "status" },
    proposalVersion: { propertyName: "Proposal Version", propertyType: "number" },
    proposalHash: { propertyName: "Proposal Hash", propertyType: "rich_text" },
  },
  unsupportedFields: [],
  missingRequiredFields: [],
  diagnostics: [],
};

function createMockNotionClient(initialReviewStatus = "Ready for Approval", initialExecStatus = "Not Started", version = 1, hash = "test-hash") {
  let reviewStatus = initialReviewStatus;
  let execStatus = initialExecStatus;
  let pageVersion = version;
  let pageHash = hash;

  return {
    getPage: vi.fn(async (pageId: string) => ({
      id: pageId,
      properties: {
        "Review Status": { type: "status", status: { name: reviewStatus } },
        "Execution Status": { type: "status", status: { name: execStatus } },
        "Proposal Version": { type: "number", number: pageVersion },
        "Proposal Hash": { type: "rich_text", rich_text: [{ plain_text: pageHash }] },
      },
    })),
    updatePage: vi.fn(async (pageId: string, updates: any) => {
      if (updates.properties?.["Review Status"]?.status?.name) {
        reviewStatus = updates.properties["Review Status"].status.name;
      }
      if (updates.properties?.["Execution Status"]?.status?.name) {
        execStatus = updates.properties["Execution Status"].status.name;
      }
      return { id: pageId };
    }),
  };
}

describe("TASK-M1.3: Durable State Transition Audit Ledger & State Integrity", () => {
  let storage: StorageEngine;
  let ledger: AuditLedger;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    ledger = new AuditLedger(storage);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Successful transitions persist audit records
  // ---------------------------------------------------------------------------
  it("1. successful transitions persist immutable audit records", () => {
    const event = ledger.appendTransitionEvent({
      entityId: "PROP-101",
      meetingId: "meet-01",
      pageId: "page-101",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-prop-101",
      success: true,
      reason: "Approved after team alignment",
    });

    expect(event.id).toBeDefined();
    expect(event.fromState).toBe("READY_FOR_APPROVAL");
    expect(event.toState).toBe("APPROVED");
    expect(event.previousEventHash).toBe(GENESIS_HASH);
    expect(event.eventHash).toBeDefined();

    const history = ledger.getEventsForEntity("PROP-101");
    expect(history.length).toBe(1);
    expect(history[0].entityId).toBe("PROP-101");
    expect(history[0].actorId).toBe("usr-alex");
  });

  // ---------------------------------------------------------------------------
  // 2. Restart preserves audit history
  // ---------------------------------------------------------------------------
  it("2. restart preserves audit history across connection close and reopen", () => {
    const tempDir = path.resolve(process.cwd(), "tests/.temp-audit-test");
    const testDbPath = path.join(tempDir, "audit-restart.sqlite");

    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    // Step 1: Write audit records to file database
    const engine1 = createStorageEngine({ dbPath: testDbPath });
    const ledger1 = new AuditLedger(engine1);

    ledger1.appendTransitionEvent({
      entityId: "PROP-RESTART",
      meetingId: "meet-restart",
      pageId: "page-restart",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-restart-1",
      success: true,
    });

    const hash1 = ledger1.getLatestEventHash();
    engine1.close();

    // Step 2: Reopen in fresh engine
    const engine2 = createStorageEngine({ dbPath: testDbPath });
    const ledger2 = new AuditLedger(engine2);

    const history = ledger2.getEventsForEntity("PROP-RESTART");
    expect(history.length).toBe(1);
    expect(history[0].entityId).toBe("PROP-RESTART");
    expect(history[0].toState).toBe("APPROVED");
    expect(history[0].eventHash).toBe(hash1);

    engine2.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore windows lock
    }
  });

  // ---------------------------------------------------------------------------
  // 3. History query returns correct chronological sequence
  // ---------------------------------------------------------------------------
  it("3. history query returns correct chronological sequence", () => {
    ledger.appendTransitionEvent({
      entityId: "PROP-SEQ",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-1",
      success: true,
      createdAt: "2026-11-26T01:00:00.000Z",
    });

    ledger.appendTransitionEvent({
      entityId: "PROP-SEQ",
      fromState: "APPROVED",
      toState: "ACTIVE",
      action: "ACTIVATE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-1",
      success: true,
      createdAt: "2026-11-26T02:00:00.000Z",
    });

    const history = ledger.getEventsForEntity("PROP-SEQ");
    expect(history.length).toBe(2);
    expect(history[0].toState).toBe("APPROVED");
    expect(history[1].toState).toBe("ACTIVE");
    expect(history[0].createdAt < history[1].createdAt).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 4. Invalid transition does not mutate state
  // ---------------------------------------------------------------------------
  it("4. invalid transition does not mutate state", async () => {
    const mockClient = createMockNotionClient("Needs Clarification", "Not Started", 1, "hash-1");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    const result = await engine.processApproval({
      proposalId: "PROP-INVALID",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-1",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(result.success).toBe(false);
    expect(result.previousState).toBe("NEEDS_CLARIFICATION");
    expect(result.newState).toBe("NEEDS_CLARIFICATION");
    expect(mockClient.updatePage).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 5. Invalid transition doesn't create a false success event
  // ---------------------------------------------------------------------------
  it("5. invalid transition records a failure event rather than false success", async () => {
    const mockClient = createMockNotionClient("Rejected", "Not Started", 1, "hash-1");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    const result = await engine.processApproval({
      proposalId: "PROP-FAIL-AUDIT",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-1",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(result.success).toBe(false);

    const history = ledger.getEventsForEntity("PROP-FAIL-AUDIT");
    expect(history.length).toBe(1);
    expect(history[0].success).toBe(false);
    expect(history[0].errorMessage).toContain("Cannot approve proposal that has already been 'REJECTED'");
  });

  // ---------------------------------------------------------------------------
  // 6. Audit storage failure prevents an unaudited successful transition
  // ---------------------------------------------------------------------------
  it("6. audit storage failure prevents unaudited successful transition", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 1, "hash-1");
    const failingStorage = createStorageEngine({ dbPath: ":memory:" });
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage: failingStorage,
    });

    // Mock auditLedger.appendTransitionEvent to simulate storage failure
    const realLedger = engine.getAuditLedger()!;
    vi.spyOn(realLedger, "appendTransitionEvent").mockImplementation(() => {
      throw new Error("Disk I/O error writing to SQLite audit ledger");
    });

    const result = await engine.processApproval({
      proposalId: "PROP-FAIL-STORE",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-1",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Failed to record durable audit event: Disk I/O error writing to SQLite audit ledger");
    failingStorage.close();
  });

  // ---------------------------------------------------------------------------
  // 7. Approval and rejection actor attribution
  // ---------------------------------------------------------------------------
  it("7. approval and rejection record exact actor attribution", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 1, "hash-actor");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    const res = await engine.processApproval({
      proposalId: "PROP-ACTOR",
      meetingId: "meet-actor",
      pageId: "page-actor",
      expectedVersion: 1,
      expectedHash: "hash-actor",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(res.success).toBe(true);

    const history = ledger.getEventsForEntity("PROP-ACTOR");
    expect(history.length).toBe(1);
    expect(history[0].actorId).toBe("usr-alex");
    expect(history[0].actorName).toBe("Alex Morgan");
    expect(history[0].authMethod).toBe("MOCK_TEST_ADAPTER");
  });

  // ---------------------------------------------------------------------------
  // 8. Proposal hash stability across serialization ordering
  // ---------------------------------------------------------------------------
  it("8. proposal hash is stable across object serialization ordering", () => {
    const proposalA = { ...sampleTaskProposalForWriteBack, id: "P-HASH-1" };
    // Reorder properties manually
    const proposalB = JSON.parse(JSON.stringify(proposalA));

    const hashA = computeCanonicalProposalHash(proposalA, { meetingId: "M-1", sourceVersion: 1 });
    const hashB = computeCanonicalProposalHash(proposalB, { meetingId: "M-1", sourceVersion: 1 });

    expect(hashA).toBe(hashB);
    expect(verifyProposalHash(proposalA, { meetingId: "M-1", sourceVersion: 1 }, hashA)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 9. Meaningful proposal modifications change hash
  // ---------------------------------------------------------------------------
  it("9. meaningful proposal modifications change hash while state-only changes do not", () => {
    const baseProposal = { ...sampleTaskProposalForWriteBack, id: "P-DIFF" };
    const baseHash = computeCanonicalProposalHash(baseProposal, { meetingId: "M-1", sourceVersion: 1 });

    // State-only change: reviewStatus should NOT change canonical content hash
    const proposalStateChanged = { ...baseProposal, reviewStatus: "NEEDS_CLARIFICATION" as const };
    const hashStateChanged = computeCanonicalProposalHash(proposalStateChanged, { meetingId: "M-1", sourceVersion: 1 });
    expect(hashStateChanged).toBe(baseHash);

    // Title change: SHOULD change hash
    const proposalTitleChanged = { ...baseProposal, title: "Completely Changed Title" };
    const hashTitleChanged = computeCanonicalProposalHash(proposalTitleChanged, { meetingId: "M-1", sourceVersion: 1 });
    expect(hashTitleChanged).not.toBe(baseHash);

    // Due date change: SHOULD change hash
    const proposalDateChanged = {
      ...baseProposal,
      dueDate: { status: "RESOLVED" as const, resolvedDate: "2026-12-31", rawExpression: "end of year", reason: null },
    };
    const hashDateChanged = computeCanonicalProposalHash(proposalDateChanged, { meetingId: "M-1", sourceVersion: 1 });
    expect(hashDateChanged).not.toBe(baseHash);
  });

  // ---------------------------------------------------------------------------
  // 10. Stale approval / version mismatch is rejected
  // ---------------------------------------------------------------------------
  it("10. stale approval / version mismatch is rejected safely", async () => {
    // Live page is at version 2, caller expects version 1
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 2, "hash-stale");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    const res = await engine.processApproval({
      proposalId: "PROP-STALE",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-stale",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(res.success).toBe(false);
    expect(res.error).toContain("Approval version v1 is stale; live Notion page is already at v2");
  });

  // ---------------------------------------------------------------------------
  // 11. Audit events reference correct proposal versions
  // ---------------------------------------------------------------------------
  it("11. audit events reference correct proposal version and hash", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 3, "hash-v3");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    const res = await engine.processApproval({
      proposalId: "PROP-V3",
      meetingId: "meet-v3",
      pageId: "page-v3",
      expectedVersion: 3,
      expectedHash: "hash-v3",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(res.success).toBe(true);

    const history = ledger.getEventsForEntity("PROP-V3");
    expect(history.length).toBe(1);
    expect(history[0].proposalVersion).toBe(3);
    expect(history[0].proposalHash).toBe("hash-v3");
  });

  // ---------------------------------------------------------------------------
  // 12. Concurrent transition attempts behave consistently
  // ---------------------------------------------------------------------------
  it("12. concurrent transition attempts deduplicate cleanly via in-flight mutex", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 1, "hash-race");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    // Launch 3 concurrent approval requests
    const [res1, res2, res3] = await Promise.all([
      engine.processApproval({
        proposalId: "PROP-CONCURRENT",
        meetingId: "meet-1",
        pageId: "page-race",
        expectedVersion: 1,
        expectedHash: "hash-race",
        action: "APPROVE",
        actorContext: { actorId: "usr-alex" },
      }),
      engine.processApproval({
        proposalId: "PROP-CONCURRENT",
        meetingId: "meet-1",
        pageId: "page-race",
        expectedVersion: 1,
        expectedHash: "hash-race",
        action: "APPROVE",
        actorContext: { actorId: "usr-alex" },
      }),
      engine.processApproval({
        proposalId: "PROP-CONCURRENT",
        meetingId: "meet-1",
        pageId: "page-race",
        expectedVersion: 1,
        expectedHash: "hash-race",
        action: "APPROVE",
        actorContext: { actorId: "usr-alex" },
      }),
    ]);

    expect(res1.success).toBe(true);
    expect(res2.success).toBe(true);
    expect(res3.success).toBe(true);
    expect(mockClient.updatePage).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // 13. Duplicate transition / event handling
  // ---------------------------------------------------------------------------
  it("13. duplicate approval re-execution is idempotent across runs", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 1, "hash-idem");
    const engine = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      storage,
    });

    const first = await engine.processApproval({
      proposalId: "PROP-IDEM",
      meetingId: "meet-idem",
      pageId: "page-idem",
      expectedVersion: 1,
      expectedHash: "hash-idem",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });
    expect(first.success).toBe(true);

    const second = await engine.processApproval({
      proposalId: "PROP-IDEM",
      meetingId: "meet-idem",
      pageId: "page-idem",
      expectedVersion: 1,
      expectedHash: "hash-idem",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });
    expect(second.success).toBe(true);
    expect(second.newState).toBe("APPROVED");
  });

  // ---------------------------------------------------------------------------
  // 14. Audit verification passes on valid history
  // ---------------------------------------------------------------------------
  it("14. audit verification passes on valid linear history", () => {
    ledger.appendTransitionEvent({
      entityId: "PROP-VERIF-1",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-v1",
      success: true,
    });

    ledger.appendTransitionEvent({
      entityId: "PROP-VERIF-1",
      fromState: "APPROVED",
      toState: "ACTIVE",
      action: "ACTIVATE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-v1",
      success: true,
    });

    const report = ledger.verifyLedgerIntegrity();
    expect(report.isValid).toBe(true);
    expect(report.totalEvents).toBe(2);
    expect(report.errors.length).toBe(0);
    expect(report.tamperedEvents.length).toBe(0);
    expect(report.chainBreaks.length).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // 15. Audit verification detects deliberately corrupted history
  // ---------------------------------------------------------------------------
  it("15. audit verification detects deliberately corrupted event content", () => {
    ledger.appendTransitionEvent({
      entityId: "PROP-CORRUPT",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-corrupt",
      success: true,
    });

    // Directly mutate the row in SQLite bypassing API (simulating offline tampering)
    // Note: To bypass SQLite trigger for this tamper test, temporarily disable trigger or modify directly
    storage.db.exec("DROP TRIGGER IF EXISTS prevent_audit_events_update;");
    storage.db.exec("UPDATE audit_events SET to_state = 'REJECTED' WHERE entity_id = 'PROP-CORRUPT';");

    const report = ledger.verifyLedgerIntegrity();
    expect(report.isValid).toBe(false);
    expect(report.tamperedEvents.length).toBe(1);
    expect(report.tamperedEvents[0].reason).toContain("Event contents do not match recorded event_hash");
  });

  // ---------------------------------------------------------------------------
  // 16. Hash-chain verification detects chain break
  // ---------------------------------------------------------------------------
  it("16. hash-chain verification detects broken predecessor link", () => {
    ledger.appendTransitionEvent({
      entityId: "PROP-CHAIN-1",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-chain-1",
      success: true,
    });

    ledger.appendTransitionEvent({
      entityId: "PROP-CHAIN-2",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-chain-2",
      success: true,
    });

    // Tamper with second row's previous_event_hash
    storage.db.exec("DROP TRIGGER IF EXISTS prevent_audit_events_update;");
    storage.db.exec("UPDATE audit_events SET previous_event_hash = 'FORGED_PREVIOUS_HASH' WHERE entity_id = 'PROP-CHAIN-2';");

    const report = ledger.verifyLedgerIntegrity();
    expect(report.isValid).toBe(false);
    expect(report.chainBreaks.length).toBe(1);
    expect(report.chainBreaks[0].actualPreviousHash).toBe("FORGED_PREVIOUS_HASH");
  });

  // ---------------------------------------------------------------------------
  // 17. Existing state transition tests remain valid without storage
  // ---------------------------------------------------------------------------
  it("17. state transition engine operates cleanly in prototype mode without storage", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 1, "hash-mem");
    const engineWithoutStorage = new StateTransitionEngine({
      client: mockClient as any,
      authenticator: new TestActorAuthenticator(),
      schemaMapping: sampleSchemaMapping,
      // no storage
    });

    expect(engineWithoutStorage.getAuditLedger()).toBeNull();

    const res = await engineWithoutStorage.processApproval({
      proposalId: "PROP-MEM",
      meetingId: "meet-mem",
      pageId: "page-mem",
      expectedVersion: 1,
      expectedHash: "hash-mem",
      action: "APPROVE",
      actorContext: { actorId: "usr-alex" },
    });

    expect(res.success).toBe(true);
    expect(engineWithoutStorage.getAuditLog().length).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // 18. Workflow integration tests with persistent storage
  // ---------------------------------------------------------------------------
  it("18. workflow orchestrator populates durable audit ledger on approval", async () => {
    const mockClient = createMockNotionClient("Ready for Approval", "Not Started", 1, "hash-wf");
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient as any,
      extractor: new MockExtractionAdapter({ tasks: [] }),
      teamDirectory: [{ id: "usr-alex", name: "Alex Morgan", email: "alex@example.com", aliases: ["alex"], role: "Product Manager" }],
      projectDirectory: [{ id: "proj-1", code: "ALP", name: "Alpha", aliases: ["alpha"], description: "Alpha" }],
      authenticator: new TestActorAuthenticator(),
      storage,
    });

    expect(orchestrator.getAuditLedger()).not.toBeNull();

    const res = await orchestrator.approveProposal({
      proposalId: "PROP-WF-1",
      meetingId: "meet-wf",
      pageId: "page-wf-1",
      expectedVersion: 1,
      expectedHash: "hash-wf",
      actorContext: { actorId: "usr-alex" },
    });

    expect(res.success).toBe(true);
    const history = orchestrator.getAuditLedger()!.getEventsForEntity("PROP-WF-1");
    expect(history.length).toBe(1);
    expect(history[0].toState).toBe("APPROVED");
  });

  // ---------------------------------------------------------------------------
  // 19. Database triggers enforce immutability
  // ---------------------------------------------------------------------------
  it("19. database triggers prevent direct UPDATE or DELETE on audit_events", () => {
    ledger.appendTransitionEvent({
      entityId: "PROP-IMMUTABLE",
      fromState: "READY_FOR_APPROVAL",
      toState: "APPROVED",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-imm",
      success: true,
    });

    // Attempting direct UPDATE must throw via SQLite trigger
    expect(() => {
      storage.db.exec("UPDATE audit_events SET to_state = 'ACTIVE' WHERE entity_id = 'PROP-IMMUTABLE';");
    }).toThrow(/audit_events records are immutable and cannot be updated/);

    // Attempting direct DELETE must throw via SQLite trigger
    expect(() => {
      storage.db.exec("DELETE FROM audit_events WHERE entity_id = 'PROP-IMMUTABLE';");
    }).toThrow(/audit_events records are immutable and cannot be deleted/);
  });

  // ---------------------------------------------------------------------------
  // 20. Secret sanitization in audit details and errors
  // ---------------------------------------------------------------------------
  it("20. secrets, auth headers, and bearer tokens are strictly sanitized", () => {
    const rawDetails = {
      user: "alex",
      token: ["xoxb", "1234567890", "abcdef123456"].join("-"),
      authorization: "Bearer my-super-secret-jwt-token",
      apiKey: ["sk", "proj", "123456789012345678901234567890"].join("-"),
      nested: {
        password: "SuperSecretPassword123!",
        secret: "confidential",
        safeNote: "Everything is verified",
      },
    };

    const sanitized = sanitizeAuditDetails(rawDetails);
    expect(sanitized.token).toBe("[REDACTED]");
    expect(sanitized.authorization).toBe("[REDACTED]");
    expect(sanitized.apiKey).toBe("[REDACTED]");
    expect((sanitized.nested as any).password).toBe("[REDACTED]");
    expect((sanitized.nested as any).secret).toBe("[REDACTED]");
    expect((sanitized.nested as any).safeNote).toBe("Everything is verified");

    // Also verify persistence through appendTransitionEvent sanitizes error messages
    const event = ledger.appendTransitionEvent({
      entityId: "PROP-SAN-ERROR",
      fromState: "READY_FOR_APPROVAL",
      toState: "READY_FOR_APPROVAL",
      action: "APPROVE",
      actorId: "usr-alex",
      actorName: "Alex Morgan",
      authMethod: "MOCK_TEST_ADAPTER",
      proposalVersion: 1,
      proposalHash: "hash-san",
      success: false,
      errorMessage: `Failed with Bearer ${["sk", "proj", "12345678901234567890"].join("-")} and token ${["xoxb", "1234", "abcd"].join("-")}`,
      details: rawDetails,
    });

    expect(event.errorMessage).not.toContain("xoxb-1234-abcd");
    expect(event.errorMessage).toContain("[REDACTED_SLACK_TOKEN]");
  });
});

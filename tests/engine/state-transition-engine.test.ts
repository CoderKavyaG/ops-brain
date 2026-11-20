import { describe, it, expect, vi } from "vitest";
import { NotionApiClient, NotionApiError } from "../../src/integrations/notion/client.js";
import { StateTransitionEngine } from "../../src/engine/state-transition-engine.js";
import type {
  ActorAuthenticator,
  AuthenticatedActor,
  ApprovalRequest,
  ActivationRequest,
  UntrustedActorContext,
} from "../../src/engine/types.js";
import type {
  NotionPageResponse,
  ResolvedTasksSchemaMapping,
} from "../../src/integrations/notion/types.js";

class TestActorAuthenticator implements ActorAuthenticator {
  constructor(
    private readonly authorizedActors: Map<string, AuthenticatedActor> = new Map([
      [
        "user-alex",
        {
          actorId: "user-alex",
          actorName: "Alex Morgan",
          actorEmail: "alex@example.com",
          isAuthorizedReviewer: true,
          authMethod: "MOCK_TEST_ADAPTER",
        },
      ],
      [
        "user-unauthorized",
        {
          actorId: "user-unauthorized",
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
    if (actor) {
      return actor;
    }

    return {
      actorId: context.actorId,
      actorName: "Unknown User",
      isAuthorizedReviewer: false,
      authMethod: "MOCK_TEST_ADAPTER",
    };
  }
}

const sampleSchemaMappingWithExecutionStatus: ResolvedTasksSchemaMapping = {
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

const sampleSchemaMappingWithoutExecutionStatus: ResolvedTasksSchemaMapping = {
  isValid: true,
  dataSourceId: "ds-tasks-789",
  databaseId: "db-tasks-456",
  mappedFields: {
    title: { propertyName: "Task Name", propertyType: "title" },
    reviewStatus: { propertyName: "Review Status", propertyType: "status" },
    proposalVersion: { propertyName: "Proposal Version", propertyType: "number" },
    proposalHash: { propertyName: "Proposal Hash", propertyType: "rich_text" },
  },
  unsupportedFields: [],
  missingRequiredFields: [],
  diagnostics: [],
};

function createSampleLivePage(overrides: {
  status?: string;
  execStatus?: string;
  version?: number;
  hash?: string;
} = {}): NotionPageResponse {
  return {
    id: "page-test-101",
    created_time: "2026-11-20T10:00:00.000Z",
    last_edited_time: "2026-11-20T10:00:00.000Z",
    parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
    archived: false,
    properties: {
      "Task Name": {
        type: "title",
        title: [{ plain_text: "Deploy v2 schema" }],
      },
      "Review Status": {
        type: "status",
        status: { id: "opt-1", name: overrides.status ?? "Ready for Approval" },
      },
      "Execution Status": {
        type: "status",
        status: { id: "opt-exec-1", name: overrides.execStatus ?? "Not Started" },
      },
      "Proposal Version": {
        type: "number",
        number: overrides.version ?? 1,
      },
      "Proposal Hash": {
        type: "rich_text",
        rich_text: [{ plain_text: overrides.hash ?? "hash-123456" }],
      },
    },
  };
}

describe("StateTransitionEngine (Milestones 7.3 & 7.3.1)", () => {
  const authenticator = new TestActorAuthenticator();

  it("1. executes authorized approval and transitions Notion status to Approved", async () => {
    let updateCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("pagetest101") && (!init || !init.method || init.method === "GET")) {
          // Return live page; after PATCH return updated Approved page for post-write verification
          return new Response(
            JSON.stringify(createSampleLivePage({ status: updateCalls > 0 ? "Approved" : "Ready for Approval" })),
            { status: 200 }
          );
        }
        if (urlStr.includes("pagetest101") && init?.method === "PATCH") {
          updateCalls++;
          return new Response(JSON.stringify(createSampleLivePage({ status: "Approved" })), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(true);
    expect(result.previousState).toBe("READY_FOR_APPROVAL");
    expect(result.newState).toBe("APPROVED");
    expect(updateCalls).toBe(1);
    expect(engine.getAuditLog()).toHaveLength(1);
    expect(engine.getAuditLog()[0].actorId).toBe("user-alex");
  });

  it("2. rejects approval from an unauthorized actor", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleLivePage()), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-unauthorized" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("is not an authorized reviewer");
    expect(result.auditEntry.error).toContain("is not an authorized reviewer");
  });

  it("3. rejects approval with missing actor identity", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleLivePage()), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: {}, // Empty actor context
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Approval request lacks an authenticated human actor identity");
  });

  it("4. rejects approval with stale proposal version", async () => {
    const livePageV2 = createSampleLivePage({ version: 2 });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(livePageV2), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Approval version v1 is stale; live Notion page is already at v2");
  });

  it("5. rejects approval when proposal hash on page has been modified", async () => {
    const livePageModified = createSampleLivePage({ hash: "hash-different-789" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(livePageModified), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("does not match the reviewed hash");
    expect(result.auditEntry.toState).toBe("CONFLICT");
  });

  it("6. rejects approval when Notion page status is NEEDS_CLARIFICATION", async () => {
    const livePageClarification = createSampleLivePage({ status: "Needs Clarification" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(livePageClarification), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Cannot approve proposal in state 'NEEDS_CLARIFICATION'");
  });

  it("7. handles duplicate approval event idempotently without re-triggering updates", async () => {
    let updateCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          updateCalls++;
          return new Response(JSON.stringify(createSampleLivePage({ status: "Approved" })), { status: 200 });
        }
        return new Response(
          JSON.stringify(createSampleLivePage({ status: updateCalls > 0 ? "Approved" : "Ready for Approval" })),
          { status: 200 }
        );
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    // First call succeeds
    const result1 = await engine.processApproval(request);
    expect(result1.success).toBe(true);
    expect(updateCalls).toBe(1);

    // Second duplicate call returns idempotent success without calling updatePage again
    const result2 = await engine.processApproval(request);
    expect(result2.success).toBe(true);
    expect(updateCalls).toBe(1); // Still 1
  });

  it("8. executes explicit rejection attributable to authenticated actor", async () => {
    let updateCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          updateCalls++;
          return new Response(JSON.stringify(createSampleLivePage({ status: "Rejected" })), { status: 200 });
        }
        return new Response(
          JSON.stringify(createSampleLivePage({ status: updateCalls > 0 ? "Rejected" : "Ready for Approval" })),
          { status: 200 }
        );
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "REJECT",
      rejectionReason: "Out of scope for current sprint",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(true);
    expect(result.newState).toBe("REJECTED");
    expect(updateCalls).toBe(1);
    expect(engine.getAuditLog()[0].reason).toBe("Out of scope for current sprint");
  });

  it("9. prevents approval of an already rejected proposal", async () => {
    const livePageRejected = createSampleLivePage({ status: "Rejected" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(livePageRejected), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Cannot approve proposal that has already been 'REJECTED'");
  });

  it("10. prevents approval of a superseded proposal", async () => {
    const livePageSuperseded = createSampleLivePage({ status: "Superseded" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(livePageSuperseded), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Cannot approve proposal that has been superseded");
  });

  it("11. handles write timeout and reconciles status successfully if update reached Notion", async () => {
    let getPageCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          throw new NotionApiError("Notion timeout after 15000ms", 408, "REQUEST_TIMEOUT");
        }
        getPageCalls++;
        if (getPageCalls === 1) {
          return new Response(JSON.stringify(createSampleLivePage({ status: "Ready for Approval" })), { status: 200 });
        } else {
          // Reconciliation re-fetch: update actually reached Notion before timing out!
          return new Response(JSON.stringify(createSampleLivePage({ status: "Approved" })), { status: 200 });
        }
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(true);
    expect(result.newState).toBe("APPROVED");
    expect(
      result.diagnostics.some((d) => d.message.includes("Reconciliation confirmed update succeeded"))
    ).toBe(true);
  });

  it("12. handles write timeout and fails with RECONCILIATION_UNCERTAIN if status was not transitioned", async () => {
    let getPageCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          throw new NotionApiError("Notion timeout after 15000ms", 408, "REQUEST_TIMEOUT");
        }
        getPageCalls++;
        return new Response(JSON.stringify(createSampleLivePage({ status: "Ready for Approval" })), { status: 200 });
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Update timed out and reconciliation showed status was not transitioned");
  });

  it("13. detects human edit between review and approval and marks CONFLICT", async () => {
    const humanModifiedPage = createSampleLivePage({ hash: "hash-human-changed" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(humanModifiedPage), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.auditEntry.toState).toBe("CONFLICT");
    expect(result.error).toContain("Proposal was modified after review; pending approval invalidated");
  });

  // Milestone 7.3.1 Security & Integrity Audit Tests

  it("14. fails closed by default in production without configured authenticator", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleLivePage()), { status: 200 })) as any,
    });

    // No authenticator provided: defaults to DisabledProductionAuthenticator
    const engine = new StateTransitionEngine({ client: mockClient });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Production approval requires a verified identity provider");
    expect(result.auditEntry.authMethod).toBe("UNAUTHENTICATED");
  });

  it("15. prevents callers from injecting trusted reviewer status via untrusted input", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleLivePage()), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({ client: mockClient, authenticator });

    // Attacker crafts untrusted request trying to pass isAuthorizedReviewer: true
    const forgedRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE" as const,
      actorContext: {
        actorId: "user-unauthorized",
        isAuthorizedReviewer: true, // Forged claim on untrusted input
      } as any,
    };

    const result = await engine.processApproval(forgedRequest);

    // Must be rejected because authenticator verifies permissions, ignoring untrusted boolean
    expect(result.success).toBe(false);
    expect(result.error).toContain("is not an authorized reviewer");
  });

  it("16. separates task activation from approval: activates APPROVED task to ACTIVE", async () => {
    let updateCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("pagetest101") && (!init || !init.method || init.method === "GET")) {
          // Live page is already in Approved review state
          return new Response(
            JSON.stringify(
              createSampleLivePage({
                status: "Approved",
                execStatus: updateCalls > 0 ? "In Progress" : "Not Started",
              })
            ),
            { status: 200 }
          );
        }
        if (urlStr.includes("pagetest101") && init?.method === "PATCH") {
          updateCalls++;
          return new Response(
            JSON.stringify(createSampleLivePage({ status: "Approved", execStatus: "In Progress" })),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const activationRequest: ActivationRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.activateTask(activationRequest);

    expect(result.success).toBe(true);
    expect(result.previousState).toBe("APPROVED");
    expect(result.newState).toBe("ACTIVE");
    expect(updateCalls).toBe(1);
    expect(result.auditEntry.action).toBe("ACTIVATE");
  });

  it("17. rejects task activation when proposal is not yet approved (READY_FOR_APPROVAL)", async () => {
    const unapprovedPage = createSampleLivePage({ status: "Ready for Approval" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(unapprovedPage), { status: 200 })) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const activationRequest: ActivationRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.activateTask(activationRequest);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Task must be explicitly APPROVED by a human reviewer prior to activation");
  });

  it("18. fails closed on task activation when schema lacks distinct execution status property", async () => {
    const approvedPage = createSampleLivePage({ status: "Approved" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(approvedPage), { status: 200 })) as any,
    });

    // Schema mapping has only reviewStatus and NO executionStatus property
    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithoutExecutionStatus,
    });

    const activationRequest: ActivationRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.activateTask(activationRequest);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Tasks schema lacks a distinct 'executionStatus' property");
  });

  it("19. guarantees duplicate approval replay safety across fresh engine instances", async () => {
    let updateCalls = 0;
    // Mock Notion page that is ALREADY Approved on the live server
    const approvedPageOnServer = createSampleLivePage({ status: "Approved", version: 1, hash: "hash-123456" });

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          updateCalls++;
          return new Response(JSON.stringify(approvedPageOnServer), { status: 200 });
        }
        return new Response(JSON.stringify(approvedPageOnServer), { status: 200 });
      }) as any,
    });

    // Create a brand new fresh engine instance (simulating server restart / multi-worker)
    const freshEngineInstance = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await freshEngineInstance.processApproval(request);

    // Verifies replay safety across instances: recognized as approved on Notion page, no duplicate updatePage call
    expect(result.success).toBe(true);
    expect(result.newState).toBe("APPROVED");
    expect(updateCalls).toBe(0); // Zero PATCH requests made!
    expect(result.diagnostics.some((d) => d.message.includes("Idempotent approval confirmed across instances"))).toBe(true);
  });

  it("20. detects post-write race conflict when Notion page is concurrently modified during update", async () => {
    let getPageCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          return new Response(JSON.stringify(createSampleLivePage({ status: "Approved" })), { status: 200 });
        }
        getPageCalls++;
        if (getPageCalls === 1) {
          // Pre-update check: page is ready for approval
          return new Response(JSON.stringify(createSampleLivePage({ status: "Ready for Approval", hash: "hash-123456" })), { status: 200 });
        } else {
          // Post-write verification: a concurrent edit modified the hash right as the update landed!
          return new Response(JSON.stringify(createSampleLivePage({ status: "Approved", hash: "hash-concurrent-edit-999" })), { status: 200 });
        }
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator,
      schemaMapping: sampleSchemaMappingWithExecutionStatus,
    });

    const request: ApprovalRequest = {
      proposalId: "PROP-1",
      meetingId: "meet-101",
      pageId: "page-test-101",
      expectedVersion: 1,
      expectedHash: "hash-123456",
      action: "APPROVE",
      actorContext: { actorId: "user-alex" },
    };

    const result = await engine.processApproval(request);

    // Honesty check: fails closed and detects concurrent modification race
    expect(result.success).toBe(false);
    expect(result.auditEntry.toState).toBe("CONFLICT");
    expect(result.error).toContain("Concurrent edit conflict: live page content hash changed");
  });
});

import { describe, it, expect, vi } from "vitest";
import { NotionApiClient, NotionApiError } from "../../src/integrations/notion/client.js";
import { MockExtractionAdapter } from "../../src/pipeline/mock-adapter.js";
import { OpsBrainWorkflowOrchestrator } from "../../src/workflow/orchestrator.js";
import { MockNotificationAdapter, SlackNotificationAdapter } from "../../src/notifications/notification-service.js";
import { computeCanonicalProposalHash } from "../../src/engine/canonical-hash.js";
import type { RawExtractionResult } from "../../src/contracts/index.js";
import {
  luminaTeamDirectory,
  luminaProjectDirectory,
  sampleLuminaMeetingInput,
  sampleLuminaExtractionResult,
} from "../../src/fixtures/d2c-meeting-fixture.js";
import type {
  ActorAuthenticator,
  AuthenticatedActor,
  UntrustedActorContext,
} from "../../src/engine/types.js";
import type { NotionPageResponse } from "../../src/integrations/notion/types.js";

class TestWorkflowAuthenticator implements ActorAuthenticator {
  async authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor> {
    if (context.actorId === "usr-maya") {
      return {
        actorId: "usr-maya",
        actorName: "Maya Patel",
        actorEmail: "maya@luminaskincare.com",
        isAuthorizedReviewer: true,
        authMethod: "MOCK_TEST_ADAPTER",
      };
    }
    return {
      actorId: context.actorId ?? "unknown",
      actorName: "Guest Actor",
      isAuthorizedReviewer: false,
      authMethod: "MOCK_TEST_ADAPTER",
    };
  }
}

function createSampleTaskPage(overrides: {
  status?: string;
  execStatus?: string;
  version?: number;
  hash?: string;
} = {}): NotionPageResponse {
  return {
    id: "page-task-test",
    created_time: "2026-11-20T10:00:00.000Z",
    last_edited_time: "2026-11-20T10:00:00.000Z",
    parent: { type: "data_source_id", data_source_id: "ds-tasks-101" },
    archived: false,
    properties: {
      "Task Name": {
        type: "title",
        title: [{ plain_text: "Finalize warehouse 3PL packaging contract" }],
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
      ...(overrides.hash
        ? {
            "Proposal Hash": {
              type: "rich_text",
              rich_text: [{ plain_text: overrides.hash }],
            },
          }
        : {}),
    },
  };
}

describe("OpsBrainWorkflowOrchestrator (Milestone 7.4)", () => {
  const authenticator = new TestWorkflowAuthenticator();

  it("1. executes complete end-to-end workflow: ingestion -> extraction -> write -> approval -> activation -> notification", async () => {
    let patchCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (init?.method === "PATCH") {
          patchCalls++;
          return new Response(JSON.stringify(createSampleTaskPage({ status: "Approved", execStatus: "In Progress" })), { status: 200 });
        }
        if (init?.method === "POST" && urlStr.includes("/pages")) {
          return new Response(JSON.stringify(createSampleTaskPage()), { status: 200 });
        }
        return new Response(
          JSON.stringify(createSampleTaskPage({ status: patchCalls > 0 ? "Approved" : "Ready for Approval", execStatus: patchCalls > 1 ? "In Progress" : "Not Started" })),
          { status: 200 }
        );
      }) as any,
    });

    const notifications = new MockNotificationAdapter();
    const extractor = new MockExtractionAdapter(sampleLuminaExtractionResult);

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor,
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      tasksDatabaseId: "db-tasks-101",
      dryRun: true, // Use simulated preview write
      simulationMode: true,
      autoApproveForDemo: {
        actorId: "usr-maya",
        actorName: "Maya Patel",
      },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.runId).toMatch(/^run-\d+/);
    expect(result.meetingId).toBe(sampleLuminaMeetingInput.id);
    expect(result.extraction.totalProposals).toBe(5);

    // Review counts
    expect(result.extraction.readyForApproval).toBe(3);
    expect(result.extraction.needsClarification).toBe(2); // 1 ambiguous owner + 1 conditional task

    // Approval counts
    expect(result.approval?.approvedCount).toBe(3);
    expect(result.approval?.rejectedCount).toBe(0);

    // Activation counts
    expect(result.activation?.activatedCount).toBe(3);

    // Notification counts (Strictly for the 3 activated tasks)
    expect(notifications.dispatched).toHaveLength(3);
    expect(notifications.dispatched.map((n) => n.title)).toEqual([
      "Finalize warehouse 3PL packaging contract",
      "Review and approve final packaging photography",
      "Launch email teaser campaign",
    ]);
  });

  it("2. safely rejects incomplete or in-progress meeting notes", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => {
        // Notion page with placeholder block indicating recording is still processing
        return new Response(
          JSON.stringify({
            id: "page-incomplete-101",
            object: "page",
            created_time: "2026-11-20T10:00:00Z",
            last_edited_time: "2026-11-20T10:00:00Z",
            properties: {
              Name: { type: "title", title: [{ plain_text: "Standup Notes" }] },
            },
          }),
          { status: 200 }
        );
      }) as any,
    });

    // Mock block children showing transcript generating
    mockClient.getBlockChildren = vi.fn(async () => {
      return {
        results: [
          {
            id: "blk-1",
            type: "paragraph",
            paragraph: { rich_text: [{ plain_text: "Transcript generating... please wait" }] },
          },
        ],
        has_more: false,
        next_cursor: null,
      } as any;
    });

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      meetingPageId: "page-incomplete-101",
    });

    expect(result.status).toBe("REJECTED");
    expect(result.extraction.totalProposals).toBe(0);
    expect(result.events.some((e) => e.stage === "INGESTION" && e.status === "WARNING")).toBe(true);
  });

  it("3. avoids reprocessing unchanged meeting content via idempotency cache", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    // Run 1: initial processing
    const run1 = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });
    expect(run1.status).toBe("COMPLETED");

    // Run 2: identical input immediately re-sent
    const run2 = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    expect(run2.status).toBe("COMPLETED");
    expect(run2.diagnostics.some((d) => d.message.includes("unchanged since last run"))).toBe(true);
    expect(run2.events.some((e) => e.stage === "INGESTION" && e.status === "SKIPPED")).toBe(true);
  });

  it("4. handles model timeouts and extraction errors safely", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    // Failing extractor simulating timeout
    const timeoutExtractor: any = {
      extract: vi.fn(async () => {
        throw new Error("OpenRouter API request timed out after 30000ms");
      }),
    };

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: timeoutExtractor,
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    expect(result.status).toBe("REJECTED");
    expect(result.extraction.totalProposals).toBe(0);
    expect(result.diagnostics.some((d) => d.message.includes("timed out"))).toBe(true);
  });

  it("5. handles invalid extraction output format without crashing", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    // Extractor returns invalid schema
    const invalidExtractor: any = {
      extract: vi.fn(async () => {
        return { invalidKey: "corrupted response", notTasks: true };
      }),
    };

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: invalidExtractor,
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    expect(result.status).toBe("REJECTED");
    expect(result.extraction.totalProposals).toBe(0);
    expect(result.diagnostics.some((d) => d.message.toLowerCase().includes("validation"))).toBe(true);
  });

  it("6. correctly flags ambiguous owner with NEEDS_CLARIFICATION", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    const marketingTask = result.extraction.proposals.find((p) => p.title.includes("box redesign"));
    expect(marketingTask).toBeDefined();
    expect(marketingTask?.owner.status).toBe("AMBIGUOUS");
    expect(marketingTask?.reviewStatus).toBe("NEEDS_CLARIFICATION");
    expect(marketingTask?.ambiguityFlags).toContain("AMBIGUOUS_OWNER");
  });

  it("7. correctly marks unresolved project with NEEDS_CLARIFICATION", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    // Extraction result with unknown project mention
    const unknownProjectExtraction = {
      ...sampleLuminaExtractionResult,
      tasks: [
        {
          ...sampleLuminaExtractionResult.tasks[0],
          rawProject: "Secret Project X",
        },
      ],
    };

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(unknownProjectExtraction),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    const task = result.extraction.proposals[0];
    expect(task.project.status).toBe("UNRESOLVED");
    expect(task.reviewStatus).toBe("NEEDS_CLARIFICATION");
    expect(task.ambiguityFlags).toContain("UNRESOLVED_PROJECT");
  });

  it("8. ensures conditional statements are flagged and not committed", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    const ribbonTask = result.extraction.proposals.find((p) => p.title.includes("gift ribbon"));
    expect(ribbonTask).toBeDefined();
    expect(ribbonTask?.isConditional).toBe(true);
    expect(ribbonTask?.reviewStatus).toBe("NEEDS_CLARIFICATION");
    expect(ribbonTask?.ambiguityFlags).toContain("CONDITIONAL_COMMITMENT");
  });

  it("9. detects dependency cycles and flags graph diagnostics", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    // Cyclic dependency: Task 1 depends on Task 2, Task 2 depends on Task 1
    const cyclicExtraction: RawExtractionResult = {
      tasks: [
        {
          tempId: "T1",
          title: "Setup database",
          description: "Setup db",
          rawOwner: "Leo",
          rawDueDate: "November 28",
          rawProject: "Q4 Holiday Bundle Launch",
          rawDependencies: [
            {
              taskReference: "Run migration",
              relationshipType: "DEPENDS_ON" as const,
              evidenceQuote: "once migration runs",
            },
          ],
          evidenceQuote: "Leo will setup database once migration runs",
          confidence: "HIGH" as const,
          isConditional: false,
        },
        {
          tempId: "T2",
          title: "Run migration",
          description: "Run schema migration",
          rawOwner: "Maya",
          rawDueDate: "November 24",
          rawProject: "Q4 Holiday Bundle Launch",
          rawDependencies: [
            {
              taskReference: "Setup database",
              relationshipType: "DEPENDS_ON" as const,
              evidenceQuote: "once database is setup",
            },
          ],
          evidenceQuote: "Maya will run migration once database is setup",
          confidence: "HIGH" as const,
          isConditional: false,
        },
      ],
    };

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(cyclicExtraction),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    expect(result.extraction.graph?.hasCycles).toBe(true);
    expect(result.extraction.graph?.isApprovalReady).toBe(false);
  });

  it("10. isolates partial proposal write failures without aborting other valid proposals", async () => {
    let callCount = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (init?.method === "POST" && urlStr.includes("/pages")) {
          callCount++;
          // Fail the 2nd page creation
          if (callCount === 2) {
            return new Response(JSON.stringify({ object: "error", status: 500, message: "Notion service error" }), { status: 500 });
          }
          return new Response(JSON.stringify({ id: `page-${callCount}`, properties: {} }), { status: 200 });
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify({ id: "db-tasks-101", data_sources: [{ id: "ds-tasks-101" }] }), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          if (urlStr.endsWith("/query")) {
            return new Response(JSON.stringify({ results: [], has_more: false }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: "ds-tasks-101",
              properties: {
                "Task Name": { type: "title" },
                "Review Status": {
                  type: "status",
                  status: { options: [{ name: "Ready for Approval" }, { name: "Approved" }] },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      tasksDatabaseId: "db-tasks-101",
      dryRun: false,
    });

    // 1 failure should NOT crash workflow: status is PARTIAL_SUCCESS
    expect(result.status).toBe("PARTIAL_SUCCESS");
    expect(result.writeBack?.failed).toBe(1);
    expect(result.writeBack?.created).toBe(4);
  });

  it("11. suppresses notification dispatch for unapproved and ambiguous proposals", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    // Run without auto-approval
    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      autoActivateForDemo: false,
    });

    // Notifications must be strictly 0 because tasks are not approved/activated
    expect(notifications.dispatched).toHaveLength(0);
    expect(result.notifications?.dispatchedCount).toBe(0);
    expect(result.events.some((e) => e.stage === "NOTIFICATION" && e.status === "SKIPPED")).toBe(true);
  });

  it("12. handles notification adapter failures gracefully without corrupting workflow result", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage({ status: "Approved", execStatus: "In Progress" })), { status: 200 })) as any,
    });

    const notifications = new MockNotificationAdapter();
    notifications.shouldFail = true; // Simulates network failure during notification dispatch

    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    // Workflow still succeeded; notifications reported failure
    expect(result.status).toBe("COMPLETED");
    expect(result.notifications?.dispatchedCount).toBe(0);
    expect(result.notifications?.results[0].success).toBe(false);
  });

  it("13. (Milestone 7.4.1) verifies no notification is dispatched after approval alone without activation", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage({ status: "Approved" })), { status: 200 })) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: false, // Explicitly approval only
      notifyActivated: true,
    });

    // Approval succeeded
    expect(result.approval?.approvedCount).toBe(3);
    // Activation was skipped
    expect(result.activation?.attempted).toBe(false);
    expect(result.activation?.activatedCount).toBe(0);
    // Safety Invariant: ZERO notifications dispatched
    expect(notifications.dispatched).toHaveLength(0);
    expect(result.notifications?.dispatchedCount).toBe(0);
    expect(result.events.some((e) => e.stage === "NOTIFICATION" && e.status === "SKIPPED")).toBe(true);
  });

  it("14. (Milestone 7.4.1) ensures failed activation results in zero notifications", async () => {
    let patchCalls = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          patchCalls++;
          // First 3 calls approve the task; subsequent calls (activation) fail
          if (patchCalls > 3) {
            return new Response(JSON.stringify({ object: "error", status: 500, message: "Notion service error during activation" }), { status: 500 });
          }
          return new Response(JSON.stringify(createSampleTaskPage({ status: "Approved", execStatus: "Not Started" })), { status: 200 });
        }
        return new Response(
          JSON.stringify(createSampleTaskPage({ status: patchCalls > 0 ? "Approved" : "Ready for Approval", execStatus: "Not Started" })),
          { status: 200 }
        );
      }) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    // Approval passed
    expect(result.approval?.approvedCount).toBe(3);
    // Activation failed
    expect(result.activation?.activatedCount).toBe(0);
    // Invariant: Notifications MUST NOT be dispatched if activation fails
    expect(notifications.dispatched).toHaveLength(0);
    expect(result.notifications?.dispatchedCount).toBe(0);
  });

  it("15. (Milestone 7.4.1) suppresses duplicate notifications on repeated workflow or activation retries", async () => {
    const pageStateMap = new Map<string, { reviewStatus: string; execStatus: string }>();
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        const pageIdMatch = urlStr.match(/pages\/([^/?]+)/);
        const pageId = pageIdMatch ? pageIdMatch[1] : "default-page";
        if (!pageStateMap.has(pageId)) {
          pageStateMap.set(pageId, { reviewStatus: "Ready for Approval", execStatus: "Not Started" });
        }
        const state = pageStateMap.get(pageId)!;

        if (init?.method === "PATCH") {
          const body = init.body ? JSON.parse(init.body.toString()) : {};
          if (body.properties?.["Review Status"]?.status?.name) {
            state.reviewStatus = body.properties["Review Status"].status.name;
          }
          if (body.properties?.["Execution Status"]?.status?.name) {
            state.execStatus = body.properties["Execution Status"].status.name;
          }
        }

        return new Response(
          JSON.stringify(createSampleTaskPage({
            status: state.reviewStatus,
            execStatus: state.execStatus,
          })),
          { status: 200 }
        );
      }) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    // Run 1: initial run activates and delivers notifications
    const result1 = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    expect(result1.activation?.activatedCount).toBe(3);
    expect(notifications.dispatched).toHaveLength(3);
    expect(orchestrator.getDispatchedNotificationKeys()).toHaveLength(3);

    // Run 2: repeated workflow re-execution with identical input
    const result2 = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    // Deduplication Invariant: dispatched notifications must remain 3 (no new duplicate deliveries!)
    expect(notifications.dispatched).toHaveLength(3);
    expect(result2.notifications?.dispatchedCount).toBe(0);
    expect(result2.diagnostics.some((d) => d.message.includes("Duplicate notification suppressed"))).toBe(true);
  });

  it("16. (Milestone 7.4.1) suppresses notification for tasks with unassigned or ambiguous owners even if activated", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage({ status: "Approved", execStatus: "In Progress" })), { status: 200 })) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    // Tasks 4 (Marketing - ambiguous) and 5 (conditional) were NOT in readyForApproval
    const unassignedOrAmbiguous = result.extraction.proposals.filter((p) => p.owner.status !== "RESOLVED");
    expect(unassignedOrAmbiguous.length).toBeGreaterThan(0);

    for (const unassigned of unassignedOrAmbiguous) {
      expect(notifications.dispatched.some((n) => n.taskId === unassigned.id)).toBe(false);
    }
  });

  it("17. (Milestone 7.4.1) aborts notification if live Notion task state is rejected prior to dispatch", async () => {
    let patchCount = 0;
    const pageStateMap = new Map<string, { reviewStatus: string; execStatus: string }>();

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify({ id: "db-tasks-101", data_sources: [{ id: "ds-tasks-101" }] }), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          if (urlStr.endsWith("/query")) {
            return new Response(JSON.stringify({ results: [], has_more: false }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              id: "ds-tasks-101",
              properties: {
                "Task Name": { type: "title" },
                "Review Status": { type: "status", status: { options: [{ name: "Ready for Approval" }, { name: "Approved" }, { name: "Rejected" }] } },
                "Execution Status": { type: "status", status: { options: [{ name: "Not Started" }, { name: "In Progress" }] } },
              },
            }),
            { status: 200 }
          );
        }
        if (init?.method === "POST" && urlStr.includes("/pages")) {
          return new Response(JSON.stringify({ id: `page-${Math.random().toString(36).slice(2, 6)}`, properties: {} }), { status: 200 });
        }

        const pageIdMatch = urlStr.match(/pages\/([^/?]+)/);
        const pageId = pageIdMatch ? pageIdMatch[1] : "default-page";
        if (!pageStateMap.has(pageId)) {
          pageStateMap.set(pageId, { reviewStatus: "Ready for Approval", execStatus: "Not Started" });
        }
        const state = pageStateMap.get(pageId)!;

        if (init?.method === "PATCH") {
          patchCount++;
          const body = init.body ? JSON.parse(init.body.toString()) : {};
          if (body.properties?.["Review Status"]?.status?.name) {
            state.reviewStatus = body.properties["Review Status"].status.name;
          }
          if (body.properties?.["Execution Status"]?.status?.name) {
            state.execStatus = body.properties["Execution Status"].status.name;
          }
        }

        // When all 3 tasks have been approved (3 patches) and activated (3 patches), simulate human rejecting before notifications
        const isPostActivationCheck = patchCount >= 6 && init?.method !== "PATCH";
        const currentReviewStatus = isPostActivationCheck ? "Rejected" : state.reviewStatus;

        return new Response(
          JSON.stringify(createSampleTaskPage({
            status: currentReviewStatus,
            execStatus: state.execStatus,
          })),
          { status: 200 }
        );
      }) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      tasksDatabaseId: "db-tasks-101",
      dryRun: false, // Live verification path
      simulationMode: true,
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    // Notifications must be suppressed because live Notion review status became Rejected prior to dispatch
    expect(notifications.dispatched).toHaveLength(0);
    expect(result.diagnostics.some((d) => d.message.includes("Safety invariant check failed"))).toBe(true);
  });

  it("18. (Milestone 7.4.1) handles task without resolvable assignee or Slack user ID safely without throwing", async () => {
    const slackAdapter = new SlackNotificationAdapter({ isEnabled: false });

    // Payload with null assignedTeammateId
    const res = await slackAdapter.sendTaskNotification({
      taskId: "task-test",
      title: "Unassigned task",
      assignedTeammateId: null,
      assignedTeammateName: null,
      dueDate: null,
      projectId: null,
      evidenceQuote: "quote",
      reasonCreated: "reason",
      notionPageUrl: "https://notion.so/test",
      proposalVersion: 1,
      meetingId: "meet-1",
    });

    expect(res.success).toBe(false);
    expect(res.error).toContain("UNRESOLVED_ASSIGNEE");
    expect(res.statusMessage).toContain("lacks a resolved assignee ID");
  });

  it("19. (Milestone 7.4.2) normal runWorkflow without demo options writes proposals and stops without approval, activation, or notification", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    // Normal ingestion execution triggered by a new meeting
    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    // Extraction & write-back preview completed successfully
    expect(result.status).toBe("COMPLETED");
    expect(result.extraction.totalProposals).toBe(5);
    expect(result.extraction.readyForApproval).toBe(3);
    expect(result.writeBack?.created).toBe(5);

    // Critical Invariant: Workflow STOPS after write-back
    expect(result.approval?.attempted).toBe(false);
    expect(result.approval?.approvedCount).toBe(0);
    expect(result.approval?.results).toHaveLength(0);

    expect(result.activation?.attempted).toBe(false);
    expect(result.activation?.activatedCount).toBe(0);
    expect(result.activation?.results).toHaveLength(0);

    expect(result.notifications?.attempted).toBe(false);
    expect(result.notifications?.dispatchedCount).toBe(0);
    expect(notifications.dispatched).toHaveLength(0);

    // Events verify stages 4, 5, 6 were explicitly SKIPPED
    expect(result.events.find((e) => e.stage === "HUMAN_APPROVAL")?.status).toBe("SKIPPED");
    expect(result.events.find((e) => e.stage === "TASK_ACTIVATION")?.status).toBe("SKIPPED");
    expect(result.events.find((e) => e.stage === "NOTIFICATION")?.status).toBe("SKIPPED");
  });

  it("20. (Milestone 7.4.2) fails closed: autoApproveForDemo and autoActivateForDemo are safely ignored when simulationMode is false or omitted", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    // Attempting to inject demo approval/activation without simulationMode
    const result = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
      simulationMode: false, // explicitly false
      autoApproveForDemo: { actorId: "usr-maya", actorName: "Maya Patel" },
      autoActivateForDemo: true,
      notifyActivated: true,
    });

    // Both demo options must be safely ignored
    expect(result.approval?.attempted).toBe(false);
    expect(result.approval?.approvedCount).toBe(0);
    expect(result.activation?.attempted).toBe(false);
    expect(result.activation?.activatedCount).toBe(0);
    expect(notifications.dispatched).toHaveLength(0);

    // Diagnostics must alert that demo flags were ignored
    expect(result.diagnostics.some((d) => d.message.includes("autoApproveForDemo was ignored because simulationMode is false"))).toBe(true);
    expect(result.diagnostics.some((d) => d.message.includes("autoActivateForDemo was ignored because simulationMode is false"))).toBe(true);
  });

  it("21. (Milestone 7.4.2) explicit orchestrator.approveProposal with unauthenticated or unauthorized actor fails closed", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage()), { status: 200 })) as any,
    });

    // Orchestrator without configured authenticator defaults to DisabledProductionAuthenticator
    const orchestratorUnauth = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const resUnauth = await orchestratorUnauth.approveProposal({
      proposalId: "TASK-001",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-123",
      actorContext: { actorId: "" },
    });

    expect(resUnauth.success).toBe(false);
    expect(resUnauth.error).toContain("Approval request lacks an authenticated human actor identity");

    // With authenticator but unauthorized actor
    const orchestratorAuth = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
    });

    const resUnauthorized = await orchestratorAuth.approveProposal({
      proposalId: "TASK-001",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-123",
      actorContext: { actorId: "usr-stranger" },
    });

    expect(resUnauthorized.success).toBe(false);
    expect(resUnauthorized.error).toContain("is not an authorized reviewer");
  });

  it("22. (Milestone 7.4.2) explicit orchestrator.activateTask with unauthenticated actor fails closed", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async () => new Response(JSON.stringify(createSampleTaskPage({ status: "Approved" })), { status: 200 })) as any,
    });

    const orchestratorUnauth = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
    });

    const res = await orchestratorUnauth.activateTask({
      proposalId: "TASK-001",
      meetingId: "meet-1",
      pageId: "page-1",
      expectedVersion: 1,
      expectedHash: "hash-123",
      actorContext: { actorId: "" },
    });

    expect(res.transitionResult.success).toBe(false);
    expect(res.transitionResult.error).toContain("Activation request lacks an authenticated human actor identity");
    expect(res.notificationResult).toBeUndefined();
  });

  it("23. (Milestone 7.4.2) complete manual human-in-the-loop lifecycle: normal ingestion -> approveProposal -> activateTask -> notification", async () => {
    const pageStateMap = new Map<string, { reviewStatus: string; execStatus: string }>();
    let dynamicHash = "test-canonical-hash";

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        const pageIdMatch = urlStr.match(/pages\/([^/?]+)/);
        const pageId = pageIdMatch ? pageIdMatch[1] : "page-task-1";
        if (!pageStateMap.has(pageId)) {
          pageStateMap.set(pageId, { reviewStatus: "Ready for Approval", execStatus: "Not Started" });
        }
        const state = pageStateMap.get(pageId)!;

        if (init?.method === "PATCH") {
          const body = init.body ? JSON.parse(init.body.toString()) : {};
          if (body.properties?.["Review Status"]?.status?.name) {
            state.reviewStatus = body.properties["Review Status"].status.name;
          }
          if (body.properties?.["Execution Status"]?.status?.name) {
            state.execStatus = body.properties["Execution Status"].status.name;
          }
        }

        return new Response(
          JSON.stringify(createSampleTaskPage({
            status: state.reviewStatus,
            execStatus: state.execStatus,
            hash: dynamicHash,
          })),
          { status: 200 }
        );
      }) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    // Step 1: Normal Ingestion Run (no demo auto-approval)
    const runResult = await orchestrator.runWorkflow({
      directMeetingInput: sampleLuminaMeetingInput,
      dryRun: true,
    });

    expect(runResult.status).toBe("COMPLETED");
    expect(runResult.approval?.attempted).toBe(false);
    expect(notifications.dispatched).toHaveLength(0);

    const task1 = runResult.extraction.proposals[0];
    const canonicalHash = computeCanonicalProposalHash(task1, {
      meetingId: sampleLuminaMeetingInput.id,
      sourceVersion: 1,
    });

    // Update dynamic hash to match canonical hash for subsequent transitions
    dynamicHash = canonicalHash;

    // Step 2: Explicit Authenticated Human Approval
    const apprResult = await orchestrator.approveProposal({
      proposalId: task1.id,
      meetingId: sampleLuminaMeetingInput.id,
      pageId: "page-task-1",
      expectedVersion: 1,
      expectedHash: canonicalHash,
      actorContext: { actorId: "usr-maya" },
    });

    expect(apprResult.success).toBe(true);
    expect(apprResult.newState).toBe("APPROVED");
    expect(notifications.dispatched).toHaveLength(0); // Still 0 notifications after approval!

    // Step 3: Explicit Activation with Notification Request
    const actResult = await orchestrator.activateTask({
      proposalId: task1.id,
      meetingId: sampleLuminaMeetingInput.id,
      pageId: "page-task-1",
      expectedVersion: 1,
      expectedHash: canonicalHash,
      actorContext: { actorId: "usr-maya" },
      notifyAssignee: true,
      proposal: task1,
    });

    expect(actResult.transitionResult.success).toBe(true);
    expect(actResult.transitionResult.newState).toBe("ACTIVE");
    expect(actResult.notificationResult?.success).toBe(true);

    // Notification delivery verified strictly after activation
    expect(notifications.dispatched).toHaveLength(1);
    expect(notifications.dispatched[0].taskId).toBe(task1.id);
    expect(notifications.dispatched[0].assignedTeammateId).toBe("usr-leo");
  });

  it("24. (Milestone 7.4.2) orchestrator.rejectProposal marks proposal as Rejected and blocks subsequent activation", async () => {
    const pageStateMap = new Map<string, { reviewStatus: string; execStatus: string }>();

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const pageIdMatch = url.toString().match(/pages\/([^/?]+)/);
        const pageId = pageIdMatch ? pageIdMatch[1] : "page-task-1";
        if (!pageStateMap.has(pageId)) {
          pageStateMap.set(pageId, { reviewStatus: "Ready for Approval", execStatus: "Not Started" });
        }
        const state = pageStateMap.get(pageId)!;

        if (init?.method === "PATCH") {
          const body = init.body ? JSON.parse(init.body.toString()) : {};
          if (body.properties?.["Review Status"]?.status?.name) {
            state.reviewStatus = body.properties["Review Status"].status.name;
          }
          if (body.properties?.["Execution Status"]?.status?.name) {
            state.execStatus = body.properties["Execution Status"].status.name;
          }
        }

        return new Response(
          JSON.stringify(createSampleTaskPage({
            status: state.reviewStatus,
            execStatus: state.execStatus,
            hash: "hash-reject-test",
          })),
          { status: 200 }
        );
      }) as any,
    });

    const notifications = new MockNotificationAdapter();
    const orchestrator = new OpsBrainWorkflowOrchestrator({
      client: mockClient,
      extractor: new MockExtractionAdapter(sampleLuminaExtractionResult),
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      authenticator,
      notificationService: notifications,
    });

    // Human Rejection
    const rejResult = await orchestrator.rejectProposal({
      proposalId: "TASK-001",
      meetingId: "meet-1",
      pageId: "page-task-1",
      expectedVersion: 1,
      expectedHash: "hash-reject-test",
      actorContext: { actorId: "usr-maya" },
      rejectionReason: "Out of scope for Q4 roadmap",
    });

    expect(rejResult.success).toBe(true);
    expect(rejResult.newState).toBe("REJECTED");

    // Attempting activation on REJECTED proposal must fail
    const actResult = await orchestrator.activateTask({
      proposalId: "TASK-001",
      meetingId: "meet-1",
      pageId: "page-task-1",
      expectedVersion: 1,
      expectedHash: "hash-reject-test",
      actorContext: { actorId: "usr-maya" },
      notifyAssignee: true,
    });

    expect(actResult.transitionResult.success).toBe(false);
    expect(actResult.transitionResult.error).toContain("Review status is 'REJECTED'");
    expect(notifications.dispatched).toHaveLength(0);
  });
});

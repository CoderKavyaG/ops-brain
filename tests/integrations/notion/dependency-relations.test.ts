import { describe, it, expect, vi } from "vitest";
import { NotionApiClient } from "../../../src/integrations/notion/client.js";
import { NotionTaskWriter } from "../../../src/integrations/notion/task-writer.js";
import { StateTransitionEngine } from "../../../src/engine/state-transition-engine.js";
import { computeCanonicalProposalHash } from "../../../src/engine/canonical-hash.js";
import { inferDeterministicDependencies } from "../../../src/graph/inference-engine.js";
import type { TaskProposal, TaskDependency } from "../../../src/contracts/task-proposal.js";
import type { NotionPageResponse } from "../../../src/integrations/notion/types.js";
import type { ActorAuthenticator, UntrustedActorContext, AuthenticatedActor } from "../../../src/engine/types.js";

// Tasks database schema with self-relation for "Dependencies"
const tasksDbWithRelation = {
  id: "41e17b19-95ed-81be-9738-d63299cb2187",
  title: [{ type: "text", plain_text: "Tasks" }],
  data_sources: [{ id: "41e17b19-95ed-813b-ba14-000b534262af", name: "Tasks" }],
  properties: {},
};

const tasksDataSourceWithRelation = {
  id: "41e17b19-95ed-813b-ba14-000b534262af",
  name: "Tasks",
  properties: {
    "Task Name": { id: "title", name: "Task Name", type: "title", title: {} },
    "Review Status": {
      id: "rev-status",
      name: "Review Status",
      type: "select",
      select: {
        options: [
          { name: "Ready for Approval" },
          { name: "Needs Clarification" },
          { name: "Approved" },
          { name: "Rejected" },
        ],
      },
    },
    "Execution Status": {
      id: "exec-status",
      name: "Execution Status",
      type: "select",
      select: {
        options: [{ name: "Not Started" }, { name: "In Progress" }, { name: "Done" }],
      },
    },
    Dependencies: {
      id: "dep-prop",
      name: "Dependencies",
      type: "relation",
      relation: { database_id: "41e17b19-95ed-81be-9738-d63299cb2187" },
    },
    "Proposal ID": { id: "prop-id", name: "Proposal ID", type: "rich_text", rich_text: {} },
    "Proposal Hash": { id: "prop-hash", name: "Proposal Hash", type: "rich_text", rich_text: {} },
    "Proposal Version": { id: "prop-ver", name: "Proposal Version", type: "number", number: {} },
    "Ambiguity Flags": { id: "flags", name: "Ambiguity Flags", type: "rich_text", rich_text: {} },
  },
};

function createMockProposal(
  id: string,
  title: string,
  dependencies: TaskDependency[] = [],
  dueDate = "2026-11-23"
): TaskProposal {
  return {
    id,
    title,
    description: `Description for ${id}`,
    owner: {
      status: "RESOLVED",
      resolvedMemberId: "usr-kavya",
      rawMention: "Kavya",
      candidateMemberIds: [],
    },
    project: {
      status: "RESOLVED",
      resolvedProjectId: "proj-holiday",
      rawMention: "Holiday Launch",
      candidateProjectIds: [],
    },
    dueDate: {
      status: "RESOLVED",
      resolvedDate: dueDate,
      rawExpression: `by ${dueDate}`,
      reason: null,
    },
    dependencies: {
      relationships: dependencies,
      hasCycle: dependencies.some((d) => d.isCycleParticipant),
    },
    evidence: {
      sourceQuote: `Evidence for ${id}`,
      evidenceFound: true,
      verifiedInSource: true,
      semanticSupport: "CONFIRMED",
      verificationFailureReason: null,
    },
    confidence: "HIGH",
    reviewStatus: "READY_FOR_APPROVAL",
    ambiguityFlags: [],
    clarificationReasons: [],
    isConditional: false,
  };
}

class TestAuthenticator implements ActorAuthenticator {
  async authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor> {
    return {
      actorId: context.actorId || "usr-reviewer-1",
      actorName: "Test Reviewer",
      isAuthorizedReviewer: true,
      authMethod: "MOCK_TEST_ADAPTER",
    };
  }
}

describe("Milestone 8.3 — Dependency Integrity & Relation Write-Back Tests", () => {
  it("1. Explicit dependency is successfully written to the Notion relation property in pass 2", async () => {
    const updatedProperties: Record<string, any>[] = [];

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        }
        if (urlStr.includes("/query")) {
          return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        }
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          const body = JSON.parse(init.body as string);
          const propId = body.properties["Proposal ID"]?.rich_text?.[0]?.text?.content || "prop-unknown";
          const pageId = propId.includes("PROP-1") ? "page-uuid-prop-1" : "page-uuid-prop-2";
          return new Response(
            JSON.stringify({
              id: pageId,
              created_time: "2026-11-20T10:00:00.000Z",
              last_edited_time: "2026-11-20T10:00:00.000Z",
              parent: { type: "data_source_id", data_source_id: "ds-tasks" },
              archived: false,
              properties: body.properties,
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("pageuuidprop2") && init?.method === "PATCH") {
          const body = JSON.parse(init.body as string);
          updatedProperties.push(body.properties);
          return new Response(
            JSON.stringify({
              id: "page-uuid-prop-2",
              created_time: "2026-11-20T10:00:00.000Z",
              last_edited_time: "2026-11-20T10:00:00.000Z",
              archived: false,
              properties: body.properties,
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("pageuuidprop2")) {
          return new Response(
            JSON.stringify({
              id: "page-uuid-prop-2",
              properties: { Dependencies: { relation: [] } },
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop1 = createMockProposal("PROP-1", "Prepare the product photography brief");
    const prop2 = createMockProposal("PROP-2", "Review and approve the photography brief", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "Review depends on preparation",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-1",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    if (batchResult.relationsLinked !== 1) {
      console.log("BATCH 1 DIAGNOSTICS:", JSON.stringify(batchResult.diagnostics, null, 2));
    }

    expect(batchResult.created).toBe(2);
    expect(batchResult.relationsLinked).toBe(1);
    expect(updatedProperties.length).toBe(1);
    expect(updatedProperties[0].Dependencies.relation).toEqual([{ id: "page-uuid-prop-1" }]);
  });

  it("2. Inferred dependency is NOT written to the Notion relation property", async () => {
    let patchCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.includes("/query")) return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              id: "page-uuid-inferred",
              properties: {},
            }),
            { status: 200 }
          );
        }
        if (init?.method === "PATCH") {
          patchCalls++;
          return new Response(JSON.stringify({ id: "page-uuid-inferred", properties: {} }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop1 = createMockProposal("PROP-1", "Prepare brief");
    const prop2 = createMockProposal("PROP-2", "Review brief", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "INFERRED", // Inferred suggestion only
        inferenceReason: "Review requires preparation",
        evidenceQuote: "Review brief",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-2",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.created).toBe(2);
    expect(batchResult.relationsLinked).toBe(0); // Zero relations written for inferred dependency
    expect(patchCalls).toBe(0); // Zero PATCH calls to link relation
  });

  it("3. Human-confirmed inferred dependency is written correctly through authorized approval", async () => {
    let patchedRelation: any = null;
    let livePageProps: Record<string, any> = {
      "Review Status": { id: "rev-status", type: "select", select: { name: "Ready for Approval" } },
      "Proposal Version": { id: "prop-ver", type: "number", number: 1 },
      "Proposal Hash": { id: "prop-hash", type: "rich_text", rich_text: [{ plain_text: "valid-hash" }] },
      Dependencies: { id: "dep-prop", type: "relation", relation: [] },
    };

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        const cleanUrl = urlStr.replace(/-/g, "");
        if (cleanUrl.includes("pageprop2") && init?.method === "PATCH") {
          const body = JSON.parse(init.body as string);
          patchedRelation = body.properties.Dependencies?.relation;
          Object.assign(livePageProps, body.properties);
          return new Response(
            JSON.stringify({
              id: "page-prop-2",
              properties: livePageProps,
            }),
            { status: 200 }
          );
        }
        if (cleanUrl.includes("pageprop2")) {
          return new Response(
            JSON.stringify({
              id: "page-prop-2",
              properties: livePageProps,
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const engine = new StateTransitionEngine({
      client: mockClient,
      authenticator: new TestAuthenticator(),
      schemaMapping: {
        isValid: true,
        dataSourceId: "ds-tasks",
        databaseId: "db-tasks",
        mappedFields: {
          reviewStatus: { propertyName: "Review Status", propertyType: "select" },
          proposalVersion: { propertyName: "Proposal Version", propertyType: "number" },
          proposalHash: { propertyName: "Proposal Hash", propertyType: "rich_text" },
          dependencies: { propertyName: "Dependencies", propertyType: "relation" },
        },
        unsupportedFields: [],
        missingRequiredFields: [],
        diagnostics: [],
      },
    });

    const result = await engine.processApproval({
      proposalId: "PROP-2",
      meetingId: "meet-demo-3",
      pageId: "page-prop-2",
      expectedVersion: 1,
      expectedHash: "valid-hash",
      action: "APPROVE",
      actorContext: { actorId: "usr-kavya" },
      confirmedDependencyPageIds: ["page-prop-1-uuid"],
    });

    if (!result.success) {
      console.log("APPROVAL ERROR:", result.error, result.auditEntry);
    }

    expect(result.success).toBe(true);
    expect(result.newState).toBe("APPROVED");
    expect(patchedRelation).toEqual([{ id: "page-prop-1-uuid" }]);
  });

  it("4. Unresolved dependency does not produce a relation", async () => {
    let patchCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.includes("/query")) return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "page-unresolved", properties: {} }), { status: 200 });
        }
        if (init?.method === "PATCH") {
          patchCalls++;
          return new Response(JSON.stringify({ id: "page-unresolved", properties: {} }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop = createMockProposal("PROP-X", "Task with unresolved dependency", [
      {
        rawReference: "Non-existent task",
        targetTaskId: null,
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "UNRESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "depends on something missing",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop],
      meetingId: "meet-demo-4",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.created).toBe(1);
    expect(batchResult.relationsLinked).toBe(0);
    expect(patchCalls).toBe(0);
  });

  it("5. Missing target Notion page ID fails safely without throwing", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.includes("/query")) return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "page-prop-3", properties: {} }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop = createMockProposal("PROP-3", "Task pointing to missing target", [
      {
        rawReference: "PROP-999",
        targetTaskId: "PROP-999", // Target not in batch and not in Notion
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "depends on 999",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop],
      meetingId: "meet-demo-5",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.created).toBe(1);
    expect(batchResult.relationsLinked).toBe(0);
    expect(batchResult.diagnostics.some((d) => d.message.includes("Could not resolve target proposal ID"))).toBe(true);
  });

  it("6. Duplicate relation is not written twice (relation deduplication)", async () => {
    let patchCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.includes("/query")) return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          const body = JSON.parse(init.body as string);
          const propId = body.properties["Proposal ID"]?.rich_text?.[0]?.text?.content || "";
          const pageId = propId.includes("PROP-1") ? "page-uuid-1" : "page-uuid-2";
          return new Response(JSON.stringify({ id: pageId, properties: {} }), { status: 200 });
        }
        const cleanUrl = urlStr.replace(/-/g, "");
        if (cleanUrl.includes("pageuuid2") && init?.method === "PATCH") {
          patchCalls++;
          return new Response(JSON.stringify({ id: "page-uuid-2", properties: {} }), { status: 200 });
        }
        if (cleanUrl.includes("pageuuid2")) {
          // Page already has relation to page-uuid-1
          return new Response(
            JSON.stringify({
              id: "page-uuid-2",
              properties: { Dependencies: { relation: [{ id: "page-uuid-1" }] } },
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop1 = createMockProposal("PROP-1", "Prep");
    const prop2 = createMockProposal("PROP-2", "Review", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "Evidence",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-6",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.relationsSkippedDuplicate).toBe(1);
    expect(patchCalls).toBe(0); // Zero redundant writes
  });

  it("7. Existing proposals and newly created proposals work in the same batch", async () => {
    let patchCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/query")) {
          // Simulate PROP-1 already exists in Notion with page-existing-prop-1
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: "page-existing-prop-1",
                  properties: {
                    "Proposal ID": { type: "rich_text", rich_text: [{ plain_text: "meet-demo-7:PROP-1" }] },
                    "Proposal Version": { type: "number", number: 1 },
                  },
                },
              ],
              has_more: false,
              next_cursor: null,
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          // PROP-2 is newly created
          return new Response(JSON.stringify({ id: "page-new-prop-2", properties: {} }), { status: 200 });
        }
        const cleanUrl = urlStr.replace(/-/g, "");
        if (cleanUrl.includes("pagenewprop2") && init?.method === "PATCH") {
          patchCalls++;
          return new Response(JSON.stringify({ id: "page-new-prop-2", properties: {} }), { status: 200 });
        }
        if (cleanUrl.includes("pagenewprop2")) {
          return new Response(
            JSON.stringify({
              id: "page-new-prop-2",
              properties: { Dependencies: { relation: [] } },
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop1 = createMockProposal("PROP-1", "Existing Task");
    const prop2 = createMockProposal("PROP-2", "New Dependent Task", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "Depends on existing",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-7",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.skippedDuplicate).toBe(1); // PROP-1 was skipped as existing
    expect(batchResult.created).toBe(1); // PROP-2 was created
    expect(batchResult.relationsLinked).toBe(1); // Relation PROP-2 -> page-existing-prop-1 was linked
    expect(patchCalls).toBe(1);
  });

  it("8. Partial relation write-back failure is reported accurately", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.includes("/query")) return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "page-fail", properties: {} }), { status: 200 });
        }
        if (urlStr.includes("/pages/page-fail") && init?.method === "PATCH") {
          return new Response(JSON.stringify({ message: "Notion service error on relation" }), { status: 500 });
        }
        if (urlStr.includes("/pages/page-fail")) {
          return new Response(
            JSON.stringify({ id: "page-fail", properties: { Dependencies: { relation: [] } } }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop1 = createMockProposal("PROP-1", "A");
    const prop2 = createMockProposal("PROP-2", "B", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "B depends on A",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-8",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.created).toBe(2);
    expect(batchResult.relationsFailed).toBe(1); // Accurately captured partial failure
    expect(batchResult.diagnostics.some((d) => d.level === "ERROR" && d.message.includes("Failed to link Notion Dependencies"))).toBe(true);
  });

  it("9. Relation write-back retry is idempotent", async () => {
    let patchCount = 0;
    const liveRelations = new Map<string, string[]>();

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/query")) {
          return new Response(
            JSON.stringify({
              results: [
                { id: "page-prop-1", properties: { "Proposal ID": { type: "rich_text", rich_text: [{ plain_text: "meet-demo-9:PROP-1" }] }, "Proposal Version": { type: "number", number: 1 } } },
                { id: "page-prop-2", properties: { "Proposal ID": { type: "rich_text", rich_text: [{ plain_text: "meet-demo-9:PROP-2" }] }, "Proposal Version": { type: "number", number: 1 } } },
              ],
              has_more: false,
              next_cursor: null,
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        const cleanUrl = urlStr.replace(/-/g, "");
        if (cleanUrl.includes("pageprop2") && init?.method === "PATCH") {
          patchCount++;
          const body = JSON.parse(init.body as string);
          liveRelations.set("page-prop-2", body.properties.Dependencies.relation.map((r: any) => r.id));
          return new Response(JSON.stringify({ id: "page-prop-2", properties: body.properties }), { status: 200 });
        }
        if (cleanUrl.includes("pageprop2")) {
          const rels = liveRelations.get("page-prop-2") || [];
          return new Response(
            JSON.stringify({
              id: "page-prop-2",
              properties: { Dependencies: { relation: rels.map((id) => ({ id })) } },
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const prop1 = createMockProposal("PROP-1", "A");
    const prop2 = createMockProposal("PROP-2", "B", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "B on A",
        isCycleParticipant: false,
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });

    // First Run
    const run1 = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-9",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });
    expect(run1.relationsLinked).toBe(1);
    expect(patchCount).toBe(1);

    // Second Run (Retry)
    const run2 = await writer.writeProposalBatch({
      proposals: [prop1, prop2],
      meetingId: "meet-demo-9",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });
    expect(run2.relationsSkippedDuplicate).toBe(1);
    expect(patchCount).toBe(1); // Zero additional PATCH calls
  });

  it("10. Dependency changes invalidate the canonical proposal hash", () => {
    const baseProposal = createMockProposal("PROP-2", "Review brief", [
      {
        rawReference: "PROP-1",
        targetTaskId: "PROP-1",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "INFERRED",
        inferenceReason: "Review requires preparation",
        evidenceQuote: "Quote A",
        isCycleParticipant: false,
      },
    ]);

    const hashInferred = computeCanonicalProposalHash(baseProposal, { meetingId: "meet-10" });

    // Change 1: Promote provenance to CONFIRMED
    const confirmedProposal: TaskProposal = {
      ...baseProposal,
      dependencies: {
        ...baseProposal.dependencies,
        relationships: [
          {
            ...baseProposal.dependencies.relationships[0],
            provenance: "CONFIRMED",
          },
        ],
      },
    };
    const hashConfirmed = computeCanonicalProposalHash(confirmedProposal, { meetingId: "meet-10" });
    expect(hashConfirmed).not.toBe(hashInferred); // Invalidation verified

    // Change 2: Alter target task
    const retargetedProposal: TaskProposal = {
      ...baseProposal,
      dependencies: {
        ...baseProposal.dependencies,
        relationships: [
          {
            ...baseProposal.dependencies.relationships[0],
            targetTaskId: "PROP-X",
          },
        ],
      },
    };
    const hashRetargeted = computeCanonicalProposalHash(retargetedProposal, { meetingId: "meet-10" });
    expect(hashRetargeted).not.toBe(hashInferred);
  });

  it("11. Cyclic dependencies are never activated into relation write-back", async () => {
    let patchCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) return new Response(JSON.stringify(tasksDbWithRelation), { status: 200 });
        if (urlStr.includes("/data_sources/")) return new Response(JSON.stringify(tasksDataSourceWithRelation), { status: 200 });
        if (urlStr.includes("/query")) return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          return new Response(JSON.stringify({ id: "page-cycle", properties: {} }), { status: 200 });
        }
        if (init?.method === "PATCH") {
          patchCalls++;
          return new Response(JSON.stringify({ id: "page-cycle", properties: {} }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const cyclicProp = createMockProposal("PROP-C", "Cyclic Task", [
      {
        rawReference: "PROP-D",
        targetTaskId: "PROP-D",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "EXPLICIT",
        evidenceQuote: "Cyclic quote",
        isCycleParticipant: true, // Marked as cycle participant by GraphEngine
      },
    ]);

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [cyclicProp],
      meetingId: "meet-demo-11",
      databaseId: "41e17b19-95ed-81be-9738-d63299cb2187",
      proposalVersion: 1,
    });

    expect(batchResult.relationsLinked).toBe(0); // Zero cyclic relations linked
    expect(patchCalls).toBe(0);
  });

  it("12. A date difference alone does not create an inferred dependency", () => {
    const candidateTasks = [
      {
        proposalId: "T1",
        title: "Deploy database migration",
        evidenceQuote: "Deploy database migration by 2026-11-20",
        rawDueDate: "2026-11-20",
        resolvedDate: "2026-11-20",
        existingDependencies: [],
      },
      {
        proposalId: "T2",
        title: "Send customer satisfaction survey",
        evidenceQuote: "Send survey by 2026-11-28",
        rawDueDate: "2026-11-28", // Due later, but completely unrelated artifact
        resolvedDate: "2026-11-28",
        existingDependencies: [],
      },
    ];

    const inferred = inferDeterministicDependencies(candidateTasks);
    expect(inferred).toHaveLength(0); // Strictly zero inferred dependencies
  });
});

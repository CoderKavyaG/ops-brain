import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NotionApiClient } from "../../src/integrations/notion/client.js";
import { NotionMeetingIngester } from "../../src/integrations/notion/meeting-ingester.js";
import { NotionTaskWriter } from "../../src/integrations/notion/task-writer.js";
import { TasksSchemaInspector } from "../../src/integrations/notion/schema-mapper.js";
import { MockExtractionAdapter } from "../../src/pipeline/mock-adapter.js";
import { runMeetingPipeline } from "../../src/pipeline/pipeline-orchestrator.js";
import {
  luminaTeamDirectory,
  luminaProjectDirectory,
  sampleLuminaMeetingInput,
  sampleLuminaExtractionResult,
} from "../../src/fixtures/d2c-meeting-fixture.js";

describe("Real Notion Product Integration Workflow (Milestone 8)", () => {
  const createdPages: Array<{ id: string; parent: any; properties: any; children: any }> = [];
  const updatedPages: Array<{ id: string; properties: any }> = [];

  const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = url.toString();
    const method = init?.method ?? "GET";

    // 1. Auth check: GET /v1/users/me
    if (urlStr.includes("/users/me")) {
      return new Response(
        JSON.stringify({
          object: "user",
          id: "bot-ops-brain-live",
          name: "Ops Brain Production Bot",
          type: "bot",
          bot: {
            owner: { type: "workspace", workspace: true },
            workspace_name: "Lumina Skincare Workspace",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 2. User directory: GET /v1/users
    if (urlStr.includes("/users?") || urlStr.endsWith("/users")) {
      return new Response(
        JSON.stringify({
          object: "list",
          results: [
            { object: "user", id: "notion-usr-maya", name: "Maya Patel", type: "person", person: { email: "maya@luminaskincare.com" } },
            { object: "user", id: "notion-usr-leo", name: "Leo Chen", type: "person", person: { email: "leo@luminaskincare.com" } },
            { object: "user", id: "notion-usr-sarah", name: "Sarah Jenkins", type: "person", person: { email: "sarah@luminaskincare.com" } },
          ],
          has_more: false,
          next_cursor: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 3. Database container lookup: GET /v1/databases/db-tasks-live
    if (urlStr.includes("/databases/")) {
      return new Response(
        JSON.stringify({
          object: "database",
          id: "db-tasks-live",
          title: [{ type: "text", plain_text: "Company Tasks" }],
          data_sources: [{ id: "ds-tasks-live", name: "Tasks Data Source" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 4. Data source schema: GET /v1/data_sources/dstaskslive
    if (urlStr.includes("/data_sources/dstaskslive") && !urlStr.endsWith("/query")) {
      return new Response(
        JSON.stringify({
          object: "data_source",
          id: "ds-tasks-live",
          properties: {
            "Task Name": { type: "title", title: {} },
            "Review Status": {
              type: "status",
              status: {
                options: [
                  { id: "opt-1", name: "Ready for Approval" },
                  { id: "opt-2", name: "Needs Clarification" },
                  { id: "opt-3", name: "Approved" },
                  { id: "opt-4", name: "Rejected" },
                ],
              },
            },
            "Execution Status": {
              type: "status",
              status: {
                options: [
                  { id: "ex-1", name: "Not Started" },
                  { id: "ex-2", name: "In Progress" },
                  { id: "ex-3", name: "Done" },
                ],
              },
            },
            "Assignee": { type: "people", people: {} },
            "Due Date": { type: "date", date: {} },
            "Project": { type: "rich_text", rich_text: {} },
            "Proposal ID": { type: "rich_text", rich_text: {} },
            "Proposal Version": { type: "number", number: {} },
            "Proposal Hash": { type: "rich_text", rich_text: {} },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 5. Data source query: POST /v1/data_sources/ds-tasks-live/query
    if (urlStr.includes("/data_sources/") && urlStr.endsWith("/query")) {
      return new Response(
        JSON.stringify({
          results: createdPages.map((cp) => ({
            id: cp.id,
            object: "page",
            properties: cp.properties,
          })),
          has_more: false,
          next_cursor: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 6. Page lookup: GET /v1/pages/{id}
    if (urlStr.includes("/pages/") && method === "GET") {
      const pageIdMatch = urlStr.match(/pages\/([^/?]+)/);
      const pageId = pageIdMatch ? pageIdMatch[1] : "unknown";
      const cleanPageId = pageId.replace(/-/g, "");

      if (cleanPageId === "pagemeeting101") {
        return new Response(
          JSON.stringify({
            id: "page-meeting-101",
            object: "page",
            created_time: "2026-11-20T10:00:00.000Z",
            last_edited_time: "2026-11-20T10:00:00.000Z",
            properties: {
              title: {
                type: "title",
                title: [{ plain_text: sampleLuminaMeetingInput.title }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const found = createdPages.find((cp) => cp.id.replace(/-/g, "") === cleanPageId);
      if (found) {
        return new Response(
          JSON.stringify({
            id: found.id,
            object: "page",
            properties: found.properties,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // 7. Meeting block children: GET /v1/blocks/pagemeeting101/children
    if (urlStr.includes("/blocks/pagemeeting101/children")) {
      return new Response(
        JSON.stringify({
          object: "list",
          results: [
            {
              id: "blk-meeting-notes-1",
              type: "meeting_notes",
              has_children: false,
              meeting_notes: {
                title: sampleLuminaMeetingInput.title,
                status: "notes_ready",
                calendar_event: {
                  start_time: "2026-11-20T10:00:00.000Z",
                  attendees: [{ name: "Maya Patel" }, { name: "Leo Chen" }, { name: "Sarah Jenkins" }],
                },
              },
            },
            {
              id: "blk-p-1",
              type: "paragraph",
              has_children: false,
              paragraph: {
                rich_text: [{ plain_text: sampleLuminaMeetingInput.content }],
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 8. Create page in Tasks DB: POST /v1/pages
    if (urlStr.endsWith("/pages") && method === "POST") {
      const body = init?.body ? JSON.parse(init.body.toString()) : {};
      const newId = `notion-page-${createdPages.length + 1}`;
      createdPages.push({
        id: newId,
        parent: body.parent,
        properties: body.properties,
        children: body.children,
      });

      return new Response(
        JSON.stringify({
          id: newId,
          object: "page",
          properties: body.properties,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // 9. Patch page: PATCH /v1/pages/{id}
    if (urlStr.includes("/pages/") && method === "PATCH") {
      const pageIdMatch = urlStr.match(/pages\/([^/?]+)/);
      const pageId = pageIdMatch ? pageIdMatch[1] : "unknown";
      const body = init?.body ? JSON.parse(init.body.toString()) : {};
      updatedPages.push({ id: pageId, properties: body.properties });

      return new Response(
        JSON.stringify({
          id: pageId,
          object: "page",
          properties: body.properties,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(JSON.stringify({ object: "error", message: `Mock unhandled endpoint: ${urlStr}` }), { status: 404 });
  });

  const client = new NotionApiClient({
    apiKey: "secret_test_token_live",
    fetchFn: mockFetch as any,
  });

  beforeEach(() => {
    createdPages.length = 0;
    updatedPages.length = 0;
    mockFetch.mockClear();
  });

  it("1. verifies live Notion API authentication and bot metadata", async () => {
    const me = await client.getMe();
    expect(me.id).toBe("bot-ops-brain-live");
    expect(me.name).toBe("Ops Brain Production Bot");
    expect(me.bot?.workspace_name).toBe("Lumina Skincare Workspace");
  });

  it("2. discovers Tasks database, resolves data source, and verifies property schema", async () => {
    const db = await client.getDatabase("db-tasks-live");
    expect(db.id).toBe("db-tasks-live");
    expect(db.data_sources).toHaveLength(1);

    const dsId = db.data_sources![0].id;
    const ds = await client.getDataSource(dsId);
    expect(ds.properties).toBeDefined();

    const inspector = new TasksSchemaInspector();
    const mapping = inspector.inspectAndResolveMapping(dsId, "db-tasks-live", ds.properties!);
    expect(mapping.isValid).toBe(true);
    expect(mapping.mappedFields.title?.propertyName).toBe("Task Name");
    expect(mapping.mappedFields.reviewStatus?.propertyName).toBe("Review Status");
    expect(mapping.mappedFields.executionStatus?.propertyName).toBe("Execution Status");
    expect(mapping.mappedFields.proposalId?.propertyName).toBe("Proposal ID");
    expect(mapping.mappedFields.proposalHash?.propertyName).toBe("Proposal Hash");
  });

  it("3. ingests real Notion meeting page with native meeting_notes block and content blocks", async () => {
    const ingester = new NotionMeetingIngester({ client });
    const ingestion = await ingester.ingestMeeting("page-meeting-101");

    expect(ingestion.status).toBe("SUCCESS");
    expect(ingestion.meetingInput).not.toBeNull();
    expect(ingestion.meetingInput?.title).toBe(sampleLuminaMeetingInput.title);
    expect(ingestion.meetingInput?.content).toContain("Leo will finalize the warehouse 3PL packaging contract");
  });

  it("4. executes full extraction pipeline and writes reviewable proposals to Notion Tasks database", async () => {
    const ingester = new NotionMeetingIngester({ client });
    const ingestion = await ingester.ingestMeeting("page-meeting-101");
    expect(ingestion.meetingInput).not.toBeNull();

    const extractor = new MockExtractionAdapter(sampleLuminaExtractionResult);
    const pipelineResult = await runMeetingPipeline({
      meeting: ingestion.meetingInput!,
      extractor,
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      nowIso: "2026-11-20T10:00:00.000Z",
      pipelineRunId: "live-test-run-1",
    });

    expect(pipelineResult.summary.totalTasks).toBe(5);
    expect(pipelineResult.summary.readyForApproval).toBe(3);
    expect(pipelineResult.summary.needsClarification).toBe(2);

    const taskWriter = new NotionTaskWriter({ client });
    const writeResult = await taskWriter.writeProposalBatch({
      proposals: pipelineResult.proposals,
      meetingId: ingestion.meetingInput!.id,
      databaseId: "db-tasks-live",
      sourceMeetingUrl: ingestion.sourcePageUrl,
      proposalVersion: 1,
    });

    // All 5 proposals created as reviewable pages in Notion
    expect(writeResult.created).toBe(5);
    expect(writeResult.skippedDuplicate).toBe(0);
    expect(writeResult.failed).toBe(0);
    expect(createdPages).toHaveLength(5);

    // Verify Review Status property set to "Ready for Approval" or "Needs Clarification"
    for (const page of createdPages) {
      expect(page.parent.type).toBe("data_source_id");
      expect(page.parent.data_source_id).toBe("ds-tasks-live");

      const reviewStatusProp = page.properties["Review Status"]?.status?.name;
      expect(["Ready for Approval", "Needs Clarification"]).toContain(reviewStatusProp);

      // Verify Proposal ID & Proposal Hash are stored for idempotency & integrity
      expect(page.properties["Proposal ID"]?.rich_text[0]?.plain_text).toBeDefined();
      expect(page.properties["Proposal Hash"]?.rich_text[0]?.plain_text).toBeDefined();

      // Verify human review callout block exists in page content
      expect(page.children.length).toBeGreaterThan(0);
      const calloutBlock = page.children.find((c: any) => c.type === "callout");
      expect(calloutBlock).toBeDefined();
    }
  });

  it("5. strictly enforces idempotency: running the same meeting input a second time creates zero duplicates", async () => {
    const ingester = new NotionMeetingIngester({ client });
    const ingestion = await ingester.ingestMeeting("page-meeting-101");

    const extractor = new MockExtractionAdapter(sampleLuminaExtractionResult);
    const pipelineResult = await runMeetingPipeline({
      meeting: ingestion.meetingInput!,
      extractor,
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      nowIso: "2026-11-20T10:00:00.000Z",
      pipelineRunId: "live-test-run-idem",
    });

    const taskWriter = new NotionTaskWriter({ client });

    // Run 1: writes 5 proposals
    const run1 = await taskWriter.writeProposalBatch({
      proposals: pipelineResult.proposals,
      meetingId: ingestion.meetingInput!.id,
      databaseId: "db-tasks-live",
      sourceMeetingUrl: ingestion.sourcePageUrl,
      proposalVersion: 1,
    });

    expect(run1.created).toBe(5);
    expect(createdPages).toHaveLength(5);

    // Run 2: re-execution with identical proposals
    const run2 = await taskWriter.writeProposalBatch({
      proposals: pipelineResult.proposals,
      meetingId: ingestion.meetingInput!.id,
      databaseId: "db-tasks-live",
      sourceMeetingUrl: ingestion.sourcePageUrl,
      proposalVersion: 1,
    });

    // Idempotency Invariant: 0 new pages created, 5 skipped as duplicates
    expect(run2.created).toBe(0);
    expect(run2.skippedDuplicate).toBe(5);
    expect(createdPages).toHaveLength(5); // Still exactly 5 pages in Notion!
  });

  it("6. preserves human edits and reports conflicts without overwriting", async () => {
    const ingester = new NotionMeetingIngester({ client });
    const ingestion = await ingester.ingestMeeting("page-meeting-101");

    const extractor = new MockExtractionAdapter(sampleLuminaExtractionResult);
    const pipelineResult = await runMeetingPipeline({
      meeting: ingestion.meetingInput!,
      extractor,
      teamDirectory: luminaTeamDirectory,
      projectDirectory: luminaProjectDirectory,
      nowIso: "2026-11-20T10:00:00.000Z",
      pipelineRunId: "live-test-run-conflict",
    });

    const taskWriter = new NotionTaskWriter({ client });
    await taskWriter.writeProposalBatch({
      proposals: pipelineResult.proposals,
      meetingId: ingestion.meetingInput!.id,
      databaseId: "db-tasks-live",
      sourceMeetingUrl: ingestion.sourcePageUrl,
      proposalVersion: 1,
    });

    // Simulate human reviewer progressing task 1 to "Approved" in Notion
    createdPages[0].properties["Review Status"] = {
      type: "status",
      status: { name: "Approved" },
    };

    // Re-run batch write
    const res = await taskWriter.writeProposalBatch({
      proposals: pipelineResult.proposals,
      meetingId: ingestion.meetingInput!.id,
      databaseId: "db-tasks-live",
      sourceMeetingUrl: ingestion.sourcePageUrl,
      proposalVersion: 2, // version bump
    });

    // The human-edited task must be preserved as CONFLICT_PRESERVED_HUMAN_EDIT
    expect(res.conflicts).toBe(1);
    const conflicted = res.proposals.find((p) => p.status === "CONFLICT_PRESERVED_HUMAN_EDIT");
    expect(conflicted).toBeDefined();
    expect(conflicted?.proposalId).toBe(pipelineResult.proposals[0].id);
  });
});

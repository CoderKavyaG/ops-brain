import { describe, it, expect, vi } from "vitest";
import { NotionApiClient } from "../../../src/integrations/notion/client.js";
import { NotionTaskWriter } from "../../../src/integrations/notion/task-writer.js";
import {
  sampleTasksDatabaseResponse,
  sampleTasksDataSourceResponse,
  sampleTasksDataSourceProperties,
  sampleIncompatibleDataSourceProperties,
  sampleTaskProposalForWriteBack,
  sampleAmbiguousTaskProposalForWriteBack,
} from "../../fixtures/notion-tasks-fixtures.js";
import type { NotionPageResponse } from "../../../src/integrations/notion/types.js";

describe("NotionTaskWriter", () => {
  it("discovers data source and creates proposal pages in Notion Tasks database", async () => {
    let createPageCalls = 0;
    const createdPages: any[] = [];

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();

        if (urlStr.includes("/databases/db-tasks-456/query") || urlStr.includes("/query")) {
          return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          createPageCalls++;
          const body = JSON.parse(init.body as string);
          createdPages.push(body);
          const pageResp: NotionPageResponse = {
            id: `page-created-${createPageCalls}`,
            created_time: "2026-11-20T10:00:00.000Z",
            last_edited_time: "2026-11-20T10:00:00.000Z",
            parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
            archived: false,
            properties: body.properties,
          };
          return new Response(JSON.stringify(pageResp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    const batchResult = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack, sampleAmbiguousTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
      sourceMeetingUrl: "https://notion.so/meet-exec-101",
      proposalVersion: 1,
    });

    expect(batchResult.totalProposals).toBe(2);
    expect(batchResult.created).toBe(2);
    expect(batchResult.failed).toBe(0);
    expect(batchResult.dataSourceId).toBe("ds-tasks-789");
    expect(createPageCalls).toBe(2);

    expect(batchResult.proposals[0].status).toBe("CREATED");
    expect(batchResult.proposals[0].pageId).toBe("page-created-1");
    expect(batchResult.proposals[1].status).toBe("CREATED");
    expect(batchResult.proposals[1].pageId).toBe("page-created-2");
  });

  it("skips duplicate page creation when re-running the same proposal with the same version", async () => {
    let createPageCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          createPageCalls++;
          const body = JSON.parse(init.body as string);
          return new Response(JSON.stringify({
            id: "page-prop-1",
            created_time: "2026-11-20T10:00:00.000Z",
            last_edited_time: "2026-11-20T10:00:00.000Z",
            parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
            archived: false,
            properties: body.properties,
          }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });

    // First run: Creates page
    const run1 = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
      proposalVersion: 1,
    });
    expect(run1.created).toBe(1);
    expect(createPageCalls).toBe(1);

    // Second run: Same meetingId and proposalId with version 1 -> SKIPPED_DUPLICATE
    const run2 = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
      proposalVersion: 1,
    });

    expect(run2.created).toBe(0);
    expect(run2.skippedDuplicate).toBe(1);
    expect(run2.proposals[0].status).toBe("SKIPPED_DUPLICATE");
    expect(createPageCalls).toBe(1); // No new page created
  });

  it("updates existing page when proposal version increases", async () => {
    let updatePageCalls = 0;

    let lastUpdateBody: any = null;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        if (init?.method === "PATCH") {
          updatePageCalls++;
          const body = JSON.parse(init.body as string);
          lastUpdateBody = body;
          return new Response(JSON.stringify({
            id: "page-existing-1",
            properties: body.properties,
          }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    // Register existing proposal at v1
    writer.registerExistingProposal("meet-exec-101:PROP-1", "page-existing-1", 1, false);

    // Run batch with proposalVersion: 2
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
      proposalVersion: 2,
    });

    expect(result.updated).toBe(1);
    expect(result.proposals[0].status).toBe("UPDATED");
    expect(updatePageCalls).toBe(1);
    // Ensure execution status on existing page is never overwritten during version upgrade
    expect(lastUpdateBody?.properties["Status"]).toBeUndefined();
  });

  it("detects manual human edits and preserves them without overwriting", async () => {
    let updatePageCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    // Register proposal that has been human-edited (e.g. status marked Approved)
    writer.registerExistingProposal("meet-exec-101:PROP-1", "page-approved-1", 1, true);

    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
      proposalVersion: 2,
    });

    expect(result.conflicts).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.proposals[0].status).toBe("CONFLICT_PRESERVED_HUMAN_EDIT");
    expect(updatePageCalls).toBe(0);
  });

  it("fails gracefully when data source schema lacks mandatory title property", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify({
            id: "ds-incompatible",
            properties: sampleIncompatibleDataSourceProperties,
          }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
    });

    expect(result.failed).toBe(1);
    expect(result.proposals[0].status).toBe("FAILED");
    expect(result.diagnostics.some((d) => d.message.includes("missing required fields: title"))).toBe(true);
  });

  it("handles partial batch failures without abandoning remaining proposals", async () => {
    let callCount = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          callCount++;
          if (callCount === 1) {
            // First proposal throws 400 Bad Request
            return new Response(
              JSON.stringify({ object: "error", status: 400, message: "Invalid property value" }),
              { status: 400 }
            );
          } else {
            // Second proposal succeeds
            return new Response(
              JSON.stringify({
                id: "page-success-2",
                created_time: "2026-11-20T10:00:00.000Z",
                last_edited_time: "2026-11-20T10:00:00.000Z",
                parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
                archived: false,
                properties: {},
              }),
              { status: 200 }
            );
          }
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack, sampleAmbiguousTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
    });

    expect(result.totalProposals).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.created).toBe(1);
    expect(result.proposals[0].status).toBe("FAILED");
    expect(result.proposals[1].status).toBe("CREATED");
  });

  it("Scenario 3: preserves human edits to draft title and due date when newer version arrives", async () => {
    let updatePageCalls = 0;

    // The page as currently edited by a human in Notion:
    // Status is still draft ("Ready for Approval"), but Title and Due Date were modified by a human.
    const humanEditedNotionPage: NotionPageResponse = {
      id: "page-human-edited-draft",
      created_time: "2026-11-20T10:00:00.000Z",
      last_edited_time: "2026-11-20T10:30:00.000Z",
      parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
      archived: false,
      properties: {
        "Task Name": {
          type: "title",
          title: [{ plain_text: "Complete revised database schema migration (Human Edits)" }],
        },
        "Due Date": {
          type: "date",
          date: { start: "2026-11-28" },
        },
        "Review Status": {
          type: "status",
          status: { id: "opt-1", name: "Ready for Approval" },
        },
        "Proposal ID": {
          type: "rich_text",
          rich_text: [{ plain_text: "meet-exec-101:PROP-1" }],
        },
        "Proposal Version": {
          type: "number",
          number: 1,
        },
      },
    };

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(
            JSON.stringify({
              results: [humanEditedNotionPage],
              has_more: false,
              next_cursor: null,
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        if (urlStr.includes("/pages/") && init?.method === "PATCH") {
          updatePageCalls++;
          return new Response(JSON.stringify(humanEditedNotionPage), { status: 200 });
        }
        if (urlStr.includes("/pages/page-human-edited-draft") || (urlStr.includes("/pages/") && (!init || !init.method || init.method === "GET"))) {
          return new Response(JSON.stringify(humanEditedNotionPage), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    // Register the v1 snapshot that Ops Brain originally created
    writer.registerExistingProposal(
      "meet-exec-101:PROP-1",
      "page-human-edited-draft",
      1,
      false,
      undefined,
      {
        title: "Complete database schema migration",
        dueDate: "2026-11-24",
        assigneeId: "usr-alice",
        projectId: "proj-infra",
        reviewStatus: "READY_FOR_APPROVAL",
      }
    );

    // v2 arrives
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-tasks-456",
      proposalVersion: 2,
    });

    // Human changes must NOT be overwritten
    expect(result.conflicts).toBe(1);
    expect(result.updated).toBe(0);
    expect(updatePageCalls).toBe(0);
    expect(result.proposals[0].status).toBe("CONFLICT_PRESERVED_HUMAN_EDIT");
    expect(
      result.proposals[0].diagnostics.some((d) =>
        d.message.includes("Human modified draft fields in Notion")
      )
    ).toBe(true);
  });

  it("fails explicitly when database container exposes no data sources under API 2026-03-11", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/databases/")) {
          // Returns database with no data sources
          return new Response(
            JSON.stringify({
              id: "db-no-ds",
              title: [{ plain_text: "Legacy Database Without Data Sources" }],
              data_sources: [],
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-exec-101",
      databaseId: "db-no-ds",
    });

    expect(result.failed).toBe(1);
    expect(result.proposals[0].status).toBe("FAILED");
    expect(
      result.diagnostics.some((d) =>
        d.message.includes("does not expose any data sources under Notion API 2026-03-11")
      )
    ).toBe(true);
  });

  it("single-process concurrent calls for the same proposal external ID serialize cleanly without duplicate page creation", async () => {
    let createPageCalls = 0;

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200 });
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        if (urlStr.endsWith("/pages") && init?.method === "POST") {
          createPageCalls++;
          // Simulate network latency of 20ms
          await new Promise((r) => setTimeout(r, 20));
          return new Response(
            JSON.stringify({
              id: "page-concurrent-1",
              created_time: "2026-11-20T10:00:00.000Z",
              last_edited_time: "2026-11-20T10:00:00.000Z",
              parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
              archived: false,
              properties: {},
            }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });

    // Fire two identical write batches concurrently in the same process
    const [result1, result2] = await Promise.all([
      writer.writeProposalBatch({
        proposals: [sampleTaskProposalForWriteBack],
        meetingId: "meet-concurrent-101",
        databaseId: "db-tasks-456",
      }),
      writer.writeProposalBatch({
        proposals: [sampleTaskProposalForWriteBack],
        meetingId: "meet-concurrent-101",
        databaseId: "db-tasks-456",
      }),
    ]);

    expect(createPageCalls).toBe(1);
    expect(result1.created).toBe(1);
    expect(result2.created).toBe(1);
    expect(result1.proposals[0].pageId).toBe("page-concurrent-1");
    expect(result2.proposals[0].pageId).toBe("page-concurrent-1");
  });

  it("fails closed when duplicate pages exist in Notion for the same Proposal ID", async () => {
    const duplicatePage1 = {
      id: "page-dup-1",
      properties: {
        "Proposal ID": { type: "rich_text", rich_text: [{ plain_text: "meet-dup-101:PROP-1" }] },
      },
    };
    const duplicatePage2 = {
      id: "page-dup-2",
      properties: {
        "Proposal ID": { type: "rich_text", rich_text: [{ plain_text: "meet-dup-101:PROP-1" }] },
      },
    };

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(
            JSON.stringify({
              results: [duplicatePage1, duplicatePage2],
              has_more: false,
              next_cursor: null,
            }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(JSON.stringify(sampleTasksDataSourceResponse), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const writer = new NotionTaskWriter({ client: mockClient });
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-dup-101",
      databaseId: "db-tasks-456",
    });

    expect(result.failed).toBe(1);
    expect(result.proposals[0].status).toBe("FAILED");
    expect(
      result.proposals[0].diagnostics.some((d) =>
        d.message.includes("Duplicate pages detected in Notion for Proposal ID")
      )
    ).toBe(true);
  });

  it("fails closed across process restarts when Proposal Hash property is missing from schema", async () => {
    // Existing page in Notion without Proposal Hash property
    const pageWithoutHash: NotionPageResponse = {
      id: "page-no-hash",
      created_time: "2026-11-20T10:00:00.000Z",
      last_edited_time: "2026-11-20T10:00:00.000Z",
      parent: { type: "data_source_id", data_source_id: "ds-tasks-789" },
      archived: false,
      properties: {
        "Task Name": { type: "title", title: [{ plain_text: "Some task" }] },
        "Review Status": { type: "status", status: { id: "opt-1", name: "Ready for Approval" } },
        "Proposal ID": { type: "rich_text", rich_text: [{ plain_text: "meet-nohash-101:PROP-1" }] },
        "Proposal Version": { type: "number", number: 1 },
      },
    };

    // Schema without Proposal Hash property
    const schemaWithoutHash = { ...sampleTasksDataSourceProperties };
    delete schemaWithoutHash["Proposal Hash"];

    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/query")) {
          return new Response(
            JSON.stringify({ results: [pageWithoutHash], has_more: false, next_cursor: null }),
            { status: 200 }
          );
        }
        if (urlStr.includes("/databases/")) {
          return new Response(JSON.stringify(sampleTasksDatabaseResponse), { status: 200 });
        }
        if (urlStr.includes("/data_sources/")) {
          return new Response(
            JSON.stringify({ id: "ds-tasks-789", properties: schemaWithoutHash }),
            { status: 200 }
          );
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    // Simulating fresh process restart (local registry is empty)
    const writer = new NotionTaskWriter({ client: mockClient });
    const result = await writer.writeProposalBatch({
      proposals: [sampleTaskProposalForWriteBack],
      meetingId: "meet-nohash-101",
      databaseId: "db-tasks-456",
      proposalVersion: 2,
    });

    // Halts update to protect human edits
    expect(result.conflicts).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.proposals[0].status).toBe("CONFLICT_PRESERVED_HUMAN_EDIT");
    expect(
      result.proposals[0].diagnostics.some((d) =>
        d.message.includes("Data source lacks 'Proposal Hash' property")
      )
    ).toBe(true);
  });
});

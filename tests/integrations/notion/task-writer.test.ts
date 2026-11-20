import { describe, it, expect, vi } from "vitest";
import { NotionApiClient } from "../../../src/integrations/notion/client.js";
import { NotionTaskWriter } from "../../../src/integrations/notion/task-writer.js";
import {
  sampleTasksDatabaseResponse,
  sampleTasksDataSourceResponse,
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
});

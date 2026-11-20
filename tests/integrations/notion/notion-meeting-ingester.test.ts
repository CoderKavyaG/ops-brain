import { describe, it, expect, vi } from "vitest";
import { NotionApiClient } from "../../../src/integrations/notion/client.js";
import { NotionMeetingIngester } from "../../../src/integrations/notion/meeting-ingester.js";
import { runMeetingPipeline } from "../../../src/pipeline/pipeline-orchestrator.js";
import { MockExtractionAdapter } from "../../../src/pipeline/mock-adapter.js";
import {
  sampleNotionPage,
  sampleNormalNotesBlocks,
  sampleDelayedTranscriptBlocks,
  samplePageWithoutAttendees,
  sampleTranscriptBlocks,
} from "../../fixtures/notion-fixtures.js";
import {
  sampleTeamDirectory,
  sampleProjectDirectory,
} from "../../fixtures/sample-data.js";
import type { NotionBlockChildrenResponse } from "../../../src/integrations/notion/types.js";

describe("NotionMeetingIngester", () => {
  it("ingests a complete Notion meeting page and constructs a valid MeetingInput", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNormalNotesBlocks,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting(sampleNotionPage.id);

    expect(result.status).toBe("SUCCESS");
    expect(result.meetingInput).not.toBeNull();
    expect(result.meetingInput?.id).toBe(sampleNotionPage.id);
    expect(result.meetingInput?.title).toBe("Q4 Infrastructure & Migration Sync");
    expect(result.meetingInput?.timezone).toBe("America/New_York");
    expect(result.meetingInput?.meetingDate).toBe("2026-11-20T10:00:00.000Z");
    expect(result.meetingInput?.attendees).toEqual(["Alice Smith", "Bob Jones"]);
    expect(result.meetingInput?.content).toContain(
      "Alice agreed to complete the database schema migration by 2026-11-24."
    );
  });

  it("returns TRANSCRIPT_PENDING when page blocks contain delayed placeholder text", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleDelayedTranscriptBlocks,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting(sampleNotionPage.id);

    expect(result.status).toBe("TRANSCRIPT_PENDING");
    expect(result.meetingInput).toBeNull();
    expect(result.diagnostics[0].message).toContain("placeholder");
  });

  it("returns TRANSCRIPT_PENDING when page has zero block children", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting(sampleNotionPage.id);

    expect(result.status).toBe("TRANSCRIPT_PENDING");
    expect(result.meetingInput).toBeNull();
    expect(result.diagnostics[0].message).toContain("no block content yet");
  });

  it("handles meeting page with missing or empty attendees gracefully", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(samplePageWithoutAttendees), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNormalNotesBlocks,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting(samplePageWithoutAttendees.id);

    expect(result.status).toBe("SUCCESS");
    expect(result.meetingInput?.attendees).toBeUndefined();
  });

  it("handles paginated block children across multiple API pages", async () => {
    let callCount = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          callCount++;
          if (callCount === 1) {
            // First page with cursor
            const resp: NotionBlockChildrenResponse = {
              object: "list",
              results: [sampleTranscriptBlocks[0], sampleTranscriptBlocks[1]],
              next_cursor: "cursor-page-2",
              has_more: true,
            };
            return new Response(JSON.stringify(resp), { status: 200 });
          } else {
            // Second page
            const resp: NotionBlockChildrenResponse = {
              object: "list",
              results: [sampleTranscriptBlocks[2]],
              next_cursor: null,
              has_more: false,
            };
            return new Response(JSON.stringify(resp), { status: 200 });
          }
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting(sampleNotionPage.id);

    expect(result.status).toBe("SUCCESS");
    expect(callCount).toBe(2);
    expect(result.parsedContent?.totalBlocksProcessed).toBe(3);
    expect(result.meetingInput?.content).toContain("Alice Smith");
    expect(result.meetingInput?.content).toContain("Bob Jones");
  });

  it("deduplicates subsequent ingestion requests for unchanged pages", async () => {
    let fetchCount = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async () => {
        fetchCount++;
        return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
      }) as any,
    });

    // Provide pre-built blocks
    mockClient.getAllBlockChildren = vi.fn().mockResolvedValue(sampleNormalNotesBlocks);

    const ingester = new NotionMeetingIngester({ client: mockClient });

    // First call
    const result1 = await ingester.ingestMeeting(sampleNotionPage.id);
    expect(result1.status).toBe("SUCCESS");

    // Second call with same page and last_edited_time
    const result2 = await ingester.ingestMeeting(sampleNotionPage.id);
    expect(result2.status).toBe("SUCCESS");
    expect(result2.diagnostics.some((d) => d.message.includes("Duplicate ingestion skipped"))).toBe(true);
  });

  it("returns PAGE_NOT_FOUND when Notion API returns 404", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async () => {
        return new Response(
          JSON.stringify({ object: "error", status: 404, message: "Page not found" }),
          { status: 404 }
        );
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting("non-existent-page-id");

    expect(result.status).toBe("PAGE_NOT_FOUND");
    expect(result.meetingInput).toBeNull();
  });

  it("executes end-to-end extraction pipeline with ingested Notion MeetingInput", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNormalNotesBlocks,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const ingestionResult = await ingester.ingestMeeting(sampleNotionPage.id);

    expect(ingestionResult.status).toBe("SUCCESS");
    expect(ingestionResult.meetingInput).not.toBeNull();

    // Now feed the ingested MeetingInput into the existing pipeline
    const mockExtractor = new MockExtractionAdapter({
      tasks: [
        {
          tempId: "T1",
          title: "Complete database schema migration",
          description: "Prepare and run migrations for Q4 upgrade",
          rawOwner: "Alice",
          rawDueDate: "by 2026-11-24",
          rawProject: "Infrastructure Modernization",
          rawDependencies: [],
          evidenceQuote:
            "Alice agreed to complete the database schema migration by 2026-11-24.",
          confidence: "HIGH",
        },
      ],
    });

    const pipelineResult = await runMeetingPipeline({
      meeting: ingestionResult.meetingInput!,
      teamDirectory: sampleTeamDirectory,
      projectDirectory: sampleProjectDirectory,
      extractor: mockExtractor,
    });

    expect(pipelineResult.status).toBe("READY_FOR_APPROVAL");
    expect(pipelineResult.proposals).toHaveLength(1);
    expect(pipelineResult.proposals[0].title).toBe("Complete database schema migration");
    expect(pipelineResult.proposals[0].owner.resolvedMemberId).toBe("usr-1");
    expect(pipelineResult.proposals[0].dueDate.resolvedDate).toBe("2026-11-24");
  });
});

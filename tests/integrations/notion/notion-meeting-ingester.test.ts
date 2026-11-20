import { describe, it, expect, vi } from "vitest";
import { NotionApiClient } from "../../../src/integrations/notion/client.js";
import { NotionMeetingIngester } from "../../../src/integrations/notion/meeting-ingester.js";
import { runMeetingPipeline } from "../../../src/pipeline/pipeline-orchestrator.js";
import { MockExtractionAdapter } from "../../../src/pipeline/mock-adapter.js";
import { resolveDate } from "../../../src/resolvers/date.js";
import {
  sampleNotionPage,
  sampleNormalNotesBlocks,
  sampleDelayedTranscriptBlocks,
  samplePageWithoutAttendees,
  samplePageWithoutTimezone,
  sampleTranscriptBlocks,
  sampleNativeMeetingNotesBlockReady,
  sampleLegacyTranscriptionBlockReady,
  sampleNativeMeetingNotesInProgress,
  sampleNativeMeetingNotesFailed,
  sampleNativeMeetingNotesMissingTranscriptId,
  sampleTranscriptContainerChildren,
  sampleNestedTranscriptChildren,
  sampleFullPageMeetingNotesBlock,
  sampleEmbeddedMeetingNotesBlock,
} from "../../fixtures/notion-fixtures.js";
import {
  sampleTeamDirectory,
  sampleProjectDirectory,
} from "../../fixtures/sample-data.js";
import type { NotionBlockChildrenResponse } from "../../../src/integrations/notion/types.js";

describe("NotionMeetingIngester", () => {
  it("ingests a complete ordinary Notion meeting page and constructs a valid MeetingInput", async () => {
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
    expect(result.sourceIdentity).toBe(`notion:${sampleNotionPage.id}:${sampleNotionPage.last_edited_time}`);
    expect(result.sourcePageUrl).toContain(sampleNotionPage.id.replace(/-/g, ""));
  });

  it("ingests modern native Notion AI meeting_notes block (API 2026-03-11) with transcript children", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("blktrtoggle1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNestedTranscriptChildren[0].children ?? [],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          // Transcript container children
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleTranscriptContainerChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          // Page top-level blocks containing the meeting_notes block
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleNativeMeetingNotesBlockReady],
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
    expect(result.lifecycleStatus).toBe("notes_ready");
    expect(result.sourceBlockId).toBe("blk-native-mn-1");
    expect(result.meetingInput?.title).toBe("Sprint Planning & Infra Architecture");
    expect(result.meetingInput?.timezone).toBe("America/New_York");
    expect(result.meetingInput?.attendees).toEqual(["Alice Smith", "Bob Jones"]);
    expect(result.meetingInput?.content).toContain(
      'Alice Smith [00:02:15]: "Alice will complete the database schema migration by 2026-11-24."'
    );
    expect(result.meetingInput?.content).toContain(
      'Bob Jones (00:03:45): "Bob will review security checklist once Alice finishes migration."'
    );
  });

  it("ingests legacy Notion transcription block (API 2022-06-28) with transcript children", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainerlegacy")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleTranscriptContainerChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleLegacyTranscriptionBlockReady],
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
    expect(result.lifecycleStatus).toBe("notes_ready");
    expect(result.meetingInput?.title).toBe("Legacy Infrastructure Review");
    expect(result.meetingInput?.timezone).toBe("Asia/Kolkata");
  });

  it("returns TRANSCRIPT_PENDING when native meeting notes transcription is in progress", async () => {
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
            results: [sampleNativeMeetingNotesInProgress],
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
    expect(result.lifecycleStatus).toBe("transcription_in_progress");
    expect(result.meetingInput).toBeNull();
    expect(result.diagnostics[0].message).toContain("transcription_in_progress");
  });

  it("returns TRANSCRIPTION_FAILED when native meeting notes transcription fails", async () => {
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
            results: [sampleNativeMeetingNotesFailed],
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

    expect(result.status).toBe("TRANSCRIPTION_FAILED");
    expect(result.lifecycleStatus).toBe("transcription_failed");
    expect(result.meetingInput).toBeNull();
    expect(result.diagnostics[0].message).toContain("transcription failed");
  });

  it("handles native meeting notes missing transcript_block_id gracefully", async () => {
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
            results: [
              sampleNativeMeetingNotesMissingTranscriptId,
              sampleNormalNotesBlocks[1], // Paragraph with fallback text
            ],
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
    expect(result.meetingInput?.content).toContain("Alice agreed to complete the database schema migration");
  });

  it("handles nested transcript child blocks without duplicate text", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("blktrtoggle1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNestedTranscriptChildren[0].children ?? [],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNestedTranscriptChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleNativeMeetingNotesBlockReady],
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
    expect(result.meetingInput?.content).toContain("Session Segment 1");
    expect(result.meetingInput?.content).toContain("Alice Smith");
  });

  it("handles paginated transcript child blocks", async () => {
    let transcriptCallCount = 0;
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("blktrtoggle1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNestedTranscriptChildren[0].children ?? [],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          transcriptCallCount++;
          if (transcriptCallCount === 1) {
            const resp: NotionBlockChildrenResponse = {
              object: "list",
              results: [sampleTranscriptContainerChildren[0]],
              next_cursor: "cursor-tr-2",
              has_more: true,
            };
            return new Response(JSON.stringify(resp), { status: 200 });
          } else {
            const resp: NotionBlockChildrenResponse = {
              object: "list",
              results: [sampleTranscriptContainerChildren[1]],
              next_cursor: null,
              has_more: false,
            };
            return new Response(JSON.stringify(resp), { status: 200 });
          }
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleNativeMeetingNotesBlockReady],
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
    expect(transcriptCallCount).toBe(2);
    expect(result.meetingInput?.content).toContain("Alice Smith");
    expect(result.meetingInput?.content).toContain("Bob Jones");
  });

  it("handles unknown timezone by marking timezone as UNKNOWN without arbitrary guesses", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(samplePageWithoutTimezone), { status: 200 });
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

    // Ingester without configured workspace timezone
    const ingester = new NotionMeetingIngester({
      client: mockClient,
      propertyMapping: {},
    });
    const result = await ingester.ingestMeeting(samplePageWithoutTimezone.id);

    expect(result.status).toBe("SUCCESS");
    expect(result.meetingInput?.timezone).toBe("UNKNOWN");

    // Relative date resolution against UNKNOWN timezone must require human review
    const relativeDateResult = resolveDate(
      "tomorrow",
      result.meetingInput!.meetingDate,
      result.meetingInput!.timezone
    );
    expect(relativeDateResult.status).toBe("AMBIGUOUS");
    expect(relativeDateResult.reason).toContain("Meeting timezone is UNKNOWN");

    // Exact calendar date resolution succeeds even if timezone is UNKNOWN
    const exactDateResult = resolveDate(
      "2026-11-24",
      result.meetingInput!.meetingDate,
      result.meetingInput!.timezone
    );
    expect(exactDateResult.status).toBe("RESOLVED");
    expect(exactDateResult.resolvedDate).toBe("2026-11-24");
  });

  it("uses explicitly configured workspace timezone fallback when page timezone is missing", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(samplePageWithoutTimezone), { status: 200 });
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

    const ingester = new NotionMeetingIngester({
      client: mockClient,
      propertyMapping: {
        workspaceTimezone: "Asia/Kolkata",
      },
    });
    const result = await ingester.ingestMeeting(samplePageWithoutTimezone.id);

    expect(result.status).toBe("SUCCESS");
    expect(result.meetingInput?.timezone).toBe("Asia/Kolkata");
  });

  it("executes end-to-end extraction pipeline with native Notion AI meeting notes", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("blktrtoggle1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleNestedTranscriptChildren[0].children ?? [],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleTranscriptContainerChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleNativeMeetingNotesBlockReady],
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
            'Alice Smith [00:02:15]: "Alice will complete the database schema migration by 2026-11-24."',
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

  it("supports full-page meeting notes (is_full_page: true) and preserves calendar offsets and attendee IDs", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          // Page without explicit timezone in properties
          return new Response(JSON.stringify(samplePageWithoutTimezone), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleTranscriptContainerChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleFullPageMeetingNotesBlock],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({ client: mockClient });
    const result = await ingester.ingestMeeting(samplePageWithoutTimezone.id);

    expect(result.status).toBe("SUCCESS");
    expect(result.isFullPage).toBe(true);
    // Preserves exact offset from start_time: "2026-11-20T10:00:00-05:00"
    expect(result.meetingInput?.meetingDate).toBe("2026-11-20T10:00:00-05:00");
    // Offset is not an IANA timezone; without workspace configuration, timezone remains UNKNOWN
    expect(result.meetingInput?.timezone).toBe("UNKNOWN");
    // Notion attendee user IDs are retained without unsupported guessing
    expect(result.meetingInput?.attendees).toEqual([
      "usr_notion_alice_987",
      "usr_notion_bob_654",
    ]);
  });

  it("supports embedded meeting notes (is_full_page: false)", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(sampleNotionPage), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleTranscriptContainerChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleEmbeddedMeetingNotesBlock],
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
    expect(result.isFullPage).toBe(false);
    expect(result.meetingInput?.title).toBe("Embedded Team Retrospective");
    expect(result.meetingInput?.meetingDate).toBe("2026-11-20T15:00:00Z");
  });

  it("resolves relative dates using workspace timezone when calendar has offset but no IANA timezone", async () => {
    const mockClient = new NotionApiClient({
      apiKey: "secret_test_token_12345",
      fetchFn: vi.fn(async (url: string | URL | Request) => {
        const urlStr = url.toString();
        if (urlStr.includes("/pages/")) {
          return new Response(JSON.stringify(samplePageWithoutTimezone), { status: 200 });
        }
        if (urlStr.includes("blktranscriptcontainer1")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: sampleTranscriptContainerChildren,
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        if (urlStr.includes("/blocks/")) {
          const resp: NotionBlockChildrenResponse = {
            object: "list",
            results: [sampleFullPageMeetingNotesBlock],
            next_cursor: null,
            has_more: false,
          };
          return new Response(JSON.stringify(resp), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as any,
    });

    const ingester = new NotionMeetingIngester({
      client: mockClient,
      propertyMapping: {
        workspaceTimezone: "America/New_York",
      },
    });
    const result = await ingester.ingestMeeting(samplePageWithoutTimezone.id);

    expect(result.status).toBe("SUCCESS");
    expect(result.meetingInput?.meetingDate).toBe("2026-11-20T10:00:00-05:00");
    expect(result.meetingInput?.timezone).toBe("America/New_York");

    // Relative date resolution now succeeds using workspace timezone
    const tomorrowResult = resolveDate(
      "tomorrow",
      result.meetingInput!.meetingDate,
      result.meetingInput!.timezone
    );
    expect(tomorrowResult.status).toBe("RESOLVED");
    expect(tomorrowResult.resolvedDate).toBe("2026-11-21");
  });
});

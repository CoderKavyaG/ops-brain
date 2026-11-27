import {
  MeetingInputSchema,
  type MeetingInput,
  isValidIanaTimezone,
} from "../../contracts/input.js";
import { NotionApiClient, NotionApiError } from "./client.js";
import { NotionBlockParser } from "./block-parser.js";
import type {
  NotionMeetingsPropertyMapping,
  NotionIngestionResult,
  NotionPageResponse,
  NotionBlockObject,
  MeetingNotesLifecycleStatus,
  ParsedBlockContent,
} from "./types.js";

import type { StorageEngine } from "../../storage/database.js";
import { IngestionRegistry } from "../../storage/ingestion-registry.js";

const MIN_CONTENT_CHAR_THRESHOLD = 30;

const PLACEHOLDER_PATTERNS = [
  /^transcript\s+generating/i,
  /^pending\s+recording/i,
  /^recording\s+processing/i,
  /^transcript\s+will\s+appear/i,
  /^no\s+notes\s+yet/i,
  /^tbd$/i,
];

export interface IngesterOptions {
  client: NotionApiClient;
  parser?: NotionBlockParser;
  propertyMapping?: NotionMeetingsPropertyMapping;
  minContentLength?: number;
  storage?: StorageEngine;
  registry?: IngestionRegistry;
}

/**
 * Ingests Notion meeting pages into standard Ops Brain MeetingInput contracts.
 * Supports both modern native Notion AI Meeting Notes (`meeting_notes`, API 2026-03-11),
 * legacy transcription blocks (`transcription`, API 2022-06-28), and ordinary Notion pages.
 *
 * Implements strict timezone rules (metadata -> workspace timezone -> UNKNOWN)
 * and generates stable source identities for durable deduplication.
 */
export class NotionMeetingIngester {
  private readonly client: NotionApiClient;
  private readonly parser: NotionBlockParser;
  private readonly mapping: NotionMeetingsPropertyMapping;
  private readonly minContentLength: number;
  private readonly registry: IngestionRegistry | null;
  private readonly cache = new Map<string, NotionIngestionResult>();

  constructor(options: IngesterOptions) {
    this.client = options.client;
    this.parser = options.parser ?? new NotionBlockParser();
    this.mapping = options.propertyMapping ?? {};
    this.minContentLength = options.minContentLength ?? MIN_CONTENT_CHAR_THRESHOLD;

    if (options.registry) {
      this.registry = options.registry;
    } else if (options.storage) {
      this.registry = new IngestionRegistry(options.storage);
    } else {
      this.registry = null;
    }
  }

  /**
   * Ingests a meeting page by Notion page ID.
   */
  async ingestMeeting(pageId: string): Promise<NotionIngestionResult> {
    const retrievedAt = new Date().toISOString();
    const cleanId = pageId.trim();
    const cleanUuid = cleanId.replace(/-/g, "");
    const sourcePageUrl = `https://www.notion.so/${cleanUuid}`;

    let page: NotionPageResponse;
    try {
      page = await this.client.getPage(cleanId);
    } catch (err: unknown) {
      if (err instanceof NotionApiError && err.statusCode === 404) {
        return {
          status: "PAGE_NOT_FOUND",
          pageId: cleanId,
          meetingInput: null,
          sourceIdentity: `notion:${cleanId}:unknown`,
          sourcePageUrl,
          diagnostics: [
            {
              level: "ERROR",
              message: `Notion page ${cleanId} was not found or is inaccessible`,
            },
          ],
          retrievedAt,
        };
      }

      return {
        status: "API_ERROR",
        pageId: cleanId,
        meetingInput: null,
        sourceIdentity: `notion:${cleanId}:unknown`,
        sourcePageUrl,
        diagnostics: [
          {
            level: "ERROR",
            message: `Failed to fetch Notion page metadata: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        ],
        retrievedAt,
      };
    }

    const sourceVersion = page.last_edited_time;
    const sourceIdentity = `notion:${cleanId}:${sourceVersion}`;

    // Prototype in-memory cache check
    const cached = this.cache.get(sourceIdentity);
    if (cached) {
      return {
        ...cached,
        diagnostics: [
          ...cached.diagnostics,
          {
            level: "INFO",
            message: `Duplicate ingestion skipped for page ${page.id} (sourceVersion: ${sourceVersion})`,
          },
        ],
      };
    }

    // Fetch top-level page blocks
    let blocks: NotionBlockObject[];
    try {
      blocks = await this.client.getAllBlockChildren(cleanId);
    } catch (err: unknown) {
      return {
        status: "API_ERROR",
        pageId: cleanId,
        meetingInput: null,
        sourceIdentity,
        sourcePageUrl,
        diagnostics: [
          {
            level: "ERROR",
            message: `Failed to fetch Notion block children: ${
              err instanceof Error ? err.message : String(err)
            }`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
    }

    // Parse top-level block tree
    const parsed = this.parser.parseBlocks(blocks);

    // 1. Native Notion AI Meeting Notes / Transcription Path
    if (parsed.nativeMeetingNotes) {
      return this.handleNativeMeetingNotesIngestion(
        cleanId,
        page,
        parsed,
        sourceIdentity,
        sourcePageUrl,
        sourceVersion,
        retrievedAt
      );
    }

    // 2. Ordinary Notion Page Ingestion Path
    return this.handleOrdinaryPageIngestion(
      cleanId,
      page,
      blocks,
      parsed,
      sourceIdentity,
      sourcePageUrl,
      sourceVersion,
      retrievedAt
    );
  }

  /**
   * Processes a page containing a native Notion AI Meeting Notes block (or legacy transcription block).
   */
  private async handleNativeMeetingNotesIngestion(
    cleanId: string,
    page: NotionPageResponse,
    parsed: ParsedBlockContent,
    sourceIdentity: string,
    sourcePageUrl: string,
    sourceVersion: string,
    retrievedAt: string
  ): Promise<NotionIngestionResult> {
    const native = parsed.nativeMeetingNotes!;
    const data = native.data;
    const blockId = native.blockId;
    const lifecycleStatus: MeetingNotesLifecycleStatus = data.status;
    const isFullPage = data.is_full_page === true;

    // Check lifecycle status
    if (lifecycleStatus === "transcription_failed") {
      const result: NotionIngestionResult = {
        status: "TRANSCRIPTION_FAILED",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        lifecycleStatus,
        isFullPage,
        sourceIdentity,
        sourcePageUrl,
        sourceBlockId: blockId,
        diagnostics: [
          {
            level: "ERROR",
            message:
              "Notion AI meeting notes transcription failed during audio processing. Cannot proceed with task extraction.",
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
      this.cache.set(sourceIdentity, result);
      return result;
    }

    if (lifecycleStatus !== "notes_ready") {
      const result: NotionIngestionResult = {
        status: "TRANSCRIPT_PENDING",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        lifecycleStatus,
        isFullPage,
        sourceIdentity,
        sourcePageUrl,
        sourceBlockId: blockId,
        diagnostics: [
          {
            level: "WARNING",
            message: `Notion AI meeting notes transcription is currently ${lifecycleStatus}. Transcript is not yet ready.`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
      this.cache.set(sourceIdentity, result);
      return result;
    }

    // Lifecycle is notes_ready: Fetch child blocks of transcript_block_id
    let transcriptText = "";
    let effectiveParsed = parsed;

    if (data.transcript_block_id) {
      try {
        const transcriptChildren = await this.client.getAllBlockChildren(
          data.transcript_block_id
        );
        const transcriptParsed = this.parser.parseBlocks(transcriptChildren);
        transcriptText = (
          transcriptParsed.transcriptContent || transcriptParsed.plainText
        ).trim();

        effectiveParsed = {
          ...transcriptParsed,
          nativeMeetingNotes: native,
        };
      } catch (err: unknown) {
        return {
          status: "API_ERROR",
          pageId: cleanId,
          meetingInput: null,
          lifecycleStatus,
          sourceIdentity,
          sourcePageUrl,
          sourceBlockId: blockId,
          diagnostics: [
            {
              level: "ERROR",
              message: `Failed to fetch transcript child blocks from transcript_block_id (${data.transcript_block_id}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            },
          ],
          retrievedAt,
          lastEditedTime: page.last_edited_time,
          sourceVersion,
        };
      }
    } else {
      // If transcript_block_id is missing, fall back to notes_block_id or page body
      transcriptText = (parsed.transcriptContent || parsed.plainText).trim();
    }

    if (!transcriptText || transcriptText.length < this.minContentLength) {
      const result: NotionIngestionResult = {
        status: "INSUFFICIENT_CONTENT",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: effectiveParsed,
        lifecycleStatus,
        isFullPage,
        sourceIdentity,
        sourcePageUrl,
        sourceBlockId: blockId,
        diagnostics: [
          {
            level: "WARNING",
            message: `Transcript content length (${transcriptText.length} chars) is below minimum threshold (${this.minContentLength} chars).`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
      this.cache.set(sourceIdentity, result);
      return result;
    }

    // Extract metadata from meeting_notes / calendar_event, falling back to page properties
    const title = data.title?.trim() || this.extractTitle(page);
    const meetingDate = this.extractNativeMeetingDate(data, page);
    const timezone = this.extractNativeTimezone(data, page);
    const attendees = this.extractNativeAttendees(data, page);

    const rawMeetingInput = {
      id: cleanId,
      title: title || "Untitled Meeting",
      content: transcriptText,
      meetingDate,
      timezone,
      attendees: attendees.length > 0 ? attendees : undefined,
    };

    const parseResult = MeetingInputSchema.safeParse(rawMeetingInput);
    if (!parseResult.success) {
      return {
        status: "INSUFFICIENT_CONTENT",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: effectiveParsed,
        lifecycleStatus,
        sourceIdentity,
        sourcePageUrl,
        sourceBlockId: blockId,
        diagnostics: [
          {
            level: "ERROR",
            message: `Failed to construct valid MeetingInput from native meeting notes: ${JSON.stringify(
              parseResult.error.format()
            )}`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
    }

    const result: NotionIngestionResult = {
      status: "SUCCESS",
      pageId: cleanId,
      meetingInput: parseResult.data,
      parsedContent: effectiveParsed,
      lifecycleStatus,
      isFullPage,
      sourceIdentity,
      sourcePageUrl,
      sourceBlockId: blockId,
      diagnostics: [
        {
          level: "INFO",
          message: `Successfully ingested native Notion AI meeting notes "${parseResult.data.title}" (status: notes_ready, full_page: ${isFullPage})`,
        },
      ],
      retrievedAt,
      lastEditedTime: page.last_edited_time,
      sourceVersion,
    };

    this.cache.set(sourceIdentity, result);
    return result;
  }

  /**
   * Processes an ordinary Notion page without a native meeting notes block.
   */
  private handleOrdinaryPageIngestion(
    cleanId: string,
    page: NotionPageResponse,
    blocks: NotionBlockObject[],
    parsed: ParsedBlockContent,
    sourceIdentity: string,
    sourcePageUrl: string,
    sourceVersion: string,
    retrievedAt: string
  ): NotionIngestionResult {
    const textToCheck = (parsed.transcriptContent || parsed.plainText).trim();

    if (blocks.length === 0 || textToCheck.length === 0) {
      const result: NotionIngestionResult = {
        status: "TRANSCRIPT_PENDING",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        sourceIdentity,
        sourcePageUrl,
        diagnostics: [
          {
            level: "WARNING",
            message:
              "Meeting page contains no block content yet. Transcript is pending availability.",
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
      this.cache.set(sourceIdentity, result);
      return result;
    }

    const cleanTextForCheck = textToCheck
      .replace(/^\[(?:Note:\s*)?/i, "")
      .replace(/\]$/, "")
      .trim();

    const isPlaceholder = PLACEHOLDER_PATTERNS.some((pattern) =>
      pattern.test(cleanTextForCheck)
    );

    if (isPlaceholder) {
      const result: NotionIngestionResult = {
        status: "TRANSCRIPT_PENDING",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        sourceIdentity,
        sourcePageUrl,
        diagnostics: [
          {
            level: "WARNING",
            message: `Detected transcript placeholder text: "${textToCheck}". Waiting for final transcript.`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
      this.cache.set(sourceIdentity, result);
      return result;
    }

    if (textToCheck.length < this.minContentLength) {
      const result: NotionIngestionResult = {
        status: "INSUFFICIENT_CONTENT",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        sourceIdentity,
        sourcePageUrl,
        diagnostics: [
          {
            level: "WARNING",
            message: `Content length (${textToCheck.length} chars) is below minimum threshold (${this.minContentLength} chars).`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
      this.cache.set(sourceIdentity, result);
      return result;
    }

    const title = this.extractTitle(page);
    const meetingDate = this.extractDate(page);
    const timezone = this.extractTimezone(page);
    const attendees = this.extractAttendees(page);

    const rawMeetingInput = {
      id: cleanId,
      title: title || "Untitled Meeting",
      content: textToCheck,
      meetingDate,
      timezone,
      attendees: attendees.length > 0 ? attendees : undefined,
    };

    const parseResult = MeetingInputSchema.safeParse(rawMeetingInput);
    if (!parseResult.success) {
      return {
        status: "INSUFFICIENT_CONTENT",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        sourceIdentity,
        sourcePageUrl,
        diagnostics: [
          {
            level: "ERROR",
            message: `Failed to construct valid MeetingInput: ${JSON.stringify(
              parseResult.error.format()
            )}`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion,
      };
    }

    const finalResult: NotionIngestionResult = {
      status: "SUCCESS",
      pageId: cleanId,
      meetingInput: parseResult.data,
      parsedContent: parsed,
      isFullPage: false,
      sourceIdentity,
      sourcePageUrl,
      diagnostics: [
        {
          level: "INFO",
          message: `Successfully ingested Notion meeting "${parseResult.data.title}" (${parsed.provenance.length} blocks parsed)`,
        },
      ],
      retrievedAt,
      lastEditedTime: page.last_edited_time,
      sourceVersion,
    };

    this.cache.set(sourceIdentity, finalResult);
    return finalResult;
  }

  private extractNativeMeetingDate(
    data: NonNullable<ParsedBlockContent["nativeMeetingNotes"]>["data"],
    page: NotionPageResponse
  ): string {
    const raw =
      data.calendar_event?.start_time ?? data.calendar_event?.start;
    if (raw) {
      if (raw.includes("T")) {
        const parsed = new Date(raw);
        if (!isNaN(parsed.getTime())) {
          // Preserve the original ISO string with timezone offset (e.g. "+05:30", "-05:00", or "Z")
          return raw;
        }
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        return `${raw}T10:00:00.000Z`;
      }
    }
    return this.extractDate(page);
  }

  private extractNativeTimezone(
    data: NonNullable<ParsedBlockContent["nativeMeetingNotes"]>["data"],
    page: NotionPageResponse
  ): string {
    // 1. Explicit IANA timezone from calendar event metadata (do not guess from offset)
    if (data.calendar_event?.time_zone) {
      const tz = data.calendar_event.time_zone.trim();
      if (isValidIanaTimezone(tz)) {
        return tz;
      }
    }
    // 2. Page property or configured workspace timezone (returns "UNKNOWN" if neither exists)
    return this.extractTimezone(page);
  }

  private extractNativeAttendees(
    data: NonNullable<ParsedBlockContent["nativeMeetingNotes"]>["data"],
    page: NotionPageResponse
  ): string[] {
    if (data.calendar_event?.attendees && Array.isArray(data.calendar_event.attendees)) {
      const attendees = data.calendar_event.attendees
        .map((a) => {
          if (a.name && a.name.trim()) return a.name.trim();
          if (a.email && a.email.trim()) return a.email.trim();
          if (a.user_id && a.user_id.trim()) {
            // Documented Notion user ID (not yet resolved to internal member ID)
            return a.user_id.trim();
          }
          return "";
        })
        .filter((n) => n.length > 0);
      if (attendees.length > 0) return attendees;
    }
    return this.extractAttendees(page);
  }

  private extractTitle(page: NotionPageResponse): string {
    const candidateKeys = [
      this.mapping.titleField,
      "Name",
      "Title",
      "Meeting Title",
      "title",
    ].filter(Boolean) as string[];

    for (const key of candidateKeys) {
      const prop = page.properties[key];
      if (prop && prop.type === "title" && Array.isArray(prop.title)) {
        const text = prop.title.map((t) => t.plain_text || "").join("").trim();
        if (text) return text;
      }
    }

    return "Untitled Meeting";
  }

  private extractDate(page: NotionPageResponse): string {
    const candidateKeys = [
      this.mapping.dateField,
      "Date",
      "Meeting Date",
      "Date & Time",
      "date",
    ].filter(Boolean) as string[];

    for (const key of candidateKeys) {
      const prop = page.properties[key];
      if (
        prop &&
        prop.type === "date" &&
        "date" in prop &&
        prop.date &&
        typeof prop.date === "object" &&
        "start" in prop.date &&
        typeof (prop.date as { start: string }).start === "string"
      ) {
        const rawDate = (prop.date as { start: string }).start;
        if (rawDate.includes("T")) {
          const parsed = new Date(rawDate);
          if (!isNaN(parsed.getTime())) {
            return parsed.toISOString();
          }
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          return `${rawDate}T10:00:00.000Z`;
        }
      }
    }

    // Fallback: page created_time
    if (page.created_time) {
      const parsed = new Date(page.created_time);
      if (!isNaN(parsed.getTime())) {
        return parsed.toISOString();
      }
    }

    return new Date().toISOString();
  }

  /**
   * Deterministic Timezone Resolution:
   * 1. Explicit timezone from meeting page property metadata.
   * 2. Explicitly configured workspace timezone (`mapping.workspaceTimezone`).
   * 3. If neither exists, mark as "UNKNOWN" to require human review before resolving relative dates.
   * NEVER infers timezone from a person's name, country guess, or server location.
   */
  private extractTimezone(page: NotionPageResponse): string {
    const candidateKeys = [
      this.mapping.timezoneField,
      "Timezone",
      "Time Zone",
      "timezone",
    ].filter(Boolean) as string[];

    for (const key of candidateKeys) {
      const prop = page.properties[key];
      if (
        prop &&
        prop.type === "select" &&
        "select" in prop &&
        prop.select &&
        typeof prop.select === "object" &&
        "name" in prop.select &&
        typeof (prop.select as { name: string }).name === "string"
      ) {
        const tzCandidate = (prop.select as { name: string }).name.trim();
        if (isValidIanaTimezone(tzCandidate)) {
          return tzCandidate;
        }
      }
      if (prop && prop.type === "rich_text" && Array.isArray(prop.rich_text)) {
        const tzCandidate = prop.rich_text.map((t) => t.plain_text || "").join("").trim();
        if (isValidIanaTimezone(tzCandidate)) {
          return tzCandidate;
        }
      }
    }

    // 2. Explicitly configured workspace timezone
    const workspaceTz =
      this.mapping.workspaceTimezone ?? this.mapping.defaultTimezone;
    if (workspaceTz && isValidIanaTimezone(workspaceTz.trim())) {
      return workspaceTz.trim();
    }

    // 3. Mark as UNKNOWN - requires human review for relative dates
    return "UNKNOWN";
  }

  private extractAttendees(page: NotionPageResponse): string[] {
    const candidateKeys = [
      this.mapping.attendeesField,
      "Attendees",
      "Participants",
      "Attendees / Members",
      "attendees",
    ].filter(Boolean) as string[];

    for (const key of candidateKeys) {
      const prop = page.properties[key];
      if (prop && prop.type === "people" && Array.isArray(prop.people)) {
        return prop.people
          .map((p) => p.name || p.person?.email || "")
          .filter((name) => name.trim().length > 0);
      }
      if (prop && prop.type === "multi_select" && Array.isArray(prop.multi_select)) {
        return prop.multi_select
          .map((s) => s.name)
          .filter((name) => name.trim().length > 0);
      }
    }

    return [];
  }
}

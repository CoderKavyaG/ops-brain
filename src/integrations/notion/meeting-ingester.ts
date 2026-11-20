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
  NotionPageProperty,
} from "./types.js";

const DEFAULT_TIMEZONE = "Asia/Kolkata";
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
}

/**
 * Ingests Notion meeting pages into standard Ops Brain MeetingInput contracts.
 * Handles delayed transcripts, property normalization, timezones, and deduplication.
 */
export class NotionMeetingIngester {
  private readonly client: NotionApiClient;
  private readonly parser: NotionBlockParser;
  private readonly mapping: NotionMeetingsPropertyMapping;
  private readonly minContentLength: number;
  private readonly cache = new Map<string, NotionIngestionResult>();

  constructor(options: IngesterOptions) {
    this.client = options.client;
    this.parser = options.parser ?? new NotionBlockParser();
    this.mapping = options.propertyMapping ?? {};
    this.minContentLength = options.minContentLength ?? MIN_CONTENT_CHAR_THRESHOLD;
  }

  /**
   * Ingests a meeting page by Notion page ID.
   */
  async ingestMeeting(pageId: string): Promise<NotionIngestionResult> {
    const retrievedAt = new Date().toISOString();
    const cleanId = pageId.trim();

    let page: NotionPageResponse;
    try {
      page = await this.client.getPage(cleanId);
    } catch (err: unknown) {
      if (err instanceof NotionApiError && err.statusCode === 404) {
        return {
          status: "PAGE_NOT_FOUND",
          pageId: cleanId,
          meetingInput: null,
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

    // Deduplication check: compare pageId + last_edited_time
    const cacheKey = `${page.id}:${page.last_edited_time}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return {
        ...cached,
        diagnostics: [
          ...cached.diagnostics,
          {
            level: "INFO",
            message: `Duplicate ingestion skipped for page ${page.id} (last_edited_time: ${page.last_edited_time})`,
          },
        ],
      };
    }

    // Fetch block contents recursively
    let blocks;
    try {
      blocks = await this.client.getAllBlockChildren(cleanId);
    } catch (err: unknown) {
      return {
        status: "API_ERROR",
        pageId: cleanId,
        meetingInput: null,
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
      };
    }

    // Parse block tree
    const parsed = this.parser.parseBlocks(blocks);

    // Check for delayed / empty transcript
    const textToCheck = (parsed.transcriptContent || parsed.plainText).trim();

    if (blocks.length === 0 || textToCheck.length === 0) {
      const result: NotionIngestionResult = {
        status: "TRANSCRIPT_PENDING",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        diagnostics: [
          {
            level: "WARNING",
            message:
              "Meeting page contains no block content yet. Transcript is pending availability.",
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion: page.last_edited_time,
      };
      this.cache.set(cacheKey, result);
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
        diagnostics: [
          {
            level: "WARNING",
            message: `Detected transcript placeholder text: "${textToCheck}". Waiting for final transcript.`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion: page.last_edited_time,
      };
      this.cache.set(cacheKey, result);
      return result;
    }

    if (textToCheck.length < this.minContentLength) {
      const result: NotionIngestionResult = {
        status: "INSUFFICIENT_CONTENT",
        pageId: cleanId,
        meetingInput: null,
        parsedContent: parsed,
        diagnostics: [
          {
            level: "WARNING",
            message: `Content length (${textToCheck.length} chars) is below minimum threshold (${this.minContentLength} chars).`,
          },
        ],
        retrievedAt,
        lastEditedTime: page.last_edited_time,
        sourceVersion: page.last_edited_time,
      };
      this.cache.set(cacheKey, result);
      return result;
    }

    // Extract page metadata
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
        sourceVersion: page.last_edited_time,
      };
    }

    const finalResult: NotionIngestionResult = {
      status: "SUCCESS",
      pageId: cleanId,
      meetingInput: parseResult.data,
      parsedContent: parsed,
      diagnostics: [
        {
          level: "INFO",
          message: `Successfully ingested Notion meeting "${parseResult.data.title}" (${parsed.provenance.length} blocks parsed)`,
        },
      ],
      retrievedAt,
      lastEditedTime: page.last_edited_time,
      sourceVersion: page.last_edited_time,
    };

    this.cache.set(cacheKey, finalResult);
    return finalResult;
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
        // Check if rawDate is ISO datetime (contains 'T') or date-only (YYYY-MM-DD)
        if (rawDate.includes("T")) {
          // Normalize to valid ISO UTC string
          const parsed = new Date(rawDate);
          if (!isNaN(parsed.getTime())) {
            return parsed.toISOString();
          }
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          // Date only, default to 10:00:00Z on that day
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

    const fallback = this.mapping.defaultTimezone || DEFAULT_TIMEZONE;
    return isValidIanaTimezone(fallback) ? fallback : DEFAULT_TIMEZONE;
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

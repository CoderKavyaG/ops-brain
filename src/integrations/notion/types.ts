import { z } from "zod";
import type { MeetingInput } from "../../contracts/input.js";

/**
 * Standard Notion API Version.
 * Notion API version 2026-03-11 introduces native `meeting_notes` block support.
 * Version 2022-06-28 represents the legacy transcription block type (`transcription`).
 * Ops Brain supports both block types transparently while defaulting to the modern API version.
 */
export const NOTION_API_VERSION = "2026-03-11";
export const NOTION_LEGACY_API_VERSION = "2022-06-28";
export const NOTION_BASE_URL = "https://api.notion.com/v1";

/**
 * Native Notion Meeting Notes / Transcription lifecycle statuses.
 */
export type MeetingNotesLifecycleStatus =
  | "transcription_not_started"
  | "transcription_paused"
  | "transcription_in_progress"
  | "transcription_failed"
  | "summary_in_progress"
  | "notes_ready";

/**
 * Structure of the native Notion meeting_notes / transcription block data.
 * Supports both embedded meeting notes and full-page meeting notes (November 16, 2026 changelog).
 */
export interface NotionMeetingNotesBlockData {
  title?: string;
  status: MeetingNotesLifecycleStatus;
  is_full_page?: boolean; // True when page itself is a dedicated full-page meeting note
  calendar_event?: {
    id?: string;
    event_id?: string;     // Documented Google/Outlook calendar event ID
    start_time?: string;   // Documented ISO timestamp (e.g. "2026-11-20T10:00:00.000Z" or with offset "+05:30")
    end_time?: string;     // Documented ISO timestamp
    start?: string;        // Backward-compatible alias for start_time
    end?: string;          // Backward-compatible alias for end_time
    time_zone?: string;    // Optional; not guaranteed in all calendar event payloads
    organizer?: string;
    attendees?: Array<{
      user_id?: string;    // Documented Notion user ID (requires identity resolution)
      name?: string;
      email?: string;
    }>;
  };
  recording_window?: {
    start?: string;
    end?: string;
  };
  summary_block_id?: string | null;
  notes_block_id?: string | null;
  transcript_block_id?: string | null;
}

/**
 * Notion Rich Text Object representation.
 */
export interface NotionRichTextItem {
  type?: string;
  plain_text: string;
  annotations?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    underline?: boolean;
    code?: boolean;
    color?: string;
  };
  text?: {
    content: string;
    link?: { url: string } | null;
  };
}

/**
 * Supported Notion Block Types in Ops Brain Parser.
 */
export type SupportedBlockType =
  | "paragraph"
  | "heading_1"
  | "heading_2"
  | "heading_3"
  | "bulleted_list_item"
  | "numbered_list_item"
  | "to_do"
  | "toggle"
  | "quote"
  | "callout"
  | "meeting_notes"
  | "transcription"
  | "child_page"
  | "child_database";

export interface NotionBlockBase {
  id: string;
  type: string;
  has_children: boolean;
  children?: NotionBlockObject[];
  [key: string]: unknown;
}

export type NotionBlockObject = NotionBlockBase & {
  paragraph?: { rich_text: NotionRichTextItem[] };
  heading_1?: { rich_text: NotionRichTextItem[] };
  heading_2?: { rich_text: NotionRichTextItem[] };
  heading_3?: { rich_text: NotionRichTextItem[] };
  bulleted_list_item?: { rich_text: NotionRichTextItem[] };
  numbered_list_item?: { rich_text: NotionRichTextItem[] };
  toggle?: { rich_text: NotionRichTextItem[] };
  quote?: { rich_text: NotionRichTextItem[] };
  callout?: { rich_text: NotionRichTextItem[]; icon?: unknown };
  to_do?: { rich_text: NotionRichTextItem[]; checked: boolean };
  meeting_notes?: NotionMeetingNotesBlockData;
  transcription?: NotionMeetingNotesBlockData;
  child_page?: { title: string };
  child_database?: { title: string };
};

export interface NotionBlockChildrenResponse {
  object: "list";
  results: NotionBlockObject[];
  next_cursor: string | null;
  has_more: boolean;
}

/**
 * Notion Page property representations.
 */
export interface NotionPagePropertyDate {
  type: "date";
  date: {
    start: string;
    end?: string | null;
    time_zone?: string | null;
  } | null;
}

export interface NotionPagePropertyTitle {
  type: "title";
  title: NotionRichTextItem[];
}

export interface NotionPagePropertyPeople {
  type: "people";
  people: Array<{
    id: string;
    name?: string;
    person?: { email?: string };
  }>;
}

export interface NotionPagePropertySelect {
  type: "select";
  select: { id: string; name: string } | null;
}

export interface NotionPagePropertyMultiSelect {
  type: "multi_select";
  multi_select: Array<{ id: string; name: string }>;
}

export interface NotionPagePropertyRichText {
  type: "rich_text";
  rich_text: NotionRichTextItem[];
}

export interface NotionPagePropertyNumber {
  type: "number";
  number: number | null;
}

export interface NotionPagePropertyRelation {
  type: "relation";
  relation: Array<{ id: string }>;
}

export interface NotionPagePropertyStatus {
  type: "status";
  status: { id: string; name: string } | null;
}

export type NotionPageProperty =
  | NotionPagePropertyTitle
  | NotionPagePropertyDate
  | NotionPagePropertyPeople
  | NotionPagePropertySelect
  | NotionPagePropertyMultiSelect
  | NotionPagePropertyRichText
  | NotionPagePropertyNumber
  | NotionPagePropertyRelation
  | NotionPagePropertyStatus
  | { type: string; [key: string]: unknown };

export interface NotionPageResponse {
  id: string;
  created_time: string;
  last_edited_time: string;
  created_by?: { id: string };
  last_edited_by?: { id: string };
  parent: {
    type: "database_id" | "data_source_id" | "page_id" | "workspace";
    database_id?: string;
    data_source_id?: string;
    page_id?: string;
  };
  archived: boolean;
  properties: Record<string, NotionPageProperty>;
}

/**
 * Property Schema object representing a property definition in a Notion Data Source.
 */
export interface NotionPropertySchema {
  id: string;
  name: string;
  type: string;
  select?: { options: Array<{ id: string; name: string; color?: string }> };
  multi_select?: { options: Array<{ id: string; name: string; color?: string }> };
  status?: { options: Array<{ id: string; name: string; color?: string }> };
  relation?: { database_id?: string; data_source_id?: string };
  number?: { format?: string };
  [key: string]: unknown;
}

/**
 * Representation of a Notion Data Source (API 2026-03-11).
 * In modern Notion, property schemas and database records belong to the data source.
 */
export interface NotionDataSourceResponse {
  id: string;
  name?: string;
  parent?: {
    type: "database_id" | "workspace";
    database_id?: string;
  };
  properties: Record<string, NotionPropertySchema>;
}

/**
 * Representation of a Notion Database (API 2026-03-11).
 * Databases serve as containers referencing underlying data source(s).
 */
export interface NotionDatabaseResponse {
  id: string;
  title?: NotionRichTextItem[];
  data_sources?: Array<{ id: string; name?: string }>;
  properties?: Record<string, NotionPropertySchema>;
}

/**
 * Candidate property mapping configuration for the Tasks database.
 */
export interface TasksPropertyMappingConfig {
  titleField?: string;             // Candidate: "Name", "Task Name", "Title"
  assigneeField?: string;          // Candidate: "Assignee", "Owner", "Person"
  dueDateField?: string;           // Candidate: "Due Date", "Due", "Deadline"
  projectField?: string;           // Candidate: "Project", "Projects"
  expectedProjectDataSourceId?: string; // Explicit verification of relation target data source
  dependenciesField?: string;      // Candidate: "Dependencies", "Dependency", "Depends On", "Blocked By"
  executionStatusField?: string;   // Candidate: "Status", "Execution Status"
  reviewStatusField?: string;      // Candidate: "Review Status", "Ops Brain Status"
  sourceMeetingField?: string;     // Candidate: "Source Meeting", "Meeting"
  proposalIdField?: string;        // Candidate: "Proposal ID", "Proposal Id"
  proposalVersionField?: string;   // Candidate: "Proposal Version", "Version"
  proposalHashField?: string;      // Candidate: "Proposal Hash", "Managed Hash"
  requireProposalHash?: boolean;   // Require proposal hash property for updates to prevent clobbering
  ambiguityFlagsField?: string;    // Candidate: "Ambiguity Flags", "Flags"
  reviewedByField?: string;        // Candidate: "Reviewed By", "Approved By", "Reviewer"
  reviewedAtField?: string;        // Candidate: "Reviewed At", "Approved At", "Review Date"
}

export type ProposalFieldKey =
  | "title"
  | "assignee"
  | "dueDate"
  | "project"
  | "dependencies"
  | "executionStatus"
  | "reviewStatus"
  | "sourceMeeting"
  | "proposalId"
  | "proposalVersion"
  | "proposalHash"
  | "ambiguityFlags"
  | "reviewedBy"
  | "reviewedAt";

/**
 * Verified schema mapping result produced by TasksSchemaInspector.
 */
export interface ResolvedTasksSchemaMapping {
  isValid: boolean;
  dataSourceId: string;
  databaseId: string;
  mappedFields: Partial<
    Record<
      ProposalFieldKey,
      { propertyName: string; propertyType: string; options?: string[] }
    >
  >;
  unsupportedFields: Array<{
    field: ProposalFieldKey;
    propertyName: string;
    expectedType: string;
    actualType: string;
    reason: string;
  }>;
  missingRequiredFields: string[];
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
}

/**
 * Status of individual proposal write action.
 */
export type ProposalWriteStatus =
  | "CREATED"
  | "UPDATED"
  | "SKIPPED_DUPLICATE"
  | "CONFLICT_PRESERVED_HUMAN_EDIT"
  | "FAILED";

export interface ProposalWriteResult {
  proposalId: string;
  status: ProposalWriteStatus;
  pageId?: string;
  pageUrl?: string;
  error?: string;
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
}

export interface TaskBatchWriteResult {
  meetingId: string;
  dataSourceId: string;
  databaseId: string;
  totalProposals: number;
  created: number;
  updated: number;
  skippedDuplicate: number;
  conflicts: number;
  failed: number;
  relationsLinked?: number;
  relationsSkippedDuplicate?: number;
  relationsFailed?: number;
  proposals: ProposalWriteResult[];
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
}

/**
 * Configurable mapping for Notion Meetings Database properties.
 */
export interface NotionMeetingsPropertyMapping {
  titleField?: string;       // Default: "Name" or "Title"
  dateField?: string;        // Default: "Date" or "Meeting Date"
  timezoneField?: string;    // Default: "Timezone"
  attendeesField?: string;   // Default: "Attendees" or "Participants"
  workspaceTimezone?: string;// Explicitly configured workspace timezone fallback (e.g. "Asia/Kolkata")
  defaultTimezone?: string;  // Backward-compatible alias for workspaceTimezone
}

/**
 * Single block provenance entry captured during parsing.
 */
export interface BlockProvenance {
  blockId: string;
  blockType: string;
  rawText: string;
  speaker?: string;
  timestamp?: string;
  isTranscript: boolean;
  indentLevel: number;
}

/**
 * Output of the Notion block parser.
 */
export interface ParsedBlockContent {
  plainText: string;
  transcriptContent: string;
  notesContent: string;
  provenance: BlockProvenance[];
  nativeMeetingNotes?: {
    blockId: string;
    blockType: "meeting_notes" | "transcription";
    data: NotionMeetingNotesBlockData;
  };
  totalBlocksProcessed: number;
  unsupportedBlocksSkipped: number;
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
    blockId?: string;
    blockType?: string;
  }>;
}

/**
 * Ingestion status taxonomy.
 * - SUCCESS: Valid MeetingInput constructed.
 * - TRANSCRIPT_PENDING: Transcription in progress, paused, or not yet compiled.
 * - TRANSCRIPTION_FAILED: Transcription failed in Notion AI; cannot be processed.
 * - INSUFFICIENT_CONTENT: Content exists but is below minimum viable threshold.
 * - PAGE_NOT_FOUND: 404 or inaccessible page.
 * - API_ERROR: Network or permission error.
 */
export type NotionIngestionStatus =
  | "SUCCESS"
  | "TRANSCRIPT_PENDING"
  | "TRANSCRIPTION_FAILED"
  | "INSUFFICIENT_CONTENT"
  | "PAGE_NOT_FOUND"
  | "API_ERROR";

/**
 * Structured ingestion output.
 *
 * IDEMPOTENCY NOTE:
 * The in-memory cache used by NotionMeetingIngester is a prototype safeguard only:
 *  - It does NOT survive process restarts or worker scaling.
 *  - It does NOT provide cross-instance webhook coordination.
 * To enable durable deduplication in production (Milestones 7.3 & 7.5),
 * callers MUST store and check `sourceIdentity` in a persistent store.
 */
export interface NotionIngestionResult {
  status: NotionIngestionStatus;
  pageId: string;
  meetingInput: MeetingInput | null;
  parsedContent?: ParsedBlockContent;
  lifecycleStatus?: MeetingNotesLifecycleStatus;
  isFullPage?: boolean;      // True when meeting note is a standalone full-page meeting note
  sourceIdentity: string;    // Stable ingestion identity: "notion:<pageId>:<sourceVersion>"
  sourcePageUrl?: string;    // Direct URL: "https://www.notion.so/<pageId>"
  sourceBlockId?: string;    // Meeting notes block ID if native
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
  retrievedAt: string;
  lastEditedTime?: string;
  sourceVersion?: string;
}

/**
 * OFFICIAL NOTION WEBHOOK COMPATIBILITY NOTE:
 *
 * Current Notion Webhook events supported by Notion Integrations:
 * - `page.created`: Triggered when a new page or meeting notes page is created.
 * - `page.properties_updated`: Triggered when page properties change (e.g., status, date, title).
 * - `page.content_edited`: Triggered when block contents or transcripts are updated/appended.
 * - `page.deleted`: Triggered when a page is trashed.
 * - `page.undeleted`: Triggered when a page is restored from trash.
 *
 * Handshake: Webhook configuration requires returning the `verification_challenge` token.
 * Verification: Incoming requests must be verified via HMAC-SHA256 signature against `x-notion-signature`.
 */

/**
 * ATTENDEE IDENTITY RESOLUTION NOTE:
 *
 * Documented Notion `calendar_event.attendees` contains Notion user IDs (`user_id`).
 * These Notion user IDs must NEVER be assumed to match internal Ops Brain team member IDs (`usr-1`, `usr-alice`).
 * Without an explicit identity-resolution step (e.g. querying Notion User API `GET /v1/users/{id}` to fetch
 * `person.email` and matching against `TeamMember.email`), Notion attendee IDs remain raw external identifiers.
 */

/**
 * APPROVAL IDENTITY DISTINCTION WARNING:
 * 
 * In Notion, `page.last_edited_by` indicates only the last user who made ANY edit
 * to the page (such as fixing a typo, adding a comment, or automated bot updates).
 *
 * It must NEVER be treated as definitive proof of who approved a proposal:
 * 1. "Last Editor": The user who last touched the Notion page object.
 * 2. "Approval Actor": The specific authenticated user who explicitly transitioned
 *    the status property to 'Approved' (captured via audit log or signed webhook).
 * 3. "Authorized Reviewer": A user verified against the team directory / permission
 *    list to possess approval authority.
 *
 * Full approval revalidation in Milestone 7.3 must explicitly verify that the Approval Actor
 * is an Authorized Reviewer rather than relying on `last_edited_by`.
 */

import { z } from "zod";
import type { MeetingInput } from "../../contracts/input.js";

/**
 * Standard Notion API Version used across Ops Brain integrations.
 */
export const NOTION_API_VERSION = "2022-06-28";
export const NOTION_BASE_URL = "https://api.notion.com/v1";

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
  | "child_page"
  | "child_database";

export interface NotionBlockBase {
  id: string;
  type: string;
  has_children: boolean;
  children?: NotionBlockObject[];
  [key: string]: unknown;
}

export interface NotionTextBlock extends NotionBlockBase {
  type:
    | "paragraph"
    | "heading_1"
    | "heading_2"
    | "heading_3"
    | "bulleted_list_item"
    | "numbered_list_item"
    | "toggle"
    | "quote"
    | "callout";
  [key: string]: unknown;
}

export interface NotionToDoBlock extends NotionBlockBase {
  type: "to_do";
  to_do: {
    rich_text: NotionRichTextItem[];
    checked: boolean;
  };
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

export type NotionPageProperty =
  | NotionPagePropertyTitle
  | NotionPagePropertyDate
  | NotionPagePropertyPeople
  | NotionPagePropertySelect
  | NotionPagePropertyMultiSelect
  | NotionPagePropertyRichText
  | { type: string; [key: string]: unknown };

export interface NotionPageResponse {
  id: string;
  created_time: string;
  last_edited_time: string;
  created_by?: { id: string };
  last_edited_by?: { id: string };
  parent: {
    type: "database_id" | "page_id" | "workspace";
    database_id?: string;
    page_id?: string;
  };
  archived: boolean;
  properties: Record<string, NotionPageProperty>;
}

/**
 * Configurable mapping for Notion Meetings Database properties.
 */
export interface NotionMeetingsPropertyMapping {
  titleField?: string;       // Default: "Name" or "Title"
  dateField?: string;        // Default: "Date" or "Meeting Date"
  timezoneField?: string;    // Default: "Timezone"
  attendeesField?: string;   // Default: "Attendees" or "Participants"
  defaultTimezone?: string;  // Default fallback: "Asia/Kolkata" or "UTC"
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
 */
export type NotionIngestionStatus =
  | "SUCCESS"
  | "TRANSCRIPT_PENDING"
  | "INSUFFICIENT_CONTENT"
  | "PAGE_NOT_FOUND"
  | "API_ERROR";

export interface NotionIngestionResult {
  status: NotionIngestionStatus;
  pageId: string;
  meetingInput: MeetingInput | null;
  parsedContent?: ParsedBlockContent;
  diagnostics: Array<{
    level: "INFO" | "WARNING" | "ERROR";
    message: string;
  }>;
  retrievedAt: string;
  lastEditedTime?: string;
  sourceVersion?: string;
}

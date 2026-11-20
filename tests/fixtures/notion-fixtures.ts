import type {
  NotionPageResponse,
  NotionBlockObject,
} from "../../src/integrations/notion/types.js";

export const sampleNotionPage: NotionPageResponse = {
  id: "8c017d29-1234-4567-89ab-cdef01234567",
  created_time: "2026-11-20T09:00:00.000Z",
  last_edited_time: "2026-11-20T09:30:00.000Z",
  parent: {
    type: "database_id",
    database_id: "db-meetings-123",
  },
  archived: false,
  properties: {
    Name: {
      type: "title",
      title: [
        {
          plain_text: "Q4 Infrastructure & Migration Sync",
        },
      ],
    },
    Date: {
      type: "date",
      date: {
        start: "2026-11-20T10:00:00.000Z",
        end: null,
        time_zone: null,
      },
    },
    Timezone: {
      type: "select",
      select: {
        id: "tz-1",
        name: "America/New_York",
      },
    },
    Attendees: {
      type: "people",
      people: [
        {
          id: "usr-alice",
          name: "Alice Smith",
          person: { email: "alice@example.com" },
        },
        {
          id: "usr-bob",
          name: "Bob Jones",
          person: { email: "bob@example.com" },
        },
      ],
    },
  },
};

export const sampleNormalNotesBlocks: NotionBlockObject[] = [
  {
    id: "blk-h1-1",
    type: "heading_1",
    has_children: false,
    heading_1: {
      rich_text: [{ plain_text: "Meeting Summary & Action Items" }],
    },
  },
  {
    id: "blk-p-1",
    type: "paragraph",
    has_children: false,
    paragraph: {
      rich_text: [
        {
          plain_text:
            "Alice agreed to complete the database schema migration by 2026-11-24. Bob will review the security checklist once migration is done.",
        },
      ],
    },
  },
  {
    id: "blk-todo-1",
    type: "to_do",
    has_children: false,
    to_do: {
      checked: false,
      rich_text: [{ plain_text: "Finalize schema PR before testing" }],
    },
  },
];

export const sampleTranscriptBlocks: NotionBlockObject[] = [
  {
    id: "blk-h1-tr",
    type: "heading_1",
    has_children: false,
    heading_1: {
      rich_text: [{ plain_text: "Meeting Transcript" }],
    },
  },
  {
    id: "blk-p-spk1",
    type: "paragraph",
    has_children: false,
    paragraph: {
      rich_text: [
        {
          plain_text:
            'Alice Smith [00:04:12]: "Alice will complete the database schema migration by 2026-11-25."',
        },
      ],
    },
  },
  {
    id: "blk-p-spk2",
    type: "paragraph",
    has_children: false,
    paragraph: {
      rich_text: [
        {
          plain_text:
            'Bob Jones (00:05:40): "Bob will review security checklist once Alice finishes the migration."',
        },
      ],
    },
  },
];

export const sampleNestedBlocks: NotionBlockObject[] = [
  {
    id: "blk-toggle-1",
    type: "toggle",
    has_children: true,
    toggle: {
      rich_text: [{ plain_text: "Full Discussion Transcript" }],
    },
    children: [
      {
        id: "blk-nested-p1",
        type: "paragraph",
        has_children: false,
        paragraph: {
          rich_text: [
            {
              plain_text:
                'Alice: "I will finish the database schema migration by next Tuesday."',
            },
          ],
        },
      },
      {
        id: "blk-nested-bullet1",
        type: "bulleted_list_item",
        has_children: true,
        bulleted_list_item: {
          rich_text: [{ plain_text: "Dependency requirements:" }],
        },
        children: [
          {
            id: "blk-nested-subbullet1",
            type: "bulleted_list_item",
            has_children: false,
            bulleted_list_item: {
              rich_text: [
                {
                  plain_text:
                    "Bob will review security checklist once migration is done.",
                },
              ],
            },
          },
        ],
      },
    ],
  },
];

export const sampleUnsupportedAndRichBlocks: NotionBlockObject[] = [
  {
    id: "blk-callout-1",
    type: "callout",
    has_children: false,
    callout: {
      rich_text: [
        {
          plain_text:
            "Important: Team will execute the portal launch milestone on 2026-12-10.",
        },
      ],
    },
  },
  {
    id: "blk-quote-1",
    type: "quote",
    has_children: false,
    quote: {
      rich_text: [
        {
          plain_text:
            "Consensus reached: Vikram will lead the backend API schema by Friday.",
        },
      ],
    },
  },
  {
    id: "blk-divider-1",
    type: "divider",
    has_children: false,
  },
  {
    id: "blk-image-1",
    type: "image",
    has_children: false,
  },
  {
    id: "blk-code-1",
    type: "code",
    has_children: false,
  },
];

export const sampleDelayedTranscriptBlocks: NotionBlockObject[] = [
  {
    id: "blk-callout-delayed",
    type: "callout",
    has_children: false,
    callout: {
      rich_text: [
        {
          plain_text:
            "Transcript generating... Please check back once recording processing completes.",
        },
      ],
    },
  },
];

export const samplePageWithoutAttendees: NotionPageResponse = {
  ...sampleNotionPage,
  id: "page-no-attendees-123",
  properties: {
    ...sampleNotionPage.properties,
    Attendees: {
      type: "people",
      people: [],
    },
  },
};

export const samplePageWithoutTimezone: NotionPageResponse = {
  id: "page-no-tz-123",
  created_time: "2026-11-20T09:00:00.000Z",
  last_edited_time: "2026-11-20T09:30:00.000Z",
  parent: {
    type: "database_id",
    database_id: "db-meetings-123",
  },
  archived: false,
  properties: {
    Name: {
      type: "title",
      title: [{ plain_text: "Standup Without Timezone" }],
    },
    Date: {
      type: "date",
      date: {
        start: "2026-11-20T10:00:00.000Z",
        end: null,
      },
    },
  },
};

// =========================================================================
// Native Notion AI Meeting Notes Fixtures (API 2026-03-11 & API 2022-06-28)
// =========================================================================

/**
 * Modern Notion API (2026-03-11): Block type is `meeting_notes`.
 */
export const sampleNativeMeetingNotesBlockReady: NotionBlockObject = {
  id: "blk-native-mn-1",
  type: "meeting_notes",
  has_children: false,
  meeting_notes: {
    title: "Sprint Planning & Infra Architecture",
    status: "notes_ready",
    is_full_page: false,
    calendar_event: {
      id: "cal-evt-999",
      start: "2026-11-20T10:00:00.000Z",
      end: "2026-11-20T11:00:00.000Z",
      time_zone: "America/New_York",
      organizer: "alice@example.com",
      attendees: [
        { name: "Alice Smith", email: "alice@example.com" },
        { name: "Bob Jones", email: "bob@example.com" },
      ],
    },
    recording_window: {
      start: "2026-11-20T10:01:00.000Z",
      end: "2026-11-20T10:55:00.000Z",
    },
    summary_block_id: "blk-summary-sub-1",
    notes_block_id: "blk-notes-sub-1",
    transcript_block_id: "blk-transcript-container-1",
  },
};

/**
 * Dedicated full-page meeting notes block (November 16, 2026 Notion changelog):
 * `is_full_page: true`, start_time with preserved offset `-05:00`, Notion attendee IDs, no calendar time_zone.
 */
export const sampleFullPageMeetingNotesBlock: NotionBlockObject = {
  id: "blk-fullpage-mn-1",
  type: "meeting_notes",
  has_children: false,
  meeting_notes: {
    title: "Full Page Executive Review",
    status: "notes_ready",
    is_full_page: true,
    calendar_event: {
      event_id: "cal-evt-fullpage-101",
      start_time: "2026-11-20T10:00:00-05:00",
      end_time: "2026-11-20T11:00:00-05:00",
      attendees: [
        { user_id: "usr_notion_alice_987" },
        { user_id: "usr_notion_bob_654" },
      ],
    },
    transcript_block_id: "blk-transcript-container-1",
  },
};

/**
 * Embedded meeting notes block inside a regular page:
 * `is_full_page: false`.
 */
export const sampleEmbeddedMeetingNotesBlock: NotionBlockObject = {
  id: "blk-embedded-mn-1",
  type: "meeting_notes",
  has_children: false,
  meeting_notes: {
    title: "Embedded Team Retrospective",
    status: "notes_ready",
    is_full_page: false,
    calendar_event: {
      event_id: "cal-evt-embedded-202",
      start_time: "2026-11-20T15:00:00Z",
      end_time: "2026-11-20T16:00:00Z",
      attendees: [
        { name: "Alice Smith" },
      ],
    },
    transcript_block_id: "blk-transcript-container-1",
  },
};

/**
 * Legacy Notion API (2022-06-28): Block type is `transcription`.
 */
export const sampleLegacyTranscriptionBlockReady: NotionBlockObject = {
  id: "blk-legacy-tr-1",
  type: "transcription",
  has_children: false,
  transcription: {
    title: "Legacy Infrastructure Review",
    status: "notes_ready",
    calendar_event: {
      id: "cal-evt-legacy-1",
      start: "2026-11-20T10:00:00.000Z",
      time_zone: "Asia/Kolkata",
    },
    summary_block_id: "blk-summary-legacy-1",
    notes_block_id: "blk-notes-legacy-1",
    transcript_block_id: "blk-transcript-container-legacy",
  },
};

export const sampleNativeMeetingNotesInProgress: NotionBlockObject = {
  id: "blk-native-in-progress",
  type: "meeting_notes",
  has_children: false,
  meeting_notes: {
    title: "Live Product Brainstorm",
    status: "transcription_in_progress",
    transcript_block_id: null,
  },
};

export const sampleNativeMeetingNotesFailed: NotionBlockObject = {
  id: "blk-native-failed",
  type: "meeting_notes",
  has_children: false,
  meeting_notes: {
    title: "Corrupted Audio Call",
    status: "transcription_failed",
    transcript_block_id: null,
  },
};

export const sampleNativeMeetingNotesMissingTranscriptId: NotionBlockObject = {
  id: "blk-native-missing-id",
  type: "meeting_notes",
  has_children: false,
  meeting_notes: {
    title: "Completed Meeting Without Transcript ID",
    status: "notes_ready",
    transcript_block_id: null,
  },
};

/**
 * Child blocks belonging to the transcript container `blk-transcript-container-1`.
 */
export const sampleTranscriptContainerChildren: NotionBlockObject[] = [
  {
    id: "blk-tr-child-1",
    type: "paragraph",
    has_children: false,
    paragraph: {
      rich_text: [
        {
          plain_text:
            'Alice Smith [00:02:15]: "Alice will complete the database schema migration by 2026-11-24."',
        },
      ],
    },
  },
  {
    id: "blk-tr-child-2",
    type: "paragraph",
    has_children: false,
    paragraph: {
      rich_text: [
        {
          plain_text:
            'Bob Jones (00:03:45): "Bob will review security checklist once Alice finishes migration."',
        },
      ],
    },
  },
];

/**
 * Nested transcript container children (toggle block with nested speaker paragraphs).
 */
export const sampleNestedTranscriptChildren: NotionBlockObject[] = [
  {
    id: "blk-tr-toggle-1",
    type: "toggle",
    has_children: true,
    toggle: {
      rich_text: [{ plain_text: "Session Segment 1 (00:00 - 15:00)" }],
    },
    children: [
      {
        id: "blk-tr-nested-p1",
        type: "paragraph",
        has_children: false,
        paragraph: {
          rich_text: [
            {
              plain_text:
                'Alice Smith [00:04:10]: "Alice will complete the database schema migration by 2026-11-24."',
            },
          ],
        },
      },
    ],
  },
];

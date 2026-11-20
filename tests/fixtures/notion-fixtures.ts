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

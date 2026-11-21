import { describe, it, expect, vi } from "vitest";
import { NotionTasksReader } from "../../../src/integrations/notion/task-reader.js";
import { NotionApiClient } from "../../../src/integrations/notion/client.js";

function createMockClient(overrides: Partial<NotionApiClient> = {}): NotionApiClient {
  return {
    getDatabase: vi.fn().mockResolvedValue({
      id: "db-123",
      data_sources: [{ id: "ds-123" }],
      properties: {},
    }),
    getDataSource: vi.fn().mockResolvedValue({
      id: "ds-123",
      properties: {
        "Task Name": { type: "title", name: "Task Name" },
        "Review Status": { type: "select", name: "Review Status" },
        "Execution Status": { type: "select", name: "Execution Status" },
        "Due Date": { type: "date", name: "Due Date" },
        "Dependencies": { type: "relation", name: "Dependencies" },
        "Assignee": { type: "people", name: "Assignee" },
        "Proposal ID": { type: "rich_text", name: "Proposal ID" },
      },
    }),
    queryDataSource: vi.fn().mockResolvedValue({
      results: [],
      has_more: false,
      next_cursor: null,
    }),
    ...overrides,
  } as unknown as NotionApiClient;
}

describe("NotionTasksReader", () => {
  it("1. handles empty database response", async () => {
    const mockClient = createMockClient({
      queryDataSource: vi.fn().mockResolvedValue({
        results: [],
        has_more: false,
        next_cursor: null,
      }),
    });

    const reader = new NotionTasksReader({ client: mockClient });
    const result = await reader.readAllTasks("db-123");

    expect(result.tasks).toEqual([]);
    expect(result.totalRetrieved).toBe(0);
    expect(result.pagesQueried).toBe(1);
    expect(result.reachedSafetyCap).toBe(false);
  });

  it("2. exhausts pagination using has_more and next_cursor", async () => {
    const page1 = [
      {
        id: "page-1",
        properties: {
          "Task Name": { type: "title", title: [{ plain_text: "Task One" }] },
          "Review Status": { type: "select", select: { name: "Approved" } },
          "Execution Status": { type: "select", select: { name: "Not Started" } },
        },
      },
    ];
    const page2 = [
      {
        id: "page-2",
        properties: {
          "Task Name": { type: "title", title: [{ plain_text: "Task Two" }] },
          "Review Status": { type: "select", select: { name: "Approved" } },
          "Execution Status": { type: "select", select: { name: "In Progress" } },
        },
      },
    ];

    const mockQuery = vi
      .fn()
      .mockResolvedValueOnce({
        results: page1,
        has_more: true,
        next_cursor: "cursor-page-2",
      })
      .mockResolvedValueOnce({
        results: page2,
        has_more: false,
        next_cursor: null,
      });

    const mockClient = createMockClient({
      queryDataSource: mockQuery,
    });

    const reader = new NotionTasksReader({ client: mockClient });
    const result = await reader.readAllTasks("db-123");

    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0].title).toBe("Task One");
    expect(result.tasks[1].title).toBe("Task Two");
    expect(result.pagesQueried).toBe(2);
    expect(result.reachedSafetyCap).toBe(false);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery).toHaveBeenNthCalledWith(1, "ds123", {
      page_size: 100,
      start_cursor: undefined,
    });
    expect(mockQuery).toHaveBeenNthCalledWith(2, "ds123", {
      page_size: 100,
      start_cursor: "cursor-page-2",
    });
  });

  it("3. respects safety cap and halts further pagination", async () => {
    const mockQuery = vi.fn().mockResolvedValue({
      results: [
        {
          id: "page-inf",
          properties: {
            "Task Name": { type: "title", title: [{ plain_text: "Infinite Task" }] },
          },
        },
      ],
      has_more: true,
      next_cursor: "next-cursor",
    });

    const mockClient = createMockClient({
      queryDataSource: mockQuery,
    });

    // Set safety cap to 3 pages
    const reader = new NotionTasksReader({
      client: mockClient,
      maxPagesSafetyCap: 3,
    });
    const result = await reader.readAllTasks("db-123");

    expect(result.pagesQueried).toBe(4); // Exceeded 3 -> stops
    expect(result.reachedSafetyCap).toBe(true);
    expect(result.tasks).toHaveLength(3);
    expect(
      result.diagnostics.some((d) => d.message.includes("safety cap"))
    ).toBe(true);
  });

  it("4. NEVER defaults a missing Review Status to Ready for Approval", async () => {
    const mockClient = createMockClient({
      queryDataSource: vi.fn().mockResolvedValue({
        results: [
          {
            id: "page-no-status",
            properties: {
              "Task Name": { type: "title", title: [{ plain_text: "Unreviewed Task" }] },
              // "Review Status" property is completely empty / unset
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
    });

    const reader = new NotionTasksReader({ client: mockClient });
    const result = await reader.readAllTasks("db-123");

    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0].title).toBe("Unreviewed Task");
    expect(result.tasks[0].reviewStatus).toBeNull();
    expect(result.tasks[0].reviewStatus).not.toBe("Ready for Approval");
  });

  it("5. correctly parses assignees, dates, relations, and proposals", async () => {
    const mockClient = createMockClient({
      queryDataSource: vi.fn().mockResolvedValue({
        results: [
          {
            id: "41e17b19-95ed-8113-b444-e4a4c6167bf2",
            url: "https://www.notion.so/prop-2",
            properties: {
              "Task Name": { type: "title", title: [{ plain_text: "Review photo brief" }] },
              "Review Status": { type: "select", select: { name: "Approved" } },
              "Execution Status": { type: "select", select: { name: "Not Started" } },
              "Due Date": { type: "date", date: { start: "2026-11-24" } },
              "Dependencies": {
                type: "relation",
                relation: [{ id: "41e17b19-95ed-8111-9015-f796fc7fd91a" }],
              },
              "Assignee": {
                type: "people",
                people: [
                  {
                    id: "user-kavya",
                    name: "Kavya Goel",
                    person: { email: "kavya@example.com" },
                  },
                ],
              },
              "Proposal ID": {
                type: "rich_text",
                rich_text: [{ plain_text: "meet-1:PROP-2" }],
              },
              "Proposal Hash": {
                type: "rich_text",
                rich_text: [{ plain_text: "hash-xyz-123" }],
              },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
    });

    const reader = new NotionTasksReader({ client: mockClient });
    const result = await reader.readAllTasks("db-123");

    expect(result.tasks).toHaveLength(1);
    const task = result.tasks[0];
    expect(task.id).toBe("41e17b1995ed8113b444e4a4c6167bf2");
    expect(task.title).toBe("Review photo brief");
    expect(task.reviewStatus).toBe("Approved");
    expect(task.executionStatus).toBe("Not Started");
    expect(task.dueDate).toBe("2026-11-24");
    expect(task.dependencyIds).toEqual(["41e17b1995ed81119015f796fc7fd91a"]);
    expect(task.assignees).toEqual([
      { id: "user-kavya", name: "Kavya Goel", email: "kavya@example.com" },
    ]);
    expect(task.proposalId).toBe("meet-1:PROP-2");
    expect(task.proposalHash).toBe("hash-xyz-123");
  });

  it("6. preserves missing properties and captures diagnostics for malformed records", async () => {
    const mockClient = createMockClient({
      queryDataSource: vi.fn().mockResolvedValue({
        results: [
          {
            id: "page-malformed",
            properties: {
              // Title is completely missing
              "Due Date": { type: "date", date: null },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
    });

    const reader = new NotionTasksReader({ client: mockClient });
    const result = await reader.readAllTasks("db-123");

    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0].title).toBeNull();
    expect(result.tasks[0].dueDate).toBeNull();
    expect(result.tasks[0].reviewStatus).toBeNull();
    expect(result.tasks[0].executionStatus).toBeNull();
    expect(
      result.diagnostics.some(
        (d) => d.pageId === "pagemalformed" && d.message.includes("missing title")
      )
    ).toBe(true);
  });
});

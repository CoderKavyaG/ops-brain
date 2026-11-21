import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  SlackNotificationAdapter,
  SlackApiClient,
  SlackApiError,
  StaticSlackUserMappingProvider,
  createSlackUserMappingFromEnv,
} from "../../src/notifications/index.js";
import type { TaskNotificationPayload } from "../../src/notifications/types.js";

describe("Milestone 10: Slack Outbound Notification Integration", () => {
  const originalFetch = globalThis.fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  const basePayload: TaskNotificationPayload = {
    taskId: "task-notion-001",
    title: "Prepare photography brief",
    assignedTeammateId: "notion-user-123",
    assignedTeammateName: "Rohan",
    dueDate: "2026-11-23",
    projectId: "proj-holiday",
    projectName: "Holiday Launch",
    evidenceQuote: "Rohan will prepare the product photography brief",
    reasonCreated: "Extracted from meeting action items",
    notionPageUrl: "https://notion.so/test-page-001",
    proposalVersion: 1,
    meetingId: "meeting-789",
  };

  beforeEach(() => {
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("SlackUserMappingProvider & createSlackUserMappingFromEnv", () => {
    it("resolves user from JSON environment mapping correctly", () => {
      const json = JSON.stringify({
        "f8d21a61-0ecb-4c5e-a379-db2652198a31": "U12345678",
        "usr-kavya": "U87654321",
      });
      const provider = createSlackUserMappingFromEnv(json);

      expect(
        provider.resolveSlackUserId("f8d21a61-0ecb-4c5e-a379-db2652198a31")
      ).toBe("U12345678");
      // Clean ID handles hyphen removal and casing
      expect(
        provider.resolveSlackUserId("F8D21A610ECB4C5EA379DB2652198A31")
      ).toBe("U12345678");
      expect(provider.resolveSlackUserId("usr-kavya")).toBe("U87654321");
      expect(provider.resolveSlackUserId("unknown-id")).toBeNull();
    });

    it("resolves user from comma-separated string mapping correctly", () => {
      const raw =
        "f8d21a61-0ecb-4c5e-a379-db2652198a31:U12345678,rohan-id:U99999999";
      const provider = createSlackUserMappingFromEnv(raw);

      expect(
        provider.resolveSlackUserId("f8d21a61-0ecb-4c5e-a379-db2652198a31")
      ).toBe("U12345678");
      expect(provider.resolveSlackUserId("rohan-id")).toBe("U99999999");
      expect(provider.resolveSlackUserId("unknown-user")).toBeNull();
    });

    it("fails closed on empty or whitespace mapping", () => {
      const provider1 = createSlackUserMappingFromEnv("");
      const provider2 = createSlackUserMappingFromEnv(undefined);

      expect(provider1.resolveSlackUserId("user-1")).toBeNull();
      expect(provider2.resolveSlackUserId("user-1")).toBeNull();
    });
  });

  describe("SlackApiClient", () => {
    it("successfully opens conversation and posts message", async () => {
      // Mock conversations.open
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: { id: "D_DM_CHANNEL_123" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      // Mock chat.postMessage
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: "D_DM_CHANNEL_123",
            ts: "1732147200.000100",
            message: { text: "Task notification" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-valid-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const channelId = await client.openConversation("U0123456789");
      expect(channelId).toBe("D_DM_CHANNEL_123");

      const postRes = await client.postMessage(channelId, {
        text: "Task notification",
        blocks: [{ type: "header", text: { type: "plain_text", text: "Task" } }],
      });
      expect(postRes.channel).toBe("D_DM_CHANNEL_123");
      expect(postRes.ts).toBe("1732147200.000100");

      // Verify fetch calls
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Check conversations.open request
      const [openUrl, openInit] = mockFetch.mock.calls[0];
      expect(openUrl).toBe("https://slack.com/api/conversations.open");
      expect(openInit.method).toBe("POST");
      expect(openInit.headers.Authorization).toBe("Bearer xoxb-valid-test-token");
      expect(JSON.parse(openInit.body)).toEqual({ users: "U0123456789" });

      // Check chat.postMessage request
      const [postUrl, postInit] = mockFetch.mock.calls[1];
      expect(postUrl).toBe("https://slack.com/api/chat.postMessage");
      expect(postInit.method).toBe("POST");
      expect(postInit.headers.Authorization).toBe("Bearer xoxb-valid-test-token");
      const postBody = JSON.parse(postInit.body);
      expect(postBody.channel).toBe("D_DM_CHANNEL_123");
      expect(postBody.text).toBe("Task notification");
    });

    it("detects ok: false with HTTP 200 as fail-fast SlackApiError", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: "invalid_auth",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-bad-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(client.openConversation("U123")).rejects.toThrow(
        SlackApiError
      );
      // Fail-fast permanent error should not retry
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("retries on HTTP 429 rate limit with Retry-After header", async () => {
      // 1st attempt: 429 with Retry-After: 0
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: "rate_limited",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "0",
            },
          }
        )
      );

      // 2nd attempt: Success
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: { id: "D_RETRY_SUCCESS" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
        maxRetries: 2,
      });

      const channelId = await client.openConversation("U123");
      expect(channelId).toBe("D_RETRY_SUCCESS");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("exhausts retries on persistent 500 error", async () => {
      mockFetch.mockResolvedValue(
        new Response("Internal Server Error", { status: 500 })
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
        maxRetries: 2,
      });

      await expect(client.openConversation("U123")).rejects.toThrow(
        SlackApiError
      );
      // Initial + 2 retries = 3 calls
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it("fails safely with typed error on HTTP 200 ok: true but missing channel ID", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: {}, // Malformed: missing channel id
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      let caughtError: unknown;
      try {
        await client.openConversation("U123");
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SlackApiError);
      const apiErr = caughtError as SlackApiError;
      expect(apiErr.slackErrorCode).toBe("missing_channel_id");
      expect(apiErr.statusCode).toBe(200);
      expect(apiErr.category).toBe("UNKNOWN");
      expect(apiErr.message).toContain("returned no channel ID");
    });

    it("never includes bot token in SlackApiError message, String(error), or JSON.stringify(error)", async () => {
      const fakeSecretToken = "xoxb-fake-secret-token-do-not-leak-998877";

      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: "invalid_auth",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: fakeSecretToken,
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      let caughtError: unknown;
      try {
        await client.openConversation("U123");
      } catch (err) {
        caughtError = err;
      }

      expect(caughtError).toBeInstanceOf(SlackApiError);
      const apiErr = caughtError as SlackApiError;

      // 1. Message check
      expect(apiErr.message).not.toContain(fakeSecretToken);

      // 2. String(error) check
      expect(String(apiErr)).not.toContain(fakeSecretToken);

      // 3. JSON.stringify(error) check
      expect(JSON.stringify(apiErr)).not.toContain(fakeSecretToken);
    });
  });

  describe("SlackNotificationAdapter", () => {
    it("fails closed when task lacks resolved assignee ID", async () => {
      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        botToken: "xoxb-test",
      });

      const res = await adapter.sendTaskNotification({
        ...basePayload,
        assignedTeammateId: null,
      });

      expect(res.success).toBe(false);
      expect(res.channel).toBe("SLACK");
      expect(res.error).toContain("UNRESOLVED_ASSIGNEE");
      expect(res.statusMessage).toContain("lacks a resolved assignee ID");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("fails closed when isEnabled is false or botToken missing", async () => {
      const adapter = new SlackNotificationAdapter({
        isEnabled: false,
        botToken: "xoxb-test",
      });

      const res = await adapter.sendTaskNotification(basePayload);

      expect(res.success).toBe(false);
      expect(res.channel).toBe("SLACK");
      expect(res.error).toContain("SLACK_NOT_CONFIGURED");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("fails closed with UNMAPPED_SLACK_USER when assignee has no Slack mapping", async () => {
      const userMapping = new StaticSlackUserMappingProvider({
        "other-user": "U9999",
      });

      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        botToken: "xoxb-test",
        userMappingProvider: userMapping,
      });

      const res = await adapter.sendTaskNotification(basePayload);

      expect(res.success).toBe(false);
      expect(res.channel).toBe("SLACK");
      expect(res.error).toContain("UNMAPPED_SLACK_USER");
      expect(res.statusMessage).toContain("No Slack user mapping found");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("successfully sends notification with Block Kit and records receipt", async () => {
      // Mock conversations.open
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: { id: "D_DM_ROHAN" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      // Mock chat.postMessage
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: "D_DM_ROHAN",
            ts: "1732147200.000200",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const userMapping = new StaticSlackUserMappingProvider({
        "notion-user-123": "U_ROHAN_SLACK",
      });

      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        slackClient: client,
        userMappingProvider: userMapping,
      });

      const res = await adapter.sendTaskNotification(basePayload);

      expect(res.success).toBe(true);
      expect(res.channel).toBe("SLACK");
      expect(res.recipient).toBe("Rohan (U_ROHAN_SLACK)");
      expect(res.statusMessage).toContain("accepted by Slack API for delivery");
      expect(res.statusMessage).toContain("confirms Slack API receipt, not human read confirmation");

      // Verify Block Kit payload
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const [, postCallInit] = mockFetch.mock.calls[1];
      const parsedBody = JSON.parse(postCallInit.body);

      expect(parsedBody.channel).toBe("D_DM_ROHAN");
      expect(parsedBody.text).toContain("New Task Activated");
      expect(parsedBody.blocks).toBeInstanceOf(Array);
      expect(parsedBody.blocks[0].type).toBe("header");
      expect(parsedBody.blocks[1].type).toBe("section");
      expect(parsedBody.blocks[2].type).toBe("section"); // fields
      expect(parsedBody.blocks[3].type).toBe("section"); // evidence quote
      expect(parsedBody.blocks[4].type).toBe("context");
    });

    it("suppresses duplicate notifications for the same task in the same process", async () => {
      // First call setup
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, channel: { id: "D_DM_ROHAN" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, channel: "D_DM_ROHAN", ts: "111.222" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });
      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        slackClient: client,
        userMappingProvider: new StaticSlackUserMappingProvider({
          "notion-user-123": "U_ROHAN_SLACK",
        }),
      });

      // 1st dispatch
      const res1 = await adapter.sendTaskNotification(basePayload);
      expect(res1.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // 2nd dispatch of identical taskId
      const res2 = await adapter.sendTaskNotification(basePayload);
      expect(res2.success).toBe(true);
      expect(res2.statusMessage).toContain("already sent in this process; duplicate suppressed");
      // Fetch should NOT have been called again
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("propagates Slack API errors gracefully without throwing unhandled exceptions", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error: "user_not_found",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });
      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        slackClient: client,
        userMappingProvider: new StaticSlackUserMappingProvider({
          "notion-user-123": "U_UNKNOWN",
        }),
      });

      const res = await adapter.sendTaskNotification(basePayload);

      expect(res.success).toBe(false);
      expect(res.error).toContain("user_not_found");
      expect(res.statusMessage).toContain("Slack API error");
    });

    it("fails safely and never calls chat.postMessage when conversations.open returns missing channel ID", async () => {
      // Mock conversations.open returning ok: true but no channel.id
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            channel: {}, // Malformed: missing channel id
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        slackClient: client,
        userMappingProvider: new StaticSlackUserMappingProvider({
          "notion-user-123": "U_ROHAN_SLACK",
        }),
      });

      const res = await adapter.sendTaskNotification(basePayload);

      expect(res.success).toBe(false);
      expect(res.channel).toBe("SLACK");
      expect(res.error).toContain("missing_channel_id");
      expect(res.statusMessage).toContain("returned no channel ID");

      // Verify chat.postMessage was never called
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl] = mockFetch.mock.calls[0];
      expect(calledUrl).toBe("https://slack.com/api/conversations.open");
    });

    it("authTest calls /auth.test and returns authenticated identity", async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            url: "https://myworkspace.slack.com/",
            team: "My Workspace",
            user: "ops_brain_bot",
            team_id: "T12345",
            user_id: "U67890",
            bot_id: "B12345",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

      const client = new SlackApiClient({
        botToken: "xoxb-test-token",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const res = await client.authTest();
      expect(res.ok).toBe(true);
      expect(res.team).toBe("My Workspace");
      expect(res.user).toBe("ops_brain_bot");
      expect(res.teamId).toBe("T12345");
      expect(res.userId).toBe("U67890");

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe("https://slack.com/api/auth.test");
      expect(init.headers.Authorization).toBe("Bearer xoxb-test-token");
    });
  });
});

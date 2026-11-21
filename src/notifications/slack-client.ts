/**
 * Slack API error classification.
 */
export type SlackErrorCategory =
  | "AUTH_ERROR"
  | "PERMISSION_ERROR"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "SERVER_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "UNKNOWN";

/**
 * Structured error thrown on Slack Web API failures.
 * Guarantees never to expose raw tokens or authorization headers in error messages.
 */
export class SlackApiError extends Error {
  constructor(
    message: string,
    public readonly slackErrorCode: string,
    public readonly statusCode: number,
    public readonly category: SlackErrorCategory,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "SlackApiError";
  }

  get isTransient(): boolean {
    return (
      this.category === "RATE_LIMITED" ||
      this.category === "SERVER_ERROR" ||
      this.category === "TIMEOUT" ||
      this.category === "NETWORK_ERROR"
    );
  }
}

export interface SlackClientOptions {
  botToken: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: typeof fetch;
}

export interface SlackAuthTestResult {
  ok: boolean;
  url: string;
  team: string;
  user: string;
  teamId: string;
  userId: string;
  botId?: string;
}

export interface ISlackApiClient {
  authTest(): Promise<SlackAuthTestResult>;
  openConversation(slackUserId: string): Promise<string>;
  postMessage(
    channelId: string,
    message: { text: string; blocks?: Array<Record<string, unknown>> }
  ): Promise<{ channel: string; ts: string }>;
}

const PERMANENT_SLACK_ERRORS: Record<string, SlackErrorCategory> = {
  invalid_auth: "AUTH_ERROR",
  not_authed: "AUTH_ERROR",
  account_inactive: "AUTH_ERROR",
  token_revoked: "AUTH_ERROR",
  token_expired: "AUTH_ERROR",
  missing_scope: "PERMISSION_ERROR",
  not_in_channel: "PERMISSION_ERROR",
  is_archived: "PERMISSION_ERROR",
  restricted_action: "PERMISSION_ERROR",
  user_not_found: "NOT_FOUND",
  user_not_visible: "NOT_FOUND",
  channel_not_found: "NOT_FOUND",
};

/**
 * Production-ready Slack Web API client using native fetch.
 *
 * Implements:
 * - conversations.open (open DM channel with user)
 * - chat.postMessage (post notification to channel)
 * - Strict verification of `ok === true`
 * - Transient retry with bounded exponential backoff
 * - Respect for HTTP 429 and Retry-After header
 * - AbortController timeout protection
 * - Zero token exposure in messages or stack traces
 */
export class SlackApiClient implements ISlackApiClient {
  private readonly botToken: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: SlackClientOptions) {
    if (!options.botToken || options.botToken.trim() === "") {
      throw new SlackApiError(
        "SLACK_BOT_TOKEN must be non-empty and provided.",
        "missing_bot_token",
        400,
        "AUTH_ERROR"
      );
    }

    this.botToken = options.botToken.trim();
    this.baseUrl = (options.baseUrl ?? "https://slack.com/api").replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.maxRetries = options.maxRetries ?? 2;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  /**
   * Tests authentication credentials with Slack (POST /api/auth.test).
   * Returns bot identity and workspace metadata.
   */
  async authTest(): Promise<SlackAuthTestResult> {
    const res = await this.executeWithRetry<{
      ok: boolean;
      url: string;
      team: string;
      user: string;
      team_id: string;
      user_id: string;
      bot_id?: string;
    }>("/auth.test", {});

    return {
      ok: res.ok,
      url: res.url,
      team: res.team,
      user: res.user,
      teamId: res.team_id,
      userId: res.user_id,
      botId: res.bot_id,
    };
  }

  /**
   * Opens a direct message conversation with a Slack user (POST /api/conversations.open).
   * Returns the Slack DM channel ID (e.g. "D0123456789").
   */
  async openConversation(slackUserId: string): Promise<string> {
    if (!slackUserId || slackUserId.trim() === "") {
      throw new SlackApiError(
        "Slack user ID must be provided to open a conversation.",
        "user_not_found",
        400,
        "NOT_FOUND"
      );
    }

    const res = await this.executeWithRetry<{
      channel?: { id?: string };
    }>("/conversations.open", {
      users: slackUserId.trim(),
    });

    const channelId = res.channel?.id;
    if (!channelId) {
      throw new SlackApiError(
        "Slack conversations.open succeeded but returned no channel ID.",
        "missing_channel_id",
        200,
        "UNKNOWN"
      );
    }

    return channelId;
  }

  /**
   * Posts a chat message to a Slack channel (POST /api/chat.postMessage).
   * Returns channel and message timestamp (ts).
   */
  async postMessage(
    channelId: string,
    message: { text: string; blocks?: Array<Record<string, unknown>> }
  ): Promise<{ channel: string; ts: string }> {
    if (!channelId || channelId.trim() === "") {
      throw new SlackApiError(
        "Channel ID must be provided to post a message.",
        "channel_not_found",
        400,
        "NOT_FOUND"
      );
    }

    const payload: Record<string, unknown> = {
      channel: channelId.trim(),
      text: message.text,
    };

    if (Array.isArray(message.blocks) && message.blocks.length > 0) {
      payload.blocks = message.blocks;
    }

    const res = await this.executeWithRetry<{
      channel?: string;
      ts?: string;
    }>("/chat.postMessage", payload);

    return {
      channel: res.channel ?? channelId,
      ts: res.ts ?? "",
    };
  }

  private async executeWithRetry<T>(
    endpoint: string,
    body: Record<string, unknown>
  ): Promise<T> {
    let attempt = 0;
    const url = `${this.baseUrl}${endpoint}`;

    while (attempt <= this.maxRetries) {
      attempt++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchFn(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.botToken}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        clearTimeout(timer);

        // Handle HTTP 429 Rate Limited explicitly
        if (response.status === 429) {
          const retryAfterHeader = response.headers.get("Retry-After");
          const retryAfter = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 1;

          if (attempt <= this.maxRetries) {
            const backoffMs = Math.min((retryAfter || 1) * 1000, 5000);
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
            continue;
          }

          throw new SlackApiError(
            `Slack API rate limit exceeded (HTTP 429 on ${endpoint}).`,
            "rate_limited",
            429,
            "RATE_LIMITED",
            retryAfter
          );
        }

        // Handle HTTP 5xx Server Errors
        if (response.status >= 500) {
          if (attempt <= this.maxRetries) {
            const backoffMs = Math.min(200 * Math.pow(2, attempt - 1), 2000);
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
            continue;
          }

          throw new SlackApiError(
            `Slack server error (HTTP ${response.status} on ${endpoint}).`,
            `http_${response.status}`,
            response.status,
            "SERVER_ERROR"
          );
        }

        // Parse JSON response (Slack always responds in JSON)
        let data: any;
        try {
          data = await response.json();
        } catch {
          throw new SlackApiError(
            `Failed to parse Slack response as JSON on ${endpoint} (HTTP ${response.status}).`,
            "invalid_json_response",
            response.status,
            "SERVER_ERROR"
          );
        }

        // Verify Slack JSON `ok === true`
        if (!data || data.ok !== true) {
          const errorCode = String(data?.error ?? "unknown_slack_error");
          const category = PERMANENT_SLACK_ERRORS[errorCode] ?? (errorCode === "ratelimited" ? "RATE_LIMITED" : "UNKNOWN");

          if (errorCode === "ratelimited" && attempt <= this.maxRetries) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }

          throw new SlackApiError(
            `Slack API error on ${endpoint}: ${errorCode}`,
            errorCode,
            response.status,
            category
          );
        }

        return data as T;
      } catch (err: unknown) {
        clearTimeout(timer);

        if (err instanceof SlackApiError) {
          // If error is not transient, do not retry
          if (!err.isTransient || attempt > this.maxRetries) {
            throw err;
          }
          const backoffMs = Math.min(200 * Math.pow(2, attempt - 1), 2000);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }

        if (
          (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) ||
          controller.signal.aborted
        ) {
          if (attempt <= this.maxRetries) {
            const backoffMs = Math.min(200 * Math.pow(2, attempt - 1), 2000);
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
            continue;
          }

          throw new SlackApiError(
            `Slack request timed out after ${this.timeoutMs}ms on ${endpoint}.`,
            "timeout",
            408,
            "TIMEOUT"
          );
        }

        // Network error
        if (attempt <= this.maxRetries) {
          const backoffMs = Math.min(200 * Math.pow(2, attempt - 1), 2000);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }

        throw new SlackApiError(
          `Slack network request failed on ${endpoint}: ${err instanceof Error ? err.message : String(err)}`,
          "network_error",
          0,
          "NETWORK_ERROR"
        );
      }
    }

    throw new SlackApiError(
      `Slack API request exhausted retries on ${endpoint}.`,
      "retries_exhausted",
      0,
      "SERVER_ERROR"
    );
  }
}

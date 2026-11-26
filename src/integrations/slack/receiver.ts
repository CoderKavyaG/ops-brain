import { SlackSignatureVerifier } from "./signature-verifier.js";
import type { SlackInteractionHandler, SlackInteractionResponse } from "./interaction-handler.js";
import type {
  SlackVerifiedRequest,
  SlackInteractivePayload,
} from "../../contracts/slack-interaction.js";

export interface HttpRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  clientIp?: string;
  nowMs?: number;
}

export interface HttpResponse {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}

export interface SlackInteractionReceiverOptions {
  signingSecret: string;
  toleranceSeconds?: number;
  maxBodySizeBytes?: number;
  asyncExecution?: boolean;
}

/**
 * HTTP endpoint receiver for Slack interactive webhooks.
 *
 * Responsibilities:
 * 1. Enforce payload size limits before running crypto verification.
 * 2. Validate Content-Type header (application/x-www-form-urlencoded or application/json).
 * 3. Enforce Slack HMAC-SHA256 signature verification over raw request body.
 * 4. Safe extraction of Slack Block Kit interaction payload (x-www-form-urlencoded or JSON).
 * 5. Dispatch to SlackInteractionHandler and fast acknowledgement generation (< 3000ms).
 * 6. Complete isolation and zero secret leakage.
 */
export class SlackInteractionReceiver {
  private readonly signingSecret: string;
  private readonly toleranceSeconds: number;
  private readonly maxBodySizeBytes: number;
  private readonly asyncExecution: boolean;

  constructor(
    private readonly handler: SlackInteractionHandler,
    options: SlackInteractionReceiverOptions
  ) {
    this.signingSecret = options.signingSecret;
    this.toleranceSeconds = options.toleranceSeconds ?? 300;
    this.maxBodySizeBytes = options.maxBodySizeBytes ?? 256 * 1024; // 256 KB default limit
    this.asyncExecution = options.asyncExecution ?? true;
  }

  /**
   * Process an inbound HTTP request from Slack.
   */
  async handleRequest(req: HttpRequest): Promise<HttpResponse> {
    // 0. Payload Size Limit Guard
    if (Buffer.byteLength(req.rawBody ?? "", "utf8") > this.maxBodySizeBytes) {
      return {
        statusCode: 413,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Payload Too Large",
          message: `Request body exceeds maximum allowed size of ${this.maxBodySizeBytes} bytes.`,
        }),
      };
    }

    // 1. Content-Type Validation (SEC-M4.1-106)
    const rawContentType = (req.headers["content-type"] ?? req.headers["Content-Type"]) as string | undefined;
    if (rawContentType !== undefined) {
      const normalizedType = rawContentType.split(";")[0].trim().toLowerCase();
      if (normalizedType !== "application/x-www-form-urlencoded" && normalizedType !== "application/json") {
        return {
          statusCode: 415,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            error: "Unsupported Media Type",
            message: `Content-Type '${rawContentType}' is not supported. Expected 'application/x-www-form-urlencoded' or 'application/json'.`,
          }),
        };
      }
    }

    // 2. Signature Verification
    const verification = SlackSignatureVerifier.verify({
      signingSecret: this.signingSecret,
      rawBody: req.rawBody,
      headers: req.headers,
      toleranceSeconds: this.toleranceSeconds,
      nowMs: req.nowMs,
    });

    if (!verification.isValid) {
      return {
        statusCode: 401,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Unauthorized",
          code: verification.errorCode ?? "SIGNATURE_MISMATCH",
          message: verification.error ?? "Invalid request signature.",
        }),
      };
    }

    // 2. Parse Payload
    let payload: SlackInteractivePayload;
    try {
      payload = this.parsePayload(req.rawBody);
    } catch (err) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Bad Request",
          message: "Failed to parse Slack interactive payload: " + (err instanceof Error ? err.message : String(err)),
        }),
      };
    }

    // 3. Extract Block Actions
    if (!payload || !payload.team || !payload.team.id || !payload.user || !payload.user.id) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Bad Request",
          message: "Invalid Slack interactive payload: missing team or user identity.",
        }),
      };
    }

    const actions = payload.actions;
    if (!actions || !Array.isArray(actions) || actions.length === 0) {
      return {
        statusCode: 400,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Bad Request",
          message: "No action found in payload.",
        }),
      };
    }

    const primaryAction = actions[0];
    let actionValue: Record<string, unknown> = {};

    if (primaryAction.value) {
      try {
        actionValue = JSON.parse(primaryAction.value);
      } catch {
        actionValue = { rawValue: primaryAction.value };
      }
    }

    const verifiedRequest: SlackVerifiedRequest = {
      workspaceId: payload.team.id,
      slackUserId: payload.user.id,
      channelId: payload.channel?.id ?? "",
      messageTs: payload.message?.ts ?? "",
      actionId: primaryAction.action_id,
      actionValue,
      triggerId: payload.trigger_id,
      responseUrl: payload.response_url,
      rawPayload: payload,
    };

    // 4. Dispatch to Interaction Handler
    try {
      const result: SlackInteractionResponse = await this.handler.handleInteraction(
        verifiedRequest,
        { asyncExecution: this.asyncExecution }
      );
      return {
        statusCode: result.statusCode,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(result.message ?? { ok: true }),
      };
    } catch (err) {
      return {
        statusCode: 500,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          error: "Internal Server Error",
          message: "Unexpected error handling interaction: " + (err instanceof Error ? err.message : String(err)),
        }),
      };
    }
  }

  /**
   * Helper to parse raw request body from Slack.
   * Slack interactive payloads are submitted as application/x-www-form-urlencoded
   * with a parameter named 'payload', or directly as JSON.
   */
  private parsePayload(rawBody: string): SlackInteractivePayload {
    const trimmed = rawBody.trim();
    if (!trimmed) {
      throw new Error("Empty request body.");
    }

    // Direct JSON
    if (trimmed.startsWith("{")) {
      return JSON.parse(trimmed) as SlackInteractivePayload;
    }

    // Form URL encoded (payload=<encoded json>)
    const params = new URLSearchParams(trimmed);
    const payloadParam = params.get("payload");
    if (payloadParam) {
      return JSON.parse(payloadParam) as SlackInteractivePayload;
    }

    throw new Error("Missing 'payload' parameter in url-encoded body.");
  }
}

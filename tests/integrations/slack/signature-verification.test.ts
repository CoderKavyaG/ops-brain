import { describe, it, expect, beforeEach } from "vitest";
import crypto from "crypto";
import { SlackSignatureVerifier } from "../../../src/integrations/slack/signature-verifier.js";

function generateSlackSignature(
  signingSecret: string,
  timestamp: number | string,
  body: string
): string {
  const sigBasestring = `v0:${timestamp}:${body}`;
  const hash = crypto
    .createHmac("sha256", signingSecret)
    .update(sigBasestring, "utf8")
    .digest("hex");
  return `v0=${hash}`;
}

describe("SlackSignatureVerifier (HMAC-SHA256 Protocol v0)", () => {
  const secret = "8f742231b10e8888abcd999900001111";
  const rawBody = JSON.stringify({ type: "block_actions", user: { id: "U123" } });
  const baseNowMs = 1700000000000;
  const currentTimestampSec = Math.floor(baseNowMs / 1000);

  beforeEach(() => {
    SlackSignatureVerifier.clearCache();
  });

  it("successfully verifies a valid request signature within the tolerance window", () => {
    const signature = generateSlackSignature(secret, currentTimestampSec, rawBody);
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": signature,
        "x-slack-request-timestamp": String(currentTimestampSec),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(true);
    expect(outcome.error).toBeUndefined();
  });

  it("rejects request when headers are missing", () => {
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {},
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.errorCode).toBe("MISSING_HEADERS");
  });

  it("rejects request when timestamp is older than tolerance window (> 300s)", () => {
    const oldTimestamp = currentTimestampSec - 301;
    const signature = generateSlackSignature(secret, oldTimestamp, rawBody);
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": signature,
        "x-slack-request-timestamp": String(oldTimestamp),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.errorCode).toBe("TIMESTAMP_OUT_OF_RANGE");
  });

  it("rejects request when timestamp is too far in future (> 300s)", () => {
    const futureTimestamp = currentTimestampSec + 301;
    const signature = generateSlackSignature(secret, futureTimestamp, rawBody);
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": signature,
        "x-slack-request-timestamp": String(futureTimestamp),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.errorCode).toBe("TIMESTAMP_OUT_OF_RANGE");
  });

  it("rejects request when timestamp is not a valid integer", () => {
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": "v0=dummy",
        "x-slack-request-timestamp": "not-a-number",
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.errorCode).toBe("INVALID_TIMESTAMP");
  });

  it("rejects request when signature format is malformed (no v0= prefix)", () => {
    const hashWithoutPrefix = crypto
      .createHmac("sha256", secret)
      .update(`v0:${currentTimestampSec}:${rawBody}`, "utf8")
      .digest("hex");

    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": hashWithoutPrefix,
        "x-slack-request-timestamp": String(currentTimestampSec),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.errorCode).toBe("MALFORMED_SIGNATURE");
  });

  it("rejects request when body has been tampered with", () => {
    const signature = generateSlackSignature(secret, currentTimestampSec, rawBody);
    const tamperedBody = rawBody + " "; // slight alteration
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody: tamperedBody,
      headers: {
        "x-slack-signature": signature,
        "x-slack-request-timestamp": String(currentTimestampSec),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.errorCode).toBe("SIGNATURE_MISMATCH");
  });

  it("allows legitimate Slack retries with identical signature to pass cryptographic verification", () => {
    const signature = generateSlackSignature(secret, currentTimestampSec, rawBody);

    // First attempt succeeds
    const firstOutcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": signature,
        "x-slack-request-timestamp": String(currentTimestampSec),
      },
      nowMs: baseNowMs,
    });
    expect(firstOutcome.isValid).toBe(true);

    // Legitimate Slack retry with identical valid signature passes cryptographic check
    // (application-level idempotency in SQLite slack_interactions handles deduplication)
    const secondOutcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "x-slack-signature": signature,
        "x-slack-request-timestamp": String(currentTimestampSec),
      },
      nowMs: baseNowMs + 1000,
    });
    expect(secondOutcome.isValid).toBe(true);
    expect(secondOutcome.error).toBeUndefined();
  });

  it("never leaks secret or raw payload into error messages", () => {
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody: "super-secret-body-content",
      headers: {
        "x-slack-signature": "v0=invalidhash",
        "x-slack-request-timestamp": String(currentTimestampSec),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(false);
    expect(outcome.error).not.toContain(secret);
    expect(outcome.error).not.toContain("super-secret-body-content");
  });

  it("supports case-insensitive header extraction", () => {
    const signature = generateSlackSignature(secret, currentTimestampSec, rawBody);
    const outcome = SlackSignatureVerifier.verify({
      signingSecret: secret,
      rawBody,
      headers: {
        "X-Slack-Signature": signature,
        "X-SLACK-REQUEST-TIMESTAMP": String(currentTimestampSec),
      },
      nowMs: baseNowMs,
    });

    expect(outcome.isValid).toBe(true);
  });
});

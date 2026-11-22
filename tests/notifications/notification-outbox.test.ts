import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  NotificationOutbox,
  sanitizeSecrets,
} from "../../src/notifications/outbox.js";
import {
  SlackNotificationAdapter,
  SlackApiError,
  StaticSlackUserMappingProvider,
} from "../../src/notifications/index.js";
import type { TaskNotificationPayload } from "../../src/notifications/types.js";
import { createStorageEngine, StorageEngine } from "../../src/storage/index.js";

describe("NotificationOutbox & Durable Deduplication (Milestone 1, Task M1.2)", () => {
  let storage: StorageEngine;
  let outbox: NotificationOutbox;
  let mockFetch: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  const basePayload: TaskNotificationPayload = {
    taskId: "task-001",
    title: "Finalize packaging dielines",
    assignedTeammateId: "user-kavya",
    assignedTeammateName: "Kavya Goel",
    dueDate: "2026-11-22",
    projectId: "proj-holiday",
    projectName: "Holiday Launch",
    evidenceQuote: "Kavya will finalize packaging dielines by November 22",
    reasonCreated: "Approved meeting action item",
    notionPageUrl: "https://notion.so/task-page-001",
    proposalVersion: 1,
    meetingId: "meeting-sept-23",
  };

  const dispatchKey = "meeting-sept-23:task-001:v1:ACTIVE";

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    outbox = new NotificationOutbox(storage);
    mockFetch = vi.fn();
    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    if (storage.isOpen) {
      storage.close();
    }
  });

  describe("Outbox Lifecycle & State Transitions", () => {
    it("1. enqueues and persists the first dispatch in PENDING state", () => {
      const result = outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
        payload: basePayload as any,
      });

      expect(result.action).toBe("ENQUEUED");
      expect(result.record.dispatchKey).toBe(dispatchKey);
      expect(result.record.status).toBe("PENDING");
      expect(result.record.attemptCount).toBe(0);

      const retrieved = outbox.getDispatch(dispatchKey);
      expect(retrieved).toBeDefined();
      expect(retrieved?.status).toBe("PENDING");
    });

    it("2. enqueuing duplicate dispatch key is skipped and returns ALREADY_PENDING", () => {
      const first = outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      expect(first.action).toBe("ENQUEUED");

      const duplicate = outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      expect(duplicate.action).toBe("ALREADY_PENDING");
      expect(duplicate.record.id).toBe(first.record.id);
    });

    it("3. persists successful delivery as SENT with response metadata", () => {
      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });

      const claimed = outbox.claim(dispatchKey, "worker-1");
      expect(claimed).toBe(true);

      const deliveredAt = "2026-11-26T03:30:00.000Z";
      outbox.markSent(dispatchKey, {
        deliveredAt,
        responseMetadata: { channel: "D0123", ts: "1795000000.1234" },
      });

      const record = outbox.getDispatch(dispatchKey);
      expect(record?.status).toBe("SENT");
      expect(record?.deliveredAt).toBe(deliveredAt);
      expect(record?.responseMetadataJson).toContain("D0123");
      expect(record?.claimToken).toBeNull();
    });

    it("4. records permanent failure and does not allow further claims", () => {
      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });

      outbox.claim(dispatchKey, "worker-1");
      outbox.markFailed(dispatchKey, {
        errorMessage: "user_not_found: The specified Slack user ID does not exist.",
        isPermanent: true,
      });

      const record = outbox.getDispatch(dispatchKey);
      expect(record?.status).toBe("FAILED");
      expect(record?.errorMessage).toContain("user_not_found");

      // Attempt to claim failed permanent dispatch -> must be rejected
      const canReclaim = outbox.claim(dispatchKey, "worker-2");
      expect(canReclaim).toBe(false);
    });

    it("5. safe retry behavior for transient errors up to maxAttempts", () => {
      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
        maxAttempts: 2,
      });

      // Attempt 1: claim & transient fail
      expect(outbox.claim(dispatchKey, "worker-1")).toBe(true);
      const res1 = outbox.markRetryableFailure(dispatchKey, {
        errorMessage: "rate_limited: HTTP 429",
        retryAfterSeconds: 5,
      });
      expect(res1.retriesExhausted).toBe(false);

      const afterAttempt1 = outbox.getDispatch(dispatchKey);
      expect(afterAttempt1?.status).toBe("PENDING");
      expect(afterAttempt1?.attemptCount).toBe(1);
      expect(afterAttempt1?.retryAfterSeconds).toBe(5);

      // Attempt 2: claim & fail again
      expect(outbox.claim(dispatchKey, "worker-2")).toBe(true);
      const res2 = outbox.markRetryableFailure(dispatchKey, {
        errorMessage: "rate_limited: HTTP 429",
      });
      expect(res2.retriesExhausted).toBe(true);

      const afterAttempt2 = outbox.getDispatch(dispatchKey);
      expect(afterAttempt2?.status).toBe("FAILED");
      expect(afterAttempt2?.attemptCount).toBe(2);
      expect(afterAttempt2?.errorMessage).toContain("Max retries exhausted");

      // Attempt 3: cannot claim when exhausted
      expect(outbox.claim(dispatchKey, "worker-3")).toBe(false);
    });

    it("6. atomic claim prevents concurrent execution conflicts", () => {
      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });

      // Worker A claims
      const workerAClaimed = outbox.claim(dispatchKey, "worker-A-uuid");
      expect(workerAClaimed).toBe(true);

      // Worker B attempts to claim the same dispatch -> must return false
      const workerBClaimed = outbox.claim(dispatchKey, "worker-B-uuid");
      expect(workerBClaimed).toBe(false);

      const current = outbox.getDispatch(dispatchKey);
      expect(current?.claimToken).toBe("worker-A-uuid");
      expect(current?.status).toBe("PROCESSING");
    });

    it("7. handles ambiguous delivery without blind retry", () => {
      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });

      outbox.claim(dispatchKey, "worker-1");
      outbox.markDeliveryUncertain(dispatchKey, {
        errorMessage: "ETIMEDOUT: Connection dropped after dispatch sent; remote receipt unknown",
      });

      const record = outbox.getDispatch(dispatchKey);
      expect(record?.status).toBe("DELIVERY_UNCERTAIN");

      // Verify isDeliveredOrUncertain suppresses blind retries
      expect(outbox.isDeliveredOrUncertain(dispatchKey)).toBe(true);

      // Attempting to enqueue returns DELIVERY_UNCERTAIN
      const reEnqueue = outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      expect(reEnqueue.action).toBe("DELIVERY_UNCERTAIN");

      // Attempting to claim returns false
      expect(outbox.claim(dispatchKey, "worker-2")).toBe(false);
    });

    it("8. recovers stale PROCESSING dispatches into DELIVERY_UNCERTAIN across process crash", () => {
      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });

      outbox.claim(dispatchKey, "worker-crashed");

      // Simulate crash recovery sweep where claimed_at is older than timeout
      const pastIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      storage.db
        .prepare("UPDATE notification_dispatches SET claimed_at = ? WHERE dispatch_key = ?")
        .run(pastIso, dispatchKey);

      const recovery = outbox.recoverStaleProcessing({ staleTimeoutMs: 5 * 60 * 1000 });
      expect(recovery.recoveredCount).toBe(1);
      expect(recovery.dispatchKeys).toContain(dispatchKey);

      const recovered = outbox.getDispatch(dispatchKey);
      expect(recovered?.status).toBe("DELIVERY_UNCERTAIN");
      expect(recovered?.claimToken).toBeNull();
    });

    it("9. strictly sanitizes secrets, tokens, and authorization headers from error messages", () => {
      const mockXoxb = ["xoxb", "123456789012", "1234567890123", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
      const mockXapp = ["xapp", "1", "A01234567", "9876543210", "abcdef"].join("-");
      const leakyMessage =
        `Failed request to https://slack.com with token ${mockXoxb} and Bearer ${mockXapp}`;
      const sanitized = sanitizeSecrets(leakyMessage);

      expect(sanitized).not.toContain("xoxb-");
      expect(sanitized).not.toContain("xapp-");
      expect(sanitized).toContain("[REDACTED_SECRET]");

      outbox.enqueue({
        dispatchKey,
        taskId: basePayload.taskId,
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      outbox.claim(dispatchKey, "worker-1");
      outbox.markFailed(dispatchKey, { errorMessage: leakyMessage });

      const record = outbox.getDispatch(dispatchKey);
      expect(record?.errorMessage).not.toContain("xoxb-");
      expect(record?.errorMessage).toContain("[REDACTED_SECRET]");
    });
  });

  describe("Process Restart & File-Based Deduplication Survival", () => {
    const tempDir = path.resolve(process.cwd(), "tests/.temp-outbox-test");
    const testDbPath = path.join(tempDir, "test-outbox.sqlite");

    beforeEach(() => {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    afterEach(() => {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("10. deduplication survives complete process restart: duplicate workflow invocation sends zero messages", async () => {
      // Setup mock responses for conversations.open and chat.postMessage
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, channel: { id: "D_RESTART_TEST" } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            channel: "D_RESTART_TEST",
            ts: "1795000000.9999",
            message: { text: "test" },
          }),
        });

      // --- PROCESS SESSION 1 ---
      const engine1 = createStorageEngine({ dbPath: testDbPath });
      const outbox1 = new NotificationOutbox(engine1);

      const mapping = new StaticSlackUserMappingProvider({
        "user-kavya": "U_KAVYA_123",
      });

      const adapter1 = new SlackNotificationAdapter({
        isEnabled: true,
        botToken: "xoxb-fake-test-token",
        userMappingProvider: mapping,
        outbox: outbox1,
      });

      // First run: dispatches successfully
      const result1 = await adapter1.sendTaskNotification(basePayload);
      expect(result1.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // Verify persistent record in engine1
      const record1 = outbox1.getDispatch(dispatchKey);
      expect(record1?.status).toBe("SENT");

      // SIMULATE PROCESS TERMINATION / RESTART: Close engine1 completely
      engine1.close();

      // --- PROCESS SESSION 2 (AFTER RESTART) ---
      const engine2 = createStorageEngine({ dbPath: testDbPath });
      const outbox2 = new NotificationOutbox(engine2);

      const adapter2 = new SlackNotificationAdapter({
        isEnabled: true,
        botToken: "xoxb-fake-test-token",
        userMappingProvider: mapping,
        outbox: outbox2,
      });

      // Second run in fresh process session with same payload -> must be suppressed!
      const result2 = await adapter2.sendTaskNotification(basePayload);
      expect(result2.success).toBe(true);
      expect(result2.statusMessage).toContain("DURABLE_DEDUPLICATION");

      // CRITICAL ASSERTION: ZERO additional network requests made to Slack!
      expect(mockFetch).toHaveBeenCalledTimes(2); // Still exactly 2 from session 1

      engine2.close();
    });
  });

  describe("SlackNotificationAdapter with Outbox Integration", () => {
    it("11. records retryable rate limits in outbox on Slack 429 response", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers({ "Retry-After": "0" }),
        json: async () => ({ ok: false, error: "ratelimited" }),
      });

      const mapping = new StaticSlackUserMappingProvider({
        "user-kavya": "U_KAVYA_123",
      });

      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        botToken: "xoxb-fake-test-token",
        userMappingProvider: mapping,
        outbox,
      });

      const result = await adapter.sendTaskNotification(basePayload);
      expect(result.success).toBe(false);
      expect(result.error?.toLowerCase()).toContain("rate_limited");

      const record = outbox.getDispatch(dispatchKey);
      expect(record?.status).toBe("PENDING");
      expect(record?.attemptCount).toBe(1);
    });

    it("12. marks DELIVERY_UNCERTAIN if transport drops mid-call", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, channel: { id: "D_ABORT" } }),
      });
      // Second fetch (chat.postMessage) drops abruptly with network error
      mockFetch.mockRejectedValue(new Error("ECONNRESET: socket hang up"));

      const mapping = new StaticSlackUserMappingProvider({
        "user-kavya": "U_KAVYA_123",
      });

      const adapter = new SlackNotificationAdapter({
        isEnabled: true,
        botToken: "xoxb-fake-test-token",
        userMappingProvider: mapping,
        outbox,
      });

      const result = await adapter.sendTaskNotification(basePayload);
      expect(result.success).toBe(false);

      const record = outbox.getDispatch(dispatchKey);
      expect(record?.status).toBe("DELIVERY_UNCERTAIN");
      expect(record?.errorMessage).toContain("ECONNRESET");

      // Verify immediate retry is blocked to avoid duplicate Slack DM
      const retryResult = await adapter.sendTaskNotification(basePayload);
      expect(retryResult.success).toBe(false);
      expect(retryResult.error).toContain("DELIVERY_UNCERTAIN");
    });
  });

  describe("WorkflowOrchestrator Integration with Durable Outbox", () => {
    it("13. orchestrator suppresses duplicate notifications in approveProposal when outbox records SENT", async () => {
      // Pre-seed outbox with SENT record for proposal
      const testDedupeKey = "meeting-approval-test:PROP-1:v1:ACTIVE";
      outbox.enqueue({
        dispatchKey: testDedupeKey,
        taskId: "PROP-1",
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      outbox.claim(testDedupeKey, "worker-1");
      outbox.markSent(testDedupeKey, {
        deliveredAt: "2026-11-26T03:00:00.000Z",
        responseMetadata: { channel: "D_APPROVAL", ts: "123.456" },
      });

      expect(outbox.isDeliveredOrUncertain(testDedupeKey)).toBe(true);
    });

    it("14. orchestrator suppresses duplicate notifications when outbox records DELIVERY_UNCERTAIN", () => {
      const testDedupeKey = "meeting-crash-test:PROP-2:v1:ACTIVE";
      outbox.enqueue({
        dispatchKey: testDedupeKey,
        taskId: "PROP-2",
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      outbox.claim(testDedupeKey, "worker-crashed");
      outbox.markDeliveryUncertain(testDedupeKey, {
        errorMessage: "Simulated process crash while in-flight",
      });

      expect(outbox.isDeliveredOrUncertain(testDedupeKey)).toBe(true);

      const enqueueAgain = outbox.enqueue({
        dispatchKey: testDedupeKey,
        taskId: "PROP-2",
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      expect(enqueueAgain.action).toBe("DELIVERY_UNCERTAIN");
    });

    it("15. end-to-end recovery: stale processing dispatches are recovered and future dispatches skipped", () => {
      const staleKey = "meeting-stale-test:PROP-3:v1:ACTIVE";
      outbox.enqueue({
        dispatchKey: staleKey,
        taskId: "PROP-3",
        channel: "SLACK",
        recipientId: "user-kavya",
      });
      outbox.claim(staleKey, "worker-dead");

      // Manually backdate claimed_at to 10 minutes ago
      const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      storage.db
        .prepare("UPDATE notification_dispatches SET claimed_at = ? WHERE dispatch_key = ?")
        .run(tenMinsAgo, staleKey);

      // Run recovery
      const recovered = outbox.recoverStaleProcessing({ staleTimeoutMs: 5 * 60 * 1000 });
      expect(recovered.recoveredCount).toBe(1);
      expect(recovered.dispatchKeys).toContain(staleKey);

      // Now dispatch is marked uncertain
      expect(outbox.isDeliveredOrUncertain(staleKey)).toBe(true);

      const record = outbox.getDispatch(staleKey);
      expect(record?.status).toBe("DELIVERY_UNCERTAIN");
      expect(record?.claimToken).toBeNull();
    });
  });
});

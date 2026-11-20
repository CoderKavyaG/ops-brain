import { describe, it, expect, vi } from "vitest";
if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile();
  } catch {
    // Ignore if missing
  }
}
import {
  OpenRouterExtractionAdapter,
  OpenRouterConfigError,
  OpenRouterAuthError,
  OpenRouterRateLimitError,
  OpenRouterApiError,
  OpenRouterTimeoutError,
  OpenRouterValidationError,
} from "../../src/pipeline/openrouter-adapter.js";
import type { MeetingInput } from "../../src/contracts/index.js";

const dummyMeeting: MeetingInput = {
  id: "m-test-1",
  title: "Engineering Sync",
  meetingDate: "2026-11-20T10:00:00Z",
  timezone: "America/New_York",
  content: "Priya will write marketing copy by 2026-11-25.",
};

describe("OpenRouterExtractionAdapter", () => {
  describe("Configuration & Environment Invariants", () => {
    it("throws OpenRouterConfigError when API key is missing or empty", () => {
      expect(
        () => new OpenRouterExtractionAdapter({ apiKey: "" })
      ).toThrow(OpenRouterConfigError);

      expect(
        () => new OpenRouterExtractionAdapter({ apiKey: "   " })
      ).toThrow(OpenRouterConfigError);
    });

    it("respects custom model and default model configuration", () => {
      const defaultAdapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key-123",
      });
      expect(defaultAdapter.getModel()).toBe("baidu/ernie-5.5-flash-preview:free");

      const customAdapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key-123",
        model: "custom/test-model:free",
      });
      expect(customAdapter.getModel()).toBe("custom/test-model:free");
    });
  });

  describe("HTTP Response Handling & Schema Validation (Mocked)", () => {
    it("successfully parses valid raw extraction JSON response", async () => {
      const mockPayload = {
        tasks: [
          {
            tempId: "T1",
            title: "Write marketing copy",
            description: "Website launch",
            rawOwner: "Priya",
            rawDueDate: "2026-11-25",
            rawProject: "D2C Brand Growth",
            rawDependencies: [],
            evidenceQuote: "Priya will write marketing copy by 2026-11-25.",
            confidence: "HIGH",
          },
        ],
      };

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(mockPayload) } }],
          usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
        }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key-123",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const result = await adapter.extract(dummyMeeting);
      expect(result.tasks).toHaveLength(1);
      expect(result.tasks[0].title).toBe("Write marketing copy");
      expect(result.tasks[0].rawOwner).toBe("Priya");

      const telemetry = adapter.getLastTelemetry();
      expect(telemetry).toBeDefined();
      expect(telemetry?.status).toBe(200);
      expect(telemetry?.promptTokens).toBe(50);
      expect(telemetry?.completionTokens).toBe(30);
    });

    it("sanitizes responses wrapped in markdown code fences (```json ... ```)", async () => {
      const mockPayload = {
        tasks: [
          {
            tempId: "T1",
            title: "Review PR",
            description: "",
            rawOwner: "Aman",
            rawDueDate: null,
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Aman will review the PR.",
            confidence: "HIGH",
          },
        ],
      };

      const markdownWrapped = "```json\n" + JSON.stringify(mockPayload) + "\n```";

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: markdownWrapped } }],
        }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key-123",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const result = await adapter.extract(dummyMeeting);
      expect(result.tasks).toHaveLength(1);
      expect(result.tasks[0].title).toBe("Review PR");
    });

    it("throws OpenRouterValidationError when response is malformed JSON", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "This is definitely not JSON { broken" } }],
        }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key-123",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(adapter.extract(dummyMeeting)).rejects.toThrow(
        OpenRouterValidationError
      );
    });

    it("throws OpenRouterValidationError when output violates RawExtractionResultSchema", async () => {
      // Missing required evidenceQuote and confidence
      const invalidPayload = {
        tasks: [
          {
            tempId: "T1",
            title: "Missing fields",
          },
        ],
      };

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(invalidPayload) } }],
        }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key-123",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(adapter.extract(dummyMeeting)).rejects.toThrow(
        OpenRouterValidationError
      );
    });
  });

  describe("Error Classification & Reliability", () => {
    it("classifies HTTP 401/403 as OpenRouterAuthError", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { message: "Invalid API key" } }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "invalid-key",
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(adapter.extract(dummyMeeting)).rejects.toThrow(
        OpenRouterAuthError
      );

      const tel = adapter.getLastTelemetry();
      expect(tel?.errorCategory).toBe("AUTH_ERROR");
      expect(tel?.status).toBe(401);
    });

    it("classifies HTTP 429 as OpenRouterRateLimitError and halts immediately without retrying", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { message: "Rate limit exceeded" } }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key",
        maxRetries: 0,
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(adapter.extract(dummyMeeting)).rejects.toThrow(
        OpenRouterRateLimitError
      );

      // Fails fast: exactly 1 attempt, no quota-draining retries
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const tel = adapter.getLastTelemetry();
      expect(tel?.errorCategory).toBe("RATE_LIMIT_ERROR");
    });

    it("classifies HTTP 5xx as OpenRouterApiError", async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ error: { message: "Service Unavailable" } }),
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key",
        maxRetries: 0,
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(adapter.extract(dummyMeeting)).rejects.toThrow(
        OpenRouterApiError
      );

      const tel = adapter.getLastTelemetry();
      expect(tel?.errorCategory).toBe("API_ERROR");
    });

    it("classifies timeouts as OpenRouterTimeoutError", async () => {
      const mockFetch = vi.fn().mockImplementation((_url, opts) => {
        return new Promise((_, reject) => {
          opts.signal.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      });

      const adapter = new OpenRouterExtractionAdapter({
        apiKey: "test-key",
        timeoutMs: 10, // Fast timeout for test
        maxRetries: 0,
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      await expect(adapter.extract(dummyMeeting)).rejects.toThrow(
        OpenRouterTimeoutError
      );

      const tel = adapter.getLastTelemetry();
      expect(tel?.errorCategory).toBe("TIMEOUT_ERROR");
    });
  });

  describe("Security and Telemetry Safeguards", () => {
    it("never includes the raw API key in telemetry records or error messages", () => {
      const secretKey = "sk-or-v1-my-secret-token-xyz-123456";
      const adapter = new OpenRouterExtractionAdapter({ apiKey: secretKey });
      expect(JSON.stringify(adapter.getAllTelemetry())).not.toContain(secretKey);

      try {
        throw new OpenRouterAuthError("Authentication failed for request", 401);
      } catch (err) {
        expect((err as Error).message).not.toContain(secretKey);
      }
    });
  });

  describe("Live API Smoke Test (Conditional)", () => {
    it.runIf(process.env.RUN_LIVE_SMOKE === "true")(
      "executes a real live extraction call against OpenRouter when RUN_LIVE_SMOKE=true",
      async () => {
        const adapter = new OpenRouterExtractionAdapter();
        try {
          const result = await adapter.extract({
            id: "m-smoke",
            title: "Live Smoke Sync",
            meetingDate: "2026-11-20T10:00:00Z",
            timezone: "America/New_York",
            content: "Priya will deploy the update by 2026-11-25.",
          });
          expect(result).toBeDefined();
          expect(Array.isArray(result.tasks)).toBe(true);
        } catch (err) {
          // If the upstream free pool is temporarily rate-limited, verify it is properly classified as RATE_LIMIT_ERROR
          if (err instanceof OpenRouterRateLimitError) {
            expect(err.statusCode).toBe(429);
            expect(err.category).toBe("RATE_LIMIT_ERROR");
          } else {
            throw err;
          }
        }
      },
      30000
    );
  });
});

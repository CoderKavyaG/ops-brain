import type { MeetingInput, RawExtractionResult } from "../contracts/index.js";
import { RawExtractionResultSchema } from "../contracts/raw-extraction.js";
import type { IExtractionAdapter } from "./types.js";

/**
 * OpenRouter error classification taxonomy.
 */
export type OpenRouterErrorCategory =
  | "CONFIG_ERROR"
  | "AUTH_ERROR"
  | "RATE_LIMIT_ERROR"
  | "API_ERROR"
  | "TIMEOUT_ERROR"
  | "PARSE_ERROR"
  | "VALIDATION_ERROR";

/**
 * Base error for OpenRouter extraction operations.
 */
export class OpenRouterBaseError extends Error {
  constructor(
    message: string,
    public readonly category: OpenRouterErrorCategory,
    public readonly statusCode?: number,
    public readonly rawSnippet?: string
  ) {
    super(message);
    this.name = "OpenRouterBaseError";
  }
}

export class OpenRouterConfigError extends OpenRouterBaseError {
  constructor(message: string) {
    super(message, "CONFIG_ERROR");
    this.name = "OpenRouterConfigError";
  }
}

export class OpenRouterAuthError extends OpenRouterBaseError {
  constructor(message: string, statusCode: number) {
    super(message, "AUTH_ERROR", statusCode);
    this.name = "OpenRouterAuthError";
  }
}

export class OpenRouterRateLimitError extends OpenRouterBaseError {
  constructor(message: string, statusCode: number = 429) {
    super(message, "RATE_LIMIT_ERROR", statusCode);
    this.name = "OpenRouterRateLimitError";
  }
}

export class OpenRouterApiError extends OpenRouterBaseError {
  constructor(message: string, statusCode: number, snippet?: string) {
    super(message, "API_ERROR", statusCode, snippet);
    this.name = "OpenRouterApiError";
  }
}

export class OpenRouterTimeoutError extends OpenRouterBaseError {
  constructor(message: string) {
    super(message, "TIMEOUT_ERROR");
    this.name = "OpenRouterTimeoutError";
  }
}

export class OpenRouterValidationError extends OpenRouterBaseError {
  constructor(
    message: string,
    public readonly validationErrors?: unknown,
    snippet?: string
  ) {
    super(message, "VALIDATION_ERROR", undefined, snippet);
    this.name = "OpenRouterValidationError";
  }
}

/**
 * Telemetry captured for each OpenRouter invocation.
 * Guaranteed never to contain API keys or full meeting texts.
 */
export interface OpenRouterCallTelemetry {
  model: string;
  durationMs: number;
  status: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  errorCategory?: OpenRouterErrorCategory;
}

/**
 * Configuration options for OpenRouterExtractionAdapter.
 */
export interface OpenRouterAdapterOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: typeof fetch;
}

/**
 * Generates the system prompt instructing the model on extraction constraints.
 */
export function buildExtractionSystemPrompt(): string {
  return `You are Ops Brain, a rigorous meeting-to-task extraction engine for Just Sortd.
Your job is to extract actionable task commitments and decisions from meeting transcripts into structured JSON.

CRITICAL INVARIANTS:
1. Extract ONLY concrete task commitments and explicit decisions.
2. DO NOT extract rejected proposals, negated statements (e.g., "we decided NOT to do X"), speculative brainstormed ideas, or casual conversation.
3. NEVER invent information. If an owner, due date, project, or dependency is not explicitly mentioned, use null or empty array.
4. rawOwner: The verbatim name of the individual person committed to doing the task (e.g. "Priya", "Alex"). For collective responsibility mentions (e.g. "Team", "Everyone", "All", "Consensus") or when no specific individual is assigned, use null. Never guess that an unassigned or collective task belongs to the speaker, meeting organizer, or founder.
5. rawDueDate: The verbatim deadline mentioned (e.g. "by Friday", "2026-11-25", "next week", "soon"). If no deadline was mentioned, use null.
6. rawProject: The verbatim project or company goal mentioned (e.g. "Growth", "Mobile App"). If no project was mentioned, use null.
7. tempId: A temporary reference like "T1", "T2", "T3". NEVER invent permanent IDs, UUIDs, or database IDs.
8. evidenceQuote: An EXACT, verbatim quote directly from the meeting text establishing the task commitment. Never paraphrase.
9. rawDependencies: Explicit dependencies between tasks in this meeting batch.
   - taskReference: "T1", "T2", or the descriptive task title.
   - relationshipType: "DEPENDS_ON" (current task needs the target to finish first), "BLOCKS" (current task blocks target), or "RELATED_TO" (informational).
   - evidenceQuote: EXACT verbatim quote establishing the dependency.
   - CRITICAL: A task dependency MUST point ONLY to another concrete actionable task in the meeting batch.
     NEVER extract external conditions, client actions, or third-party contingencies (such as "if client signs contract", "when budget is approved") as dependencies in rawDependencies.
10. isConditional: Set to true if the commitment is contingent upon an unconfirmed external condition or future decision (e.g. "If the client signs..."). Default to false.
11. confidence: "HIGH", "MEDIUM", or "LOW". Use MEDIUM or LOW if ownership, date, or commitment is ambiguous or uncertain.

Output schema:
{
  "tasks": [
    {
      "tempId": "T1",
      "title": "Clear actionable task title",
      "description": "Optional brief description",
      "rawOwner": "Name" | null,
      "rawDueDate": "Date string" | null,
      "rawProject": "Project string" | null,
      "rawDependencies": [
        {
          "taskReference": "T1 or task title",
          "relationshipType": "DEPENDS_ON" | "BLOCKS" | "RELATED_TO",
          "evidenceQuote": "Exact verbatim quote"
        }
      ],
      "isConditional": boolean,
      "evidenceQuote": "Exact verbatim quote establishing this task",
      "confidence": "HIGH" | "MEDIUM" | "LOW"
    }
  ]
}

If the meeting contains no actionable task commitments, return {"tasks": []}.
Output ONLY the JSON object. Do not wrap in markdown or add conversational filler.`;
}

/**
 * Builds user prompt containing the meeting document.
 */
export function buildExtractionUserPrompt(meeting: MeetingInput): string {
  return `Meeting Title: ${meeting.title}
Meeting Date/Time: ${meeting.meetingDate}
Timezone: ${meeting.timezone}

Meeting Transcript / Notes:
"""
${meeting.content}
"""

Extract the task commitments from this meeting following the schema instructions.`;
}

/**
 * OpenRouter-backed extraction adapter implementing IExtractionAdapter.
 */
export class OpenRouterExtractionAdapter implements IExtractionAdapter {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly telemetryHistory: OpenRouterCallTelemetry[] = [];
  private lastRawResponse: string | null = null;

  constructor(options?: OpenRouterAdapterOptions) {
    // Attempt loading .env if available
    if (typeof process.loadEnvFile === "function") {
      try {
        process.loadEnvFile();
      } catch {
        // Safe to ignore if .env is missing
      }
    }

    const key = options?.apiKey ?? process.env.OPENROUTER_API_KEY;
    if (!key || key.trim() === "") {
      throw new OpenRouterConfigError(
        "OPENROUTER_API_KEY is not configured. Set the OPENROUTER_API_KEY environment variable or pass apiKey in options."
      );
    }
    this.apiKey = key.trim();

    this.model =
      options?.model ??
      process.env.OPENROUTER_MODEL ??
      "baidu/ernie-5.5-flash-preview:free";
    this.baseUrl = (
      options?.baseUrl ??
      process.env.OPENROUTER_BASE_URL ??
      "https://openrouter.ai/api/v1"
    ).replace(/\/$/, "");
    this.timeoutMs = options?.timeoutMs ?? 60000;
    this.maxRetries = options?.maxRetries ?? 0; // Default to 0 retries to protect free quota
    this.fetchFn = options?.fetchFn ?? globalThis.fetch;
  }

  /**
   * Returns configured model identifier.
   */
  getModel(): string {
    return this.model;
  }

  /**
   * Returns the last recorded call telemetry.
   */
  getLastTelemetry(): OpenRouterCallTelemetry | undefined {
    return this.telemetryHistory[this.telemetryHistory.length - 1];
  }

  /**
   * Returns all recorded call telemetry.
   */
  getAllTelemetry(): readonly OpenRouterCallTelemetry[] {
    return this.telemetryHistory;
  }

  /**
   * Returns the raw text of the last model response for debugging / artifacts.
   */
  getLastRawResponse(): string | null {
    return this.lastRawResponse;
  }

  /**
   * Executes meeting task extraction through OpenRouter chat completions.
   */
  async extract(meeting: MeetingInput): Promise<RawExtractionResult> {
    const systemPrompt = buildExtractionSystemPrompt();
    const userPrompt = buildExtractionUserPrompt(meeting);

    const payload = {
      model: this.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      response_format: { type: "json_object" },
      temperature: 0.0,
    };

    let attempts = 0;
    let lastError: Error | null = null;

    while (attempts <= this.maxRetries) {
      attempts++;
      const startTime = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await this.fetchFn(
          `${this.baseUrl}/chat/completions`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${this.apiKey}`,
              "Content-Type": "application/json",
              "HTTP-Referer": "https://justsortd.com",
              "X-Title": "Ops Brain",
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          }
        );

        const durationMs = Date.now() - startTime;
        clearTimeout(timer);

        // Handle HTTP Error statuses distinctly
        if (!response.ok) {
          const status = response.status;
          let errorBodyText = "";
          try {
            errorBodyText = await response.text();
          } catch {
            errorBodyText = "<unreadable response body>";
          }

          let errorMessage = `OpenRouter API error (HTTP ${status})`;
          try {
            const parsedError = JSON.parse(errorBodyText);
            if (parsedError.error?.message) {
              errorMessage = `OpenRouter: ${parsedError.error.message}`;
            }
          } catch {
            // Keep default message
          }

          if (status === 401 || status === 403) {
            this.recordTelemetry({
              model: this.model,
              durationMs,
              status,
              errorCategory: "AUTH_ERROR",
            });
            throw new OpenRouterAuthError(
              `Authentication failed (HTTP ${status}): ${errorMessage}`,
              status
            );
          }

          if (status === 429) {
            this.recordTelemetry({
              model: this.model,
              durationMs,
              status,
              errorCategory: "RATE_LIMIT_ERROR",
            });
            // Stop immediately on HTTP 429 to protect free tier quota; do not retry
            throw new OpenRouterRateLimitError(
              `OpenRouter rate limit exceeded (HTTP 429): ${errorMessage}`,
              status
            );
          }

          this.recordTelemetry({
            model: this.model,
            durationMs,
            status,
            errorCategory: "API_ERROR",
          });
          throw new OpenRouterApiError(
            `OpenRouter request failed (HTTP ${status}): ${errorMessage}`,
            status,
            errorBodyText.slice(0, 200)
          );
        }

        // Parse 200 OK response
        const data = (await response.json()) as {
          choices?: { message?: { content?: string } }[];
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
          };
        };

        const rawContent = data.choices?.[0]?.message?.content ?? "";
        this.lastRawResponse = rawContent;

        this.recordTelemetry({
          model: this.model,
          durationMs,
          status: response.status,
          promptTokens: data.usage?.prompt_tokens,
          completionTokens: data.usage?.completion_tokens,
          totalTokens: data.usage?.total_tokens,
        });

        // Parse and sanitize JSON output
        const sanitizedJson = this.sanitizeJsonString(rawContent);
        let parsedObj: unknown;
        try {
          parsedObj = JSON.parse(sanitizedJson);
        } catch (jsonErr) {
          throw new OpenRouterValidationError(
            `Failed to parse model response as JSON: ${(jsonErr as Error).message}`,
            undefined,
            rawContent.slice(0, 200)
          );
        }

        // Validate strictly against RawExtractionResultSchema
        const schemaResult = RawExtractionResultSchema.safeParse(parsedObj);
        if (!schemaResult.success) {
          throw new OpenRouterValidationError(
            `Model response failed schema validation against RawExtractionResultSchema: ${schemaResult.error.message}`,
            schemaResult.error.flatten(),
            rawContent.slice(0, 200)
          );
        }

        return schemaResult.data;
      } catch (err) {
        clearTimeout(timer);
        if ((err as Error).name === "AbortError") {
          const timeoutErr = new OpenRouterTimeoutError(
            `OpenRouter request timed out after ${this.timeoutMs}ms`
          );
          this.recordTelemetry({
            model: this.model,
            durationMs: this.timeoutMs,
            status: 408,
            errorCategory: "TIMEOUT_ERROR",
          });
          throw timeoutErr;
        }

        // If it's already an OpenRouterBaseError, rethrow
        if (err instanceof OpenRouterBaseError) {
          throw err;
        }

        // General network error
        throw new OpenRouterApiError(
          `OpenRouter network failure: ${(err as Error).message}`,
          0
        );
      }
    }

    throw lastError ?? new OpenRouterApiError("OpenRouter extraction failed after retries", 0);
  }

  /**
   * Sanitizes model output by stripping markdown code fences if present.
   */
  private sanitizeJsonString(raw: string): string {
    let text = raw.trim();
    if (text.startsWith("```json")) {
      text = text.slice(7);
    } else if (text.startsWith("```")) {
      text = text.slice(3);
    }
    if (text.endsWith("```")) {
      text = text.slice(0, -3);
    }
    return text.trim();
  }

  private recordTelemetry(telemetry: OpenRouterCallTelemetry): void {
    this.telemetryHistory.push(telemetry);
  }
}

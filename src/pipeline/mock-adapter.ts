import type { MeetingInput, RawExtractionResult } from "../contracts/index.js";
import type { IExtractionAdapter } from "./types.js";

function isRawExtractionResult(obj: unknown): obj is RawExtractionResult {
  if (typeof obj !== "object" || obj === null) return false;
  if (!("tasks" in obj) || !Array.isArray((obj as { tasks: unknown }).tasks)) {
    return false;
  }
  const tasks = (obj as { tasks: unknown[] }).tasks;
  if (tasks.length === 0) return true;
  return typeof tasks[0] === "object" && tasks[0] !== null && "title" in tasks[0];
}

/**
 * Deterministic mock extractor for testing the pipeline without an LLM runtime.
 * Returns predefined fixture data mapped by meeting ID or a fixed fallback result.
 */
export class MockExtractionAdapter implements IExtractionAdapter {
  private fixtureMap: Map<string, RawExtractionResult>;
  private defaultResult: RawExtractionResult | null;

  constructor(
    fixtures?:
      | RawExtractionResult
      | Record<string, RawExtractionResult>
      | Map<string, RawExtractionResult>
  ) {
    this.fixtureMap = new Map();
    this.defaultResult = null;

    if (fixtures) {
      if (fixtures instanceof Map) {
        this.fixtureMap = new Map(fixtures);
      } else if (isRawExtractionResult(fixtures)) {
        this.defaultResult = fixtures;
      } else {
        for (const [key, val] of Object.entries(fixtures)) {
          this.fixtureMap.set(key, val);
        }
      }
    }
  }

  extract(meeting: MeetingInput): RawExtractionResult {
    const matched = this.fixtureMap.get(meeting.id);
    if (matched) {
      return matched;
    }

    if (this.defaultResult) {
      return this.defaultResult;
    }

    return {
      tasks: [],
    };
  }
}

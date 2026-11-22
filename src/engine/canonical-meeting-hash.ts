import crypto from "crypto";
import type { MeetingInput } from "../contracts/input.js";
import { deterministicStringify } from "./canonical-hash.js";

/**
 * Normalizes raw meeting text content by eliminating irrelevant formatting differences:
 *  - Unifies line terminators (CRLF, CR -> LF)
 *  - Strips zero-width spaces and byte order marks
 *  - Trims trailing whitespace on each line
 *  - Collapses 3+ consecutive blank lines down to 2
 *  - Trims leading and trailing whitespace
 */
export function normalizeMeetingContent(raw: string): string {
  if (!raw || typeof raw !== "string") {
    return "";
  }

  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // Strip zero-width & BOM characters
    .replace(/\r\n|\r/g, "\n")              // Normalize line endings to LF
    .split("\n")
    .map((line) => line.trimEnd())          // Trim trailing spaces on each line
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")             // Collapse 3+ newlines to double newline
    .trim();                                // Trim outer whitespace
}

/**
 * Computes a deterministic SHA-256 canonical hash of a MeetingInput.
 *
 * Includes execution-critical content and semantic metadata:
 *  - Normalized title
 *  - Meeting date (affects relative temporal date resolution)
 *  - Timezone (affects timezone offset and calendar math)
 *  - Canonicalized content body
 *
 * Explicitly EXCLUDES volatile extraction or polling metadata:
 *  - retrievedAt, ingestedAt, polling timestamps
 *  - ephemeral worker IDs
 */
export function computeCanonicalMeetingHash(
  meeting: MeetingInput,
  options?: { sourceVersion?: number }
): string {
  const canonicalPayload = {
    meetingId: meeting.id.trim(),
    title: meeting.title.trim().replace(/\s+/g, " "),
    date: meeting.meetingDate ? meeting.meetingDate.trim() : ((meeting as any).date ? (meeting as any).date.trim() : null),
    timezone: meeting.timezone ? meeting.timezone.trim() : null,
    content: normalizeMeetingContent(meeting.content),
    sourceVersion: options?.sourceVersion ?? 1,
  };

  const canonicalString = deterministicStringify(canonicalPayload);
  return crypto.createHash("sha256").update(canonicalString).digest("hex");
}

/**
 * Returns true if two raw meeting contents are semantically identical after normalization.
 */
export function isMeetingContentEqual(contentA: string, contentB: string): boolean {
  return normalizeMeetingContent(contentA) === normalizeMeetingContent(contentB);
}

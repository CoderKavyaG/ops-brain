import type { ResolvedDate } from "../contracts/index.js";
import { isValidCalendarDateString } from "../contracts/task-proposal.js";

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

/**
 * Extracts calendar date parts from an ISO timestamp in the specified IANA timezone.
 * Pure deterministic calculation using native Intl with zero external dependencies.
 */
export function getZonedDateParts(
  isoTimestamp: string,
  timezone: string
): { year: number; month: number; day: number } {
  const date = new Date(isoTimestamp);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${isoTimestamp}`);
  }

  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour12: false,
  });

  const parts = dtf.formatToParts(date);
  const year = parseInt(parts.find((p) => p.type === "year")!.value, 10);
  const month = parseInt(parts.find((p) => p.type === "month")!.value, 10);
  const day = parseInt(parts.find((p) => p.type === "day")!.value, 10);

  return { year, month, day };
}

/**
 * Adds a fixed number of calendar days using UTC arithmetic to avoid DST distortion.
 */
export function advanceCalendarDays(
  year: number,
  month: number,
  day: number,
  daysToAdd: number
): { year: number; month: number; day: number } {
  const utc = new Date(Date.UTC(year, month - 1, day + daysToAdd));
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate(),
  };
}

/**
 * Formats calendar parts into ISO YYYY-MM-DD.
 */
export function formatYmd(year: number, month: number, day: number): string {
  return `${year.toString().padStart(4, "0")}-${month
    .toString()
    .padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

/**
 * Deterministically resolves natural language and explicit dates relative to the meeting's
 * timestamp and IANA timezone.
 *
 * Supported well-defined expressions:
 * - Explicit ISO date: "YYYY-MM-DD"
 * - Explicit calendar date: "YYYY/MM/DD", "Month DD, YYYY", "DD Month YYYY"
 * - "today": resolves to meeting's local date
 * - "tomorrow": resolves to meeting's local date + 1 calendar day
 *
 * Explicitly flags as AMBIGUOUS:
 * - Vague relative phrases: "soon", "sometime next week", "before launch", "end of month", "eod"
 * - Standalone "next week" (without an explicit target day)
 * - Invalid calendar dates (e.g. Feb 30)
 *
 * Missing or empty dates return UNSET with an explanatory reason.
 */
/**
 * Safely normalizes date expressions by inspecting leading temporal prepositions.
 *
 * Safe prefixes:
 * - "by 2026-11-25" -> "2026-11-25"
 * - "on 2026-11-25" -> "2026-11-25"
 * - "due 2026-11-25" -> "2026-11-25"
 * - "due on 2026-11-25" -> "2026-11-25"
 * - "due by 2026-11-25" -> "2026-11-25"
 * - "by Nov 25, 2026" -> "Nov 25, 2026"
 *
 * Semantic-altering operators:
 * - "before", "after", "around", "prior to", "earlier than"
 * These are NOT stripped, because "before 2026-11-25" strictly alters the deadline interpretation
 * and must remain AMBIGUOUS rather than silently resolving to the named date.
 */
export function normalizeDateExpression(raw: string): {
  normalized: string;
  hasAmbiguousOperator: boolean;
  ambiguousOperator?: string;
} {
  const trimmed = raw.trim();

  // Operators that alter date semantics must not be stripped
  const ambiguousPrefixMatch =
    /^(?:before|after|around|prior\s+to|earlier\s+than)\s+/i.exec(trimmed);
  if (ambiguousPrefixMatch) {
    return {
      normalized: trimmed,
      hasAmbiguousOperator: true,
      ambiguousOperator: ambiguousPrefixMatch[0].trim().toLowerCase(),
    };
  }

  // Safe deadline/occurrence prefixes designating the exact target date
  const safePrefixMatch = /^(?:due\s+on|due\s+by|due|by|on)\s+/i.exec(trimmed);
  if (safePrefixMatch) {
    const stripped = trimmed.slice(safePrefixMatch[0].length).trim();
    return {
      normalized: stripped.length > 0 ? stripped : trimmed,
      hasAmbiguousOperator: false,
    };
  }

  return {
    normalized: trimmed,
    hasAmbiguousOperator: false,
  };
}

/**
 * Deterministically resolves natural language and explicit dates relative to the meeting's
 * timestamp and IANA timezone.
 *
 * Supported well-defined expressions:
 * - Explicit ISO date: "YYYY-MM-DD" (including "by 2026-11-25", "on 2026-11-25", "due 2026-11-25")
 * - Explicit calendar date: "YYYY/MM/DD", "Month DD, YYYY", "DD Month YYYY"
 * - "today": resolves to meeting's local date
 * - "tomorrow": resolves to meeting's local date + 1 calendar day
 *
 * Explicitly flags as AMBIGUOUS:
 * - Temporal operators altering deadline semantics: "before 2026-11-25", "after tomorrow"
 * - Vague relative phrases: "soon", "sometime next week", "before launch", "end of month", "eod"
 * - Standalone "next week" (without an explicit target day)
 * - Invalid calendar dates (e.g. Feb 30)
 *
 * Missing or empty dates return UNSET with an explanatory reason.
 */
export function resolveDate(
  rawDate: string | null | undefined,
  meetingTimestamp: string,
  timezone: string
): ResolvedDate {
  if (rawDate === null || rawDate === undefined) {
    return {
      status: "UNSET",
      resolvedDate: null,
      rawExpression: null,
      reason: "No date expression provided",
    };
  }

  const rawTrimmed = rawDate.trim();
  if (rawTrimmed === "") {
    return {
      status: "UNSET",
      resolvedDate: null,
      rawExpression: null,
      reason: "Date expression was empty",
    };
  }

  const rawLower = rawTrimmed.toLowerCase();

  // Known ambiguous or vague expressions check first (e.g. "before launch", "soon")
  const VAGUE_EXPRESSIONS: Record<string, string> = {
    soon: "Expression 'soon' is inherently ambiguous without an explicit commitment",
    "sometime next week":
      "Expression 'sometime next week' lacks a specific day of the week",
    "next week":
      "Expression 'next week' is ambiguous without an explicit day specified",
    "before launch":
      "Launch event does not have an established calendar date in the meeting context",
    "end of the month":
      "End of month requires an explicit business day / working-hours policy",
    "end of month":
      "End of month requires an explicit business day / working-hours policy",
    "end of day":
      "End of day (EOD) depends on unconfigured team working hours",
    eod: "End of day (EOD) depends on unconfigured team working hours",
    asap: "Expression 'asap' is an urgency indicator, not an agreed deadline",
    later: "Expression 'later' contains no temporal commitment",
  };

  if (VAGUE_EXPRESSIONS[rawLower]) {
    return {
      status: "AMBIGUOUS",
      resolvedDate: null,
      rawExpression: rawTrimmed,
      reason: VAGUE_EXPRESSIONS[rawLower],
    };
  }

  // Normalize safe leading date expressions while catching semantic-altering operators
  const { normalized, hasAmbiguousOperator, ambiguousOperator } =
    normalizeDateExpression(rawTrimmed);

  if (hasAmbiguousOperator) {
    return {
      status: "AMBIGUOUS",
      resolvedDate: null,
      rawExpression: rawTrimmed,
      reason: `Temporal operator '${ambiguousOperator}' alters deadline semantics and requires human clarification`,
    };
  }

  const lower = normalized.toLowerCase();

  // 1. Normalized vague expressions (e.g. "due soon")
  if (VAGUE_EXPRESSIONS[lower]) {
    return {
      status: "AMBIGUOUS",
      resolvedDate: null,
      rawExpression: rawTrimmed,
      reason: VAGUE_EXPRESSIONS[lower],
    };
  }

  // 2. Explicit ISO date (YYYY-MM-DD)
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(normalized);
  if (isoMatch) {
    if (isValidCalendarDateString(normalized)) {
      return {
        status: "RESOLVED",
        resolvedDate: normalized,
        rawExpression: rawTrimmed,
        reason: "Exact ISO-8601 date",
      };
    } else {
      return {
        status: "AMBIGUOUS",
        resolvedDate: null,
        rawExpression: rawTrimmed,
        reason: `Invalid calendar date: ${normalized}`,
      };
    }
  }

  // 3. Explicit Slash Format (YYYY/MM/DD)
  const slashMatch = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(normalized);
  if (slashMatch) {
    const formatted = `${slashMatch[1]}-${slashMatch[2]}-${slashMatch[3]}`;
    if (isValidCalendarDateString(formatted)) {
      return {
        status: "RESOLVED",
        resolvedDate: formatted,
        rawExpression: rawTrimmed,
        reason: "Exact calendar date (YYYY/MM/DD)",
      };
    } else {
      return {
        status: "AMBIGUOUS",
        resolvedDate: null,
        rawExpression: rawTrimmed,
        reason: `Invalid calendar date: ${normalized}`,
      };
    }
  }

  // 4. Named Month Calendar Formats:
  // e.g., "Nov 25, 2026", "November 25, 2026", "Nov 25 2026"
  const monthFirstMatch =
    /^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(normalized);
  if (monthFirstMatch) {
    const monthKey = monthFirstMatch[1].toLowerCase();
    const monthNum = MONTH_NAME_MAP[monthKey];
    if (monthNum) {
      const dayNum = parseInt(monthFirstMatch[2], 10);
      const yearNum = parseInt(monthFirstMatch[3], 10);
      const formatted = formatYmd(yearNum, monthNum, dayNum);
      if (isValidCalendarDateString(formatted)) {
        return {
          status: "RESOLVED",
          resolvedDate: formatted,
          rawExpression: rawTrimmed,
          reason: "Explicit named-month date (Month Day, Year)",
        };
      } else {
        return {
          status: "AMBIGUOUS",
          resolvedDate: null,
          rawExpression: rawTrimmed,
          reason: `Invalid calendar date: ${normalized}`,
        };
      }
    }
  }

  // e.g., "25 Nov 2026", "25 November 2026", "25th November 2026"
  const dayFirstMatch =
    /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(\d{4})$/.exec(normalized);
  if (dayFirstMatch) {
    const monthKey = dayFirstMatch[2].toLowerCase();
    const monthNum = MONTH_NAME_MAP[monthKey];
    if (monthNum) {
      const dayNum = parseInt(dayFirstMatch[1], 10);
      const yearNum = parseInt(dayFirstMatch[3], 10);
      const formatted = formatYmd(yearNum, monthNum, dayNum);
      if (isValidCalendarDateString(formatted)) {
        return {
          status: "RESOLVED",
          resolvedDate: formatted,
          rawExpression: rawTrimmed,
          reason: "Explicit named-month date (Day Month Year)",
        };
      } else {
        return {
          status: "AMBIGUOUS",
          resolvedDate: null,
          rawExpression: rawTrimmed,
          reason: `Invalid calendar date: ${normalized}`,
        };
      }
    }
  }

  // 5. Check if timezone is unknown before attempting relative date resolution
  if (timezone === "UNKNOWN") {
    return {
      status: "AMBIGUOUS",
      resolvedDate: null,
      rawExpression: rawTrimmed,
      reason: `Meeting timezone is UNKNOWN. Relative date expression '${rawTrimmed}' cannot be resolved without an explicit timezone and requires human review.`,
    };
  }

  const refParts = getZonedDateParts(meetingTimestamp, timezone);

  // 6. Relative "today"
  if (lower === "today") {
    return {
      status: "RESOLVED",
      resolvedDate: formatYmd(refParts.year, refParts.month, refParts.day),
      rawExpression: rawTrimmed,
      reason: "Resolved relative to meeting local date",
    };
  }

  // 7. Relative "tomorrow"
  if (lower === "tomorrow") {
    const nextDay = advanceCalendarDays(
      refParts.year,
      refParts.month,
      refParts.day,
      1
    );
    return {
      status: "RESOLVED",
      resolvedDate: formatYmd(nextDay.year, nextDay.month, nextDay.day),
      rawExpression: rawTrimmed,
      reason: "Resolved to meeting local date + 1 day",
    };
  }

  // 7. Unrecognized or ambiguous expression
  return {
    status: "AMBIGUOUS",
    resolvedDate: null,
    rawExpression: rawTrimmed,
    reason: `Unrecognized or ambiguous date expression: '${rawTrimmed}'. Requires human clarification.`,
  };
}

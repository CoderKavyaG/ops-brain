import { describe, it, expect } from "vitest";
import { resolveDate } from "../../src/resolvers/date.js";

describe("Milestone 2: Date Resolver", () => {
  const baseTimestamp = "2026-11-20T14:00:00Z";
  const nyTimezone = "America/New_York";

  describe("ISO Dates", () => {
    it("resolves valid ISO date YYYY-MM-DD", () => {
      const result = resolveDate("2026-12-15", baseTimestamp, nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-12-15");
      expect(result.rawExpression).toBe("2026-12-15");
    });

    it("rejects invalid calendar dates like Feb 30 as AMBIGUOUS", () => {
      const result = resolveDate("2026-02-30", baseTimestamp, nyTimezone);
      expect(result.status).toBe("AMBIGUOUS");
      expect(result.resolvedDate).toBeNull();
      expect(result.reason).toContain("Invalid calendar date");
    });
  });

  describe("Explicit Calendar Dates", () => {
    it("resolves slash formatted date YYYY/MM/DD", () => {
      const result = resolveDate("2026/12/31", baseTimestamp, nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-12-31");
    });

    it("resolves Month Day, Year format (e.g., Nov 25, 2026)", () => {
      const result = resolveDate("Nov 25, 2026", baseTimestamp, nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-11-25");
    });

    it("resolves Day Month Year format (e.g., 25 November 2026)", () => {
      const result = resolveDate("25 November 2026", baseTimestamp, nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-11-25");
    });
  });

  describe("Relative Dates (Today / Tomorrow)", () => {
    it("resolves 'today' relative to the meeting's local date", () => {
      const result = resolveDate("today", "2026-11-20T14:00:00Z", nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-11-20");
    });

    it("resolves 'tomorrow' relative to the meeting's local date", () => {
      const result = resolveDate("tomorrow", "2026-11-20T14:00:00Z", nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-11-21");
    });

    it("resolves 'tomorrow' across a month boundary correctly", () => {
      // November 30 -> December 1
      const nov30 = "2026-11-30T10:00:00Z";
      const result = resolveDate("tomorrow", nov30, "UTC");
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-12-01");
    });

    it("resolves 'tomorrow' across a year boundary correctly", () => {
      // December 31 -> January 1
      const dec31 = "2026-12-31T18:00:00Z";
      const result = resolveDate("tomorrow", dec31, "UTC");
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2027-01-01");
    });
  });

  describe("Timezone and Midnight Boundary Handling", () => {
    // 2026-11-20T23:30:00Z:
    // In New York (UTC-5), local time is 18:30 on Nov 20.
    // In Kolkata (UTC+5:30), local time is 05:00 on Nov 21.
    const lateUtcMeeting = "2026-11-20T23:30:00Z";

    it("resolves 'today' as Nov 20 in New York", () => {
      const result = resolveDate("today", lateUtcMeeting, "America/New_York");
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-11-20");
    });

    it("resolves 'today' as Nov 21 in Kolkata for the identical UTC timestamp", () => {
      const result = resolveDate("today", lateUtcMeeting, "Asia/Kolkata");
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe("2026-11-21");
    });

    it("resolves 'tomorrow' as Nov 21 in New York vs Nov 22 in Kolkata", () => {
      const nyTomorrow = resolveDate("tomorrow", lateUtcMeeting, "America/New_York");
      expect(nyTomorrow.resolvedDate).toBe("2026-11-21");

      const kolkataTomorrow = resolveDate("tomorrow", lateUtcMeeting, "Asia/Kolkata");
      expect(kolkataTomorrow.resolvedDate).toBe("2026-11-22");
    });

    it("handles meeting timestamp right before midnight UTC", () => {
      const nearMidnight = "2026-11-20T23:59:59Z";
      const result = resolveDate("today", nearMidnight, "UTC");
      expect(result.resolvedDate).toBe("2026-11-20");
    });

    it("handles meeting timestamp right after midnight UTC", () => {
      const pastMidnight = "2026-11-21T00:00:01Z";
      const result = resolveDate("today", pastMidnight, "UTC");
      expect(result.resolvedDate).toBe("2026-11-21");
    });
  });

  describe("Ambiguous Expressions", () => {
    it.each([
      ["soon", "inherently ambiguous"],
      ["sometime next week", "lacks a specific day"],
      ["next week", "ambiguous without an explicit day"],
      ["before launch", "Launch event does not have an established calendar date"],
      ["end of the month", "requires an explicit business day / working-hours policy"],
      ["end of month", "requires an explicit business day / working-hours policy"],
      ["eod", "depends on unconfigured team working hours"],
      ["asap", "urgency indicator"],
      ["later", "contains no temporal commitment"],
    ])("flags '%s' as AMBIGUOUS with explicit explanation", (expr, expectedKeyword) => {
      const result = resolveDate(expr, baseTimestamp, nyTimezone);
      expect(result.status).toBe("AMBIGUOUS");
      expect(result.resolvedDate).toBeNull();
      expect(result.rawExpression).toBe(expr);
      expect(result.reason?.toLowerCase()).toContain(expectedKeyword.toLowerCase());
    });

    it("flags arbitrary unrecognized phrases as AMBIGUOUS", () => {
      const result = resolveDate("when the moon aligns", baseTimestamp, nyTimezone);
      expect(result.status).toBe("AMBIGUOUS");
      expect(result.resolvedDate).toBeNull();
      expect(result.reason).toContain("Unrecognized or ambiguous date expression");
    });
  });

  describe("Missing or Empty Date", () => {
    it("returns UNSET when raw date is null", () => {
      const result = resolveDate(null, baseTimestamp, nyTimezone);
      expect(result.status).toBe("UNSET");
      expect(result.resolvedDate).toBeNull();
      expect(result.reason).toContain("No date expression provided");
    });

    it("returns UNSET when raw date is undefined", () => {
      const result = resolveDate(undefined, baseTimestamp, nyTimezone);
      expect(result.status).toBe("UNSET");
      expect(result.resolvedDate).toBeNull();
    });

    it("returns UNSET when raw date is whitespace", () => {
      const result = resolveDate("   ", baseTimestamp, nyTimezone);
      expect(result.status).toBe("UNSET");
      expect(result.resolvedDate).toBeNull();
      expect(result.reason).toContain("Date expression was empty");
    });
  });

  describe("Time-Independence and Determinism", () => {
    it("produces identical results regardless of when execution occurs", () => {
      // Determinism test: calling resolveDate repeatedly with fixed meeting context
      const res1 = resolveDate("tomorrow", "2026-06-15T12:00:00Z", "UTC");
      const res2 = resolveDate("tomorrow", "2026-06-15T12:00:00Z", "UTC");
      expect(res1).toEqual(res2);
      expect(res1.resolvedDate).toBe("2026-06-16");
    });
  });

  describe("Milestone 6.3: Leading Preposition Normalization & Safety", () => {
    it.each([
      ["by 2026-11-25", "2026-11-25"],
      ["on 2026-11-25", "2026-11-25"],
      ["due 2026-11-25", "2026-11-25"],
      ["due on 2026-11-25", "2026-11-25"],
      ["due by 2026-11-25", "2026-11-25"],
      ["by Nov 25, 2026", "2026-11-25"],
      ["due Nov 25, 2026", "2026-11-25"],
      ["on November 25, 2026", "2026-11-25"],
      ["by tomorrow", "2026-11-21"],
    ])("safely strips '%s' and resolves to %s while preserving verbatim rawExpression", (raw, expectedDate) => {
      const result = resolveDate(raw, baseTimestamp, nyTimezone);
      expect(result.status).toBe("RESOLVED");
      expect(result.resolvedDate).toBe(expectedDate);
      expect(result.rawExpression).toBe(raw);
    });

    it("does NOT blindly strip 'before' and flags semantic-altering operator as AMBIGUOUS", () => {
      const result = resolveDate("before 2026-11-25", baseTimestamp, nyTimezone);
      expect(result.status).toBe("AMBIGUOUS");
      expect(result.resolvedDate).toBeNull();
      expect(result.rawExpression).toBe("before 2026-11-25");
      expect(result.reason).toContain("Temporal operator 'before' alters deadline semantics");
    });

    it("flags other semantic-altering operators ('after', 'around', 'prior to') as AMBIGUOUS", () => {
      expect(resolveDate("after 2026-11-25", baseTimestamp, nyTimezone).status).toBe("AMBIGUOUS");
      expect(resolveDate("around 2026-11-25", baseTimestamp, nyTimezone).status).toBe("AMBIGUOUS");
      expect(resolveDate("prior to 2026-11-25", baseTimestamp, nyTimezone).status).toBe("AMBIGUOUS");
    });

    it("does not allow normalization to turn an unsupported or invalid date into a resolved date", () => {
      const invalidCal = resolveDate("by Feb 30, 2026", baseTimestamp, nyTimezone);
      expect(invalidCal.status).toBe("AMBIGUOUS");
      expect(invalidCal.resolvedDate).toBeNull();

      const vague = resolveDate("due soon", baseTimestamp, nyTimezone);
      expect(vague.status).toBe("AMBIGUOUS");
      expect(vague.resolvedDate).toBeNull();

      const invalidIso = resolveDate("by 2026-02-30", baseTimestamp, nyTimezone);
      expect(invalidIso.status).toBe("AMBIGUOUS");
      expect(invalidIso.resolvedDate).toBeNull();
    });
  });
});

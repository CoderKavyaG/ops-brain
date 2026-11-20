import { describe, it, expect } from "vitest";
import { resolveOwner } from "../../src/resolvers/owner.js";
import type { TeamDirectory } from "../../src/contracts/index.js";

const testDirectory: TeamDirectory = [
  {
    id: "usr-1",
    name: "Alice Smith",
    email: "alice@example.com",
    role: "Senior Backend Engineer",
    aliases: ["Alice", "AS"],
  },
  {
    id: "usr-2",
    name: "Bob Jones",
    email: "bob@example.com",
    role: "Security Lead",
    aliases: ["Bob", "BJ"],
  },
  {
    id: "usr-3",
    name: "Charlie Brown",
    email: "charlie.b@example.com",
    aliases: ["Charlie"],
  },
  {
    id: "usr-4",
    name: "Charlie Davis",
    email: "charlie.d@example.com",
    aliases: ["Charlie"],
  },
];

describe("Milestone 2: Owner Resolver", () => {
  it("resolves by exact full name", () => {
    const result = resolveOwner("Alice Smith", testDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedMemberId).toBe("usr-1");
    expect(result.rawMention).toBe("Alice Smith");
    expect(result.candidateMemberIds).toEqual(["usr-1"]);
  });

  it("resolves by exact configured alias", () => {
    const result = resolveOwner("AS", testDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedMemberId).toBe("usr-1");
    expect(result.candidateMemberIds).toEqual(["usr-1"]);
  });

  it("normalizes case and surrounding whitespace", () => {
    const result = resolveOwner("   bOb jOnEs  \t", testDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedMemberId).toBe("usr-2");
    expect(result.rawMention).toBe("bOb jOnEs");
  });

  it("normalizes case for aliases", () => {
    const result = resolveOwner("bj", testDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedMemberId).toBe("usr-2");
  });

  it("returns AMBIGUOUS when duplicate aliases exist across members (e.g. Charlie)", () => {
    const result = resolveOwner("Charlie", testDirectory);
    expect(result.status).toBe("AMBIGUOUS");
    expect(result.resolvedMemberId).toBeNull();
    expect(result.candidateMemberIds).toContain("usr-3");
    expect(result.candidateMemberIds).toContain("usr-4");
  });

  it("returns UNRESOLVED for an unknown person without fuzzy matching", () => {
    // "Al" or "Alicia" is close to "Alice", but fuzzy matching is strictly forbidden
    const result = resolveOwner("Alicia", testDirectory);
    expect(result.status).toBe("UNRESOLVED");
    expect(result.resolvedMemberId).toBeNull();
    expect(result.candidateMemberIds).toEqual([]);
  });

  it("returns UNASSIGNED for null, undefined, or empty string mentions", () => {
    expect(resolveOwner(null, testDirectory)).toEqual({
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: null,
      candidateMemberIds: [],
    });

    expect(resolveOwner(undefined, testDirectory)).toEqual({
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: null,
      candidateMemberIds: [],
    });

    expect(resolveOwner("   ", testDirectory)).toEqual({
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: null,
      candidateMemberIds: [],
    });
  });

  it("resolves by exact email address", () => {
    const result = resolveOwner("charlie.b@example.com", testDirectory);
    expect(result.status).toBe("RESOLVED");
    expect(result.resolvedMemberId).toBe("usr-3");
  });

  describe("Milestone 6.3: Collective Owner Classification", () => {
    it.each([
      "Team",
      "the team",
      "whole team",
      "entire team",
      "Everyone",
      "everybody",
      "All",
      "all of us",
      "us",
      "we",
      "consensus",
    ])("classifies collective mention '%s' as UNASSIGNED and never resolves to an individual", (collectiveMention) => {
      const result = resolveOwner(collectiveMention, testDirectory);
      expect(result.status).toBe("UNASSIGNED");
      expect(result.resolvedMemberId).toBeNull();
      expect(result.rawMention).toBe(collectiveMention);
      expect(result.candidateMemberIds).toEqual([]);
    });

    it.each([
      "unassigned",
      "none",
      "nobody",
      "tbd",
      "no one",
      "n/a",
    ])("classifies explicit unassigned term '%s' as UNASSIGNED", (term) => {
      const result = resolveOwner(term, testDirectory);
      expect(result.status).toBe("UNASSIGNED");
      expect(result.resolvedMemberId).toBeNull();
      expect(result.candidateMemberIds).toEqual([]);
    });

    it("never resolves collective responsibility to a meeting host or founder", () => {
      // Even if founder/host is in directory with id usr-1
      const result = resolveOwner("The Team", testDirectory);
      expect(result.resolvedMemberId).toBeNull();
      expect(result.status).toBe("UNASSIGNED");
    });
  });
});

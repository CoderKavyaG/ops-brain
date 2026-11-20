import type { TeamDirectory, ResolvedOwner } from "../contracts/index.js";

/**
 * Collective responsibility terms that refer to the whole team, group, or consensus.
 * Collective ownership must NEVER resolve to an individual member, organizer, or founder.
 * In Ops Brain, collective ownership is classified as UNASSIGNED so that:
 * - Milestones can proceed under business policy (allowUnassignedMilestones).
 * - Actionable individual tasks require explicit human assignment review.
 */
export const COLLECTIVE_OWNER_TERMS = new Set([
  "team",
  "the team",
  "whole team",
  "entire team",
  "everyone",
  "everybody",
  "all",
  "all of us",
  "us",
  "we",
  "consensus",
]);

/**
 * Explicit non-assignment terms indicating no specific person was designated.
 */
export const EXPLICIT_UNASSIGNED_TERMS = new Set([
  "unassigned",
  "none",
  "nobody",
  "tbd",
  "no one",
  "n/a",
]);

/**
 * Deterministically resolves a raw owner mention against the supplied Team Directory.
 *
 * Rules:
 * - Trims and normalizes case and whitespace.
 * - Missing, empty, or explicit unassigned mentions return UNASSIGNED.
 * - Collective responsibility mentions ("Team", "Everyone", "All") return UNASSIGNED.
 *   Collective mentions NEVER resolve to an individual member or meeting organizer.
 * - Matches normalized exact full names.
 * - Matches normalized exact configured aliases.
 * - Matches normalized exact emails.
 * - Multiple matches return AMBIGUOUS with candidate IDs.
 * - No matches return UNRESOLVED.
 * - NEVER uses fuzzy matching to automatically assign someone.
 */
export function resolveOwner(
  rawOwner: string | null | undefined,
  teamDirectory: TeamDirectory
): ResolvedOwner {
  if (rawOwner === null || rawOwner === undefined) {
    return {
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: null,
      candidateMemberIds: [],
    };
  }

  const rawTrimmed = rawOwner.trim();
  if (rawTrimmed === "") {
    return {
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: null,
      candidateMemberIds: [],
    };
  }

  const normalizedMention = rawTrimmed.toLowerCase();

  // Collective responsibility (Team, Everyone, All)
  if (COLLECTIVE_OWNER_TERMS.has(normalizedMention)) {
    return {
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: rawTrimmed,
      candidateMemberIds: [],
    };
  }

  // Explicit non-assignment (unassigned, none, tbd)
  if (EXPLICIT_UNASSIGNED_TERMS.has(normalizedMention)) {
    return {
      status: "UNASSIGNED",
      resolvedMemberId: null,
      rawMention: rawTrimmed,
      candidateMemberIds: [],
    };
  }

  const matchingMembers = teamDirectory.filter((member) => {
    const normalizedName = member.name.trim().toLowerCase();
    const normalizedEmail = member.email.trim().toLowerCase();
    const normalizedAliases = member.aliases.map((alias) =>
      alias.trim().toLowerCase()
    );

    return (
      normalizedMention === normalizedName ||
      normalizedMention === normalizedEmail ||
      normalizedAliases.includes(normalizedMention)
    );
  });

  if (matchingMembers.length === 1) {
    const matched = matchingMembers[0];
    return {
      status: "RESOLVED",
      resolvedMemberId: matched.id,
      rawMention: rawTrimmed,
      candidateMemberIds: [matched.id],
    };
  }

  if (matchingMembers.length > 1) {
    return {
      status: "AMBIGUOUS",
      resolvedMemberId: null,
      rawMention: rawTrimmed,
      candidateMemberIds: matchingMembers.map((m) => m.id),
    };
  }

  return {
    status: "UNRESOLVED",
    resolvedMemberId: null,
    rawMention: rawTrimmed,
    candidateMemberIds: [],
  };
}

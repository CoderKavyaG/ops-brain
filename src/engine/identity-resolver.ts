import type { OperationalMemory } from "../storage/operational-memory.js";
import type { OperationalPerson } from "../contracts/operational-memory.js";
import {
  COLLECTIVE_OWNER_TERMS,
  EXPLICIT_UNASSIGNED_TERMS,
} from "../resolvers/owner.js";

export interface IdentityResolutionResult {
  status: "RESOLVED" | "AMBIGUOUS" | "UNASSIGNED" | "UNRESOLVED";
  canonicalPersonId: string | null;
  displayName: string | null;
  rawMention: string | null;
  candidatePersonIds: string[];
  resolutionMethod?: "EXPLICIT_MAPPING" | "EXACT_EMAIL" | "EXACT_NAME" | "EXACT_ALIAS" | "CANONICAL_ID";
  confidence: number;
}

/**
 * Deterministic Cross-Meeting Identity Resolver.
 *
 * Invariants:
 * 1. Explicit identity mappings take absolute precedence.
 * 2. Matches exact emails, exact canonical IDs, exact display names, and exact configured aliases.
 * 3. Never merges distinct individuals based on partial/fuzzy name overlap.
 * 4. Ambiguous mentions match multiple candidates and require human review.
 * 5. Collective responsibility terms ("Team", "Everyone") resolve to UNASSIGNED.
 */
export class IdentityResolver {
  constructor(private memory: OperationalMemory) {}

  resolveIdentity(rawMention: string | null | undefined): IdentityResolutionResult {
    if (rawMention === null || rawMention === undefined) {
      return {
        status: "UNASSIGNED",
        canonicalPersonId: null,
        displayName: null,
        rawMention: null,
        candidatePersonIds: [],
        confidence: 1.0,
      };
    }

    const trimmed = rawMention.trim();
    if (trimmed === "") {
      return {
        status: "UNASSIGNED",
        canonicalPersonId: null,
        displayName: null,
        rawMention,
        candidatePersonIds: [],
        confidence: 1.0,
      };
    }

    const normalizedLower = trimmed.toLowerCase();

    // 1. Explicit unassigned or collective terms
    if (EXPLICIT_UNASSIGNED_TERMS.has(normalizedLower) || COLLECTIVE_OWNER_TERMS.has(normalizedLower)) {
      return {
        status: "UNASSIGNED",
        canonicalPersonId: null,
        displayName: null,
        rawMention,
        candidatePersonIds: [],
        confidence: 1.0,
      };
    }

    // 2. Check explicit identity mappings table
    const explicitMap = this.memory.getIdentityMapping(normalizedLower);
    if (explicitMap) {
      const person = this.memory.getPersonById(explicitMap.canonicalPersonId);
      if (person && person.status === "ACTIVE") {
        return {
          status: "RESOLVED",
          canonicalPersonId: person.id,
          displayName: person.displayName,
          rawMention,
          candidatePersonIds: [person.id],
          resolutionMethod: "EXPLICIT_MAPPING",
          confidence: explicitMap.confidence,
        };
      }
    }

    // 3. Search operational people
    const allPeople = this.memory.getAllPeople().filter((p) => p.status === "ACTIVE");

    // 3a. Exact canonical ID match
    const byId = allPeople.find((p) => p.id.toLowerCase() === normalizedLower);
    if (byId) {
      return {
        status: "RESOLVED",
        canonicalPersonId: byId.id,
        displayName: byId.displayName,
        rawMention,
        candidatePersonIds: [byId.id],
        resolutionMethod: "CANONICAL_ID",
        confidence: 1.0,
      };
    }

    // 3b. Exact email match
    const byEmail = allPeople.find((p) => p.primaryEmail?.toLowerCase() === normalizedLower);
    if (byEmail) {
      return {
        status: "RESOLVED",
        canonicalPersonId: byEmail.id,
        displayName: byEmail.displayName,
        rawMention,
        candidatePersonIds: [byEmail.id],
        resolutionMethod: "EXACT_EMAIL",
        confidence: 1.0,
      };
    }

    // 3c. Exact display name match
    const byName = allPeople.filter((p) => p.displayName.trim().toLowerCase() === normalizedLower);
    if (byName.length === 1) {
      return {
        status: "RESOLVED",
        canonicalPersonId: byName[0].id,
        displayName: byName[0].displayName,
        rawMention,
        candidatePersonIds: [byName[0].id],
        resolutionMethod: "EXACT_NAME",
        confidence: 1.0,
      };
    } else if (byName.length > 1) {
      return {
        status: "AMBIGUOUS",
        canonicalPersonId: null,
        displayName: null,
        rawMention,
        candidatePersonIds: byName.map((p) => p.id),
        confidence: 0.5,
      };
    }

    // 3d. Exact alias match
    const byAlias = allPeople.filter((p) =>
      p.aliases.some((a) => a.trim().toLowerCase() === normalizedLower)
    );
    if (byAlias.length === 1) {
      return {
        status: "RESOLVED",
        canonicalPersonId: byAlias[0].id,
        displayName: byAlias[0].displayName,
        rawMention,
        candidatePersonIds: [byAlias[0].id],
        resolutionMethod: "EXACT_ALIAS",
        confidence: 0.95,
      };
    } else if (byAlias.length > 1) {
      return {
        status: "AMBIGUOUS",
        canonicalPersonId: null,
        displayName: null,
        rawMention,
        candidatePersonIds: byAlias.map((p) => p.id),
        confidence: 0.5,
      };
    }

    // 4. No safe match
    return {
      status: "UNRESOLVED",
      canonicalPersonId: null,
      displayName: null,
      rawMention,
      candidatePersonIds: [],
      confidence: 0.0,
    };
  }
}

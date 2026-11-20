import { describe, it, expect } from "vitest";
import {
  computeCanonicalProposalHash,
  buildCanonicalProposalPayload,
  deterministicStringify,
} from "../../src/engine/canonical-hash.js";
import type { TaskProposal } from "../../src/contracts/task-proposal.js";

function createBaseProposal(): TaskProposal {
  return {
    id: "PROP-1",
    title: "Implement database backup service",
    description: "Daily automated backup for postgres database",
    owner: {
      status: "RESOLVED",
      resolvedMemberId: "usr-alice",
      rawMention: "@Alice",
      candidateMemberIds: [],
    },
    dueDate: {
      status: "RESOLVED",
      resolvedDate: "2026-11-25",
      rawExpression: "by next Wednesday",
      reason: null,
    },
    project: {
      status: "RESOLVED",
      resolvedProjectId: "proj-infra",
      rawMention: "Infrastructure",
      candidateProjectIds: [],
    },
    dependencies: {
      relationships: [
        {
          rawReference: "database provisioning",
          targetTaskId: "PROP-0",
          relationshipType: "DEPENDS_ON",
          resolutionStatus: "RESOLVED",
          evidenceQuote: "once database is provisioned",
          isCycleParticipant: false,
        },
      ],
      hasCycle: false,
    },
    evidence: {
      sourceQuote: "Alice will set up the daily database backup service by next Wednesday",
      evidenceFound: true,
      verifiedInSource: true,
      semanticSupport: "CONFIRMED",
      verificationFailureReason: null,
    },
    confidence: "HIGH",
    reviewStatus: "READY_FOR_APPROVAL",
    ambiguityFlags: [],
    clarificationReasons: [],
    isConditional: false,
  };
}

describe("Canonical Proposal Hash (Milestone 7.3.1)", () => {
  const source = { meetingId: "meet-sync-101", sourceVersion: 1 };

  it("produces identical hashes for identical proposals", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 hex string
  });

  it("produces identical hashes regardless of object key insertion order", () => {
    const p1 = createBaseProposal();
    // Swap key orders in payload
    const p2: TaskProposal = {
      isConditional: false,
      clarificationReasons: [],
      ambiguityFlags: [],
      reviewStatus: "READY_FOR_APPROVAL",
      confidence: "HIGH",
      evidence: { ...p1.evidence },
      dependencies: { ...p1.dependencies },
      project: { ...p1.project },
      dueDate: { ...p1.dueDate },
      owner: { ...p1.owner },
      description: p1.description,
      title: p1.title,
      id: p1.id,
    };

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).toBe(hash2);
  });

  it("changing dependency changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.dependencies.relationships[0].targetTaskId = "PROP-99";

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("adding dependency relationship changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.dependencies.relationships.push({
      rawReference: "security audit",
      targetTaskId: "PROP-5",
      relationshipType: "DEPENDS_ON",
      resolutionStatus: "RESOLVED",
      evidenceQuote: "after security audit passes",
      isCycleParticipant: false,
    });

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing assignee (owner) changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.owner = {
      status: "RESOLVED",
      resolvedMemberId: "usr-bob",
      rawMention: "@Bob",
      candidateMemberIds: [],
    };

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing due date changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.dueDate = {
      status: "RESOLVED",
      resolvedDate: "2026-11-30",
      rawExpression: "by month end",
      reason: null,
    };

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing description changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.description = "Updated backup schedule to hourly";

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing title changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.title = "Implement database replication service";

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing project changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.project = {
      status: "RESOLVED",
      resolvedProjectId: "proj-data",
      rawMention: "Data Platform",
      candidateProjectIds: [],
    };

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing isConditional changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.isConditional = true;

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing source meeting identity or source version changes hash", () => {
    const p1 = createBaseProposal();

    const hash1 = computeCanonicalProposalHash(p1, { meetingId: "meet-sync-101", sourceVersion: 1 });
    const hash2 = computeCanonicalProposalHash(p1, { meetingId: "meet-sync-101", sourceVersion: 2 });
    const hash3 = computeCanonicalProposalHash(p1, { meetingId: "meet-sync-102", sourceVersion: 1 });

    expect(hash1).not.toBe(hash2);
    expect(hash1).not.toBe(hash3);
  });

  it("changing evidence quote changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.evidence.sourceQuote = "Different transcript quote supporting task";

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing ambiguity flags or clarification reasons changes hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p2.ambiguityFlags = ["AMBIGUOUS_OWNER"];

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    expect(hash1).not.toBe(hash2);
  });

  it("changing mutable reviewStatus DOES NOT change hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p1.reviewStatus = "READY_FOR_APPROVAL";
    p2.reviewStatus = "NEEDS_CLARIFICATION";

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    // Hash must be status-neutral
    expect(hash1).toBe(hash2);
  });

  it("changing extraction confidence DOES NOT change hash", () => {
    const p1 = createBaseProposal();
    const p2 = createBaseProposal();
    p1.confidence = "HIGH";
    p2.confidence = "LOW";

    const hash1 = computeCanonicalProposalHash(p1, source);
    const hash2 = computeCanonicalProposalHash(p2, source);

    // Hash excludes model diagnostic confidence
    expect(hash1).toBe(hash2);
  });
});

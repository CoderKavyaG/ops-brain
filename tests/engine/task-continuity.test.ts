import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createStorageEngine, StorageEngine } from "../../src/storage/database.js";
import { OperationalMemory } from "../../src/storage/operational-memory.js";
import { TaskContinuityEngine, computeCanonicalTaskFingerprint, normalizeTaskTitle } from "../../src/engine/task-continuity-engine.js";
import type { TaskProposal } from "../../src/contracts/task-proposal.js";

function makeSampleProposal(overrides: Partial<TaskProposal> = {}): TaskProposal {
  return {
    id: "PROP-1",
    title: "Finalize warehouse 3PL contract",
    description: "Finalize terms with warehouse logistics provider",
    confidence: "HIGH",
    owner: {
      status: "RESOLVED",
      resolvedMemberId: "usr-leo",
      rawMention: "Leo",
      candidateMemberIds: ["usr-leo"],
    },
    dueDate: {
      status: "RESOLVED",
      resolvedDate: "2026-11-28",
      rawExpression: "Nov 28, 2026",
      reason: null,
    },
    project: {
      status: "RESOLVED",
      resolvedProjectId: "proj-holiday",
      rawMention: "Holiday Launch",
      candidateProjectIds: ["proj-holiday"],
    },
    dependencies: {
      relationships: [],
      hasCycle: false,
    },
    evidence: {
      sourceQuote: "Leo will finalize the warehouse 3PL contract by November 28.",
      evidenceFound: true,
      verifiedInSource: true,
      semanticSupport: "CONFIRMED",
      verificationFailureReason: null,
    },
    reviewStatus: "READY_FOR_APPROVAL",
    isConditional: false,
    ambiguityFlags: [],
    clarificationReasons: [],
    ...overrides,
  };
}

describe("TaskContinuityEngine — Cross-Meeting Task Matching & Change Detection (Milestone 2.1)", () => {
  let storage: StorageEngine;
  let memory: OperationalMemory;
  let engine: TaskContinuityEngine;

  beforeEach(() => {
    storage = createStorageEngine({ dbPath: ":memory:" });
    memory = new OperationalMemory(storage);
    engine = new TaskContinuityEngine(memory);
  });

  afterEach(() => {
    if (storage.isOpen) {
      storage.close();
    }
  });

  it("classifies first observation of task as NEW_TASK", () => {
    const proposal = makeSampleProposal();
    const match = engine.evaluateProposal(proposal, "meet-1");

    expect(match.outcome).toBe("NEW_TASK");
    expect(match.candidateCanonicalTaskId).toBeUndefined();
    expect(match.requiresHumanReview).toBe(false);
  });

  it("identifies identical re-mention of task as DUPLICATE_MENTION without duplicating entity", () => {
    const proposal = makeSampleProposal();
    const fp = computeCanonicalTaskFingerprint(proposal.title, proposal.project.resolvedProjectId);

    memory.upsertCanonicalTask({
      id: "ctask-leo-3pl",
      title: proposal.title,
      normalizedTitle: normalizeTaskTitle(proposal.title),
      description: proposal.description,
      status: "PROPOSED",
      primaryOwnerId: "usr-leo",
      projectId: "proj-holiday",
      dueDate: "2026-11-28",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: fp,
    });

    // Re-observed in meeting 2 with same details
    const match = engine.evaluateProposal(proposal, "meet-2");
    expect(match.outcome).toBe("DUPLICATE_MENTION");
    expect(match.candidateCanonicalTaskId).toBe("ctask-leo-3pl");
    expect(match.proposedChanges).toHaveLength(0);
  });

  it("detects DEADLINE_CHANGE when task is rescheduled in subsequent meeting", () => {
    const original = makeSampleProposal();
    const fp = computeCanonicalTaskFingerprint(original.title, original.project.resolvedProjectId);

    memory.upsertCanonicalTask({
      id: "ctask-leo-3pl",
      title: original.title,
      normalizedTitle: normalizeTaskTitle(original.title),
      primaryOwnerId: "usr-leo",
      projectId: "proj-holiday",
      dueDate: "2026-11-28",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: fp,
    });

    // Meeting 2 pushes deadline to Dec 5
    const rescheduled = makeSampleProposal({
      dueDate: {
        status: "RESOLVED",
        resolvedDate: "2026-12-05",
        rawExpression: "Dec 5, 2026",
        reason: null,
      },
      evidence: {
        sourceQuote: "Leo will push the warehouse contract deadline to December 5.",
        evidenceFound: true,
        verifiedInSource: true,
        semanticSupport: "CONFIRMED",
        verificationFailureReason: null,
      },
    });

    const match = engine.evaluateProposal(rescheduled, "meet-2");
    expect(match.outcome).toBe("DEADLINE_CHANGE");
    expect(match.candidateCanonicalTaskId).toBe("ctask-leo-3pl");
    expect(match.proposedChanges).toContainEqual({
      field: "dueDate",
      fromValue: "2026-11-28",
      toValue: "2026-12-05",
    });
  });

  it("detects OWNER_CHANGE when task is reassigned to another teammate", () => {
    const original = makeSampleProposal();
    const fp = computeCanonicalTaskFingerprint(original.title, original.project.resolvedProjectId);

    memory.upsertCanonicalTask({
      id: "ctask-leo-3pl",
      title: original.title,
      normalizedTitle: normalizeTaskTitle(original.title),
      primaryOwnerId: "usr-leo",
      projectId: "proj-holiday",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: fp,
    });

    // Meeting 2 reassigns task to Sarah
    const reassigned = makeSampleProposal({
      owner: {
        status: "RESOLVED",
        resolvedMemberId: "usr-sarah",
        rawMention: "Sarah",
        candidateMemberIds: ["usr-sarah"],
      },
      evidence: {
        sourceQuote: "Sarah is taking over finalizing the warehouse 3PL contract from Leo.",
        evidenceFound: true,
        verifiedInSource: true,
        semanticSupport: "CONFIRMED",
        verificationFailureReason: null,
      },
    });

    const match = engine.evaluateProposal(reassigned, "meet-2");
    expect(match.outcome).toBe("OWNER_CHANGE");
    expect(match.candidateCanonicalTaskId).toBe("ctask-leo-3pl");
    expect(match.proposedChanges).toContainEqual({
      field: "primaryOwnerId",
      fromValue: "usr-leo",
      toValue: "usr-sarah",
    });
    expect(match.requiresHumanReview).toBe(true);
  });

  it("detects BLOCKER_ADDED when meeting mentions task is blocked or waiting", () => {
    const original = makeSampleProposal();
    const fp = computeCanonicalTaskFingerprint(original.title, original.project.resolvedProjectId);

    memory.upsertCanonicalTask({
      id: "ctask-leo-3pl",
      title: original.title,
      normalizedTitle: normalizeTaskTitle(original.title),
      status: "IN_PROGRESS",
      primaryOwnerId: "usr-leo",
      projectId: "proj-holiday",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: fp,
    });

    const blocked = makeSampleProposal({
      evidence: {
        sourceQuote: "Warehouse contract is blocked by legal review on indemnity terms.",
        evidenceFound: true,
        verifiedInSource: true,
        semanticSupport: "CONFIRMED",
        verificationFailureReason: null,
      },
    });

    const match = engine.evaluateProposal(blocked, "meet-2");
    expect(match.outcome).toBe("BLOCKER_ADDED");
    expect(match.proposedChanges).toContainEqual({
      field: "status",
      fromValue: "IN_PROGRESS",
      toValue: "BLOCKED",
    });
  });

  it("detects STATUS_UPDATE when task is marked completed", () => {
    const original = makeSampleProposal();
    const fp = computeCanonicalTaskFingerprint(original.title, original.project.resolvedProjectId);

    memory.upsertCanonicalTask({
      id: "ctask-leo-3pl",
      title: original.title,
      normalizedTitle: normalizeTaskTitle(original.title),
      status: "IN_PROGRESS",
      primaryOwnerId: "usr-leo",
      projectId: "proj-holiday",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: fp,
    });

    const completed = makeSampleProposal({
      evidence: {
        sourceQuote: "Leo finished and delivered the warehouse 3PL contract yesterday.",
        evidenceFound: true,
        verifiedInSource: true,
        semanticSupport: "CONFIRMED",
        verificationFailureReason: null,
      },
    });

    const match = engine.evaluateProposal(completed, "meet-2");
    expect(match.outcome).toBe("STATUS_UPDATE");
    expect(match.proposedChanges).toContainEqual({
      field: "status",
      fromValue: "IN_PROGRESS",
      toValue: "COMPLETED",
    });
  });

  it("surfaces ambiguous match for human review when owners differ on moderate similarity", () => {
    memory.upsertCanonicalTask({
      id: "ctask-maya-photo",
      title: "Approve photography for holiday bundle",
      normalizedTitle: normalizeTaskTitle("Approve photography for holiday bundle"),
      primaryOwnerId: "usr-maya",
      projectId: "proj-holiday",
      firstObservedMeetingId: "meet-1",
      lastObservedMeetingId: "meet-1",
      firstObservedAt: "2026-11-20T10:00:00Z",
      lastObservedAt: "2026-11-20T10:00:00Z",
      canonicalFingerprint: "fp-photo",
    });

    // Similar task title but assigned to someone else
    const proposal = makeSampleProposal({
      title: "Review photography for holiday bundle",
      confidence: "MEDIUM",
      owner: {
        status: "RESOLVED",
        resolvedMemberId: "usr-david",
        rawMention: "David",
        candidateMemberIds: ["usr-david"],
      },
      evidence: {
        sourceQuote: "David will review photography for holiday bundle.",
        evidenceFound: true,
        verifiedInSource: true,
        semanticSupport: "CONFIRMED",
        verificationFailureReason: null,
      },
    });

    const match = engine.evaluateProposal(proposal, "meet-2");
    expect(match.outcome).toBe("POSSIBLE_MATCH_REQUIRES_REVIEW");
    expect(match.candidateCanonicalTaskId).toBe("ctask-maya-photo");
    expect(match.requiresHumanReview).toBe(true);
  });
});

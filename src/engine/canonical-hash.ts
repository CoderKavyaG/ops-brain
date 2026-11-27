import crypto from "crypto";
import type { TaskProposal, TaskDependency } from "../contracts/task-proposal.js";
import { toCanonicalExecutionEdge } from "../contracts/task-proposal.js";

export interface CanonicalSourceMetadata {
  meetingId: string;
  sourceVersion?: number | string;
}

/**
 * Deterministically serializes any JavaScript object with recursively sorted keys.
 * Ensures consistent canonical string representation across runtimes and property insertion orders.
 */
export function deterministicStringify(val: unknown): string {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return "[" + val.map(deterministicStringify).join(",") + "]";
  }
  const keys = Object.keys(val as Record<string, unknown>).sort();
  const pairs = keys.map(
    (k) => JSON.stringify(k) + ":" + deterministicStringify((val as Record<string, unknown>)[k])
  );
  return "{" + pairs.join(",") + "}";
}

/**
 * Normalizes a dependency into a stable canonical structure.
 */
function normalizeDependency(declaringTaskId: string, dep: TaskDependency): Record<string, unknown> {
  const edge = toCanonicalExecutionEdge(declaringTaskId, dep);
  return {
    rawReference: dep.rawReference.trim(),
    targetTaskId: dep.targetTaskId ? dep.targetTaskId.trim() : null,
    relationshipType: dep.relationshipType,
    resolutionStatus: dep.resolutionStatus,
    provenance: dep.provenance ?? "EXPLICIT",
    inferenceReason: dep.inferenceReason ? dep.inferenceReason.trim() : null,
    evidenceQuote: dep.evidenceQuote.trim(),
    isCycleParticipant: Boolean(dep.isCycleParticipant),
    executionEdge: edge
      ? {
          prerequisiteTaskId: edge.prerequisiteTaskId,
          dependentTaskId: edge.dependentTaskId,
          declaredByTaskId: edge.declaredByTaskId,
          relationshipType: edge.relationshipType,
          evidenceQuote: edge.evidenceQuote.trim(),
        }
      : null,
  };
}

/**
 * Builds the canonical proposal representation covering EVERY execution-relevant contract field:
 *  - title
 *  - description
 *  - owner (status, resolvedMemberId, rawMention, candidateMemberIds)
 *  - dueDate (status, resolvedDate, rawExpression)
 *  - project (status, resolvedProjectId, rawMention, candidateProjectIds)
 *  - isConditional
 *  - dependencies (directed execution edges, rawReference, relationshipType, targetTaskId, evidenceQuote)
 *  - evidence (sourceQuote, evidenceFound, verifiedInSource, semanticSupport, failureReason)
 *  - source meeting identity and version
 *  - ambiguityFlags
 *  - clarificationReasons
 *
 * Explicitly EXCLUDES:
 *  - reviewStatus (mutable review state)
 *  - executionStatus (mutable execution state)
 *  - confidence (diagnostic extraction metadata)
 */
export function buildCanonicalProposalPayload(
  proposal: TaskProposal,
  source: CanonicalSourceMetadata
): Record<string, unknown> {
  const sortedDeps = [...(proposal.dependencies?.relationships ?? [])]
    .map((d) => normalizeDependency(proposal.id, d))
    .sort((a, b) => {
      const keyA = `${a.targetTaskId ?? ""}|${a.rawReference}|${a.relationshipType}`;
      const keyB = `${b.targetTaskId ?? ""}|${b.rawReference}|${b.relationshipType}`;
      return keyA.localeCompare(keyB);
    });

  return {
    meetingId: source.meetingId.trim(),
    sourceVersion: source.sourceVersion ?? 1,
    proposalId: proposal.id.trim(),
    title: proposal.title.trim(),
    description: (proposal.description ?? "").trim(),
    owner: {
      status: proposal.owner.status,
      resolvedMemberId: proposal.owner.resolvedMemberId ?? null,
      rawMention: proposal.owner.rawMention?.trim() ?? null,
      candidateMemberIds: [...(proposal.owner.candidateMemberIds ?? [])].sort(),
    },
    dueDate: {
      status: proposal.dueDate.status,
      resolvedDate: proposal.dueDate.resolvedDate ?? null,
      rawExpression: proposal.dueDate.rawExpression?.trim() ?? null,
    },
    project: {
      status: proposal.project.status,
      resolvedProjectId: proposal.project.resolvedProjectId ?? null,
      rawMention: proposal.project.rawMention?.trim() ?? null,
      candidateProjectIds: [...(proposal.project.candidateProjectIds ?? [])].sort(),
    },
    isConditional: Boolean(proposal.isConditional),
    dependencies: {
      relationships: sortedDeps,
      hasCycle: Boolean(proposal.dependencies?.hasCycle),
      cyclePath: proposal.dependencies?.cyclePath ? [...proposal.dependencies.cyclePath] : undefined,
    },
    evidence: {
      sourceQuote: proposal.evidence.sourceQuote.trim(),
      evidenceFound: Boolean(proposal.evidence.evidenceFound),
      verifiedInSource: Boolean(proposal.evidence.verifiedInSource),
      semanticSupport: proposal.evidence.semanticSupport ?? "NOT_EVALUATED",
      verificationFailureReason: proposal.evidence.verificationFailureReason ?? null,
    },
    ambiguityFlags: [...(proposal.ambiguityFlags ?? [])].sort(),
    clarificationReasons: [...(proposal.clarificationReasons ?? [])].sort(),
  };
}

/**
 * Computes a deterministic SHA-256 content hash of the canonical proposal representation.
 */
export function computeCanonicalProposalHash(
  proposal: TaskProposal,
  source: CanonicalSourceMetadata
): string {
  const payload = buildCanonicalProposalPayload(proposal, source);
  const canonicalString = deterministicStringify(payload);
  return crypto.createHash("sha256").update(canonicalString).digest("hex");
}

/**
 * Validates whether a proposal's computed canonical hash matches the expected hash.
 * Returns true if identical, false if content has been modified or mismatched.
 */
export function verifyProposalHash(
  proposal: TaskProposal,
  source: CanonicalSourceMetadata,
  expectedHash: string
): boolean {
  if (!expectedHash || typeof expectedHash !== "string") {
    return false;
  }
  const actualHash = computeCanonicalProposalHash(proposal, source);
  return actualHash === expectedHash.trim();
}


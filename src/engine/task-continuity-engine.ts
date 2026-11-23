import crypto from "crypto";
import type { OperationalMemory } from "../storage/operational-memory.js";
import type {
  CanonicalTask,
  TaskContinuityMatch,
  TaskContinuityOutcome,
  ContinuityEvaluationResult,
} from "../contracts/operational-memory.js";
import type { TaskProposal } from "../contracts/task-proposal.js";

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "to", "for", "of", "in", "on", "at", "by", "with", "from", "is", "our", "we"
]);

/**
 * Normalizes task titles for fuzzy matching and fingerprinting:
 * - Lowercases and trims
 * - Removes non-alphanumeric characters
 * - Strips common English stop words
 * - Normalizes spacing
 */
export function normalizeTaskTitle(rawTitle: string): string {
  if (!rawTitle) return "";
  const cleaned = rawTitle
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .join(" ")
    .trim();

  return cleaned || rawTitle.toLowerCase().trim();
}

/**
 * Computes deterministic canonical fingerprint for task continuity deduplication.
 */
export function computeCanonicalTaskFingerprint(title: string, projectId: string | null): string {
  const normTitle = normalizeTaskTitle(title);
  const projKey = projectId ? projectId.trim().toLowerCase() : "NO_PROJ";
  const raw = `${normTitle}::${projKey}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Computes token Jaccard similarity between two strings.
 */
export function calculateTokenSimilarity(a: string, b: string): number {
  const tokensA = new Set(normalizeTaskTitle(a).split(/\s+/).filter(Boolean));
  const tokensB = new Set(normalizeTaskTitle(b).split(/\s+/).filter(Boolean));

  if (tokensA.size === 0 && tokensB.size === 0) return 1.0;
  if (tokensA.size === 0 || tokensB.size === 0) return 0.0;

  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      intersection++;
    }
  }

  const union = new Set([...tokensA, ...tokensB]).size;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Cross-Meeting Task Continuity Engine.
 *
 * Evaluates extracted task proposals against persistent operational memory to:
 * - Detect existing tasks and link updates (status, owner, deadline, blocker)
 * - Prevent duplicate canonical task creation
 * - Identify blockers added and blockers resolved
 * - Detect superseded tasks
 * - Flag ambiguous matches for human review without false merges
 */
export class TaskContinuityEngine {
  constructor(private memory: OperationalMemory) { }

  evaluateProposal(
    proposal: TaskProposal,
    meetingId: string
  ): TaskContinuityMatch {
    const candidateProjectId = proposal.project.resolvedProjectId;
    const candidateOwnerId = proposal.owner.resolvedMemberId;
    const candidateDueDate = proposal.dueDate.resolvedDate;
    const candidateTitleNorm = normalizeTaskTitle(proposal.title);
    const candidateFingerprint = computeCanonicalTaskFingerprint(proposal.title, candidateProjectId);
    const evidenceText = (proposal.evidence.sourceQuote || "").toLowerCase();

    // Check for insufficient evidence
    if (!proposal.evidence?.sourceQuote || (proposal.evidence as any)?.confidence === "LOW") {
      if (evidenceText.length < 5) {
        return {
          proposalTempId: proposal.id,
          proposalTitle: proposal.title,
          outcome: "INSUFFICIENT_EVIDENCE",
          matchSignals: {
            fingerprintExactMatch: false,
            titleNormalizedSimilarity: 0,
            projectMatch: false,
            ownerMatch: false,
            dateShiftDetected: false,
            statusChangeDetected: false,
            blockerDetected: false,
          },
          confidence: 0.2,
          reason: "Extraction lacks sufficient corroborating evidence in meeting transcript.",
          proposedChanges: [],
          supportingEvidence: proposal.evidence.sourceQuote || "",
          requiresHumanReview: true,
        };
      }
    }

    // 1. Direct fingerprint match in operational memory
    const existingByFingerprint = this.memory.findCanonicalTaskByFingerprint(candidateFingerprint);
    if (existingByFingerprint) {
      return this.analyzeExistingTaskDiff(proposal, existingByFingerprint, 1.0, true);
    }

    // 2. Exact normalized title match across existing tasks
    const existingWithSameTitle = this.memory.findCanonicalTasksByNormalizedTitle(candidateTitleNorm);
    if (existingWithSameTitle.length === 1) {
      const match = existingWithSameTitle[0];
      const projectMatches = match.projectId === candidateProjectId;
      if (projectMatches || (!match.projectId && candidateProjectId)) {
        return this.analyzeExistingTaskDiff(proposal, match, 0.95, false);
      }
    }

    // 3. High token similarity search across operational memory
    const allTasks = this.memory.getAllCanonicalTasks().filter((t) => t.status !== "CANCELLED" && t.status !== "SUPERSEDED");
    let bestMatch: CanonicalTask | null = null;
    let highestSim = 0;

    for (const task of allTasks) {
      const sim = calculateTokenSimilarity(proposal.title, task.title);
      if (sim > highestSim) {
        highestSim = sim;
        bestMatch = task;
      }
    }

    // High confidence similarity match (same project and same owner or distinct enough)
    if (bestMatch && highestSim >= 0.55) {
      const projectMatches = bestMatch.projectId === candidateProjectId;
      const ownerMatches = bestMatch.primaryOwnerId === candidateOwnerId;

      if (projectMatches && ownerMatches) {
        return this.analyzeExistingTaskDiff(proposal, bestMatch, highestSim, false);
      }

      if (projectMatches && !ownerMatches) {
        // Same project, very similar task title, but different owner mentioned:
        // Could be reassignment, or distinct subtask requiring review.
        if (highestSim >= 0.85) {
          return this.analyzeExistingTaskDiff(proposal, bestMatch, highestSim, false);
        } else {
          return {
            proposalTempId: proposal.id,
            proposalTitle: proposal.title,
            outcome: "POSSIBLE_MATCH_REQUIRES_REVIEW",
            candidateCanonicalTaskId: bestMatch.id,
            matchSignals: {
              fingerprintExactMatch: false,
              titleNormalizedSimilarity: highestSim,
              projectMatch: projectMatches,
              ownerMatch: false,
              dateShiftDetected: false,
              statusChangeDetected: false,
              blockerDetected: false,
            },
            confidence: highestSim,
            reason: `High similarity (${Math.round(highestSim * 100)}%) to existing task '${bestMatch.title}', but owner differs ('${candidateOwnerId}' vs '${bestMatch.primaryOwnerId}'). Requires review before merging.`,
            proposedChanges: [],
            supportingEvidence: proposal.evidence.sourceQuote,
            requiresHumanReview: true,
          };
        }
      }

      // High similarity but one or both project contexts missing: potential ambiguous cross-project match
      if (!projectMatches && (!candidateProjectId || !bestMatch.projectId) && highestSim >= 0.8) {
        return {
          proposalTempId: proposal.id,
          proposalTitle: proposal.title,
          outcome: "POSSIBLE_MATCH_REQUIRES_REVIEW",
          candidateCanonicalTaskId: bestMatch.id,
          matchSignals: {
            fingerprintExactMatch: false,
            titleNormalizedSimilarity: highestSim,
            projectMatch: false,
            ownerMatch: ownerMatches,
            dateShiftDetected: false,
            statusChangeDetected: false,
            blockerDetected: false,
          },
          confidence: highestSim * 0.8,
          reason: `High title similarity (${Math.round(highestSim * 100)}%) to task in another project. Kept distinct to avoid false cross-project merge.`,
          proposedChanges: [],
          supportingEvidence: proposal.evidence.sourceQuote,
          requiresHumanReview: true,
        };
      }
    }

    // 4. Default: Genuine new task
    return {
      proposalTempId: proposal.id,
      proposalTitle: proposal.title,
      outcome: "NEW_TASK",
      matchSignals: {
        fingerprintExactMatch: false,
        titleNormalizedSimilarity: highestSim,
        projectMatch: Boolean(candidateProjectId),
        ownerMatch: Boolean(candidateOwnerId),
        dateShiftDetected: false,
        statusChangeDetected: false,
        blockerDetected: false,
      },
      confidence: 1.0,
      reason: "No matching canonical task found in operational memory. New task proposed.",
      proposedChanges: [],
      supportingEvidence: proposal.evidence.sourceQuote,
      requiresHumanReview: false,
    };
  }

  private analyzeExistingTaskDiff(
    proposal: TaskProposal,
    existing: CanonicalTask,
    similarity: number,
    exactFingerprint: boolean
  ): TaskContinuityMatch {
    const candidateOwnerId = proposal.owner.resolvedMemberId;
    const candidateDueDate = proposal.dueDate.resolvedDate;
    const evidenceText = (proposal.evidence.sourceQuote || "").toLowerCase();

    const changes: { field: string; fromValue: unknown; toValue: unknown }[] = [];
    let outcome: TaskContinuityOutcome = "DUPLICATE_MENTION";

    // Check for supersession
    if (evidenceText.includes("supersede") || evidenceText.includes("cancel") || evidenceText.includes("replaced by")) {
      return {
        proposalTempId: proposal.id,
        proposalTitle: proposal.title,
        outcome: "TASK_SUPERSEDED",
        candidateCanonicalTaskId: existing.id,
        matchSignals: {
          fingerprintExactMatch: exactFingerprint,
          titleNormalizedSimilarity: similarity,
          projectMatch: existing.projectId === proposal.project.resolvedProjectId,
          ownerMatch: existing.primaryOwnerId === candidateOwnerId,
          dateShiftDetected: false,
          statusChangeDetected: true,
          blockerDetected: false,
        },
        confidence: similarity,
        reason: `Task '${existing.title}' mentioned as superseded or cancelled.`,
        proposedChanges: [{ field: "status", fromValue: existing.status, toValue: "SUPERSEDED" }],
        supportingEvidence: proposal.evidence.sourceQuote,
        requiresHumanReview: true,
      };
    }

    // Check for blocker detection
    const isBlockerMention = evidenceText.includes("blocked by") ||
      evidenceText.includes("waiting on") ||
      evidenceText.includes("stuck on") ||
      evidenceText.includes("contingent on") ||
      proposal.isConditional;

    const isBlockerResolved = evidenceText.includes("unblocked") ||
      evidenceText.includes("blocker resolved") ||
      evidenceText.includes("no longer waiting");

    if (isBlockerMention && existing.status !== "BLOCKED") {
      outcome = "BLOCKER_ADDED";
      changes.push({ field: "status", fromValue: existing.status, toValue: "BLOCKED" });
    } else if (isBlockerResolved && existing.status === "BLOCKED") {
      outcome = "BLOCKER_RESOLVED";
      changes.push({ field: "status", fromValue: existing.status, toValue: "IN_PROGRESS" });
    }

    // Check for owner change
    if (candidateOwnerId && existing.primaryOwnerId && candidateOwnerId !== existing.primaryOwnerId) {
      // Safety safeguard: if task title is short/generic (< 3 content tokens) and neither has a project,
      // do not automatically assume reassignment — flag for human review to avoid false merge!
      const titleTokens = normalizeTaskTitle(existing.title).split(/\s+/).filter(Boolean);
      if (titleTokens.length < 3 && !existing.projectId && !proposal.project.resolvedProjectId) {
        return {
          proposalTempId: proposal.id,
          proposalTitle: proposal.title,
          outcome: "POSSIBLE_MATCH_REQUIRES_REVIEW",
          candidateCanonicalTaskId: existing.id,
          matchSignals: {
            fingerprintExactMatch: exactFingerprint,
            titleNormalizedSimilarity: similarity,
            projectMatch: false,
            ownerMatch: false,
            dateShiftDetected: false,
            statusChangeDetected: false,
            blockerDetected: false,
          },
          confidence: 0.5,
          reason: `Generic task title '${existing.title}' with no project context observed under different owner ('${candidateOwnerId}' vs '${existing.primaryOwnerId}'). Flagged for human review to prevent false merge.`,
          proposedChanges: [],
          supportingEvidence: proposal.evidence.sourceQuote,
          requiresHumanReview: true,
        };
      }

      outcome = outcome === "DUPLICATE_MENTION" ? "OWNER_CHANGE" : "EXISTING_TASK_UPDATE";
      changes.push({ field: "primaryOwnerId", fromValue: existing.primaryOwnerId, toValue: candidateOwnerId });
    }

    // Check for deadline shift
    if (candidateDueDate && existing.dueDate && candidateDueDate !== existing.dueDate) {
      outcome = outcome === "DUPLICATE_MENTION" ? "DEADLINE_CHANGE" : "EXISTING_TASK_UPDATE";
      changes.push({ field: "dueDate", fromValue: existing.dueDate, toValue: candidateDueDate });
    }

    // Check for description or title enrichment
    if (proposal.description && proposal.description !== existing.description && !existing.description) {
      if (outcome === "DUPLICATE_MENTION") outcome = "EXISTING_TASK_UPDATE";
      changes.push({ field: "description", fromValue: existing.description, toValue: proposal.description });
    }

    // Check if task mentioned as completed
    const isCompletedMention =
      evidenceText.includes("finished") ||
      evidenceText.includes("completed") ||
      evidenceText.includes("shipped") ||
      evidenceText.includes("delivered") ||
      evidenceText.includes("approved") ||
      evidenceText.includes("signed") ||
      evidenceText.includes("done");

    if (isCompletedMention && existing.status !== "COMPLETED") {
      outcome = "STATUS_UPDATE";
      const statusIdx = changes.findIndex((c) => c.field === "status");
      if (statusIdx >= 0) {
        changes[statusIdx].toValue = "COMPLETED";
      } else {
        changes.push({ field: "status", fromValue: existing.status, toValue: "COMPLETED" });
      }
    }

    return {
      proposalTempId: proposal.id,
      proposalTitle: proposal.title,
      outcome,
      candidateCanonicalTaskId: existing.id,
      matchSignals: {
        fingerprintExactMatch: exactFingerprint,
        titleNormalizedSimilarity: similarity,
        projectMatch: existing.projectId === proposal.project.resolvedProjectId,
        ownerMatch: existing.primaryOwnerId === candidateOwnerId,
        dateShiftDetected: Boolean(candidateDueDate && existing.dueDate && candidateDueDate !== existing.dueDate),
        statusChangeDetected: changes.some((c) => c.field === "status"),
        blockerDetected: isBlockerMention,
      },
      confidence: similarity,
      reason: outcome === "DUPLICATE_MENTION"
        ? `Task '${existing.title}' observed again without modifications.`
        : `Identified ${outcome} on canonical task '${existing.title}'.`,
      proposedChanges: changes,
      supportingEvidence: proposal.evidence.sourceQuote,
      requiresHumanReview: outcome === "OWNER_CHANGE",
    };
  }

  evaluateMeetingProposals(
    proposals: TaskProposal[],
    meetingId: string
  ): ContinuityEvaluationResult {
    const matches: TaskContinuityMatch[] = [];
    let newTasks = 0;
    let updates = 0;
    let reviews = 0;

    for (const proposal of proposals) {
      const match = this.evaluateProposal(proposal, meetingId);
      matches.push(match);

      if (match.outcome === "NEW_TASK") {
        newTasks++;
      } else if (match.outcome !== "DUPLICATE_MENTION") {
        updates++;
      }

      if (match.requiresHumanReview) {
        reviews++;
      }
    }

    return {
      meetingId,
      totalEvaluated: proposals.length,
      newTasksCount: newTasks,
      existingUpdatesCount: updates,
      reviewRequiredCount: reviews,
      matches,
    };
  }
}

import type { TaskDependency } from "../contracts/task-proposal.js";

export interface CandidateInferenceTask {
  proposalId: string;
  title: string;
  description?: string;
  evidenceQuote: string;
  rawDueDate?: string | null;
  resolvedDate?: string | null;
  existingDependencies: TaskDependency[];
}

export interface InferredDependencyResult {
  declaringTaskId: string;
  targetTaskId: string;
  rawReference: string;
  relationshipType: "DEPENDS_ON";
  resolutionStatus: "RESOLVED";
  provenance: "INFERRED";
  inferenceReason: string;
  evidenceQuote: string;
}

export const REVIEW_ACTIONS = /\b(?:review|approve|approval|sign\s*off|signoff|verify|verification|qa|test|critique|check)\b/i;
export const CREATION_ACTIONS = /\b(?:prepare|draft|write|create|author|produce|build|generate|design|compose|setup|set\s*up)\b/i;

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "for", "with", "by", "to", "in", "on", "at", "of", "product", "team", "project"
]);

/**
 * Normalizes an artifact phrase into significant tokens for similarity matching.
 */
export function extractArtifactTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

/**
 * Extracts artifact name following an action verb.
 * Uses non-capturing groups for action verbs to ensure match[1] reliably
 * captures the targeted artifact phrase without regex capture group pollution.
 */
export function extractArtifactPhrase(title: string, actionRegex: RegExp): string | null {
  if (!title || typeof title !== "string") {
    return null;
  }
  const pattern = new RegExp(
    `^.*?${actionRegex.source}(?:\\s+and\\s+${actionRegex.source})?\\s+(?:the\\s+|a\\s+|an\\s+)?(.*?)(?:\\s+(?:by|for|with|before|until|at)\\b|\\s*$|\\.)`,
    "i"
  );
  const match = title.match(pattern);
  if (match && match[1]) {
    const trimmed = match[1].trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/**
 * Deterministically infers workflow dependencies between tasks based on semantic artifact lifecycles.
 *
 * Invariants:
 * 1. NEVER infer a dependency based on dates alone (date ordering != causal dependency).
 * 2. Inferences must have a concrete domain justification (e.g. an artifact review requires artifact creation).
 * 3. Inferred dependencies are strictly non-execution suggestions until human confirmation.
 * 4. Cycle prevention: never infer a dependency that contradicts an existing explicit dependency.
 */
export function inferDeterministicDependencies(
  tasks: CandidateInferenceTask[]
): InferredDependencyResult[] {
  const inferred: InferredDependencyResult[] = [];

  for (const taskB of tasks) {
    // Check if taskB is a review/approval task
    if (!REVIEW_ACTIONS.test(taskB.title)) {
      continue;
    }

    const artifactPhraseB = extractArtifactPhrase(taskB.title, REVIEW_ACTIONS) || taskB.title;
    const tokensB = extractArtifactTokens(artifactPhraseB);
    if (tokensB.length === 0) continue;

    for (const taskA of tasks) {
      if (taskA.proposalId === taskB.proposalId) continue;

      // Check if taskA is a creation/preparation task
      if (!CREATION_ACTIONS.test(taskA.title)) {
        continue;
      }

      const artifactPhraseA = extractArtifactPhrase(taskA.title, CREATION_ACTIONS) || taskA.title;
      const tokensA = extractArtifactTokens(artifactPhraseA);
      if (tokensA.length === 0) continue;

      // Check overlap between artifact tokens
      const sharedTokens = tokensB.filter((t) => tokensA.includes(t));
      const hasMeaningfulOverlap =
        sharedTokens.length >= 1 &&
        (sharedTokens.length === tokensB.length ||
          tokensB.every((t) => tokensA.includes(t)) ||
          tokensA.every((t) => tokensB.includes(t)));

      if (!hasMeaningfulOverlap) {
        continue;
      }

      // Check if taskB already has an explicit dependency on taskA
      const alreadyHasDependency = taskB.existingDependencies.some(
        (d) => d.targetTaskId === taskA.proposalId || d.rawReference.toLowerCase().includes(taskA.title.toLowerCase())
      );
      if (alreadyHasDependency) {
        continue;
      }

      // Cycle Check: Does taskA already depend on taskB?
      const aDependsOnB = taskA.existingDependencies.some(
        (d) => d.targetTaskId === taskB.proposalId
      );
      if (aDependsOnB) {
        continue;
      }

      const cleanArtifact = sharedTokens.join(" ");
      inferred.push({
        declaringTaskId: taskB.proposalId,
        targetTaskId: taskA.proposalId,
        rawReference: taskA.title,
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        provenance: "INFERRED",
        inferenceReason: `Artifact review/approval requires the ${cleanArtifact} to be prepared first.`,
        evidenceQuote: taskB.evidenceQuote,
      });
    }
  }

  // Deterministic sorting of inferred dependencies
  return inferred.sort((a, b) => {
    const keyA = `${a.declaringTaskId}:${a.targetTaskId}:${a.inferenceReason}`;
    const keyB = `${b.declaringTaskId}:${b.targetTaskId}:${b.inferenceReason}`;
    return keyA.localeCompare(keyB);
  });
}

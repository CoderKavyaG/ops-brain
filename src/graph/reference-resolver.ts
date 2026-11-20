import type {
  DependencyRelationshipType,
} from "../contracts/raw-extraction.js";
import type {
  TaskReferenceTarget,
  ResolvedTaskReferenceResult,
} from "./types.js";

/**
 * Deterministically resolves a single task dependency reference against the current task batch.
 *
 * Support:
 * - Exact temporary references such as T1, T2.
 * - Exact normalized task titles.
 * - Exact configured task aliases.
 * - Case and surrounding whitespace normalization.
 *
 * Rules:
 * - One exact match -> RESOLVED.
 * - No match -> UNRESOLVED.
 * - Multiple distinct matching tasks -> AMBIGUOUS.
 * - Multiple matching fields on the SAME task count as ONE match.
 * - Detects self-references (declaring task referencing itself).
 * - Never uses fuzzy matching, edit distance, or semantic guessing.
 * - Preserves original raw reference and evidence quote.
 */
export function resolveTaskReference(
  declaringTaskId: string,
  rawReference: string,
  relationshipType: DependencyRelationshipType,
  evidenceQuote: string,
  batch: TaskReferenceTarget[]
): ResolvedTaskReferenceResult {
  const trimmed = rawReference.trim();
  if (trimmed === "") {
    return {
      rawReference,
      targetTaskId: null,
      relationshipType,
      resolutionStatus: "UNRESOLVED",
      candidateTaskIds: [],
      isSelfReference: false,
      evidenceQuote,
      rejectionReason: "Task reference string is empty",
    };
  }

  const normalizedRef = trimmed.toLowerCase();

  // Deduplicate matches by unique task ID so multiple matching fields
  // (e.g. title and alias both matching) on the SAME task count as ONE match.
  const matchingTasksMap = new Map<string, TaskReferenceTarget>();

  for (const task of batch) {
    const normalizedId = task.id.trim().toLowerCase();
    const normalizedTempId = task.tempId?.trim().toLowerCase();
    const normalizedTitle = task.title.trim().toLowerCase();
    const normalizedAliases = (task.aliases ?? []).map((a) =>
      a.trim().toLowerCase()
    );

    const matches =
      normalizedRef === normalizedId ||
      (normalizedTempId !== undefined && normalizedRef === normalizedTempId) ||
      normalizedRef === normalizedTitle ||
      normalizedAliases.includes(normalizedRef);

    if (matches) {
      matchingTasksMap.set(task.id, task);
    }
  }

  const matchingTasks = Array.from(matchingTasksMap.values());

  if (matchingTasks.length === 0) {
    return {
      rawReference,
      targetTaskId: null,
      relationshipType,
      resolutionStatus: "UNRESOLVED",
      candidateTaskIds: [],
      isSelfReference: false,
      evidenceQuote,
      rejectionReason: `No task matching reference '${rawReference}' found in the current batch`,
    };
  }

  if (matchingTasks.length > 1) {
    return {
      rawReference,
      targetTaskId: null,
      relationshipType,
      resolutionStatus: "AMBIGUOUS",
      candidateTaskIds: matchingTasks.map((t) => t.id).sort(),
      isSelfReference: false,
      evidenceQuote,
      rejectionReason: `Multiple distinct tasks matched reference '${rawReference}': [${matchingTasks
        .map((t) => t.id)
        .sort()
        .join(", ")}]`,
    };
  }

  const matched = matchingTasks[0];
  const isSelf = matched.id === declaringTaskId;

  return {
    rawReference,
    targetTaskId: matched.id,
    relationshipType,
    resolutionStatus: "RESOLVED",
    candidateTaskIds: [matched.id],
    isSelfReference: isSelf,
    evidenceQuote,
    rejectionReason: isSelf
      ? `Self-dependency detected: task '${declaringTaskId}' references itself`
      : undefined,
  };
}

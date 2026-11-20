import type { BenchmarkErrorType, BenchmarkExampleError } from "./types.js";

/**
 * Creates an error entry with structured classification.
 */
export function createBenchmarkError(
  type: BenchmarkErrorType,
  message: string,
  taskTitle?: string
): BenchmarkExampleError {
  return {
    type,
    message,
    taskTitle,
  };
}

/**
 * Description taxonomy for all benchmark error classifications.
 */
export const BENCHMARK_ERROR_DESCRIPTIONS: Record<BenchmarkErrorType, string> = {
  MISSED_COMMITMENT:
    "An expected task commitment from the meeting notes was omitted by the extractor.",
  FALSE_COMMITMENT:
    "A task was extracted when no commitment existed in the ground truth (e.g. casual idea or banter).",
  WRONG_OWNER:
    "The extracted task owner resolution did not match the expected ground-truth owner.",
  UNSUPPORTED_OWNER:
    "An owner was assigned or guessed when the ground truth was explicitly unassigned.",
  WRONG_DATE:
    "The extracted due date did not match the expected calendar date.",
  UNSUPPORTED_DATE:
    "A due date was assigned or guessed when the ground truth was unset.",
  WRONG_PROJECT:
    "The extracted project resolution did not match the expected project.",
  MISSED_DEPENDENCY:
    "An expected directed dependency relationship was missing from the extracted task.",
  FALSE_DEPENDENCY:
    "A dependency relationship was extracted that did not exist in the ground truth.",
  AMBIGUOUS_REFERENCE_NOT_FLAGGED:
    "An ambiguous owner, date, or dependency was silently resolved without flagging.",
  EVIDENCE_NOT_FOUND:
    "The extracted evidence quote could not be verified in the source transcript.",
  NEGATION_MISINTERPRETED:
    "A proposal that was explicitly rejected or negated was extracted as an active commitment.",
  CONDITIONAL_COMMITMENT_MISINTERPRETED:
    "A conditional statement was extracted as an unconditional commitment without clarification.",
};

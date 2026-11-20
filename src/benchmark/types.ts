import { z } from "zod";
import {
  MeetingInput,
  TeamDirectory,
  ProjectDirectory,
} from "../contracts/index.js";

/**
 * Expected task dependency relationship.
 */
export interface ExpectedTaskDependency {
  targetTitleOrReference: string;
  relationshipType: "DEPENDS_ON" | "BLOCKS" | "RELATED_TO";
}

/**
 * Expected task in gold evaluation dataset.
 */
export const ExpectedTaskSchema = z
  .object({
    expectedTitle: z.string().min(1),
    expectedOwnerStatus: z.enum([
      "RESOLVED",
      "UNASSIGNED",
      "UNRESOLVED",
      "AMBIGUOUS",
    ]),
    expectedResolvedMemberId: z.string().nullable().optional(),
    expectedDateStatus: z.enum(["RESOLVED", "AMBIGUOUS", "UNSET"]),
    expectedResolvedDate: z.string().nullable().optional(), // YYYY-MM-DD
    expectedProjectStatus: z.enum([
      "RESOLVED",
      "UNASSIGNED",
      "UNRESOLVED",
      "AMBIGUOUS",
    ]),
    expectedResolvedProjectId: z.string().nullable().optional(),
    expectedDependencies: z
      .array(
        z
          .object({
            targetTitleOrReference: z.string().min(1),
            relationshipType: z.enum(["DEPENDS_ON", "BLOCKS", "RELATED_TO"]),
          })
          .strict()
      )
      .default([]),
    expectedAmbiguityFlags: z.array(z.string()).default([]),
    expectedReviewStatus: z
      .enum(["READY_FOR_APPROVAL", "NEEDS_CLARIFICATION"])
      .default("READY_FOR_APPROVAL"),
    expectedEvidenceQuote: z.string().min(1),
    isMilestone: z.boolean().default(false),
    isNegated: z.boolean().default(false), // Discussion that rejected commitment
    isConditional: z.boolean().default(false), // Conditional idea
  })
  .strict();

export interface ExpectedTask {
  expectedTitle: string;
  expectedOwnerStatus: "RESOLVED" | "UNASSIGNED" | "UNRESOLVED" | "AMBIGUOUS";
  expectedResolvedMemberId?: string | null;
  expectedDateStatus: "RESOLVED" | "AMBIGUOUS" | "UNSET";
  expectedResolvedDate?: string | null;
  expectedProjectStatus: "RESOLVED" | "UNASSIGNED" | "UNRESOLVED" | "AMBIGUOUS";
  expectedResolvedProjectId?: string | null;
  expectedDependencies?: ExpectedTaskDependency[];
  expectedAmbiguityFlags?: string[];
  expectedReviewStatus?: "READY_FOR_APPROVAL" | "NEEDS_CLARIFICATION";
  expectedEvidenceQuote: string;
  isMilestone?: boolean;
  isNegated?: boolean;
  isConditional?: boolean;
}

/**
 * An individual benchmark evaluation example.
 */
export interface GoldBenchmarkExample {
  id: string;
  description: string;
  tags: string[];
  meeting: MeetingInput;
  teamDirectory: TeamDirectory;
  projectDirectory: ProjectDirectory;
  expectedTasks: ExpectedTask[];
}

/**
 * Complete evaluation benchmark dataset.
 */
export interface GoldBenchmarkDataset {
  version: string;
  description: string;
  examples: GoldBenchmarkExample[];
}

/**
 * Benchmark evaluation metrics across examples.
 *
 * Formal Metric Definitions:
 *
 * 1. Task Commitment Metrics:
 *    - truePositives (TP): Number of matched expected-predicted task pairs using maximum-weight bipartite matching.
 *    - falsePositives (FP): Number of extracted task proposals that could not be matched to any expected ground truth task.
 *    - falseNegatives (FN): Number of expected tasks that were not matched to any extracted task proposal.
 *    - precision: TP / totalExtractedTasks. Denominator: totalExtractedTasks (TP + FP). (1.0 if totalExtractedTasks == 0 && totalExpectedTasks == 0, else 0.0 if totalExtractedTasks == 0).
 *    - recall: TP / totalExpectedTasks. Denominator: totalExpectedTasks (TP + FN). (1.0 if totalExpectedTasks == 0).
 *    - f1: 2 * (precision * recall) / (precision + recall). (0.0 if precision + recall == 0, or 1.0 if precision == 1.0 && recall == 1.0).
 *    - falseCommitmentRate: FP / totalExtractedTasks. Denominator: totalExtractedTasks (TP + FP). Measures proportion of extracted tasks that are hallucinations/false commitments.
 *
 * 2. Field Accuracy vs. Field Coverage (Evaluated on correctly matched tasks, TP):
 *    - ownerAccuracy: Matched tasks where predicted owner matches expected owner (status and resolved member ID). Denominator: TP (if TP == 0, 1.0 if totalExpectedTasks == 0 else 0.0).
 *    - ownerCoverage: Matched tasks where owner was successfully resolved (RESOLVED) or correctly identified as UNASSIGNED when ground truth was UNASSIGNED. AMBIGUOUS, UNRESOLVED, or missing predictions are NOT covered. Denominator: TP.
 *    - unsupportedOwnerRate: Matched tasks where expected owner was UNASSIGNED but model assigned an owner (RESOLVED). Denominator: matched tasks with expected UNASSIGNED owner (0.0 if none).
 *    - dateAccuracy: Matched tasks where predicted date matches expected date (status and resolved date). Denominator: TP.
 *    - dateCoverage: Matched tasks where date was successfully resolved (RESOLVED) or correctly identified as UNSET when ground truth was UNSET. AMBIGUOUS, omitted, or unresolved dates are NOT covered. Denominator: TP.
 *    - unsupportedDateRate: Matched tasks where expected date was UNSET but model assigned a date (RESOLVED). Denominator: matched tasks with expected UNSET date (0.0 if none).
 *    - projectAccuracy: Matched tasks where predicted project matches expected project (status and resolved project ID). Denominator: TP.
 *    - projectCoverage: Matched tasks where project was successfully resolved (RESOLVED) or correctly identified as UNASSIGNED when ground truth was UNASSIGNED. AMBIGUOUS, UNRESOLVED, or missing predictions are NOT covered. Denominator: TP.
 *    - evidenceProvenanceRate: Matched tasks where extracted evidence quote was verified in source notes. Denominator: TP.
 *      Note: This establishes textual provenance in meeting notes, NOT semantic support.
 *
 * 3. Dependency Metrics:
 *    - dependencyPrecision: matchedDependenciesCount / totalExtractedDependenciesCount. Denominator: totalExtractedDependenciesCount (1.0 if 0 extracted and 0 expected, else 0.0).
 *    - dependencyRecall: matchedDependenciesCount / totalExpectedDependenciesCount. Denominator: totalExpectedDependenciesCount (1.0 if 0 expected).
 *    - dependencyF1: 2 * (depPrecision * depRecall) / (depPrecision + depRecall).
 *
 * 4. Ambiguity Metrics (Distinguishing TP, FP, FN; explicitly excludes unassigned ownership):
 *    - correctlyFlaggedAmbiguityCount (TP_amb): Matched tasks where ambiguity was expected AND correctly flagged.
 *    - missedAmbiguityCount (FN_amb): Matched tasks where ambiguity was expected but NOT flagged.
 *    - incorrectlyFlaggedAmbiguityCount (FP_amb): Matched tasks where ambiguity was NOT expected but was flagged.
 *    - ambiguityPrecision: TP_amb / (TP_amb + FP_amb). Denominator: total flagged ambiguity (TP_amb + FP_amb). (1.0 if 0 flagged and 0 expected).
 *    - ambiguityRecall: TP_amb / (TP_amb + FN_amb). Denominator: total expected ambiguity (TP_amb + FN_amb). (1.0 if 0 expected).
 *    - ambiguityF1: 2 * (ambPrecision * ambRecall) / (ambPrecision + ambRecall).
 *    - ambiguityAccuracy: Matched tasks where expected ambiguity presence equals predicted ambiguity presence, divided by TP.
 */
export interface BenchmarkMetrics {
  totalExpectedTasks: number;
  totalExtractedTasks: number;
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  precision: number;
  recall: number;
  f1: number;
  
  // Field Accuracy
  ownerAccuracy: number;
  dateAccuracy: number;
  projectAccuracy: number;
  
  // Field Coverage
  ownerCoverage: number;
  dateCoverage: number;
  projectCoverage: number;
  
  // Dependency Metrics
  dependencyPrecision: number;
  dependencyRecall: number;
  dependencyF1: number;
  
  // Hallucination and Unsupported Field Rates
  falseCommitmentRate: number;
  unsupportedOwnerRate: number;
  unsupportedDateRate: number;
  evidenceProvenanceRate: number;
  
  // Ambiguity Metrics
  ambiguityAccuracy: number;
  ambiguityPrecision: number;
  ambiguityRecall: number;
  ambiguityF1: number;
  correctlyFlaggedAmbiguityCount: number;
  missedAmbiguityCount: number;
  incorrectlyFlaggedAmbiguityCount: number;
}

/**
 * Error taxonomy for classifying extraction errors.
 */
export const BenchmarkErrorTypeSchema = z.enum([
  "MISSED_COMMITMENT",
  "FALSE_COMMITMENT",
  "WRONG_OWNER",
  "UNSUPPORTED_OWNER",
  "WRONG_DATE",
  "UNSUPPORTED_DATE",
  "WRONG_PROJECT",
  "MISSED_DEPENDENCY",
  "FALSE_DEPENDENCY",
  "AMBIGUOUS_REFERENCE_NOT_FLAGGED",
  "EVIDENCE_NOT_FOUND",
  "NEGATION_MISINTERPRETED",
  "CONDITIONAL_COMMITMENT_MISINTERPRETED",
]);
export type BenchmarkErrorType = z.infer<typeof BenchmarkErrorTypeSchema>;

export interface BenchmarkExampleError {
  type: BenchmarkErrorType;
  message: string;
  taskTitle?: string;
}

/**
 * Evaluation result for a single example.
 */
export interface BenchmarkExampleResult {
  exampleId: string;
  description: string;
  tags: string[];
  passed: boolean;
  expectedTasksCount: number;
  extractedTasksCount: number;
  matchedTasksCount: number;
  errors: BenchmarkExampleError[];
}

/**
 * Machine-readable benchmark report.
 */
export interface BenchmarkReport {
  datasetVersion: string;
  adapterName: string;
  adapterVersion: string;
  evaluationTimestamp: string;
  overallMetrics: BenchmarkMetrics;
  categoryMetrics: Record<string, BenchmarkMetrics>;
  perExampleResults: BenchmarkExampleResult[];
  errorClassifications: Record<BenchmarkErrorType, number>;
  unsupportedOrInventedFieldsCount: number;
}

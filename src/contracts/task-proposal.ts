import { z } from "zod";
import {
  DependencyRelationshipTypeSchema,
  ExtractionConfidenceSchema,
} from "./raw-extraction.js";

/**
 * Owner resolution status.
 * Distinguishes resolved members, ambiguous candidates, explicitly unassigned tasks, and unrecognized mentions.
 */
export const OwnerResolutionStatusSchema = z.enum([
  "RESOLVED",
  "AMBIGUOUS",
  "UNASSIGNED",
  "UNRESOLVED",
]);
export type OwnerResolutionStatus = z.infer<typeof OwnerResolutionStatusSchema>;

export const ResolvedOwnerSchema = z
  .object({
    status: OwnerResolutionStatusSchema,
    resolvedMemberId: z.string().nullable().default(null),
    rawMention: z.string().nullable().default(null),
    candidateMemberIds: z.array(z.string()).default([]),
  })
  .strict();
export type ResolvedOwner = z.infer<typeof ResolvedOwnerSchema>;

/**
 * Project resolution status.
 * Distinguishes resolved projects, ambiguous candidates, unassigned projects, and unrecognized mentions.
 */
export const ProjectResolutionStatusSchema = z.enum([
  "RESOLVED",
  "AMBIGUOUS",
  "UNASSIGNED",
  "UNRESOLVED",
]);
export type ProjectResolutionStatus = z.infer<
  typeof ProjectResolutionStatusSchema
>;

export const ResolvedProjectSchema = z
  .object({
    status: ProjectResolutionStatusSchema,
    resolvedProjectId: z.string().nullable().default(null),
    rawMention: z.string().nullable().default(null),
    candidateProjectIds: z.array(z.string()).default([]),
  })
  .strict();
export type ResolvedProject = z.infer<typeof ResolvedProjectSchema>;

/**
 * Date resolution status.
 * Distinguishes exact resolved calendar dates from ambiguous expressions and intentionally unset dates.
 */
export const DateResolutionStatusSchema = z.enum([
  "RESOLVED",
  "AMBIGUOUS",
  "UNSET",
]);
export type DateResolutionStatus = z.infer<typeof DateResolutionStatusSchema>;

/**
 * Checks whether YYYY-MM-DD represents a real calendar date (e.g. catches Feb 30 or leap year errors).
 */
export function isValidCalendarDateString(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [yearStr, monthStr, dayStr] = val.split("-");
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  const day = parseInt(dayStr, 10);

  if (month < 1 || month > 12 || day < 1 || day > 31) return false;

  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export const ResolvedDateSchema = z
  .object({
    status: DateResolutionStatusSchema,
    resolvedDate: z
      .string()
      .refine(isValidCalendarDateString, {
        message:
          "Resolved date must be a valid calendar date in YYYY-MM-DD format",
      })
      .nullable()
      .default(null),
    rawExpression: z.string().nullable().default(null),
    reason: z.string().nullable().default(null),
  })
  .strict();
export type ResolvedDate = z.infer<typeof ResolvedDateSchema>;

/**
 * Resolution status of a dependency reference.
 */
export const DependencyResolutionStatusSchema = z.enum([
  "RESOLVED",
  "UNRESOLVED",
  "AMBIGUOUS",
]);
export type DependencyResolutionStatus = z.infer<
  typeof DependencyResolutionStatusSchema
>;

/**
 * Provenance category of a dependency relationship.
 *  - EXPLICIT: Directly extracted and verified from meeting transcript.
 *  - INFERRED: Deterministically suggested by workflow rule; pending human confirmation.
 *  - CONFIRMED: Previously inferred dependency explicitly confirmed by an authorized human.
 */
export const DependencyProvenanceTypeSchema = z.enum([
  "EXPLICIT",
  "INFERRED",
  "CONFIRMED",
]);
export type DependencyProvenanceType = z.infer<
  typeof DependencyProvenanceTypeSchema
>;

/**
 * Resolved directed dependency relationship on a task proposal.
 */
export const TaskDependencySchema = z
  .object({
    rawReference: z.string().min(1, "Raw dependency reference must not be empty"),
    targetTaskId: z.string().nullable().default(null),
    relationshipType: DependencyRelationshipTypeSchema,
    resolutionStatus: DependencyResolutionStatusSchema.default("UNRESOLVED"),
    provenance: DependencyProvenanceTypeSchema.optional(),
    inferenceReason: z.string().nullable().optional(),
    evidenceQuote: z
      .string()
      .min(1, "Dependency evidence quote must not be empty"),
    isCycleParticipant: z.boolean().default(false),
  })
  .strict()
  .refine(
    (data) => {
      if (data.resolutionStatus === "RESOLVED") {
        return (
          typeof data.targetTaskId === "string" &&
          data.targetTaskId.trim().length > 0
        );
      }
      return true;
    },
    {
      message:
        "A resolved dependency must specify a non-empty targetTaskId",
      path: ["targetTaskId"],
    }
  )
  .refine(
    (data) => {
      if (
        data.resolutionStatus === "UNRESOLVED" ||
        data.resolutionStatus === "AMBIGUOUS"
      ) {
        return data.targetTaskId === null;
      }
      return true;
    },
    {
      message:
        "An unresolved or ambiguous dependency cannot specify a targetTaskId",
      path: ["targetTaskId"],
    }
  );

export type TaskDependency = z.infer<typeof TaskDependencySchema>;

export const DependencyInfoSchema = z
  .object({
    relationships: z.array(TaskDependencySchema).default([]),
    hasCycle: z.boolean().default(false),
    cyclePath: z.array(z.string()).optional(),
  })
  .strict();
export type DependencyInfo = z.infer<typeof DependencyInfoSchema>;

/**
 * Canonical execution dependency edge in the task DAG.
 */
export interface CanonicalExecutionEdge {
  prerequisiteTaskId: string;
  dependentTaskId: string;
  declaredByTaskId: string;
  relationshipType: "DEPENDS_ON" | "BLOCKS";
  evidenceQuote: string;
}

export function toCanonicalExecutionEdge(
  declaringTaskId: string,
  dependency: TaskDependency
): CanonicalExecutionEdge | null {
  // Inferred dependencies are review suggestions only and MUST NOT become active execution edges
  if (dependency.provenance === "INFERRED") {
    return null;
  }

  if (
    dependency.resolutionStatus !== "RESOLVED" ||
    !dependency.targetTaskId ||
    dependency.targetTaskId.trim() === ""
  ) {
    return null;
  }

  if (dependency.relationshipType === "DEPENDS_ON") {
    return {
      prerequisiteTaskId: dependency.targetTaskId,
      dependentTaskId: declaringTaskId,
      declaredByTaskId: declaringTaskId,
      relationshipType: "DEPENDS_ON",
      evidenceQuote: dependency.evidenceQuote,
    };
  }

  if (dependency.relationshipType === "BLOCKS") {
    return {
      prerequisiteTaskId: declaringTaskId,
      dependentTaskId: dependency.targetTaskId,
      declaredByTaskId: declaringTaskId,
      relationshipType: "BLOCKS",
      evidenceQuote: dependency.evidenceQuote,
    };
  }

  return null;
}

/**
 * Evidence verification semantics against the source meeting content.
 * Discloses provenance existence (evidenceFound) while explicitly noting
 * that semantic commitment support is not verified by substring matching alone.
 */
export const EvidenceVerificationSchema = z
  .object({
    sourceQuote: z.string().min(1, "Evidence quote must not be empty"),
    evidenceFound: z.boolean().default(false),
    verifiedInSource: z.boolean(), // Backward-compatible alias for evidenceFound
    semanticSupport: z
      .enum(["NOT_EVALUATED", "CONFIRMED", "CONTRADICTED"])
      .default("NOT_EVALUATED"),
    verificationFailureReason: z.string().nullable().default(null),
    limitations: z.string().optional(),
  })
  .strict();
export type EvidenceVerification = z.infer<typeof EvidenceVerificationSchema>;

/**
 * Proposal review status.
 */
export const ProposalReviewStatusSchema = z.enum([
  "READY_FOR_APPROVAL",
  "NEEDS_CLARIFICATION",
]);
export type ProposalReviewStatus = z.infer<typeof ProposalReviewStatusSchema>;

/**
 * Final structured task proposal.
 */
export const TaskProposalSchema = z
  .object({
    id: z.string().min(1, "Task proposal ID must not be empty"),
    title: z.string().min(1, "Task title must not be empty"),
    description: z.string().default(""),
    owner: ResolvedOwnerSchema,
    project: ResolvedProjectSchema,
    dueDate: ResolvedDateSchema,
    dependencies: DependencyInfoSchema,
    evidence: EvidenceVerificationSchema,
    confidence: ExtractionConfidenceSchema,
    reviewStatus: ProposalReviewStatusSchema,
    ambiguityFlags: z.array(z.string()).default([]),
    clarificationReasons: z.array(z.string()).default([]),
    isConditional: z.boolean().optional().default(false),
  })
  .strict();
export type TaskProposal = z.infer<typeof TaskProposalSchema>;

export const TaskProposalBatchSchema = z
  .object({
    meetingId: z.string().min(1),
    processedAt: z.string().datetime(),
    tasks: z.array(TaskProposalSchema),
    summary: z
      .object({
        totalTasks: z.number().int().nonnegative(),
        readyForApproval: z.number().int().nonnegative(),
        needsClarification: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type TaskProposalBatch = z.infer<typeof TaskProposalBatchSchema>;

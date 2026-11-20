import { z } from "zod";
import { DependencyRelationshipTypeSchema } from "../contracts/raw-extraction.js";

/**
 * Minimal interface of a task candidate needed for dependency resolution.
 */
export const TaskReferenceTargetSchema = z
  .object({
    id: z.string().min(1),
    tempId: z.string().min(1).optional(),
    title: z.string().min(1),
    aliases: z.array(z.string().min(1)).optional().default([]),
  })
  .strict();

export interface TaskReferenceTarget {
  id: string;
  tempId?: string;
  title: string;
  aliases?: string[];
}

/**
 * Result of resolving a raw dependency reference against the batch of tasks.
 */
export const ResolvedTaskReferenceResultSchema = z
  .object({
    rawReference: z.string().min(1),
    targetTaskId: z.string().nullable(),
    relationshipType: DependencyRelationshipTypeSchema,
    resolutionStatus: z.enum(["RESOLVED", "UNRESOLVED", "AMBIGUOUS"]),
    candidateTaskIds: z.array(z.string()).default([]),
    isSelfReference: z.boolean().default(false),
    evidenceQuote: z.string().min(1),
    rejectionReason: z.string().optional(),
  })
  .strict();
export type ResolvedTaskReferenceResult = z.infer<
  typeof ResolvedTaskReferenceResultSchema
>;

/**
 * Canonical directed execution edge.
 * Always oriented: prerequisiteTaskId -> dependentTaskId.
 * Meaning: prerequisiteTaskId must complete before dependentTaskId can begin.
 */
export const CanonicalGraphEdgeSchema = z
  .object({
    prerequisiteTaskId: z.string().min(1),
    dependentTaskId: z.string().min(1),
    declarations: z
      .array(
        z
          .object({
            declaredByTaskId: z.string().min(1),
            relationshipType: z.enum(["DEPENDS_ON", "BLOCKS"]),
            evidenceQuote: z.string().min(1),
          })
          .strict()
      )
      .min(1),
  })
  .strict();
export type CanonicalGraphEdge = z.infer<typeof CanonicalGraphEdgeSchema>;

/**
 * Informational relationship (RELATED_TO).
 * Does not create an execution constraint in the DAG.
 */
export const InformationalRelationshipSchema = z
  .object({
    sourceTaskId: z.string().min(1),
    targetTaskId: z.string().min(1),
    evidenceQuote: z.string().min(1),
  })
  .strict();
export type InformationalRelationship = z.infer<
  typeof InformationalRelationshipSchema
>;

/**
 * Validation issue identified during graph construction or traversal.
 */
export const GraphValidationIssueTypeSchema = z.enum([
  "CYCLE",
  "SELF_DEPENDENCY",
  "DANGLING_REFERENCE",
  "UNRESOLVED_REFERENCE",
  "AMBIGUOUS_REFERENCE",
  "DUPLICATE_EDGE",
  "DUPLICATE_TASK_ID",
  "DUPLICATE_TEMP_ID",
]);
export type GraphValidationIssueType = z.infer<
  typeof GraphValidationIssueTypeSchema
>;

export const GraphValidationIssueSchema = z
  .object({
    type: GraphValidationIssueTypeSchema,
    severity: z.enum(["ERROR", "WARNING"]),
    message: z.string().min(1),
    taskIds: z.array(z.string()).default([]),
  })
  .strict();
export type GraphValidationIssue = z.infer<typeof GraphValidationIssueSchema>;

/**
 * Complete result of the dependency graph validation engine.
 */
export const DependencyGraphResultSchema = z
  .object({
    tasks: z.array(z.string()),
    edges: z.array(CanonicalGraphEdgeSchema),
    informationalRelationships: z.array(InformationalRelationshipSchema),
    /**
     * True strictly when no directed execution cycles or self-dependencies exist.
     */
    isStructurallyAcyclic: z.boolean(),
    /**
     * True strictly when all approval requirements are met:
     * - Graph is structurally acyclic
     * - No unresolved references
     * - No ambiguous references
     * - No self-dependencies
     * - No duplicate task or temporary IDs
     * - No dangling references
     */
    isApprovalReady: z.boolean(),
    /**
     * Backward-compatible alias for isApprovalReady.
     */
    isValid: z.boolean(),
    hasCycles: z.boolean(),
    cycleTaskIds: z.array(z.string()),
    cyclePaths: z.array(z.array(z.string())),
    topologicalOrder: z.array(z.string()).nullable(),
    isolatedTaskIds: z.array(z.string()),
    issues: z.array(GraphValidationIssueSchema),
  })
  .strict();
export type DependencyGraphResult = z.infer<typeof DependencyGraphResultSchema>;

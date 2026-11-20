import { z } from "zod";

/**
 * Directed relationship types between tasks.
 * Differentiates blocking dependencies from informational relationships.
 */
export const DependencyRelationshipTypeSchema = z.enum([
  "DEPENDS_ON",
  "BLOCKS",
  "RELATED_TO",
]);

export type DependencyRelationshipType = z.infer<
  typeof DependencyRelationshipTypeSchema
>;

/**
 * Raw dependency reference as extracted from meeting text.
 * The model does NOT invent internal task IDs; it references tasks using
 * temporary markers (e.g., "T1") or descriptive references/titles (e.g. "database migration"),
 * along with verbatim evidence establishing the relationship.
 */
export const RawDependencyReferenceSchema = z
  .object({
    taskReference: z.string().min(1, "Task reference must not be empty"),
    relationshipType: DependencyRelationshipTypeSchema,
    evidenceQuote: z
      .string()
      .min(1, "Dependency evidence quote must not be empty"),
  })
  .strict();

export type RawDependencyReference = z.infer<
  typeof RawDependencyReferenceSchema
>;

/**
 * Confidence level assigned to an extraction.
 */
export const ExtractionConfidenceSchema = z.enum(["HIGH", "MEDIUM", "LOW"]);

export type ExtractionConfidence = z.infer<typeof ExtractionConfidenceSchema>;

/**
 * Raw task candidate directly emitted by the extraction model.
 * Preserves verbatim mentions without premature normalization.
 * Missing fields are represented as null, never hallucinated.
 */
export const RawExtractedTaskSchema = z
  .object({
    tempId: z.string().min(1, "Temporary task ID must not be empty"),
    title: z.string().min(1, "Task title must not be empty"),
    description: z
      .string()
      .nullable()
      .optional()
      .transform((val) => val ?? ""),
    rawOwner: z.string().min(1).nullable().default(null),
    rawDueDate: z.string().min(1).nullable().default(null),
    rawProject: z.string().min(1).nullable().default(null),
    rawDependencies: z.array(RawDependencyReferenceSchema).default([]),
    evidenceQuote: z.string().min(1, "Evidence quote must not be empty"),
    confidence: ExtractionConfidenceSchema,
    isConditional: z.boolean().optional().default(false),
  })
  .strict();

export type RawExtractedTask = Omit<
  z.infer<typeof RawExtractedTaskSchema>,
  "isConditional"
> & {
  isConditional?: boolean;
};

/**
 * Batch container for raw extractions from a single meeting document.
 */
export const RawExtractionResultSchema = z
  .object({
    tasks: z.array(RawExtractedTaskSchema),
  })
  .strict();

export type RawExtractionResult = {
  tasks: RawExtractedTask[];
};

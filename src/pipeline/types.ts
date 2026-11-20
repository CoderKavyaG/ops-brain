import { z } from "zod";
import {
  MeetingInput,
  TeamDirectory,
  ProjectDirectory,
  RawExtractionResult,
  TaskProposal,
  TaskProposalSchema,
} from "../contracts/index.js";
import {
  DependencyGraphResult,
  DependencyGraphResultSchema,
} from "../graph/types.js";

/**
 * Extraction adapter interface.
 * Decouples pipeline orchestration from any specific model or mock provider.
 */
export interface IExtractionAdapter {
  extract(
    meeting: MeetingInput
  ): Promise<RawExtractionResult> | RawExtractionResult;
}

/**
 * Pipeline review and validation status.
 * - READY_FOR_APPROVAL: All proposals are unambiguous, evidence is verified, and dependency graph is acyclic and valid.
 * - NEEDS_CLARIFICATION: Execution succeeded structurally, but one or more tasks or dependencies require human clarification.
 * - REJECTED: Pipeline failed validation (e.g. invalid input, invalid extraction output, severe schema violations).
 */
export const PipelineStatusSchema = z.enum([
  "READY_FOR_APPROVAL",
  "NEEDS_CLARIFICATION",
  "REJECTED",
]);
export type PipelineStatus = z.infer<typeof PipelineStatusSchema>;

/**
 * Diagnostics captured during extraction and deterministic resolution.
 */
export const PipelineDiagnosticSchema = z
  .object({
    stage: z.string().min(1),
    level: z.enum(["INFO", "WARNING", "ERROR"]),
    message: z.string().min(1),
    details: z.record(z.unknown()).optional(),
  })
  .strict();
export type PipelineDiagnostic = z.infer<typeof PipelineDiagnosticSchema>;

/**
 * Final structured output of the meeting-to-task pipeline.
 */
export const PipelineResultSchema = z
  .object({
    meetingId: z.string().min(1),
    pipelineRunId: z.string().min(1),
    processedAt: z.string().datetime(),
    status: PipelineStatusSchema,
    proposals: z.array(TaskProposalSchema),
    graphResult: DependencyGraphResultSchema.nullable(),
    diagnostics: z.array(PipelineDiagnosticSchema),
    summary: z
      .object({
        totalTasks: z.number().int().nonnegative(),
        readyForApproval: z.number().int().nonnegative(),
        needsClarification: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type PipelineResult = z.infer<typeof PipelineResultSchema>;

/**
 * Options supplied to the pipeline orchestrator.
 */
export interface PipelineRunOptions {
  meeting: MeetingInput;
  teamDirectory: TeamDirectory;
  projectDirectory: ProjectDirectory;
  extractor: IExtractionAdapter;
  pipelineRunId?: string;
  nowIso?: string; // Injectable reference time for pipeline metadata determinism
  allowUnassignedMilestones?: boolean; // Permits milestones without an individual owner to be approved
}

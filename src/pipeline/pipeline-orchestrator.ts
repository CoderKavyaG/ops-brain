import {
  MeetingInputSchema,
  RawExtractionResultSchema,
  type TaskProposal,
  type TaskDependency,
} from "../contracts/index.js";
import { resolveOwner } from "../resolvers/owner.js";
import { resolveProject } from "../resolvers/project.js";
import { resolveDate } from "../resolvers/date.js";
import {
  buildAndValidateDependencyGraph,
  resolveTaskReference,
  type TaskReferenceTarget,
  type TaskDependencyDeclaration,
} from "../graph/index.js";
import { inferDeterministicDependencies } from "../graph/inference-engine.js";
import { verifyEvidenceQuote } from "./evidence-verifier.js";
import type {
  PipelineRunOptions,
  PipelineResult,
  PipelineDiagnostic,
} from "./types.js";

/**
 * Executes the deterministic meeting-to-task extraction and validation pipeline.
 *
 * Pipeline Stages:
 * 1. Validate incoming meeting input contract.
 * 2. Invoke extraction adapter (mock or provider).
 * 3. Validate raw extraction output contract.
 * 4. Resolve owner references against team directory.
 * 5. Resolve project references against project directory.
 * 6. Resolve due-date references relative to meeting timestamp and timezone.
 * 7. Assign deterministic proposal IDs (PROP-1, PROP-2...).
 * 8. Resolve dependency references against the current proposal batch.
 * 9. Build and validate canonical dependency graph.
 * 10. Enrich proposals and synthesize final pipeline report.
 */
export async function runMeetingPipeline(
  options: PipelineRunOptions
): Promise<PipelineResult> {
  const diagnostics: PipelineDiagnostic[] = [];
  const processedAt = options.nowIso ?? new Date().toISOString();
  const pipelineRunId = options.pipelineRunId ?? "run-1";

  // Stage 1: Validate meeting input
  const meetingParse = MeetingInputSchema.safeParse(options.meeting);
  if (!meetingParse.success) {
    const errorDetails = meetingParse.error.flatten();
    diagnostics.push({
      stage: "INPUT_VALIDATION",
      level: "ERROR",
      message: "Meeting input validation failed against MeetingInputSchema",
      details: { errors: errorDetails.fieldErrors },
    });

    return {
      meetingId: options.meeting?.id ?? "unknown",
      pipelineRunId,
      processedAt,
      status: "REJECTED",
      proposals: [],
      graphResult: null,
      diagnostics,
      summary: {
        totalTasks: 0,
        readyForApproval: 0,
        needsClarification: 0,
      },
    };
  }
  const meeting = meetingParse.data;

  // Stage 2: Invoke extraction adapter
  let rawExtractionResult: unknown;
  try {
    rawExtractionResult = await options.extractor.extract(meeting);
  } catch (err: unknown) {
    diagnostics.push({
      stage: "EXTRACTION",
      level: "ERROR",
      message: `Extraction adapter threw an error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    });

    return {
      meetingId: meeting.id,
      pipelineRunId,
      processedAt,
      status: "REJECTED",
      proposals: [],
      graphResult: null,
      diagnostics,
      summary: {
        totalTasks: 0,
        readyForApproval: 0,
        needsClarification: 0,
      },
    };
  }

  // Stage 3: Validate raw extraction output
  const rawParse = RawExtractionResultSchema.safeParse(rawExtractionResult);
  if (!rawParse.success) {
    diagnostics.push({
      stage: "RAW_EXTRACTION_VALIDATION",
      level: "ERROR",
      message:
        "Raw extraction output failed validation against RawExtractionResultSchema",
      details: { errors: rawParse.error.flatten() },
    });

    return {
      meetingId: meeting.id,
      pipelineRunId,
      processedAt,
      status: "REJECTED",
      proposals: [],
      graphResult: null,
      diagnostics,
      summary: {
        totalTasks: 0,
        readyForApproval: 0,
        needsClarification: 0,
      },
    };
  }
  const rawTasks = rawParse.data.tasks;

  // Stage 4-7: Deterministic Entity Resolution and Proposal Assignment
  interface IntermediateTask {
    proposalId: string;
    tempId: string;
    title: string;
    description: string;
    rawOwner: string | null;
    rawProject: string | null;
    rawDueDate: string | null;
    rawDependencies: {
      taskReference: string;
      relationshipType: "DEPENDS_ON" | "BLOCKS" | "RELATED_TO";
      evidenceQuote: string;
    }[];
    evidenceQuote: string;
    confidence: "HIGH" | "MEDIUM" | "LOW";
    isConditional: boolean;
    resolvedOwner: ReturnType<typeof resolveOwner>;
    resolvedProject: ReturnType<typeof resolveProject>;
    resolvedDate: ReturnType<typeof resolveDate>;
    verifiedEvidence: ReturnType<typeof verifyEvidenceQuote>;
  }

  const intermediateTasks: IntermediateTask[] = rawTasks.map((rawTask, idx) => {
    const proposalId = `PROP-${idx + 1}`;
    const resolvedOwner = resolveOwner(rawTask.rawOwner, options.teamDirectory);
    const resolvedProject = resolveProject(
      rawTask.rawProject,
      options.projectDirectory
    );
    const resolvedDate = resolveDate(
      rawTask.rawDueDate,
      meeting.meetingDate,
      meeting.timezone
    );
    const verifiedEvidence = verifyEvidenceQuote(
      meeting.content,
      rawTask.evidenceQuote
    );

    return {
      proposalId,
      tempId: rawTask.tempId,
      title: rawTask.title,
      description: rawTask.description,
      rawOwner: rawTask.rawOwner,
      rawProject: rawTask.rawProject,
      rawDueDate: rawTask.rawDueDate,
      rawDependencies: rawTask.rawDependencies,
      evidenceQuote: rawTask.evidenceQuote,
      confidence: rawTask.confidence,
      isConditional: rawTask.isConditional ?? false,
      resolvedOwner,
      resolvedProject,
      resolvedDate,
      verifiedEvidence,
    };
  });

  // Stage 8: Prepare target targets for Graph Construction
  const graphTargets: TaskReferenceTarget[] = intermediateTasks.map((t) => ({
    id: t.proposalId,
    tempId: t.tempId,
    title: t.title,
  }));

  const graphDeclarations: TaskDependencyDeclaration[] = [];
  for (const t of intermediateTasks) {
    for (const dep of t.rawDependencies) {
      graphDeclarations.push({
        declaringTaskId: t.proposalId,
        rawReference: dep.taskReference,
        relationshipType: dep.relationshipType,
        evidenceQuote: dep.evidenceQuote,
      });
    }
  }

  // Stage 9: Build and Validate Canonical Dependency Graph
  const graphResult = buildAndValidateDependencyGraph(
    graphTargets,
    graphDeclarations
  );

  // Compute Task-Level Graph Scope:
  // Identify directly flawed tasks (cycle participants or tasks declaring unresolved/ambiguous/dangling dependencies)
  const flawedTaskIds = new Set<string>();
  for (const cycleTaskId of graphResult.cycleTaskIds) {
    flawedTaskIds.add(cycleTaskId);
  }
  for (const issue of graphResult.issues) {
    if (issue.severity === "ERROR") {
      for (const taskId of issue.taskIds) {
        flawedTaskIds.add(taskId);
      }
    }
  }

  // Propagate downstream along canonical edges (prerequisite -> dependent)
  // If task U is flawed and edge U -> V exists (V depends on U), then V is affected
  const affectedByGraphIssues = new Set<string>(flawedTaskIds);
  const queue = Array.from(flawedTaskIds);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of graphResult.edges) {
      if (
        edge.prerequisiteTaskId === current &&
        !affectedByGraphIssues.has(edge.dependentTaskId)
      ) {
        affectedByGraphIssues.add(edge.dependentTaskId);
        queue.push(edge.dependentTaskId);
      }
    }
  }

  // Stage 9.5: Deterministic Workflow Dependency Inference
  // Computes non-execution review suggestions (e.g. artifact review requiring artifact creation)
  const candidateInferenceTasks = intermediateTasks.map((t) => {
    const existing = t.rawDependencies.map((dep) => {
      const refRes = resolveTaskReference(
        t.proposalId,
        dep.taskReference,
        dep.relationshipType,
        dep.evidenceQuote,
        graphTargets
      );
      return {
        rawReference: dep.taskReference,
        targetTaskId: refRes.targetTaskId,
        relationshipType: dep.relationshipType,
        resolutionStatus: refRes.resolutionStatus,
        provenance: "EXPLICIT" as const,
        inferenceReason: null,
        evidenceQuote: dep.evidenceQuote,
        isCycleParticipant: false,
      };
    });
    return {
      proposalId: t.proposalId,
      title: t.title,
      description: t.description,
      evidenceQuote: t.evidenceQuote,
      rawDueDate: t.rawDueDate,
      resolvedDate: t.resolvedDate.resolvedDate,
      existingDependencies: existing,
    };
  });

  const allInferredDependencies = inferDeterministicDependencies(candidateInferenceTasks);

  // Stage 10: Produce Final Task Proposals
  const finalProposals: TaskProposal[] = intermediateTasks.map((t) => {
    const ambiguityFlags: string[] = [];
    const clarificationReasons: string[] = [];

    // Milestone distinction for unassigned owner policy
    const isMilestone =
      t.title.toLowerCase().includes("milestone") ||
      t.description.toLowerCase().includes("milestone");

    // Owner checks:
    // Distinguish RESOLVED, UNASSIGNED, UNRESOLVED, AMBIGUOUS
    if (t.resolvedOwner.status === "UNASSIGNED") {
      ambiguityFlags.push("UNASSIGNED_OWNER");
      if (isMilestone && options.allowUnassignedMilestones) {
        // Business policy permits explicitly unassigned milestones without blocking approval
      } else {
        clarificationReasons.push(
          "Task has no committed owner in meeting notes (requires human assignment decision)"
        );
      }
    } else if (t.resolvedOwner.status === "AMBIGUOUS") {
      ambiguityFlags.push("AMBIGUOUS_OWNER");
      clarificationReasons.push(
        `Multiple candidates match owner mention '${t.rawOwner}': [${t.resolvedOwner.candidateMemberIds.join(", ")}]`
      );
    } else if (t.resolvedOwner.status === "UNRESOLVED") {
      ambiguityFlags.push("UNRESOLVED_OWNER");
      clarificationReasons.push(
        `Owner mention '${t.rawOwner}' could not be resolved against team directory`
      );
    }

    // Project checks
    if (t.resolvedProject.status === "AMBIGUOUS") {
      ambiguityFlags.push("AMBIGUOUS_PROJECT");
      clarificationReasons.push(
        `Multiple projects match project mention '${t.rawProject}': [${t.resolvedProject.candidateProjectIds.join(", ")}]`
      );
    } else if (t.resolvedProject.status === "UNRESOLVED") {
      ambiguityFlags.push("UNRESOLVED_PROJECT");
      clarificationReasons.push(
        `Project mention '${t.rawProject}' could not be resolved against project directory`
      );
    }

    // Due date checks
    if (t.resolvedDate.status === "AMBIGUOUS") {
      ambiguityFlags.push("AMBIGUOUS_DUE_DATE");
      clarificationReasons.push(
        `Due date '${t.rawDueDate}' is ambiguous: ${t.resolvedDate.reason}`
      );
    }

    // Conditional commitment check
    if (t.isConditional) {
      ambiguityFlags.push("CONDITIONAL_COMMITMENT");
      clarificationReasons.push(
        "Task commitment is contingent upon an unconfirmed external condition or event"
      );
    }

    // Evidence checks
    if (!t.verifiedEvidence.evidenceFound) {
      ambiguityFlags.push("UNVERIFIED_EVIDENCE");
      clarificationReasons.push(
        t.verifiedEvidence.reason ?? "Evidence quote not found in meeting notes"
      );
    }

    // Dependency resolution & cycle derivation for this specific task
    const resolvedDeps: TaskDependency[] = t.rawDependencies.map((dep) => {
      const refRes = resolveTaskReference(
        t.proposalId,
        dep.taskReference,
        dep.relationshipType,
        dep.evidenceQuote,
        graphTargets
      );

      const isCyclePart =
        graphResult.cycleTaskIds.includes(t.proposalId) ||
        (refRes.targetTaskId !== null &&
          graphResult.cycleTaskIds.includes(refRes.targetTaskId));

      if (refRes.resolutionStatus === "UNRESOLVED") {
        ambiguityFlags.push("UNRESOLVED_DEPENDENCY");
        clarificationReasons.push(
          `Unresolved dependency reference '${dep.taskReference}'`
        );
      } else if (refRes.resolutionStatus === "AMBIGUOUS") {
        ambiguityFlags.push("AMBIGUOUS_DEPENDENCY");
        clarificationReasons.push(
          `Ambiguous dependency reference '${dep.taskReference}' matching: [${refRes.candidateTaskIds.join(", ")}]`
        );
      } else if (refRes.isSelfReference) {
        ambiguityFlags.push("SELF_DEPENDENCY");
        clarificationReasons.push("Task references itself as a dependency");
      }

      return {
        rawReference: dep.taskReference,
        targetTaskId: refRes.targetTaskId,
        relationshipType: dep.relationshipType,
        resolutionStatus: refRes.resolutionStatus,
        provenance: "EXPLICIT" as const,
        inferenceReason: null,
        evidenceQuote: dep.evidenceQuote,
        isCycleParticipant: isCyclePart,
      };
    });

    // Append non-execution inferred dependency suggestions for this task
    const inferredForThisTask = allInferredDependencies.filter(
      (inf) => inf.declaringTaskId === t.proposalId
    );
    for (const inf of inferredForThisTask) {
      resolvedDeps.push({
        rawReference: inf.rawReference,
        targetTaskId: inf.targetTaskId,
        relationshipType: inf.relationshipType,
        resolutionStatus: inf.resolutionStatus,
        provenance: "INFERRED" as const,
        inferenceReason: inf.inferenceReason,
        evidenceQuote: inf.evidenceQuote,
        isCycleParticipant: false,
      });
    }

    const isTaskInCycle = graphResult.cycleTaskIds.includes(t.proposalId);
    if (isTaskInCycle) {
      ambiguityFlags.push("DEPENDENCY_CYCLE");
      clarificationReasons.push(
        "Task participates in a directed execution cycle"
      );
    }

    // Targeted Graph Scope:
    // Only tasks directly or transitively affected by graph issues are blocked by graph errors
    const isAffectedByGraphIssue = affectedByGraphIssues.has(t.proposalId);
    if (isAffectedByGraphIssue && !isTaskInCycle) {
      clarificationReasons.push(
        "Task depends on or is involved with an unresolved dependency graph issue"
      );
    }

    // Determine task-level review status:
    // A task is READY_FOR_APPROVAL only if it has zero clarification reasons
    // and is not affected by graph errors
    const reviewStatus: "READY_FOR_APPROVAL" | "NEEDS_CLARIFICATION" =
      clarificationReasons.length === 0 && !isAffectedByGraphIssue
        ? "READY_FOR_APPROVAL"
        : "NEEDS_CLARIFICATION";

    const taskCyclePath = graphResult.cyclePaths.find((path) =>
      path.includes(t.proposalId)
    );

    return {
      id: t.proposalId,
      title: t.title,
      description: t.description,
      owner: t.resolvedOwner,
      project: t.resolvedProject,
      dueDate: t.resolvedDate,
      dependencies: {
        relationships: resolvedDeps,
        hasCycle: isTaskInCycle,
        cyclePath: taskCyclePath,
      },
      evidence: {
        sourceQuote: t.evidenceQuote,
        evidenceFound: t.verifiedEvidence.evidenceFound,
        verifiedInSource: t.verifiedEvidence.verifiedInSource,
        semanticSupport: t.verifiedEvidence.semanticSupport,
        verificationFailureReason: t.verifiedEvidence.reason,
        limitations: t.verifiedEvidence.limitations,
      },
      confidence: t.confidence,
      reviewStatus,
      ambiguityFlags: Array.from(new Set(ambiguityFlags)).sort(),
      clarificationReasons: Array.from(new Set(clarificationReasons)).sort(),
      isConditional: t.isConditional,
    };
  });

  // Synthesize Summary and Status
  const totalTasks = finalProposals.length;
  const readyForApproval = finalProposals.filter(
    (p) => p.reviewStatus === "READY_FOR_APPROVAL"
  ).length;
  const needsClarification = totalTasks - readyForApproval;

  let status: "READY_FOR_APPROVAL" | "NEEDS_CLARIFICATION" =
    "READY_FOR_APPROVAL";

  if (totalTasks === 0) {
    status = "READY_FOR_APPROVAL";
  } else if (
    readyForApproval === totalTasks &&
    graphResult.isApprovalReady
  ) {
    status = "READY_FOR_APPROVAL";
  } else {
    // If ANY task needs clarification OR the graph as a whole has blocking issues,
    // the batch-level pipeline status reports NEEDS_CLARIFICATION
    status = "NEEDS_CLARIFICATION";
  }

  return {
    meetingId: meeting.id,
    pipelineRunId,
    processedAt,
    status,
    proposals: finalProposals,
    graphResult,
    diagnostics,
    summary: {
      totalTasks,
      readyForApproval,
      needsClarification,
    },
  };
}

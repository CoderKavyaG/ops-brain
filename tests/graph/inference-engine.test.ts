import { describe, it, expect } from "vitest";
import {
  extractArtifactPhrase,
  extractArtifactTokens,
  inferDeterministicDependencies,
  REVIEW_ACTIONS,
  CREATION_ACTIONS,
  type CandidateInferenceTask,
} from "../../src/graph/inference-engine.js";
import { toCanonicalExecutionEdge } from "../../src/contracts/task-proposal.js";

describe("Milestone 8.3.2 — Dependency Inference Engine", () => {
  it("1. 'Prepare the product photography brief' and 'Review and approve the photography brief' identify the same artifact", () => {
    const titleA = "Prepare the product photography brief";
    const titleB = "Review and approve the photography brief";

    const phraseA = extractArtifactPhrase(titleA, CREATION_ACTIONS);
    const phraseB = extractArtifactPhrase(titleB, REVIEW_ACTIONS);

    expect(phraseA).toBe("product photography brief");
    expect(phraseB).toBe("photography brief");

    const tokensA = extractArtifactTokens(phraseA!);
    const tokensB = extractArtifactTokens(phraseB!);

    // Significant tokens must match identically (ignoring stop word "product")
    expect(tokensA).toEqual(["photography", "brief"]);
    expect(tokensB).toEqual(["photography", "brief"]);
  });

  it("2. The resulting inferred dependency has the correct prerequisite and dependent direction", () => {
    const tasks: CandidateInferenceTask[] = [
      {
        proposalId: "PROP-1",
        title: "Prepare the product photography brief",
        evidenceQuote: "Rohan will prepare the product photography brief by 23 November 2026.",
        existingDependencies: [],
      },
      {
        proposalId: "PROP-2",
        title: "Review and approve the photography brief",
        evidenceQuote: "Kavya will review and approve the photography brief by 24 November 2026.",
        existingDependencies: [],
      },
    ];

    const inferred = inferDeterministicDependencies(tasks);

    expect(inferred).toHaveLength(1);
    const edge = inferred[0];

    // Dependent task is PROP-2 (review task declares dependency)
    expect(edge.declaringTaskId).toBe("PROP-2");
    // Prerequisite task is PROP-1 (creation/preparation task)
    expect(edge.targetTaskId).toBe("PROP-1");
    expect(edge.relationshipType).toBe("DEPENDS_ON");
    expect(edge.resolutionStatus).toBe("RESOLVED");
    expect(edge.inferenceReason).toContain("photography brief");
  });

  it("3. Its provenance is strictly INFERRED", () => {
    const tasks: CandidateInferenceTask[] = [
      {
        proposalId: "PROP-1",
        title: "Draft the marketing copy",
        evidenceQuote: "Draft marketing copy",
        existingDependencies: [],
      },
      {
        proposalId: "PROP-2",
        title: "Review the marketing copy",
        evidenceQuote: "Review marketing copy",
        existingDependencies: [],
      },
    ];

    const inferred = inferDeterministicDependencies(tasks);

    expect(inferred).toHaveLength(1);
    expect(inferred[0].provenance).toBe("INFERRED");
  });

  it("4. The inferred edge does not enter the active execution graph before confirmation", () => {
    const tasks: CandidateInferenceTask[] = [
      {
        proposalId: "PROP-1",
        title: "Create the landing page copy",
        evidenceQuote: "Create landing page copy",
        existingDependencies: [],
      },
      {
        proposalId: "PROP-2",
        title: "Approve the landing page copy",
        evidenceQuote: "Approve landing page copy",
        existingDependencies: [],
      },
    ];

    const inferred = inferDeterministicDependencies(tasks);
    expect(inferred).toHaveLength(1);

    const inferredDep = {
      rawReference: inferred[0].rawReference,
      targetTaskId: inferred[0].targetTaskId,
      relationshipType: inferred[0].relationshipType,
      resolutionStatus: inferred[0].resolutionStatus,
      provenance: inferred[0].provenance,
      inferenceReason: inferred[0].inferenceReason,
      evidenceQuote: inferred[0].evidenceQuote,
      isCycleParticipant: false,
    };

    // toCanonicalExecutionEdge must strictly return null for INFERRED provenance
    const executionEdge = toCanonicalExecutionEdge("PROP-2", inferredDep);
    expect(executionEdge).toBeNull();

    // Only after human confirmation does it become an execution edge
    const confirmedDep = {
      ...inferredDep,
      provenance: "CONFIRMED" as const,
    };
    const confirmedExecutionEdge = toCanonicalExecutionEdge("PROP-2", confirmedDep);
    expect(confirmedExecutionEdge).not.toBeNull();
    expect(confirmedExecutionEdge?.dependentTaskId).toBe("PROP-2");
    expect(confirmedExecutionEdge?.prerequisiteTaskId).toBe("PROP-1");
  });

  it("5. Unrelated artifacts do not generate dependencies", () => {
    const tasks: CandidateInferenceTask[] = [
      {
        proposalId: "PROP-1",
        title: "Prepare the product photography brief",
        evidenceQuote: "Rohan will prepare the product photography brief",
        existingDependencies: [],
      },
      {
        proposalId: "PROP-2",
        title: "Review and approve the packaging design",
        evidenceQuote: "Kavya will review packaging design",
        existingDependencies: [],
      },
      {
        proposalId: "PROP-3",
        title: "Create the landing page copy",
        evidenceQuote: "Rohan will create landing page copy",
        existingDependencies: [],
      },
    ];

    const inferred = inferDeterministicDependencies(tasks);
    // Photography brief vs Packaging design vs Landing page copy: zero overlap
    expect(inferred).toHaveLength(0);
  });

  it("6. Cycles are still detected and rejected safely", () => {
    const tasks: CandidateInferenceTask[] = [
      {
        proposalId: "PROP-1",
        title: "Prepare the photography brief",
        evidenceQuote: "Prepare brief",
        // Task 1 already has an explicit dependency on Task 2
        existingDependencies: [
          {
            rawReference: "PROP-2",
            targetTaskId: "PROP-2",
            relationshipType: "DEPENDS_ON",
            resolutionStatus: "RESOLVED",
            provenance: "EXPLICIT",
            inferenceReason: null,
            evidenceQuote: "explicit prerequisite",
            isCycleParticipant: false,
          },
        ],
      },
      {
        proposalId: "PROP-2",
        title: "Review the photography brief",
        evidenceQuote: "Review brief",
        existingDependencies: [],
      },
    ];

    // Inferring Task 2 -> Task 1 would introduce a cycle (Task 1 -> Task 2 -> Task 1)
    const inferred = inferDeterministicDependencies(tasks);
    expect(inferred).toHaveLength(0);
  });

  it("7. Handles missing, empty, or unrecognized phrases safely without throwing", () => {
    expect(extractArtifactPhrase("", CREATION_ACTIONS)).toBeNull();
    expect(extractArtifactPhrase("Deploy database migration", CREATION_ACTIONS)).toBeNull();
    expect(extractArtifactPhrase("Review", REVIEW_ACTIONS)).toBeNull();
    expect(extractArtifactPhrase("Prepare", CREATION_ACTIONS)).toBeNull();

    const tasks: CandidateInferenceTask[] = [
      {
        proposalId: "PROP-1",
        title: "Unrecognized task title",
        evidenceQuote: "Some quote",
        existingDependencies: [],
      },
      {
        proposalId: "PROP-2",
        title: "",
        evidenceQuote: "Empty title quote",
        existingDependencies: [],
      },
    ];

    expect(inferDeterministicDependencies(tasks)).toHaveLength(0);
  });
});

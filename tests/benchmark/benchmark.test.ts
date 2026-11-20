import { describe, it, expect } from "vitest";
import {
  runBenchmark,
  goldBenchmarkDataset,
  BENCHMARK_ERROR_DESCRIPTIONS,
  greedyBipartiteMatching,
  maximumWeightBipartiteMatching,
  computeTaskMatchScore,
  computeMaxBipartiteCardinality,
  computeExpectedTaskContentKey,
  computeProposalContentKey,
  type GoldBenchmarkDataset,
  type GoldBenchmarkExample,
} from "../../src/benchmark/index.js";
import type {
  RawExtractionResult,
  MeetingInput,
} from "../../src/contracts/index.js";
import type { IExtractionAdapter } from "../../src/pipeline/index.js";

/**
 * Adapter that generates raw extracted tasks mirroring ground truth.
 */
class IdealGroundTruthAdapter implements IExtractionAdapter {
  constructor(private dataset: GoldBenchmarkDataset) {}

  extract(meeting: MeetingInput): RawExtractionResult {
    const example = this.dataset.examples.find((e) => e.meeting.id === meeting.id);
    if (!example || example.expectedTasks.length === 0) {
      return { tasks: [] };
    }

    return {
      tasks: example.expectedTasks.map((t, idx) => ({
        tempId: `T${idx + 1}`,
        title: t.expectedTitle,
        description: "",
        rawOwner:
          t.expectedOwnerStatus === "RESOLVED"
            ? (t.expectedResolvedMemberId ?? null)
            : t.expectedOwnerStatus === "AMBIGUOUS"
            ? "Alex"
            : t.expectedOwnerStatus === "UNRESOLVED"
            ? "Ghost Contractor"
            : null,
        rawDueDate:
          t.expectedDateStatus === "RESOLVED"
            ? t.expectedResolvedDate ?? "2026-11-25"
            : t.expectedDateStatus === "AMBIGUOUS"
            ? "soon"
            : null,
        rawProject:
          t.expectedProjectStatus === "RESOLVED" ? "D2C Brand Growth" : null,
        rawDependencies: (t.expectedDependencies ?? []).map((d) => ({
          taskReference: d.targetTitleOrReference,
          relationshipType: d.relationshipType,
          evidenceQuote: t.expectedEvidenceQuote,
        })),
        evidenceQuote: t.expectedEvidenceQuote,
        confidence: "HIGH",
      })),
    };
  }
}

/**
 * Adapter that intentionally introduces classification errors to test the taxonomy.
 */
class FlawedAdapter implements IExtractionAdapter {
  extract(meeting: MeetingInput): RawExtractionResult {
    if (meeting.id === "m-13") {
      // Negated meeting: hallucinates an active task
      return {
        tasks: [
          {
            tempId: "T1",
            title: "Launch mobile app",
            description: "Rejected task",
            rawOwner: "Priya",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote:
              "We explicitly decided NOT to launch the mobile app this quarter. Cancel all mobile app tasks.",
            confidence: "HIGH",
          },
        ],
      };
    }

    if (meeting.id === "m-07") {
      // Unassigned milestone: invents an owner and an unsupported date
      return {
        tasks: [
          {
            tempId: "T1",
            title: "Brand expansion milestone",
            description: "",
            rawOwner: "Aman", // Unsupported owner
            rawDueDate: "2026-12-31", // Wrong date (expected 2026-12-15)
            rawProject: null,
            rawDependencies: [],
            evidenceQuote:
              "The team agreed the brand expansion milestone will be reached by 2026-12-15.",
            confidence: "HIGH",
          },
        ],
      };
    }

    return { tasks: [] };
  }
}

describe("Milestone 5: Model-Independent Evaluation Benchmark", () => {
  describe("Dataset Integrity and Taxonomy", () => {
    it("gold dataset contains 21 diverse examples covering all required categories", () => {
      expect(goldBenchmarkDataset.examples.length).toBeGreaterThanOrEqual(20);

      const allTags = new Set(goldBenchmarkDataset.examples.flatMap((e) => e.tags));
      expect(allTags).toContain("english");
      expect(allTags).toContain("hinglish");
      expect(allTags).toContain("gujarati");
      expect(allTags).toContain("unassigned-milestone");
      expect(allTags).toContain("ambiguous-owner");
      expect(allTags).toContain("vague-date");
      expect(allTags).toContain("idea-discussion");
      expect(allTags).toContain("negated-commitment");
      expect(allTags).toContain("conditional");
      expect(allTags).toContain("dependency-chain");
      expect(allTags).toContain("repeated-discussion");
      expect(allTags).toContain("dependency-cycle");
    });

    it("verifies error taxonomy covers all 13 error categories", () => {
      expect(Object.keys(BENCHMARK_ERROR_DESCRIPTIONS)).toHaveLength(13);
      expect(BENCHMARK_ERROR_DESCRIPTIONS.MISSED_COMMITMENT).toBeDefined();
      expect(BENCHMARK_ERROR_DESCRIPTIONS.FALSE_COMMITMENT).toBeDefined();
      expect(BENCHMARK_ERROR_DESCRIPTIONS.NEGATION_MISINTERPRETED).toBeDefined();
      expect(BENCHMARK_ERROR_DESCRIPTIONS.UNSUPPORTED_OWNER).toBeDefined();
    });
  });

  describe("Benchmark Metric Calculations", () => {
    it("evaluates ideal adapter with high precision, recall and F1", async () => {
      const idealAdapter = new IdealGroundTruthAdapter(goldBenchmarkDataset);

      const report = await runBenchmark(goldBenchmarkDataset, idealAdapter, {
        adapterName: "IdealGroundTruthAdapter",
        adapterVersion: "1.0.0",
        timestamp: "2026-11-20T12:00:00Z",
      });

      expect(report.datasetVersion).toBe("1.0.0");
      expect(report.adapterName).toBe("IdealGroundTruthAdapter");
      expect(report.overallMetrics.totalExpectedTasks).toBeGreaterThan(15);
      expect(report.overallMetrics.f1).toBeGreaterThan(0.9);
      expect(report.overallMetrics.falseCommitmentRate).toBe(0.0);
    });

    it("detects and classifies NEGATION_MISINTERPRETED and UNSUPPORTED_OWNER in flawed adapter", async () => {
      const flawedAdapter = new FlawedAdapter();

      const report = await runBenchmark(goldBenchmarkDataset, flawedAdapter, {
        adapterName: "FlawedAdapter",
        adapterVersion: "0.1.0",
        timestamp: "2026-11-20T12:00:00Z",
      });

      // m-13 had negated commitment:
      expect(report.errorClassifications.NEGATION_MISINTERPRETED).toBeGreaterThanOrEqual(1);
      // m-07 had unassigned owner which flawed adapter guessed as Aman:
      expect(report.errorClassifications.UNSUPPORTED_OWNER).toBeGreaterThanOrEqual(1);
      // m-07 had wrong date:
      expect(report.errorClassifications.WRONG_DATE).toBeGreaterThanOrEqual(1);

      expect(report.unsupportedOrInventedFieldsCount).toBeGreaterThan(0);
    });

    it("handles empty expected and empty actual outputs cleanly without division by zero", async () => {
      const emptyDataset: GoldBenchmarkDataset = {
        version: "1.0.0",
        description: "Empty test dataset",
        examples: [
          {
            id: "EMPTY-1",
            description: "No tasks expected",
            tags: ["empty"],
            meeting: {
              id: "m-empty",
              title: "Coffee Chat",
              meetingDate: "2026-11-20T10:00:00Z",
              timezone: "America/New_York",
              content: "Casual banter, no tasks.",
            },
            teamDirectory: [],
            projectDirectory: [],
            expectedTasks: [],
          },
        ],
      };

      const emptyAdapter: IExtractionAdapter = {
        extract: () => ({ tasks: [] }),
      };

      const report = await runBenchmark(emptyDataset, emptyAdapter, {
        timestamp: "2026-11-20T12:00:00Z",
      });

      expect(report.overallMetrics.totalExpectedTasks).toBe(0);
      expect(report.overallMetrics.totalExtractedTasks).toBe(0);
      expect(report.overallMetrics.precision).toBe(1.0);
      expect(report.overallMetrics.recall).toBe(1.0);
      expect(report.overallMetrics.f1).toBe(1.0);
      expect(report.overallMetrics.falseCommitmentRate).toBe(0.0);
    });

    it("correctly handles unassigned owners without penalizing extraction accuracy", async () => {
      const unassignedExample: GoldBenchmarkExample = {
        id: "UNASSIGNED-1",
        description: "Expected unassigned owner",
        tags: ["unassigned-milestone"],
        meeting: {
          id: "m-unassigned",
          title: "Milestone Sync",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "The team agreed to launch the beta milestone by 2026-12-01.",
        },
        teamDirectory: [],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Launch beta milestone",
            expectedOwnerStatus: "UNASSIGNED",
            expectedResolvedMemberId: null,
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-12-01",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote:
              "The team agreed to launch the beta milestone by 2026-12-01.",
            isMilestone: true,
            expectedReviewStatus: "READY_FOR_APPROVAL",
          },
        ],
      };

      const customDataset: GoldBenchmarkDataset = {
        version: "1.0.0",
        description: "Unassigned owner test",
        examples: [unassignedExample],
      };

      // Extractor returns rawOwner: null (correctly unassigned)
      const correctUnassignedAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Launch beta milestone",
              description: "",
              rawOwner: null, // explicitly unassigned
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote:
                "The team agreed to launch the beta milestone by 2026-12-01.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(customDataset, correctUnassignedAdapter, {
        timestamp: "2026-11-20T12:00:00Z",
      });

      expect(report.overallMetrics.ownerAccuracy).toBe(1.0);
      expect(report.overallMetrics.unsupportedOwnerRate).toBe(0.0);
      expect(report.errorClassifications.UNSUPPORTED_OWNER).toBe(0);
    });

    it("penalizes duplicate extracted tasks as false positives", async () => {
      const singleTaskDataset: GoldBenchmarkDataset = {
        version: "1.0.0",
        description: "Single task test",
        examples: [
          {
            id: "SINGLE-1",
            description: "Expects one task",
            tags: ["single-task"],
            meeting: {
              id: "m-single",
              title: "Task Sync",
              meetingDate: "2026-11-20T10:00:00Z",
              timezone: "America/New_York",
              content: "Priya will write marketing copy by 2026-11-25.",
            },
            teamDirectory: [
              {
                id: "usr-priya",
                name: "Priya Sharma",
                email: "priya@example.com",
                aliases: ["Priya"],
              },
            ],
            projectDirectory: [],
            expectedTasks: [
              {
                expectedTitle: "Write marketing copy",
                expectedOwnerStatus: "RESOLVED",
                expectedResolvedMemberId: "usr-priya",
                expectedDateStatus: "RESOLVED",
                expectedResolvedDate: "2026-11-25",
                expectedProjectStatus: "UNASSIGNED",
                expectedEvidenceQuote:
                  "Priya will write marketing copy by 2026-11-25.",
              },
            ],
          },
        ],
      };

      // Extractor duplicates the task twice
      const duplicatingAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Write marketing copy",
              description: "Copy 1",
              rawOwner: "Priya",
              rawDueDate: "2026-11-25",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Priya will write marketing copy by 2026-11-25.",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Write marketing copy",
              description: "Duplicate copy 2",
              rawOwner: "Priya",
              rawDueDate: "2026-11-25",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Priya will write marketing copy by 2026-11-25.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(singleTaskDataset, duplicatingAdapter, {
        timestamp: "2026-11-20T12:00:00Z",
      });

      expect(report.overallMetrics.totalExpectedTasks).toBe(1);
      expect(report.overallMetrics.totalExtractedTasks).toBe(2);
      expect(report.overallMetrics.truePositives).toBe(1);
      expect(report.overallMetrics.falsePositives).toBe(1);
      expect(report.overallMetrics.precision).toBe(0.5);
      expect(report.errorClassifications.FALSE_COMMITMENT).toBe(1);
    });

    it("evaluates multiple tasks with dependency direction in one meeting", async () => {
      const depDataset: GoldBenchmarkDataset = {
        version: "1.0.0",
        description: "Dependency test",
        examples: [
          {
            id: "DEP-1",
            description: "A -> B dependency",
            tags: ["dependency"],
            meeting: {
              id: "m-dep",
              title: "Deployment",
              meetingDate: "2026-11-20T10:00:00Z",
              timezone: "America/New_York",
              content:
                "Task A must finish first. Task B depends on Task A.",
            },
            teamDirectory: [],
            projectDirectory: [],
            expectedTasks: [
              {
                expectedTitle: "Task A",
                expectedOwnerStatus: "UNASSIGNED",
                expectedDateStatus: "UNSET",
                expectedProjectStatus: "UNASSIGNED",
                expectedEvidenceQuote: "Task A must finish first.",
              },
              {
                expectedTitle: "Task B",
                expectedOwnerStatus: "UNASSIGNED",
                expectedDateStatus: "UNSET",
                expectedProjectStatus: "UNASSIGNED",
                expectedDependencies: [
                  {
                    targetTitleOrReference: "Task A",
                    relationshipType: "DEPENDS_ON",
                  },
                ],
                expectedEvidenceQuote: "Task B depends on Task A.",
              },
            ],
          },
        ],
      };

      const correctDepAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Task A",
              description: "",
              rawOwner: null,
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Task A must finish first.",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Task B",
              description: "",
              rawOwner: null,
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "T1",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "Task B depends on Task A.",
                },
              ],
              evidenceQuote: "Task B depends on Task A.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(depDataset, correctDepAdapter, {
        timestamp: "2026-11-20T12:00:00Z",
      });

      expect(report.overallMetrics.dependencyPrecision).toBe(1.0);
      expect(report.overallMetrics.dependencyRecall).toBe(1.0);
      expect(report.overallMetrics.dependencyF1).toBe(1.0);
    });

    it("benchmark output is 100% reproducible across multiple runs on identical input", async () => {
      const idealAdapter = new IdealGroundTruthAdapter(goldBenchmarkDataset);

      const runA = await runBenchmark(goldBenchmarkDataset, idealAdapter, {
        adapterName: "ReproducibilityTest",
        adapterVersion: "1.0.0",
        timestamp: "2026-11-20T12:00:00Z",
      });

      const runB = await runBenchmark(goldBenchmarkDataset, idealAdapter, {
        adapterName: "ReproducibilityTest",
        adapterVersion: "1.0.0",
        timestamp: "2026-11-20T12:00:00Z",
      });

      expect(runA).toEqual(runB);
    });
  });

  describe("Milestone 5.1: Evaluation Integrity and Bipartite Matching Audit", () => {
    it("regression test: greedy matching fails where maximum-weight matching finds global optimum", () => {
      // Score matrix where:
      // Row 0 has scores [0.80, 0.75]
      // Row 1 has scores [0.70, 0.10]
      // Threshold is 0.35.
      // Greedy matching picks (0,0) with 0.80, leaving Row 1 to Col 1 (0.10 < 0.35, rejected).
      // Greedy achieves only 1 match with total score 0.80.
      // Maximum-weight matching pairs (0,1) [0.75] and (1,0) [0.70], achieving 2 matches with total score 1.45.
      const scores = [
        [0.8, 0.75],
        [0.7, 0.1],
      ];

      const greedyResult = greedyBipartiteMatching(scores, 0.35);
      expect(greedyResult.size).toBe(1);
      expect(greedyResult.get(0)).toBe(0); // Locally took (0, 0)
      expect(greedyResult.has(1)).toBe(false); // Starved row 1

      const maxWeightResult = maximumWeightBipartiteMatching(scores, 0.35);
      expect(maxWeightResult.size).toBe(2);
      expect(maxWeightResult.get(0)).toBe(1); // Row 0 -> Col 1 (0.75)
      expect(maxWeightResult.get(1)).toBe(0); // Row 1 -> Col 0 (0.70)
    });

    it("maximum-weight matching handles non-square matrices and preserves one-to-one constraint", () => {
      // 3 expected tasks, 2 proposals
      const scores3x2 = [
        [0.9, 0.2],
        [0.85, 0.88],
        [0.1, 0.7],
      ];
      const match3x2 = maximumWeightBipartiteMatching(scores3x2, 0.35);
      expect(match3x2.size).toBe(2);
      // Row 0 should match Col 0 (0.90) and Row 1 should match Col 1 (0.88)
      expect(match3x2.get(0)).toBe(0);
      expect(match3x2.get(1)).toBe(1);
      expect(match3x2.has(2)).toBe(false); // Unmatched expected task

      // 2 expected tasks, 3 proposals
      const scores2x3 = [
        [0.4, 0.95, 0.3],
        [0.85, 0.2, 0.1],
      ];
      const match2x3 = maximumWeightBipartiteMatching(scores2x3, 0.35);
      expect(match2x3.size).toBe(2);
      expect(match2x3.get(0)).toBe(1);
      expect(match2x3.get(1)).toBe(0);
    });

    it("evidence overlap alone CANNOT establish semantic correctness", () => {
      // Completely different task titles that share the exact same evidence quote
      const score = computeTaskMatchScore(
        "Deploy database migrations",
        "We need to clean the cafeteria and also deploy database migrations by Friday.",
        "Clean cafeteria kitchen",
        "We need to clean the cafeteria and also deploy database migrations by Friday."
      );

      // Even with 100% evidence quote overlap, semantic title similarity is 0.0 (< 0.25 threshold)
      expect(score).toBe(0.0);
    });

    it("matching is deterministic regardless of expected or predicted task ordering", async () => {
      const exA: GoldBenchmarkExample = {
        id: "ORDER-1",
        description: "Task ordering test",
        tags: ["ordering"],
        meeting: {
          id: "m-order",
          title: "Order Test",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Alpha task must be done. Beta task must be done.",
        },
        teamDirectory: [],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Alpha task",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "UNSET",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Alpha task must be done.",
          },
          {
            expectedTitle: "Beta task",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "UNSET",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Beta task must be done.",
          },
        ],
      };

      // Shuffled expected tasks
      const exB: GoldBenchmarkExample = {
        ...exA,
        expectedTasks: [exA.expectedTasks[1], exA.expectedTasks[0]],
      };

      // Shuffled proposals
      const reversedAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T2",
              title: "Beta task",
              description: "",
              rawOwner: null,
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Beta task must be done.",
              confidence: "HIGH",
            },
            {
              tempId: "T1",
              title: "Alpha task",
              description: "",
              rawOwner: null,
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Alpha task must be done.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const reportA = await runBenchmark({ version: "1.0.0", description: "", examples: [exA] }, reversedAdapter);
      const reportB = await runBenchmark({ version: "1.0.0", description: "", examples: [exB] }, reversedAdapter);

      expect(reportA.overallMetrics.truePositives).toBe(2);
      expect(reportB.overallMetrics.truePositives).toBe(2);
      expect(reportA.overallMetrics.f1).toBe(1.0);
      expect(reportB.overallMetrics.f1).toBe(1.0);
    });

    it("evaluates field accuracy on correctly matched tasks and reports field coverage separately", async () => {
      // 2 expected tasks with assigned owners and due dates
      const coverageExample: GoldBenchmarkExample = {
        id: "COV-1",
        description: "Field coverage vs accuracy",
        tags: ["coverage"],
        meeting: {
          id: "m-cov",
          title: "Sprint Sync",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Priya will build frontend by 2026-11-25. Aman will build backend by 2026-11-30.",
        },
        teamDirectory: [
          { id: "usr-priya", name: "Priya Sharma", email: "p@example.com", aliases: ["Priya"] },
          { id: "usr-aman", name: "Aman Gupta", email: "a@example.com", aliases: ["Aman"] },
        ],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Build frontend",
            expectedOwnerStatus: "RESOLVED",
            expectedResolvedMemberId: "usr-priya",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-11-25",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Priya will build frontend by 2026-11-25.",
          },
          {
            expectedTitle: "Build backend",
            expectedOwnerStatus: "RESOLVED",
            expectedResolvedMemberId: "usr-aman",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-11-30",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Aman will build backend by 2026-11-30.",
          },
        ],
      };

      // Extractor extracts both tasks, but omits owner and date for Task 2 (leaving rawOwner: null, rawDueDate: null)
      const partialAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Build frontend",
              description: "",
              rawOwner: "Priya",
              rawDueDate: "2026-11-25",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Priya will build frontend by 2026-11-25.",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Build backend",
              description: "",
              rawOwner: "Ghost Entity", // UNRESOLVED owner lookup
              rawDueDate: null, // Omitted date (UNSET)
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Aman will build backend by 2026-11-30.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [coverageExample] },
        partialAdapter
      );

      // Both tasks matched (TP = 2)
      expect(report.overallMetrics.truePositives).toBe(2);
      expect(report.overallMetrics.precision).toBe(1.0);
      expect(report.overallMetrics.recall).toBe(1.0);

      // Task 1 had resolved owner; Task 2 had unresolved owner:
      // ownerCoverage should be 0.5 (1 of 2 covered)
      expect(report.overallMetrics.ownerCoverage).toBe(0.5);
      // ownerAccuracy must NOT be artificially inflated to 1.0! It must be 0.5 (1 of 2 accurate)
      expect(report.overallMetrics.ownerAccuracy).toBe(0.5);

      // Task 1 had resolved date; Task 2 omitted date:
      // dateCoverage should be 0.5 (1 of 2 addressed)
      expect(report.overallMetrics.dateCoverage).toBe(0.5);
      // dateAccuracy must be 0.5
      expect(report.overallMetrics.dateAccuracy).toBe(0.5);
    });

    it("evaluates ambiguity precision, recall, and F1 distinguishing TP, FP, and FN", async () => {
      const ambiguityExample: GoldBenchmarkExample = {
        id: "AMB-1",
        description: "Ambiguity metric test",
        tags: ["ambiguity"],
        meeting: {
          id: "m-amb",
          title: "Ambiguity Meeting",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Alex will do task one soon. Priya will do task two by 2026-11-25.",
        },
        teamDirectory: [
          { id: "usr-alex-1", name: "Alex Chen", email: "a1@example.com", aliases: ["Alex"] },
          { id: "usr-alex-2", name: "Alex Patel", email: "a2@example.com", aliases: ["Alex"] },
          { id: "usr-priya", name: "Priya Sharma", email: "p@example.com", aliases: ["Priya"] },
        ],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Task one",
            expectedOwnerStatus: "AMBIGUOUS", // Has ambiguity
            expectedDateStatus: "AMBIGUOUS",
            expectedProjectStatus: "UNASSIGNED",
            expectedAmbiguityFlags: ["AMBIGUOUS_OWNER", "AMBIGUOUS_DATE"],
            expectedEvidenceQuote: "Alex will do task one soon.",
          },
          {
            expectedTitle: "Task two",
            expectedOwnerStatus: "RESOLVED", // No ambiguity
            expectedResolvedMemberId: "usr-priya",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-11-25",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Priya will do task two by 2026-11-25.",
          },
        ],
      };

      // Extractor correctly flags ambiguity on Task 1 and does not flag ambiguity on Task 2
      const accurateAmbiguityAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Task one",
              description: "",
              rawOwner: "Alex", // ambiguous (Alex Chen vs Alex Patel)
              rawDueDate: "soon", // ambiguous date
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Alex will do task one soon.",
              confidence: "MEDIUM",
            },
            {
              tempId: "T2",
              title: "Task two",
              description: "",
              rawOwner: "Priya",
              rawDueDate: "2026-11-25",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Priya will do task two by 2026-11-25.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [ambiguityExample] },
        accurateAmbiguityAdapter
      );

      expect(report.overallMetrics.correctlyFlaggedAmbiguityCount).toBe(1);
      expect(report.overallMetrics.missedAmbiguityCount).toBe(0);
      expect(report.overallMetrics.incorrectlyFlaggedAmbiguityCount).toBe(0);
      expect(report.overallMetrics.ambiguityPrecision).toBe(1.0);
      expect(report.overallMetrics.ambiguityRecall).toBe(1.0);
      expect(report.overallMetrics.ambiguityF1).toBe(1.0);
    });

    it("verifies explicit unassigned ownership does NOT count as ambiguity", async () => {
      const unassignedExample: GoldBenchmarkExample = {
        id: "UNASSIGNED-AMB",
        description: "Unassigned owner is not ambiguous",
        tags: ["unassigned"],
        meeting: {
          id: "m-unassigned-amb",
          title: "Milestone Sync",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "The team agreed the brand expansion milestone will be reached by 2026-12-15.",
        },
        teamDirectory: [],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Brand expansion milestone",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-12-15",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote:
              "The team agreed the brand expansion milestone will be reached by 2026-12-15.",
          },
        ],
      };

      const adapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Brand expansion milestone",
              description: "",
              rawOwner: null, // explicitly unassigned
              rawDueDate: "2026-12-15",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote:
                "The team agreed the brand expansion milestone will be reached by 2026-12-15.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [unassignedExample] },
        adapter
      );

      // UNASSIGNED owner must not be flagged or counted as ambiguity
      expect(report.overallMetrics.correctlyFlaggedAmbiguityCount).toBe(0);
      expect(report.overallMetrics.missedAmbiguityCount).toBe(0);
      expect(report.overallMetrics.incorrectlyFlaggedAmbiguityCount).toBe(0);
      expect(report.overallMetrics.ambiguityPrecision).toBe(1.0);
      expect(report.overallMetrics.ambiguityRecall).toBe(1.0);
      expect(report.overallMetrics.ambiguityF1).toBe(1.0);
    });
  });

  describe("Milestone 5.2: Final Benchmark Scoring Integrity", () => {
    it("regression test: maximum-cardinality matching takes precedence over raw total score", () => {
      // Score matrix where raw score maximization would choose 1 match (0.95),
      // whereas maximum-cardinality matching must choose 2 matches (0.45 + 0.45 = 0.90).
      // Row 0: [0.95, 0.45]
      // Row 1: [0.45, 0.00 (below 0.35 threshold)]
      const scores = [
        [0.95, 0.45],
        [0.45, 0.0],
      ];

      const match = maximumWeightBipartiteMatching(scores, 0.35);

      // Must choose cardinality 2, pairing (0, 1) and (1, 0)
      expect(match.size).toBe(2);
      expect(match.get(0)).toBe(1); // Row 0 -> Col 1 (0.45)
      expect(match.get(1)).toBe(0); // Row 1 -> Col 0 (0.45)
    });

    it("ambiguous owner is not counted as resolved coverage", async () => {
      const ambiguousOwnerExample: GoldBenchmarkExample = {
        id: "AMB-OWN-COV",
        description: "Ambiguous owner coverage test",
        tags: ["coverage"],
        meeting: {
          id: "m-amb-own",
          title: "Ambiguous Owner Sync",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Alex will prepare the release notes by 2026-11-25.",
        },
        teamDirectory: [
          { id: "usr-alex-1", name: "Alex Chen", email: "a1@example.com", aliases: ["Alex"] },
          { id: "usr-alex-2", name: "Alex Patel", email: "a2@example.com", aliases: ["Alex"] },
        ],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Prepare release notes",
            expectedOwnerStatus: "AMBIGUOUS",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-11-25",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Alex will prepare the release notes by 2026-11-25.",
          },
        ],
      };

      const adapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Prepare release notes",
              description: "",
              rawOwner: "Alex", // Resolves to AMBIGUOUS
              rawDueDate: "2026-11-25",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Alex will prepare the release notes by 2026-11-25.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [ambiguousOwnerExample] },
        adapter
      );

      // Task is matched (TP = 1)
      expect(report.overallMetrics.truePositives).toBe(1);
      // Owner accuracy is 1.0 (correctly identified as ambiguous)
      expect(report.overallMetrics.ownerAccuracy).toBe(1.0);
      // But ownerCoverage must be 0.0 because ambiguous owner is not successfully resolved coverage!
      expect(report.overallMetrics.ownerCoverage).toBe(0.0);
    });

    it("correctly unassigned owner is counted as covered, while omitted owner is not", async () => {
      const mixedOwnerExample: GoldBenchmarkExample = {
        id: "UNASSIGNED-COV",
        description: "Correctly unassigned owner coverage",
        tags: ["coverage"],
        meeting: {
          id: "m-unassigned-cov",
          title: "Milestone Sync",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Launch beta milestone by 2026-12-01. Priya will review architecture.",
        },
        teamDirectory: [
          { id: "usr-priya", name: "Priya Sharma", email: "p@example.com", aliases: ["Priya"] },
        ],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Launch beta milestone",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-12-01",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Launch beta milestone by 2026-12-01.",
            isMilestone: true,
          },
          {
            expectedTitle: "Review architecture",
            expectedOwnerStatus: "RESOLVED",
            expectedResolvedMemberId: "usr-priya",
            expectedDateStatus: "UNSET",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Priya will review architecture.",
          },
        ],
      };

      // Extractor correctly identifies Task 1 as unassigned, but omits Task 2's owner (UNRESOLVED)
      const adapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Launch beta milestone",
              description: "",
              rawOwner: null, // Correctly unassigned
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Launch beta milestone by 2026-12-01.",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Review architecture",
              description: "",
              rawOwner: "Unknown Contractor", // UNRESOLVED
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Priya will review architecture.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [mixedOwnerExample] },
        adapter
      );

      // Task 1 is correctly unassigned -> covered. Task 2 is unresolved -> not covered.
      // 1 of 2 covered:
      expect(report.overallMetrics.ownerCoverage).toBe(0.5);
      expect(report.overallMetrics.ownerAccuracy).toBe(0.5);
    });

    it("ambiguous project is not counted as resolved coverage", async () => {
      const ambiguousProjExample: GoldBenchmarkExample = {
        id: "AMB-PROJ-COV",
        description: "Ambiguous project coverage test",
        tags: ["coverage"],
        meeting: {
          id: "m-amb-proj",
          title: "Project Sync",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Prepare marketing materials for Growth by 2026-11-25.",
        },
        teamDirectory: [],
        projectDirectory: [
          { id: "proj-growth-d2c", name: "D2C Brand Growth", code: "GROWTH-D2C", aliases: ["Growth"] },
          { id: "proj-growth-b2b", name: "B2B Expansion Growth", code: "GROWTH-B2B", aliases: ["Growth"] },
        ],
        expectedTasks: [
          {
            expectedTitle: "Prepare marketing materials",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "RESOLVED",
            expectedResolvedDate: "2026-11-25",
            expectedProjectStatus: "AMBIGUOUS",
            expectedEvidenceQuote: "Prepare marketing materials for Growth by 2026-11-25.",
          },
        ],
      };

      const adapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Prepare marketing materials",
              description: "",
              rawOwner: null,
              rawDueDate: "2026-11-25",
              rawProject: "Growth", // Resolves to AMBIGUOUS
              rawDependencies: [],
              evidenceQuote: "Prepare marketing materials for Growth by 2026-11-25.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [ambiguousProjExample] },
        adapter
      );

      expect(report.overallMetrics.truePositives).toBe(1);
      expect(report.overallMetrics.projectAccuracy).toBe(1.0);
      // Ambiguous project is not resolved coverage
      expect(report.overallMetrics.projectCoverage).toBe(0.0);
    });

    it("correctly unset date versus missing/omitted date", async () => {
      const dateComparisonExample: GoldBenchmarkExample = {
        id: "DATE-COMP-COV",
        description: "Correctly unset vs omitted date",
        tags: ["coverage"],
        meeting: {
          id: "m-date-comp",
          title: "Date Test",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "Task 1 has no deadline specified. Task 2 must finish by 2026-11-28.",
        },
        teamDirectory: [],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Task 1",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "UNSET", // Ground truth UNSET
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Task 1 has no deadline specified.",
          },
          {
            expectedTitle: "Task 2",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "RESOLVED", // Ground truth RESOLVED (2026-11-28)
            expectedResolvedDate: "2026-11-28",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "Task 2 must finish by 2026-11-28.",
          },
        ],
      };

      // Extractor correctly predicts UNSET for Task 1, but omits date for Task 2 (predicts UNSET when RESOLVED was required)
      const adapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Task 1",
              description: "",
              rawOwner: null,
              rawDueDate: null, // Correctly UNSET
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Task 1 has no deadline specified.",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Task 2",
              description: "",
              rawOwner: null,
              rawDueDate: null, // OMITTED date (expected 2026-11-28)
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Task 2 must finish by 2026-11-28.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [dateComparisonExample] },
        adapter
      );

      // Task 1: correctly UNSET -> covered & accurate.
      // Task 2: omitted date -> not covered & not accurate.
      expect(report.overallMetrics.dateCoverage).toBe(0.5);
      expect(report.overallMetrics.dateAccuracy).toBe(0.5);
    });

    it("evidence provenance rate establishes textual provenance without confusing it with semantic support", async () => {
      // Meeting mentions a topic, but extractor invents an unsupported task quoting the paragraph verbatim
      const provenanceExample: GoldBenchmarkExample = {
        id: "PROV-TEST",
        description: "Textual provenance vs semantic support",
        tags: ["provenance"],
        meeting: {
          id: "m-prov",
          title: "Bonus Discussion",
          meetingDate: "2026-11-20T10:00:00Z",
          timezone: "America/New_York",
          content: "We discussed holiday schedules and agreed to send the holiday gift boxes by Friday.",
        },
        teamDirectory: [],
        projectDirectory: [],
        expectedTasks: [
          {
            expectedTitle: "Send holiday gift boxes",
            expectedOwnerStatus: "UNASSIGNED",
            expectedDateStatus: "UNSET",
            expectedProjectStatus: "UNASSIGNED",
            expectedEvidenceQuote: "agreed to send the holiday gift boxes by Friday.",
          },
        ],
      };

      // Extractor hallucinates "Cancel all holiday bonuses" quoting the verbatim text
      const flawedAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Cancel all holiday bonuses", // Disjoint semantic title
              description: "",
              rawOwner: null,
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [],
              evidenceQuote:
                "We discussed holiday schedules and agreed to send the holiday gift boxes by Friday.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [provenanceExample] },
        flawedAdapter
      );

      // Semantic matching rejects the pair because title similarity is 0.0 despite verbatim evidence overlap
      expect(report.overallMetrics.truePositives).toBe(0);
      expect(report.overallMetrics.falsePositives).toBe(1);
      expect(report.overallMetrics.precision).toBe(0.0);
      expect(report.overallMetrics.falseCommitmentRate).toBe(1.0);
      // Evidence provenance rate for matched tasks is 0.0 (no matched tasks), proving textual provenance
      // is never confused with semantic task support
      expect(report.overallMetrics.evidenceProvenanceRate).toBe(0.0);
    });

    it("regression test: cardinality bonus mathematically guarantees maximum match count on larger 6x6 matrix", () => {
      // Larger 6x6 matrix where raw score maximization would choose 5 matches with high scores (total 4.70),
      // but miss a full 6-match assignment of slightly lower scores (total 4.20).
      // Row 0 has edge (0,0) with 0.95 and (0,1) with 0.70.
      // Row 1 only has edge (1,0) with 0.70.
      // Rows 2..5 have diagonal edges (2,2), (3,3), (4,4), (5,5) with score 0.70 each.
      // If raw score is maximized:
      // Option A: match (0,0) [0.95], starving row 1. Matches = 5. Total score = 0.95 + 4 * 0.70 = 3.75.
      // Option B: match (0,1) [0.70] and (1,0) [0.70], and (2,2)..(5,5). Matches = 6. Total score = 6 * 0.70 = 4.20.
      // Now make (0,0) score = 1.00 and diagonals 0.60:
      // Option A: (0,0) [1.00] + 4 * 0.60 = 3.40 (cardinality 5).
      // Option B: (0,1) [0.50] + (1,0) [0.50] + 4 * 0.60 = 3.40.
      // What if (0,0) is 1.00, diagonals are 0.40, (0,1) is 0.40, (1,0) is 0.40?
      // Option A: (0,0) [1.00] + 4 * 0.40 = 2.60 (cardinality 5).
      // Option B: (0,1) [0.40] + (1,0) [0.40] + 4 * 0.40 = 2.40 (cardinality 6).
      // Raw score maximization would choose Option A (2.60 > 2.40) with ONLY 5 matches.
      // Our algorithm MUST choose Option B with 6 matches!
      const size = 6;
      const scores: number[][] = Array.from({ length: size }, () =>
        new Array(size).fill(0.0)
      );

      scores[0][0] = 1.0;
      scores[0][1] = 0.4;
      scores[1][0] = 0.4;
      for (let i = 2; i < size; i++) {
        scores[i][i] = 0.4;
      }

      // Exact maximum cardinality is 6
      const exactMaxCardinality = computeMaxBipartiteCardinality(scores, 0.35);
      expect(exactMaxCardinality).toBe(6);

      const match = maximumWeightBipartiteMatching(scores, 0.35);

      // Must achieve full cardinality 6 (rejecting Option A which only has 5 matches)
      expect(match.size).toBe(6);
      expect(match.get(0)).toBe(1);
      expect(match.get(1)).toBe(0);
      for (let i = 2; i < size; i++) {
        expect(match.get(i)).toBe(i);
      }
    });

    it("verifies matching results and tie-breaking are invariant to input ordering via content-derived canonical keys", async () => {
      // 4 tasks with deliberate ties and partial variations
      const createExampleWithTasks = (order: number[]): GoldBenchmarkExample => {
        const baseTasks = [
          {
            expectedTitle: "Setup CI/CD pipeline",
            expectedOwnerStatus: "UNASSIGNED" as const,
            expectedDateStatus: "UNSET" as const,
            expectedProjectStatus: "UNASSIGNED" as const,
            expectedEvidenceQuote: "CI/CD pipeline needs setup.",
          },
          {
            expectedTitle: "Configure database replica",
            expectedOwnerStatus: "UNASSIGNED" as const,
            expectedDateStatus: "UNSET" as const,
            expectedProjectStatus: "UNASSIGNED" as const,
            expectedEvidenceQuote: "Database replica must be configured.",
          },
          {
            expectedTitle: "Write API documentation",
            expectedOwnerStatus: "UNASSIGNED" as const,
            expectedDateStatus: "UNSET" as const,
            expectedProjectStatus: "UNASSIGNED" as const,
            expectedEvidenceQuote: "API docs must be written.",
          },
          {
            expectedTitle: "Audit security tokens",
            expectedOwnerStatus: "UNASSIGNED" as const,
            expectedDateStatus: "UNSET" as const,
            expectedProjectStatus: "UNASSIGNED" as const,
            expectedEvidenceQuote: "Security tokens should be audited.",
          },
        ];

        return {
          id: "CANON-ORD-TEST",
          description: "Canonical ordering test",
          tags: ["ordering"],
          meeting: {
            id: "m-canon",
            title: "Sprint Tasks",
            meetingDate: "2026-11-20T10:00:00Z",
            timezone: "America/New_York",
            content: "CI/CD pipeline needs setup. Database replica must be configured. API docs must be written. Security tokens should be audited.",
          },
          teamDirectory: [],
          projectDirectory: [],
          expectedTasks: order.map((i) => baseTasks[i]),
        };
      };

      const createAdapterWithOrder = (order: number[]): IExtractionAdapter => {
        const baseProposals = [
          {
            tempId: "T1",
            title: "Setup CI/CD pipeline",
            description: "",
            rawOwner: null,
            rawDueDate: null,
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "CI/CD pipeline needs setup.",
            confidence: "HIGH" as const,
          },
          {
            tempId: "T2",
            title: "Configure database replica",
            description: "",
            rawOwner: null,
            rawDueDate: null,
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Database replica must be configured.",
            confidence: "HIGH" as const,
          },
          {
            tempId: "T3",
            title: "Write API documentation",
            description: "",
            rawOwner: null,
            rawDueDate: null,
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "API docs must be written.",
            confidence: "HIGH" as const,
          },
          {
            tempId: "T4",
            title: "Audit security tokens",
            description: "",
            rawOwner: null,
            rawDueDate: null,
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Security tokens should be audited.",
            confidence: "HIGH" as const,
          },
        ];

        return {
          extract: () => ({
            tasks: order.map((i) => baseProposals[i]),
          }),
        };
      };

      // Run with natural order [0, 1, 2, 3]
      const reportNatural = await runBenchmark(
        { version: "1.0.0", description: "", examples: [createExampleWithTasks([0, 1, 2, 3])] },
        createAdapterWithOrder([0, 1, 2, 3])
      );

      // Run with reversed expected [3, 2, 1, 0] and reversed proposals [3, 2, 1, 0]
      const reportReversed = await runBenchmark(
        { version: "1.0.0", description: "", examples: [createExampleWithTasks([3, 2, 1, 0])] },
        createAdapterWithOrder([3, 2, 1, 0])
      );

      // Run with arbitrary permutation [2, 0, 3, 1] and [1, 3, 0, 2]
      const reportPermuted = await runBenchmark(
        { version: "1.0.0", description: "", examples: [createExampleWithTasks([2, 0, 3, 1])] },
        createAdapterWithOrder([1, 3, 0, 2])
      );

      // All metrics must be 100% identical regardless of permutation
      expect(reportNatural.overallMetrics.truePositives).toBe(4);
      expect(reportReversed.overallMetrics.truePositives).toBe(4);
      expect(reportPermuted.overallMetrics.truePositives).toBe(4);

      expect(reportNatural.overallMetrics.f1).toBe(1.0);
      expect(reportReversed.overallMetrics.f1).toBe(1.0);
      expect(reportPermuted.overallMetrics.f1).toBe(1.0);

      expect(reportNatural.overallMetrics).toEqual(reportReversed.overallMetrics);
      expect(reportNatural.overallMetrics).toEqual(reportPermuted.overallMetrics);
    });
  });

  describe("Milestone 6.3: Dependency vs External Condition & Cyclic Edge Evaluation", () => {
    it("evaluates both cyclic edges correctly on EX-20 with full recall and cycle detection", async () => {
      const ex20 = goldBenchmarkDataset.examples.find((e) => e.id === "EX-20")!;
      expect(ex20).toBeDefined();

      const cyclicAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Build the API schema",
              description: "",
              rawOwner: "Aman",
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "T2",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "Aman will build the API schema once Vikram finishes the database tables.",
                },
              ],
              evidenceQuote: "Aman will build the API schema once Vikram finishes the database tables.",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Build the database tables",
              description: "",
              rawOwner: "Vikram",
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "T1",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "Vikram will build the database tables once Aman finishes the API schema.",
                },
              ],
              evidenceQuote: "Vikram will build the database tables once Aman finishes the API schema.",
              confidence: "HIGH",
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [ex20] },
        cyclicAdapter
      );

      const m = report.overallMetrics;
      expect(m.totalExpectedTasks).toBe(2);
      expect(m.totalExtractedTasks).toBe(2);
      expect(m.truePositives).toBe(2);
      expect(m.dependencyRecall).toBe(1.0);
      expect(m.dependencyPrecision).toBe(1.0);
      expect(m.dependencyF1).toBe(1.0);
      expect(report.errorClassifications.FALSE_DEPENDENCY).toBe(0);
      expect(report.errorClassifications.MISSED_DEPENDENCY).toBe(0);
      expect(m.correctlyFlaggedAmbiguityCount).toBe(2); // DEPENDENCY_CYCLE flagged on both
    });

    it("classifies an invalid external condition dependency as FALSE_DEPENDENCY", async () => {
      const ex15 = goldBenchmarkDataset.examples.find((e) => e.id === "EX-15")!;
      expect(ex15).toBeDefined();

      // Adapter incorrectly treats "Client signs the contract" as a task dependency
      const invalidCondAdapter: IExtractionAdapter = {
        extract: () => ({
          tasks: [
            {
              tempId: "T1",
              title: "Set up staging sandbox environment",
              description: "",
              rawOwner: "Vikram",
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "Client signs the contract",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "If the client signs the contract, Vikram will set up the staging sandbox environment.",
                },
              ],
              evidenceQuote: "If the client signs the contract, Vikram will set up the staging sandbox environment.",
              confidence: "MEDIUM",
              isConditional: true,
            },
          ],
        }),
      };

      const report = await runBenchmark(
        { version: "1.0.0", description: "", examples: [ex15] },
        invalidCondAdapter
      );

      // Expected 0 dependencies, extracted 1 invalid dependency -> 1 FALSE_DEPENDENCY
      expect(report.errorClassifications.FALSE_DEPENDENCY).toBe(1);
      expect(report.overallMetrics.dependencyPrecision).toBe(0.0);
    });
  });
});

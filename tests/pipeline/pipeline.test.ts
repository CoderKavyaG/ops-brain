import { describe, it, expect } from "vitest";
import {
  runMeetingPipeline,
  MockExtractionAdapter,
  verifyEvidenceQuote,
} from "../../src/pipeline/index.js";
import {
  luminaMeetingInput,
  luminaTeamDirectory,
  luminaProjectDirectory,
  luminaRawExtraction,
} from "../fixtures/realistic-meeting.js";
import type { RawExtractionResult } from "../../src/contracts/index.js";

describe("Milestone 4 & 4.1: Meeting-to-Task Pipeline Orchestrator & Approval Integrity", () => {
  const defaultMockExtractor = new MockExtractionAdapter(luminaRawExtraction);

  describe("End-to-End Realistic Pipeline Flow", () => {
    it("Case 1: valid meeting produces structured proposals", async () => {
      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.meetingId).toBe(luminaMeetingInput.id);
      expect(result.proposals).toHaveLength(5);
      expect(result.summary.totalTasks).toBe(5);
      expect(result.graphResult).not.toBeNull();
      expect(result.graphResult?.hasCycles).toBe(false);
      expect(result.graphResult?.isApprovalReady).toBe(true);
    });

    it("Case 2: owner resolves correctly against team directory", async () => {
      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
      });

      // T1 (Maya Patel)
      const prop1 = result.proposals[0];
      expect(prop1.owner.status).toBe("RESOLVED");
      expect(prop1.owner.resolvedMemberId).toBe("usr-maya");

      // T2 (Noah Williams)
      const prop2 = result.proposals[1];
      expect(prop2.owner.status).toBe("RESOLVED");
      expect(prop2.owner.resolvedMemberId).toBe("usr-noah");

      // T5 (Unassigned team milestone)
      const prop5 = result.proposals[4];
      expect(prop5.owner.status).toBe("UNASSIGNED");
      expect(prop5.owner.resolvedMemberId).toBeNull();
      expect(prop5.ambiguityFlags).toContain("UNASSIGNED_OWNER");
    });

    it("Case 3: project resolves correctly via name/alias matching", async () => {
      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
      });

      for (const prop of result.proposals) {
        expect(prop.project.status).toBe("RESOLVED");
        expect(prop.project.resolvedProjectId).toBe("proj-holiday-26");
      }
    });

    it("Case 4: relative date resolves correctly relative to meeting timestamp and timezone", async () => {
      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
      });

      // T1: explicit date "Nov 25, 2026"
      expect(result.proposals[0].dueDate.status).toBe("RESOLVED");
      expect(result.proposals[0].dueDate.resolvedDate).toBe("2026-11-25");

      // T2: relative date "tomorrow" -> Nov 21, 2026
      expect(result.proposals[1].dueDate.status).toBe("RESOLVED");
      expect(result.proposals[1].dueDate.resolvedDate).toBe("2026-11-21");

      // T3: explicit ISO date "2026-11-28"
      expect(result.proposals[2].dueDate.status).toBe("RESOLVED");
      expect(result.proposals[2].dueDate.resolvedDate).toBe("2026-11-28");
    });

    it("Case 5: dependency chain builds correct canonical edges (prereq -> dependent)", async () => {
      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.graphResult?.edges).toHaveLength(4);
      const edgePairs = result.graphResult!.edges.map(
        (e) => `${e.prerequisiteTaskId}->${e.dependentTaskId}`
      );
      expect(edgePairs).toContain("PROP-1->PROP-2");
      expect(edgePairs).toContain("PROP-2->PROP-3");
      expect(edgePairs).toContain("PROP-3->PROP-4");
      expect(edgePairs).toContain("PROP-4->PROP-5");
    });

    it("Case 6: topological ordering is deterministic and respects prerequisites", async () => {
      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.graphResult?.topologicalOrder).toEqual([
        "PROP-1",
        "PROP-2",
        "PROP-3",
        "PROP-4",
        "PROP-5",
      ]);
    });
  });

  describe("Resolution Clarifications & Failures", () => {
    it("Case 7: unknown owner produces clarification", async () => {
      const customExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Security audit",
            description: "Run audit",
            rawOwner: "Unknown External Auditor",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Security audit",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Security audit" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(customExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      const prop = result.proposals[0];
      expect(prop.owner.status).toBe("UNRESOLVED");
      expect(prop.ambiguityFlags).toContain("UNRESOLVED_OWNER");
      expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
      expect(result.status).toBe("NEEDS_CLARIFICATION");
    });

    it("Case 8: ambiguous owner produces clarification and lists candidates", async () => {
      const customExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Design banner",
            description: "Create hero banner",
            rawOwner: "Alex", // Alex Rivera vs Alex Zhang
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Design banner",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Design banner" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(customExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      const prop = result.proposals[0];
      expect(prop.owner.status).toBe("AMBIGUOUS");
      expect(prop.ambiguityFlags).toContain("AMBIGUOUS_OWNER");
      expect(prop.owner.candidateMemberIds).toEqual(["usr-alex-r", "usr-alex-z"]);
      expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
    });

    it("Case 9: unknown project is not silently assigned", async () => {
      const customExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Task with rogue project",
            description: "",
            rawOwner: "Maya",
            rawDueDate: "2026-12-01",
            rawProject: "Unannounced Secret Initiative",
            rawDependencies: [],
            evidenceQuote: "Task with rogue project",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Task with rogue project" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(customExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      const prop = result.proposals[0];
      expect(prop.project.status).toBe("UNRESOLVED");
      expect(prop.project.resolvedProjectId).toBeNull();
      expect(prop.ambiguityFlags).toContain("UNRESOLVED_PROJECT");
      expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
    });

    it("Case 10: ambiguous date produces clarification", async () => {
      const customExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Vague deadline task",
            description: "",
            rawOwner: "Maya",
            rawDueDate: "sometime next week",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Vague deadline task",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Vague deadline task" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(customExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      const prop = result.proposals[0];
      expect(prop.dueDate.status).toBe("AMBIGUOUS");
      expect(prop.dueDate.resolvedDate).toBeNull();
      expect(prop.ambiguityFlags).toContain("AMBIGUOUS_DUE_DATE");
      expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
    });
  });

  describe("Dependency & Graph Validation in Pipeline", () => {
    it("Case 11: unknown dependency blocks approval readiness", async () => {
      const customExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Task 1",
            description: "",
            rawOwner: "Maya",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [
              {
                taskReference: "Non Existent Dependency",
                relationshipType: "DEPENDS_ON",
                evidenceQuote: "wait for missing",
              },
            ],
            evidenceQuote: "Task 1",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Task 1 wait for missing" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(customExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.graphResult?.isApprovalReady).toBe(false);
      expect(result.status).toBe("NEEDS_CLARIFICATION");
      expect(result.proposals[0].reviewStatus).toBe("NEEDS_CLARIFICATION");
      expect(result.proposals[0].ambiguityFlags).toContain("UNRESOLVED_DEPENDENCY");
    });

    it("Case 12: ambiguous dependency blocks approval readiness", async () => {
      const customExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Review PR",
            description: "",
            rawOwner: "Maya",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Review PR",
            confidence: "HIGH",
          },
          {
            tempId: "T2",
            title: "Review PR", // duplicate title
            description: "",
            rawOwner: "Liam",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Review PR",
            confidence: "HIGH",
          },
          {
            tempId: "T3",
            title: "Deploy code",
            description: "",
            rawOwner: "Sofia",
            rawDueDate: "2026-12-02",
            rawProject: null,
            rawDependencies: [
              {
                taskReference: "Review PR", // Ambiguous
                relationshipType: "DEPENDS_ON",
                evidenceQuote: "deploy after review",
              },
            ],
            evidenceQuote: "Deploy code",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Review PR Deploy code" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(customExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.graphResult?.isApprovalReady).toBe(false);
      expect(result.status).toBe("NEEDS_CLARIFICATION");
      const prop3 = result.proposals[2];
      expect(prop3.ambiguityFlags).toContain("AMBIGUOUS_DEPENDENCY");
      expect(prop3.reviewStatus).toBe("NEEDS_CLARIFICATION");
    });

    it("Case 13: cyclic dependencies block approval readiness and mark cycle participants", async () => {
      const cycleExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Task 1",
            description: "",
            rawOwner: "Maya",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [
              {
                taskReference: "T2",
                relationshipType: "DEPENDS_ON",
                evidenceQuote: "1 needs 2",
              },
            ],
            evidenceQuote: "Task 1",
            confidence: "HIGH",
          },
          {
            tempId: "T2",
            title: "Task 2",
            description: "",
            rawOwner: "Liam",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [
              {
                taskReference: "T1",
                relationshipType: "DEPENDS_ON",
                evidenceQuote: "2 needs 1",
              },
            ],
            evidenceQuote: "Task 2",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Task 1 Task 2" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(cycleExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.graphResult?.hasCycles).toBe(true);
      expect(result.graphResult?.isApprovalReady).toBe(false);
      expect(result.graphResult?.topologicalOrder).toBeNull();
      expect(result.status).toBe("NEEDS_CLARIFICATION");

      for (const prop of result.proposals) {
        expect(prop.dependencies.hasCycle).toBe(true);
        expect(prop.ambiguityFlags).toContain("DEPENDENCY_CYCLE");
        expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
      }
    });

    it("Case 14: related-to relationships do not create execution constraints", async () => {
      const relatedExtraction: RawExtractionResult = {
        tasks: [
          {
            tempId: "T1",
            title: "Task A",
            description: "",
            rawOwner: "Maya",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [
              {
                taskReference: "T2",
                relationshipType: "RELATED_TO",
                evidenceQuote: "A relates to B",
              },
            ],
            evidenceQuote: "Task A",
            confidence: "HIGH",
          },
          {
            tempId: "T2",
            title: "Task B",
            description: "",
            rawOwner: "Liam",
            rawDueDate: "2026-12-01",
            rawProject: null,
            rawDependencies: [],
            evidenceQuote: "Task B",
            confidence: "HIGH",
          },
        ],
      };

      const result = await runMeetingPipeline({
        meeting: { ...luminaMeetingInput, content: "Task A Task B" },
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: new MockExtractionAdapter(relatedExtraction),
        nowIso: "2026-11-20T16:00:00Z",
      });

      expect(result.graphResult?.edges).toHaveLength(0); // Zero execution edges
      expect(result.graphResult?.informationalRelationships).toHaveLength(1);
      expect(result.graphResult?.isApprovalReady).toBe(true);
      expect(result.status).toBe("READY_FOR_APPROVAL");
    });
  });

  describe("Milestone 4.1: Approval Policy, Component Scope & Evidence Integrity", () => {
    describe("Concern 1: Owner States & Policy", () => {
      it("correctly distinguishes RESOLVED, UNASSIGNED, UNRESOLVED, and AMBIGUOUS", async () => {
        const ownerExtraction: RawExtractionResult = {
          tasks: [
            {
              tempId: "T1",
              title: "Resolved Owner Task",
              description: "",
              rawOwner: "Maya",
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Resolved Owner Task",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Explicitly Unassigned Task",
              description: "",
              rawOwner: null,
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Explicitly Unassigned Task",
              confidence: "HIGH",
            },
            {
              tempId: "T3",
              title: "Unresolved Owner Task",
              description: "",
              rawOwner: "Ghost Contractor",
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Unresolved Owner Task",
              confidence: "HIGH",
            },
            {
              tempId: "T4",
              title: "Ambiguous Owner Task",
              description: "",
              rawOwner: "Alex",
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Ambiguous Owner Task",
              confidence: "HIGH",
            },
          ],
        };

        const result = await runMeetingPipeline({
          meeting: {
            ...luminaMeetingInput,
            content:
              "Resolved Owner Task Explicitly Unassigned Task Unresolved Owner Task Ambiguous Owner Task",
          },
          teamDirectory: luminaTeamDirectory,
          projectDirectory: luminaProjectDirectory,
          extractor: new MockExtractionAdapter(ownerExtraction),
        });

        expect(result.proposals[0].owner.status).toBe("RESOLVED");
        expect(result.proposals[1].owner.status).toBe("UNASSIGNED");
        expect(result.proposals[2].owner.status).toBe("UNRESOLVED");
        expect(result.proposals[3].owner.status).toBe("AMBIGUOUS");

        // An unassigned task is NEVER inferred to belong to the meeting organizer or attendees
        expect(result.proposals[1].owner.resolvedMemberId).toBeNull();
        expect(result.proposals[1].owner.candidateMemberIds).toEqual([]);
      });

      it("permits unassigned milestones when allowUnassignedMilestones is true, while ordinary unassigned tasks require clarification", async () => {
        const milestoneExtraction: RawExtractionResult = {
          tasks: [
            {
              tempId: "T1",
              title: "Ordinary Actionable Task",
              description: "Requires an individual owner",
              rawOwner: null,
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Ordinary Actionable Task",
              confidence: "HIGH",
            },
            {
              tempId: "T2",
              title: "Q4 Holiday Release Milestone",
              description: "Company milestone",
              rawOwner: null,
              rawDueDate: "2026-12-05",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Q4 Holiday Release Milestone",
              confidence: "HIGH",
            },
          ],
        };

        const result = await runMeetingPipeline({
          meeting: {
            ...luminaMeetingInput,
            content: "Ordinary Actionable Task Q4 Holiday Release Milestone",
          },
          teamDirectory: luminaTeamDirectory,
          projectDirectory: luminaProjectDirectory,
          extractor: new MockExtractionAdapter(milestoneExtraction),
          allowUnassignedMilestones: true,
        });

        // Ordinary unassigned task requires clarification
        expect(result.proposals[0].owner.status).toBe("UNASSIGNED");
        expect(result.proposals[0].reviewStatus).toBe("NEEDS_CLARIFICATION");
        expect(result.proposals[0].ambiguityFlags).toContain("UNASSIGNED_OWNER");

        // Milestone is approved despite unassigned owner under explicit business policy
        expect(result.proposals[1].owner.status).toBe("UNASSIGNED");
        expect(result.proposals[1].reviewStatus).toBe("READY_FOR_APPROVAL");
      });
    });

    describe("Concern 2: Dependency Issue Scope & Component Isolation", () => {
      it("preserves approval eligibility for valid independent components when an unrelated component is cyclic", async () => {
        // Component 1: A -> B (Valid independent workflow)
        // Component 2: C <-> D (Cyclic component)
        const mixedExtraction: RawExtractionResult = {
          tasks: [
            {
              tempId: "A",
              title: "Task A",
              description: "Design UI",
              rawOwner: "Maya",
              rawDueDate: "2026-12-01",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Task A",
              confidence: "HIGH",
            },
            {
              tempId: "B",
              title: "Task B",
              description: "Implement UI",
              rawOwner: "Liam",
              rawDueDate: "2026-12-02",
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "A",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "B needs A",
                },
              ],
              evidenceQuote: "Task B",
              confidence: "HIGH",
            },
            {
              tempId: "C",
              title: "Task C",
              description: "Cycle task C",
              rawOwner: "Sofia",
              rawDueDate: "2026-12-03",
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "D",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "C needs D",
                },
              ],
              evidenceQuote: "Task C",
              confidence: "HIGH",
            },
            {
              tempId: "D",
              title: "Task D",
              description: "Cycle task D",
              rawOwner: "Noah",
              rawDueDate: "2026-12-04",
              rawProject: null,
              rawDependencies: [
                {
                  taskReference: "C",
                  relationshipType: "DEPENDS_ON",
                  evidenceQuote: "D needs C",
                },
              ],
              evidenceQuote: "Task D",
              confidence: "HIGH",
            },
          ],
        };

        const result = await runMeetingPipeline({
          meeting: {
            ...luminaMeetingInput,
            content: "Task A Task B Task C Task D",
          },
          teamDirectory: luminaTeamDirectory,
          projectDirectory: luminaProjectDirectory,
          extractor: new MockExtractionAdapter(mixedExtraction),
        });

        // Overall graph has cycles and is not approval-ready:
        expect(result.graphResult?.hasCycles).toBe(true);
        expect(result.graphResult?.isApprovalReady).toBe(false);
        // Overall pipeline reports NEEDS_CLARIFICATION:
        expect(result.status).toBe("NEEDS_CLARIFICATION");

        // Component 1 (PROP-1 and PROP-2) are completely independent and NOT affected:
        expect(result.proposals[0].reviewStatus).toBe("READY_FOR_APPROVAL");
        expect(result.proposals[1].reviewStatus).toBe("READY_FOR_APPROVAL");

        // Component 2 (PROP-3 and PROP-4) participate in the cycle and require clarification:
        expect(result.proposals[2].reviewStatus).toBe("NEEDS_CLARIFICATION");
        expect(result.proposals[3].reviewStatus).toBe("NEEDS_CLARIFICATION");
        expect(result.proposals[2].dependencies.hasCycle).toBe(true);
        expect(result.proposals[3].dependencies.hasCycle).toBe(true);

        expect(result.summary.readyForApproval).toBe(2);
        expect(result.summary.needsClarification).toBe(2);
      });
    });

    describe("Concern 3: Evidence Verification Semantics", () => {
      it("establishes exact textual provenance while disclosing semantic support is not evaluated", () => {
        const text = "Maya agreed to deliver product photography by tomorrow.";
        const quote = "deliver product photography";

        const res = verifyEvidenceQuote(text, quote);
        expect(res.evidenceFound).toBe(true);
        expect(res.verifiedInSource).toBe(true);
        expect(res.semanticSupport).toBe("NOT_EVALUATED");
        expect(res.reason).toBeNull();
        expect(res.limitations).toContain("Substring presence does not evaluate semantic agreement");
      });

      it("handles case and whitespace normalization in provenance verification", () => {
        const text = "Liam   will update the   Shopify theme.";
        const quote = "liam will   update the shopify theme.";

        const res = verifyEvidenceQuote(text, quote);
        expect(res.evidenceFound).toBe(true);
        expect(res.verifiedInSource).toBe(true);
      });

      it("flags missing evidence when quote does not appear in source notes", () => {
        const text = "Liam will update the Shopify theme.";
        const quote = "Maya will ship marketing flyers.";

        const res = verifyEvidenceQuote(text, quote);
        expect(res.evidenceFound).toBe(false);
        expect(res.verifiedInSource).toBe(false);
        expect(res.reason).toContain("could not be verified");
      });

      it("demonstrates semantic limitation: matching quote does not guarantee task commitment", () => {
        // Source text explicitly says NOT to do the task
        const text = "Team decided: We agreed not to launch the mobile app this quarter.";
        const quote = "launch the mobile app this quarter";

        // Substring exists in source:
        const res = verifyEvidenceQuote(text, quote);
        expect(res.evidenceFound).toBe(true);
        // But semantic support is explicitly unverified:
        expect(res.semanticSupport).toBe("NOT_EVALUATED");
        expect(res.limitations).toContain("does not evaluate semantic agreement, negation, or task commitment");
      });
    });
  });

  describe("Validation Boundaries and Determinism", () => {
    it("Case 15: invalid meeting input fails before extraction and rejects pipeline", async () => {
      const invalidMeeting = {
        ...luminaMeetingInput,
        meetingDate: "invalid-date",
      };

      const result = await runMeetingPipeline({
        meeting: invalidMeeting as unknown as typeof luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
      });

      expect(result.status).toBe("REJECTED");
      expect(result.proposals).toHaveLength(0);
      expect(result.diagnostics[0].stage).toBe("INPUT_VALIDATION");
    });

    it("Case 16: invalid extraction output is rejected safely", async () => {
      const brokenExtractor = {
        extract: () => ({
          tasks: [
            {
              rawOwner: "Maya",
            },
          ],
        }),
      };

      const result = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: brokenExtractor as unknown as MockExtractionAdapter,
      });

      expect(result.status).toBe("REJECTED");
      expect(result.proposals).toHaveLength(0);
      expect(result.diagnostics[0].stage).toBe("RAW_EXTRACTION_VALIDATION");
    });

    it("Case 17: repeated pipeline execution on identical input produces identical results", async () => {
      const runA = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
        pipelineRunId: "deterministic-run",
      });

      const runB = await runMeetingPipeline({
        meeting: luminaMeetingInput,
        teamDirectory: luminaTeamDirectory,
        projectDirectory: luminaProjectDirectory,
        extractor: defaultMockExtractor,
        nowIso: "2026-11-20T16:00:00Z",
        pipelineRunId: "deterministic-run",
      });

      expect(runA).toEqual(runB);
    });

    describe("Milestone 6.3: Collective Ownership and Conditional Commitments", () => {
      it("Case 18: milestone with collective owner ('Team') is permitted under allowUnassignedMilestones policy", async () => {
        const customExtraction: RawExtractionResult = {
          tasks: [
            {
              tempId: "T1",
              title: "Portal launch milestone",
              description: "Milestone for customer portal launch",
              rawOwner: "Team",
              rawDueDate: "2026-12-10",
              rawProject: "Lumina Holiday Launch 2026",
              rawDependencies: [],
              evidenceQuote: "Team will execute the portal launch milestone on 2026-12-10.",
              confidence: "HIGH",
              isConditional: false,
            },
          ],
        };

        const result = await runMeetingPipeline({
          meeting: {
            ...luminaMeetingInput,
            content: "Team will execute the portal launch milestone on 2026-12-10.",
          },
          teamDirectory: luminaTeamDirectory,
          projectDirectory: luminaProjectDirectory,
          extractor: new MockExtractionAdapter(customExtraction),
          allowUnassignedMilestones: true,
          nowIso: "2026-11-20T16:00:00Z",
        });

        const prop = result.proposals[0];
        expect(prop.owner.status).toBe("UNASSIGNED");
        expect(prop.owner.resolvedMemberId).toBeNull();
        expect(prop.ambiguityFlags).toContain("UNASSIGNED_OWNER");
        expect(prop.reviewStatus).toBe("READY_FOR_APPROVAL");
      });

      it("Case 19: ordinary actionable task with collective owner ('Team') requires clarification", async () => {
        const customExtraction: RawExtractionResult = {
          tasks: [
            {
              tempId: "T1",
              title: "Write documentation",
              description: "Documentation update",
              rawOwner: "Team",
              rawDueDate: "2026-12-10",
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "Team will write documentation.",
              confidence: "HIGH",
              isConditional: false,
            },
          ],
        };

        const result = await runMeetingPipeline({
          meeting: {
            ...luminaMeetingInput,
            content: "Team will write documentation.",
          },
          teamDirectory: luminaTeamDirectory,
          projectDirectory: luminaProjectDirectory,
          extractor: new MockExtractionAdapter(customExtraction),
          allowUnassignedMilestones: true,
          nowIso: "2026-11-20T16:00:00Z",
        });

        const prop = result.proposals[0];
        expect(prop.owner.status).toBe("UNASSIGNED");
        expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
        expect(prop.clarificationReasons.some((r) => r.includes("no committed owner"))).toBe(true);
      });

      it("Case 20: conditional task commitment flags CONDITIONAL_COMMITMENT and requires clarification", async () => {
        const customExtraction: RawExtractionResult = {
          tasks: [
            {
              tempId: "T1",
              title: "Provision sandbox",
              description: "Set up sandbox",
              rawOwner: "Maya",
              rawDueDate: null,
              rawProject: null,
              rawDependencies: [],
              evidenceQuote: "If the client signs the contract, Maya will provision sandbox.",
              confidence: "MEDIUM",
              isConditional: true,
            },
          ],
        };

        const result = await runMeetingPipeline({
          meeting: {
            ...luminaMeetingInput,
            content: "If the client signs the contract, Maya will provision sandbox.",
          },
          teamDirectory: luminaTeamDirectory,
          projectDirectory: luminaProjectDirectory,
          extractor: new MockExtractionAdapter(customExtraction),
          nowIso: "2026-11-20T16:00:00Z",
        });

        const prop = result.proposals[0];
        expect(prop.isConditional).toBe(true);
        expect(prop.ambiguityFlags).toContain("CONDITIONAL_COMMITMENT");
        expect(prop.reviewStatus).toBe("NEEDS_CLARIFICATION");
        expect(prop.clarificationReasons.some((r) => r.includes("contingent upon an unconfirmed external condition"))).toBe(true);
      });
    });
  });
});

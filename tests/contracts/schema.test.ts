import { describe, it, expect } from "vitest";
import {
  MeetingInputSchema,
  TeamMemberSchema,
  ProjectSchema,
  RawExtractedTaskSchema,
  RawDependencyReferenceSchema,
  TaskProposalSchema,
  TaskDependencySchema,
  ResolvedDateSchema,
  isValidIanaTimezone,
  toCanonicalExecutionEdge,
} from "../../src/contracts/index.js";
import {
  sampleMeetingInput,
  sampleTeamDirectory,
  sampleProjectDirectory,
  sampleRawTask,
  sampleTaskProposalReady,
  sampleTaskProposalUnassigned,
} from "../fixtures/sample-data.js";

describe("Milestone 1 & 2: Contract Schemas and Invariants", () => {
  describe("Requirement 1: Valid meeting input passes", () => {
    it("successfully validates a complete meeting input", () => {
      const result = MeetingInputSchema.safeParse(sampleMeetingInput);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.id).toBe("meet-101");
        expect(result.data.timezone).toBe("America/New_York");
      }
    });

    it("successfully validates team members and projects", () => {
      for (const member of sampleTeamDirectory) {
        const result = TeamMemberSchema.safeParse(member);
        expect(result.success).toBe(true);
      }
      for (const project of sampleProjectDirectory) {
        const result = ProjectSchema.safeParse(project);
        expect(result.success).toBe(true);
      }
    });
  });

  describe("Requirement 2: Invalid meeting timestamp fails", () => {
    it("rejects non-ISO timestamp strings", () => {
      const invalid = {
        ...sampleMeetingInput,
        meetingDate: "2026/11/20 10:00:00",
      };
      const result = MeetingInputSchema.safeParse(invalid);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain("Invalid ISO 8601");
      }
    });

    it("rejects arbitrary garbage timestamp", () => {
      const invalid = {
        ...sampleMeetingInput,
        meetingDate: "yesterday-afternoon",
      };
      const result = MeetingInputSchema.safeParse(invalid);
      expect(result.success).toBe(false);
    });
  });

  describe("Requirement 3: Invalid timezone fails", () => {
    it("rejects unknown or invalid IANA timezones", () => {
      const invalid = {
        ...sampleMeetingInput,
        timezone: "Invalid/Fictional_Zone",
      };
      const result = MeetingInputSchema.safeParse(invalid);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain("Invalid IANA timezone");
      }
    });

    it("accepts 'UNKNOWN' as a valid fallback timezone requiring manual review", () => {
      const withUnknown = {
        ...sampleMeetingInput,
        timezone: "UNKNOWN",
      };
      const result = MeetingInputSchema.safeParse(withUnknown);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.timezone).toBe("UNKNOWN");
      }
    });

    it("helper isValidIanaTimezone properly distinguishes valid and invalid zones", () => {
      expect(isValidIanaTimezone("America/New_York")).toBe(true);
      expect(isValidIanaTimezone("Asia/Kolkata")).toBe(true);
      expect(isValidIanaTimezone("UTC")).toBe(true);
      expect(isValidIanaTimezone("Europe/London")).toBe(true);
      expect(isValidIanaTimezone("Moon/Base_Alpha")).toBe(false);
      expect(isValidIanaTimezone("")).toBe(false);
    });
  });

  describe("Requirement 4: Missing optional owner/date/project fields handled correctly", () => {
    it("structurally validates a task proposal with unassigned owner, unset date, and unassigned project", () => {
      const result = TaskProposalSchema.safeParse(sampleTaskProposalUnassigned);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.owner.status).toBe("UNASSIGNED");
        expect(result.data.owner.resolvedMemberId).toBeNull();
        expect(result.data.dueDate.status).toBe("UNSET");
        expect(result.data.dueDate.resolvedDate).toBeNull();
        expect(result.data.project.status).toBe("UNASSIGNED");
        expect(result.data.project.resolvedProjectId).toBeNull();
        expect(result.data.reviewStatus).toBe("NEEDS_CLARIFICATION");
      }
    });

    it("raw extraction preserves null fields without hallucinating default values", () => {
      const rawWithNulls = {
        ...sampleRawTask,
        rawOwner: null,
        rawDueDate: null,
        rawProject: null,
      };
      const result = RawExtractedTaskSchema.safeParse(rawWithNulls);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.rawOwner).toBeNull();
        expect(result.data.rawDueDate).toBeNull();
        expect(result.data.rawProject).toBeNull();
      }
    });

    it("rejects invalid calendar dates like Feb 30", () => {
      const invalidDate = {
        status: "RESOLVED",
        resolvedDate: "2026-02-30",
        rawExpression: "Feb 30",
        reason: null,
      };
      const result = ResolvedDateSchema.safeParse(invalidDate);
      expect(result.success).toBe(false);
    });
  });

  describe("Requirement 5: Invalid confidence value fails", () => {
    it("rejects unrecognized confidence enum values", () => {
      const invalidRaw = {
        ...sampleRawTask,
        confidence: "CERTAIN",
      };
      const result = RawExtractedTaskSchema.safeParse(invalidRaw);
      expect(result.success).toBe(false);
    });

    it("rejects numeric or missing confidence values", () => {
      const invalidRaw = {
        ...sampleRawTask,
        confidence: 0.95,
      };
      const result = RawExtractedTaskSchema.safeParse(invalidRaw);
      expect(result.success).toBe(false);
    });
  });

  describe("Requirement 6: Empty evidence quote fails", () => {
    it("rejects empty string evidence in raw extracted task", () => {
      const invalidRaw = {
        ...sampleRawTask,
        evidenceQuote: "",
      };
      const result = RawExtractedTaskSchema.safeParse(invalidRaw);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain(
          "Evidence quote must not be empty"
        );
      }
    });

    it("rejects empty string evidence in final proposal", () => {
      const invalidProposal = {
        ...sampleTaskProposalReady,
        evidence: {
          ...sampleTaskProposalReady.evidence,
          sourceQuote: "",
        },
      };
      const result = TaskProposalSchema.safeParse(invalidProposal);
      expect(result.success).toBe(false);
    });
  });

  describe("Requirement 7: Dependency Resolution Invariants & Canonical Direction", () => {
    it("rejects empty taskReference in raw dependency references", () => {
      const invalidRef = {
        taskReference: "",
        relationshipType: "DEPENDS_ON",
        evidenceQuote: "must be done first",
      };
      const result = RawDependencyReferenceSchema.safeParse(invalidRef);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain(
          "Task reference must not be empty"
        );
      }
    });

    it("rejects missing or empty evidenceQuote in raw dependency references", () => {
      const invalidRef = {
        taskReference: "T1",
        relationshipType: "DEPENDS_ON",
        evidenceQuote: "",
      };
      const result = RawDependencyReferenceSchema.safeParse(invalidRef);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain(
          "Dependency evidence quote must not be empty"
        );
      }
    });

    it("rejects unsupported relationship type enums (e.g. BLOCKS_UNCONDITIONALLY)", () => {
      const invalidRef = {
        taskReference: "T2",
        relationshipType: "BLOCKS_UNCONDITIONALLY",
        evidenceQuote: "cannot start until T2 finishes",
      };
      const result = RawDependencyReferenceSchema.safeParse(invalidRef);
      expect(result.success).toBe(false);
    });

    it("accepts valid directed relationship types: DEPENDS_ON, BLOCKS, RELATED_TO", () => {
      for (const relType of ["DEPENDS_ON", "BLOCKS", "RELATED_TO"] as const) {
        const validRef = {
          taskReference: "database migration",
          relationshipType: relType,
          evidenceQuote: "once migration is done",
        };
        const result = RawDependencyReferenceSchema.safeParse(validRef);
        expect(result.success).toBe(true);
      }
    });

    it("REJECTS inconsistent state: targetTaskId is null but resolutionStatus is RESOLVED", () => {
      const invalidDep = {
        rawReference: "database migration",
        targetTaskId: null,
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "once migration is done",
        isCycleParticipant: false,
      };
      const result = TaskDependencySchema.safeParse(invalidDep);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain(
          "A resolved dependency must specify a non-empty targetTaskId"
        );
      }
    });

    it("REJECTS inconsistent state: targetTaskId is provided but resolutionStatus is UNRESOLVED", () => {
      const invalidDep = {
        rawReference: "database migration",
        targetTaskId: "task-100",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "UNRESOLVED",
        evidenceQuote: "once migration is done",
        isCycleParticipant: false,
      };
      const result = TaskDependencySchema.safeParse(invalidDep);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].message).toContain(
          "An unresolved or ambiguous dependency cannot specify a targetTaskId"
        );
      }
    });

    it("ACCEPTS valid unresolved dependency with null targetTaskId", () => {
      const unresolvedDep = {
        rawReference: "unknown future task",
        targetTaskId: null,
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "UNRESOLVED",
        evidenceQuote: "once that is ready",
        isCycleParticipant: false,
      };
      const result = TaskDependencySchema.safeParse(unresolvedDep);
      expect(result.success).toBe(true);
    });

    it("ACCEPTS valid ambiguous dependency with null targetTaskId", () => {
      const ambiguousDep = {
        rawReference: "auth task",
        targetTaskId: null,
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "AMBIGUOUS",
        evidenceQuote: "depends on auth",
        isCycleParticipant: false,
      };
      const result = TaskDependencySchema.safeParse(ambiguousDep);
      expect(result.success).toBe(true);
    });

    it("defaults resolutionStatus to UNRESOLVED when omitted with null targetTaskId", () => {
      const omittedStatus = {
        rawReference: "pending review",
        targetTaskId: null,
        relationshipType: "DEPENDS_ON",
        evidenceQuote: "after review",
      };
      const result = TaskDependencySchema.safeParse(omittedStatus);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.resolutionStatus).toBe("UNRESOLVED");
      }
    });

    it("canonicalizes DEPENDS_ON: Task A depends on Task B => prerequisite B, dependent A", () => {
      const dep = TaskDependencySchema.parse({
        rawReference: "task B",
        targetTaskId: "TASK-B",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "Alice must wait for B",
      });

      const edge = toCanonicalExecutionEdge("TASK-A", dep);
      expect(edge).not.toBeNull();
      expect(edge?.prerequisiteTaskId).toBe("TASK-B");
      expect(edge?.dependentTaskId).toBe("TASK-A");
      expect(edge?.declaredByTaskId).toBe("TASK-A");
    });

    it("canonicalizes BLOCKS: Task B blocks Task A => prerequisite B, dependent A", () => {
      const dep = TaskDependencySchema.parse({
        rawReference: "task A",
        targetTaskId: "TASK-A",
        relationshipType: "BLOCKS",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "Bob blocks Alice until ready",
      });

      const edge = toCanonicalExecutionEdge("TASK-B", dep);
      expect(edge).not.toBeNull();
      expect(edge?.prerequisiteTaskId).toBe("TASK-B");
      expect(edge?.dependentTaskId).toBe("TASK-A");
      expect(edge?.declaredByTaskId).toBe("TASK-B");
    });

    it("guarantees equivalent statements produce the exact same canonical execution edge", () => {
      // Statement 1: "Task A depends on Task B" (declared on Task A)
      const depA = TaskDependencySchema.parse({
        rawReference: "Task B",
        targetTaskId: "TASK-B",
        relationshipType: "DEPENDS_ON",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "A depends on B",
      });
      const edgeFromA = toCanonicalExecutionEdge("TASK-A", depA);

      // Statement 2: "Task B blocks Task A" (declared on Task B)
      const depB = TaskDependencySchema.parse({
        rawReference: "Task A",
        targetTaskId: "TASK-A",
        relationshipType: "BLOCKS",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "B blocks A",
      });
      const edgeFromB = toCanonicalExecutionEdge("TASK-B", depB);

      expect(edgeFromA?.prerequisiteTaskId).toBe(edgeFromB?.prerequisiteTaskId);
      expect(edgeFromA?.dependentTaskId).toBe(edgeFromB?.dependentTaskId);
      expect(edgeFromA?.prerequisiteTaskId).toBe("TASK-B");
      expect(edgeFromA?.dependentTaskId).toBe("TASK-A");
    });

    it("ensures RELATED_TO does NOT produce an execution order edge", () => {
      const rel = TaskDependencySchema.parse({
        rawReference: "Task B",
        targetTaskId: "TASK-B",
        relationshipType: "RELATED_TO",
        resolutionStatus: "RESOLVED",
        evidenceQuote: "related to architecture discussion",
      });

      const edge = toCanonicalExecutionEdge("TASK-A", rel);
      expect(edge).toBeNull();
    });
  });

  describe("Requirement 8: Unknown fields are handled intentionally rather than accidentally", () => {
    it("rejects unknown properties on MeetingInputSchema due to .strict()", () => {
      const withExtra = {
        ...sampleMeetingInput,
        unauthorizedField: "hacked",
      };
      const result = MeetingInputSchema.safeParse(withExtra);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].code).toBe("unrecognized_keys");
      }
    });

    it("rejects unknown properties on RawExtractedTaskSchema due to .strict()", () => {
      const withExtra = {
        ...sampleRawTask,
        modelHallucinatedKey: "unexpected_data",
      };
      const result = RawExtractedTaskSchema.safeParse(withExtra);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].code).toBe("unrecognized_keys");
      }
    });

    it("rejects unknown properties on TaskProposalSchema due to .strict()", () => {
      const withExtra = {
        ...sampleTaskProposalReady,
        notionPageId: "notion-123", // premature integration field
      };
      const result = TaskProposalSchema.safeParse(withExtra);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0].code).toBe("unrecognized_keys");
      }
    });
  });
});

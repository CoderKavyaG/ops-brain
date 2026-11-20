import { describe, it, expect } from "vitest";
import { NotionProposalSerializer } from "../../../src/integrations/notion/proposal-serializer.js";
import { TasksSchemaInspector } from "../../../src/integrations/notion/schema-mapper.js";
import {
  sampleTasksDataSourceProperties,
  sampleTaskProposalForWriteBack,
  sampleAmbiguousTaskProposalForWriteBack,
} from "../../fixtures/notion-tasks-fixtures.js";

describe("NotionProposalSerializer", () => {
  const serializer = new NotionProposalSerializer();
  const inspector = new TasksSchemaInspector();
  const mapping = inspector.inspectAndResolveMapping(
    "ds-tasks-789",
    "db-tasks-456",
    sampleTasksDataSourceProperties
  );

  it("serializes a ready proposal into valid Notion properties and content blocks", () => {
    const serialized = serializer.serialize({
      proposal: sampleTaskProposalForWriteBack,
      meetingId: "meet-sync-101",
      sourceMeetingUrl: "https://notion.so/meet-sync-101",
      proposalVersion: 1,
      mapping,
      resolveNotionUserId: (id) => (id === "usr-alice" ? "notion-user-alice-uuid" : undefined),
      resolveNotionProjectId: (id) => (id === "proj-infra" ? "page-proj-infra-uuid" : undefined),
    });

    expect(serialized.externalProposalId).toBe("meet-sync-101:PROP-1");
    expect(serialized.proposalVersion).toBe(1);

    // Properties
    expect(serialized.properties["Task Name"]).toEqual({
      title: [{ type: "text", plain_text: "Complete database schema migration", text: { content: "Complete database schema migration" } }],
    });
    expect(serialized.properties["Assignee"]).toEqual({
      people: [{ object: "user", id: "notion-user-alice-uuid" }],
    });
    expect(serialized.properties["Due Date"]).toEqual({
      date: { start: "2026-11-24" },
    });
    expect(serialized.properties["Project"]).toEqual({
      relation: [{ id: "page-proj-infra-uuid" }],
    });
    expect(serialized.properties["Review Status"]).toEqual({
      status: { name: "Ready for Approval" },
    });
    expect(serialized.properties["Proposal ID"]).toEqual({
      rich_text: [{ type: "text", plain_text: "meet-sync-101:PROP-1", text: { content: "meet-sync-101:PROP-1" } }],
    });
    expect(serialized.properties["Proposal Version"]).toEqual({
      number: 1,
    });

    // Body content blocks
    expect(serialized.children.length).toBeGreaterThan(3);

    // Review status callout
    const callout = serialized.children.find((b) => b.type === "callout");
    expect(callout).toBeDefined();
    expect(callout?.callout?.rich_text[0].plain_text).toContain("READY FOR APPROVAL");
    expect(callout?.callout?.rich_text[0].plain_text).toContain("meet-sync-101:PROP-1");

    // Evidence quote & disclaimer
    const quote = serialized.children.find((b) => b.type === "quote");
    expect(quote).toBeDefined();
    expect(quote?.quote?.rich_text[0].plain_text).toContain("Alice will complete the database schema migration");

    const pDisclaimer = serialized.children.find((b) => b.type === "paragraph" && b.paragraph?.rich_text[0].plain_text.includes("Provenance note"));
    expect(pDisclaimer).toBeDefined();

    // Dependencies
    const depParagraph = serialized.children.find((b) => b.type === "paragraph" && b.paragraph?.rich_text[0].plain_text.includes("DEPENDS_ON"));
    expect(depParagraph).toBeDefined();
    expect(depParagraph?.paragraph?.rich_text[0].plain_text).toContain("PROP-2");
  });

  it("transparently highlights ambiguity, conditional commitment, and unresolved fields in content blocks", () => {
    const serialized = serializer.serialize({
      proposal: sampleAmbiguousTaskProposalForWriteBack,
      meetingId: "meet-sync-101",
      proposalVersion: 2,
      mapping,
    });

    expect(serialized.externalProposalId).toBe("meet-sync-101:PROP-2");
    expect(serialized.proposalVersion).toBe(2);

    // Status is Needs Clarification
    expect(serialized.properties["Review Status"]).toEqual({
      status: { name: "Needs Clarification" },
    });

    // Unresolved / ambiguous properties left blank in database property
    expect(serialized.properties["Assignee"]).toEqual({ people: [] });
    expect(serialized.properties["Due Date"]).toEqual({ date: null });

    // Multi-select ambiguity flags
    expect(serialized.properties["Ambiguity Flags"]).toEqual({
      multi_select: [
        { name: "AMBIGUOUS_OWNER" },
        { name: "AMBIGUOUS_DUE_DATE" },
        { name: "CONDITIONAL_COMMITMENT" },
      ],
    });

    // Callout displays warnings
    const callout = serialized.children.find((b) => b.type === "callout");
    const calloutText = callout?.callout?.rich_text[0].plain_text ?? "";
    expect(calloutText).toContain("NEEDS CLARIFICATION");
    expect(calloutText).toContain("CONDITIONAL COMMITMENT");
    expect(calloutText).toContain("Owner mention 'Marketing' is ambiguous");
    expect(calloutText).toContain("Due date 'next week' is ambiguous");
  });

  it("computes a deterministic canonical proposal hash and serializes to Proposal Hash", () => {
    const serialized = serializer.serialize({
      proposal: sampleTaskProposalForWriteBack,
      meetingId: "meet-sync-101",
      proposalVersion: 1,
      mapping,
    });

    expect(serialized.managedFieldsHash).toBeDefined();
    expect(serialized.managedFieldsHash).toHaveLength(64); // Full deterministic SHA-256 canonical hash
    expect(serialized.canonicalProposalHash).toBe(serialized.managedFieldsHash);
    expect(serialized.snapshot.title).toBe(sampleTaskProposalForWriteBack.title);
    expect(serialized.properties["Proposal Hash"]).toEqual({
      rich_text: [{ type: "text", plain_text: serialized.canonicalProposalHash, text: { content: serialized.canonicalProposalHash } }],
    });

    const callout = serialized.children.find((b) => b.type === "callout");
    expect(callout?.callout?.rich_text[0].plain_text).toContain(`Snapshot Hash: ${serialized.canonicalProposalHash}`);
  });

  it("rejects unapproved select options rather than silently creating new tags in Notion", () => {
    // Schema where Project is a select property with strict predefined options
    const selectProjectSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Project: {
        id: "p2",
        name: "Project",
        type: "select",
        select: {
          options: [
            { id: "opt-1", name: "Alpha Project" },
            { id: "opt-2", name: "Beta Project" },
          ],
        },
      },
    };

    const selectMapping = inspector.inspectAndResolveMapping(
      "ds-sel-1",
      "db-sel-1",
      selectProjectSchema as any
    );

    // Proposal has project mention "proj-infra" which is NOT in ["Alpha Project", "Beta Project"]
    const serialized = serializer.serialize({
      proposal: sampleTaskProposalForWriteBack,
      meetingId: "meet-sync-101",
      mapping: selectMapping,
    });

    // Expect select property to be null instead of creating "proj-infra"
    expect(serialized.properties["Project"]).toEqual({ select: null });
  });

  it("verifies confidence score is strictly diagnostic and never bypasses human review", () => {
    // Proposal with high confidence
    const highConfidenceProposal = {
      ...sampleTaskProposalForWriteBack,
      confidence: "HIGH" as const,
    };

    const serialized = serializer.serialize({
      proposal: highConfidenceProposal,
      meetingId: "meet-sync-101",
      mapping,
    });

    // Review status must remain "Ready for Approval", NEVER "Approved" or "Active"
    expect(serialized.properties["Review Status"]).toEqual({
      status: { name: "Ready for Approval" },
    });

    // Content blocks must include explicit diagnostic disclaimer
    const bullets = serialized.children.filter((b) => b.type === "bulleted_list_item");
    const confidenceBullet = bullets.find((b) =>
      b.bulleted_list_item?.rich_text[0].plain_text.includes("Diagnostic Confidence")
    );
    expect(confidenceBullet).toBeDefined();
    expect(confidenceBullet?.bulleted_list_item?.rich_text[0].plain_text).toContain("HIGH");
    expect(confidenceBullet?.bulleted_list_item?.rich_text[0].plain_text).toContain("Diagnostic score only");
  });

  describe("Milestone 8.3.2 — Execution Status Initialization", () => {
    it("initializes Execution Status to 'Not Started' on proposal creation when supported by schema", () => {
      // sampleTasksDataSourceProperties maps "Status" with options including "Not Started"
      const serialized = serializer.serialize({
        proposal: sampleTaskProposalForWriteBack,
        meetingId: "meet-sync-101",
        mapping,
        isCreation: true,
      });

      expect(serialized.properties["Status"]).toEqual({
        status: { name: "Not Started" },
      });
      // Review status remains decoupled
      expect(serialized.properties["Review Status"]).toEqual({
        status: { name: "Ready for Approval" },
      });
      expect(serialized.diagnostics?.some((d) => d.message.includes("Initialized Execution Status to 'Not Started'"))).toBe(true);
    });

    it("omits Execution Status and emits a warning when 'Not Started' option is not in schema options", () => {
      const unsupportedOptionSchema = {
        "Task Name": { id: "p1", name: "Task Name", type: "title" },
        "Execution Status": {
          id: "p2",
          name: "Execution Status",
          type: "select",
          select: {
            options: [
              { id: "opt-1", name: "Backlog" },
              { id: "opt-2", name: "In Progress" },
            ],
          },
        },
      };

      const customMapping = inspector.inspectAndResolveMapping(
        "ds-test-1",
        "db-test-1",
        unsupportedOptionSchema as any
      );

      const serialized = serializer.serialize({
        proposal: sampleTaskProposalForWriteBack,
        meetingId: "meet-sync-101",
        mapping: customMapping,
        isCreation: true,
      });

      expect(serialized.properties["Execution Status"]).toBeUndefined();
      expect(serialized.diagnostics?.some((d) => d.level === "WARNING" && d.message.includes("does not support option 'Not Started'"))).toBe(true);
    });

    it("omits Execution Status and emits a warning when property type is unsupported", () => {
      const customMapping: any = {
        isValid: true,
        dataSourceId: "ds-test-2",
        databaseId: "db-test-2",
        mappedFields: {
          title: { propertyName: "Task Name", propertyType: "title" },
          executionStatus: { propertyName: "Execution Status", propertyType: "rich_text" },
        },
      };

      const serialized = serializer.serialize({
        proposal: sampleTaskProposalForWriteBack,
        meetingId: "meet-sync-101",
        mapping: customMapping,
        isCreation: true,
      });

      expect(serialized.properties["Execution Status"]).toBeUndefined();
      expect(serialized.diagnostics?.some((d) => d.level === "WARNING" && d.message.includes("unsupported type 'rich_text'"))).toBe(true);
    });

    it("does not populate Execution Status when isCreation is false (update mode)", () => {
      const serialized = serializer.serialize({
        proposal: sampleTaskProposalForWriteBack,
        meetingId: "meet-sync-101",
        mapping,
        isCreation: false,
      });

      expect(serialized.properties["Status"]).toBeUndefined();
    });
  });
});

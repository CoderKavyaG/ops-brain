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
});

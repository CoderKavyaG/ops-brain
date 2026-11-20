import { describe, it, expect } from "vitest";
import { TasksSchemaInspector } from "../../../src/integrations/notion/schema-mapper.js";
import {
  sampleTasksDataSourceProperties,
  sampleIncompatibleDataSourceProperties,
} from "../../fixtures/notion-tasks-fixtures.js";

describe("TasksSchemaInspector", () => {
  const inspector = new TasksSchemaInspector();

  it("inspects a realistic Notion data source and resolves supported property mappings", () => {
    const result = inspector.inspectAndResolveMapping(
      "ds-tasks-789",
      "db-tasks-456",
      sampleTasksDataSourceProperties
    );

    expect(result.isValid).toBe(true);
    expect(result.dataSourceId).toBe("ds-tasks-789");
    expect(result.databaseId).toBe("db-tasks-456");
    expect(result.missingRequiredFields).toHaveLength(0);

    // Mapped fields
    expect(result.mappedFields.title?.propertyName).toBe("Task Name");
    expect(result.mappedFields.title?.propertyType).toBe("title");

    expect(result.mappedFields.assignee?.propertyName).toBe("Assignee");
    expect(result.mappedFields.assignee?.propertyType).toBe("people");

    expect(result.mappedFields.dueDate?.propertyName).toBe("Due Date");
    expect(result.mappedFields.dueDate?.propertyType).toBe("date");

    expect(result.mappedFields.project?.propertyName).toBe("Project");
    expect(result.mappedFields.project?.propertyType).toBe("relation");

    expect(result.mappedFields.reviewStatus?.propertyName).toBe("Review Status");
    expect(result.mappedFields.reviewStatus?.propertyType).toBe("status");
    expect(result.mappedFields.reviewStatus?.options).toContain("Ready for Approval");

    expect(result.mappedFields.proposalId?.propertyName).toBe("Proposal ID");
    expect(result.mappedFields.proposalId?.propertyType).toBe("rich_text");

    expect(result.mappedFields.proposalVersion?.propertyName).toBe("Proposal Version");
    expect(result.mappedFields.proposalVersion?.propertyType).toBe("number");

    expect(result.mappedFields.ambiguityFlags?.propertyName).toBe("Ambiguity Flags");
    expect(result.mappedFields.ambiguityFlags?.propertyType).toBe("multi_select");
  });

  it("identifies incompatible property types and prevents mapping corruption", () => {
    const result = inspector.inspectAndResolveMapping(
      "ds-bad-1",
      "db-bad-1",
      sampleIncompatibleDataSourceProperties
    );

    expect(result.isValid).toBe(false); // Missing valid title property
    expect(result.missingRequiredFields).toContain("title");

    // Assignee type mismatch (select instead of people)
    const assigneeMismatch = result.unsupportedFields.find(
      (f) => f.field === "assignee"
    );
    expect(assigneeMismatch).toBeDefined();
    expect(assigneeMismatch?.actualType).toBe("select");
    expect(assigneeMismatch?.expectedType).toContain("people");

    // Due date type mismatch (number instead of date)
    const dueDateMismatch = result.unsupportedFields.find(
      (f) => f.field === "dueDate"
    );
    expect(dueDateMismatch).toBeDefined();
    expect(dueDateMismatch?.actualType).toBe("number");
    expect(dueDateMismatch?.expectedType).toContain("date");
  });

  it("respects explicit user property name configurations", () => {
    const customProperties = {
      "Custom Headline": {
        id: "p1",
        name: "Custom Headline",
        type: "title",
      },
      "Custom Lead": {
        id: "p2",
        name: "Custom Lead",
        type: "people",
      },
      "Custom State": {
        id: "p3",
        name: "Custom State",
        type: "status",
        status: {
          options: [{ id: "opt-1", name: "Ready for Approval" }],
        },
      },
    };

    const result = inspector.inspectAndResolveMapping(
      "ds-custom-1",
      "db-custom-1",
      customProperties,
      {
        titleField: "Custom Headline",
        assigneeField: "Custom Lead",
        reviewStatusField: "Custom State",
      }
    );

    expect(result.isValid).toBe(true);
    expect(result.mappedFields.title?.propertyName).toBe("Custom Headline");
    expect(result.mappedFields.assignee?.propertyName).toBe("Custom Lead");
    expect(result.mappedFields.reviewStatus?.propertyName).toBe("Custom State");
  });

  it("prevents one property from accidentally mapping to two logical fields", () => {
    const singleStatusSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Status: {
        id: "p2",
        name: "Status",
        type: "status",
        status: {
          options: [
            { id: "o1", name: "Not Started" },
            { id: "o2", name: "In Progress" },
            { id: "o3", name: "Done" },
          ],
        },
      },
    };

    // User explicitly attempts to map both executionStatus and reviewStatus to "Status"
    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", singleStatusSchema as any, {
      executionStatusField: "Status",
      reviewStatusField: "Status",
    });

    expect(result.mappedFields.executionStatus?.propertyName).toBe("Status");
    expect(result.mappedFields.reviewStatus).toBeUndefined();
    expect(result.isValid).toBe(false); // Fails closed due to ERROR diagnostic
    expect(
      result.diagnostics.some(
        (d) =>
          d.level === "ERROR" &&
          d.message.includes('Property "Status" is already claimed by logical field \'executionStatus\'')
      )
    ).toBe(true);
  });

  it("disambiguates generic Status property using option semantics", () => {
    const reviewStatusSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Status: {
        id: "p2",
        name: "Status",
        type: "status",
        status: {
          options: [
            { id: "o1", name: "Draft" },
            { id: "o2", name: "Ready for Approval" },
            { id: "o3", name: "Approved" },
          ],
        },
      },
    };

    // Auto-discovery without userConfig: Status has review options, so it maps to reviewStatus, not executionStatus
    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", reviewStatusSchema as any);

    expect(result.mappedFields.reviewStatus?.propertyName).toBe("Status");
    expect(result.mappedFields.executionStatus).toBeUndefined();
    expect(result.isValid).toBe(true);
  });

  it("flags warning and requires explicit configuration when generic Status options are ambiguous", () => {
    const ambiguousSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Status: {
        id: "p2",
        name: "Status",
        type: "status",
        status: {
          options: [
            { id: "o1", name: "Phase 1" },
            { id: "o2", name: "Phase 2" },
          ],
        },
      },
    };

    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", ambiguousSchema as any);

    expect(result.mappedFields.executionStatus).toBeUndefined();
    expect(result.mappedFields.reviewStatus).toBeUndefined();
    expect(result.isValid).toBe(false); // Fails closed because reviewStatus is missing
    expect(
      result.diagnostics.some(
        (d) =>
          d.level === "WARNING" &&
          d.message.includes("Cannot safely distinguish execution vs review status without explicit configuration")
      )
    ).toBe(true);
  });

  it("fails closed when multiple candidate properties exist in schema for a single field", () => {
    const multiCandidateSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Assignee: { id: "p2", name: "Assignee", type: "people" },
      Owner: { id: "p3", name: "Owner", type: "people" },
      "Review Status": {
        id: "p4",
        name: "Review Status",
        type: "status",
        status: { options: [{ id: "opt-1", name: "Ready for Approval" }] },
      },
    };

    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", multiCandidateSchema as any);

    // Leaves field unmapped rather than arbitrarily choosing the first
    expect(result.mappedFields.assignee).toBeUndefined();
    expect(
      result.diagnostics.some(
        (d) =>
          d.level === "WARNING" &&
          d.message.includes("Multiple candidate properties found in schema for 'assignee'") &&
          d.message.includes("Field left unmapped")
      )
    ).toBe(true);
  });

  it("fails closed when multiple candidate title properties exist in schema without explicit config", () => {
    const multiTitleSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Title: { id: "p2", name: "Title", type: "title" },
      "Review Status": {
        id: "p3",
        name: "Review Status",
        type: "status",
        status: { options: [{ id: "opt-1", name: "Ready for Approval" }] },
      },
    };

    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", multiTitleSchema as any);

    expect(result.isValid).toBe(false);
    expect(result.missingRequiredFields).toContain("title");
    expect(
      result.diagnostics.some(
        (d) =>
          d.level === "ERROR" &&
          d.message.includes("Multiple candidate title properties found in schema")
      )
    ).toBe(true);
  });

  it("fails closed when project relation target does not match expected project data source", () => {
    const relationSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      Project: {
        id: "p2",
        name: "Project",
        type: "relation",
        relation: { data_source_id: "ds-wrong-projects" },
      },
      "Review Status": {
        id: "p3",
        name: "Review Status",
        type: "status",
        status: { options: [{ id: "opt-1", name: "Ready for Approval" }] },
      },
    };

    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", relationSchema as any, {
      expectedProjectDataSourceId: "ds-expected-projects",
    });

    expect(result.isValid).toBe(false);
    expect(result.mappedFields.project).toBeUndefined();
    expect(
      result.diagnostics.some(
        (d) =>
          d.level === "ERROR" &&
          d.message.includes("does not match expected project data source")
      )
    ).toBe(true);
  });

  it("fails closed when review status options lack draft/ready proposal state", () => {
    const badReviewStatusSchema = {
      "Task Name": { id: "p1", name: "Task Name", type: "title" },
      "Review Status": {
        id: "p2",
        name: "Review Status",
        type: "status",
        status: {
          options: [
            { id: "o1", name: "Completed" },
            { id: "o2", name: "Archived" },
          ],
        },
      },
    };

    const result = inspector.inspectAndResolveMapping("ds-1", "db-1", badReviewStatusSchema as any);

    expect(result.isValid).toBe(false);
    expect(result.missingRequiredFields).toContain("reviewStatus");
    expect(
      result.diagnostics.some(
        (d) =>
          d.level === "ERROR" &&
          d.message.includes("lacks an option for draft/ready proposals")
      )
    ).toBe(true);
  });
});

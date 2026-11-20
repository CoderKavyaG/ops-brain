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
    };

    const result = inspector.inspectAndResolveMapping(
      "ds-custom-1",
      "db-custom-1",
      customProperties,
      {
        titleField: "Custom Headline",
        assigneeField: "Custom Lead",
      }
    );

    expect(result.isValid).toBe(true);
    expect(result.mappedFields.title?.propertyName).toBe("Custom Headline");
    expect(result.mappedFields.assignee?.propertyName).toBe("Custom Lead");
  });
});

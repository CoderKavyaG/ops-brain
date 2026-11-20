import type {
  NotionPropertySchema,
  TasksPropertyMappingConfig,
  ResolvedTasksSchemaMapping,
  ProposalFieldKey,
} from "./types.js";

/**
 * Common convention candidate names for auto-discovering property names
 * when explicit mapping configuration is omitted.
 */
const DEFAULT_CANDIDATE_NAMES: Record<ProposalFieldKey, string[]> = {
  title: ["Task Name", "Name", "Title", "task", "title"],
  assignee: ["Assignee", "Owner", "Assigned To", "Person", "assignee", "owner"],
  dueDate: ["Due Date", "Due", "Deadline", "Target Date", "due_date"],
  project: ["Project", "Projects", "Initiative", "project"],
  dependencies: ["Dependencies", "Dependency", "Depends On", "Blocked By", "dependencies", "dependency"],
  executionStatus: ["Execution Status", "task_status"],
  reviewStatus: ["Review Status", "Ops Brain Status", "Approval Status", "Review"],
  sourceMeeting: ["Source Meeting", "Meeting", "Meeting Notes", "source_meeting"],
  proposalId: ["Proposal ID", "Proposal Id", "External ID", "proposal_id"],
  proposalVersion: ["Proposal Version", "Version", "proposal_version"],
  proposalHash: ["Proposal Hash", "Managed Hash", "Content Hash", "Sync Hash", "proposal_hash"],
  ambiguityFlags: ["Ambiguity Flags", "Flags", "Review Flags", "ambiguity_flags"],
  reviewedBy: ["Reviewed By", "Approved By", "Reviewer", "reviewed_by"],
  reviewedAt: ["Reviewed At", "Approved At", "Review Date", "reviewed_at"],
};

const EXECUTION_STATUS_KEYWORDS = [
  "not started",
  "in progress",
  "done",
  "completed",
  "to do",
  "backlog",
  "blocked",
  "cancelled",
  "wip",
];

const REVIEW_STATUS_KEYWORDS = [
  "draft",
  "ready for approval",
  "needs clarification",
  "review",
  "approved",
  "rejected",
  "pending review",
  "clarification",
];

function extractOptions(prop: NotionPropertySchema): string[] {
  if (prop.type === "select" && prop.select?.options) {
    return prop.select.options.map((o) => o.name);
  }
  if (prop.type === "multi_select" && prop.multi_select?.options) {
    return prop.multi_select.options.map((o) => o.name);
  }
  if (prop.type === "status" && prop.status?.options) {
    return prop.status.options.map((o) => o.name);
  }
  return [];
}

function isLikelyExecutionStatus(options: string[]): boolean {
  return options.some((opt) =>
    EXECUTION_STATUS_KEYWORDS.some((kw) => opt.toLowerCase().includes(kw))
  );
}

function isLikelyReviewStatus(options: string[]): boolean {
  return options.some((opt) =>
    REVIEW_STATUS_KEYWORDS.some((kw) => opt.toLowerCase().includes(kw))
  );
}

/**
 * Inspects a Notion Data Source schema and builds a deterministic,
 * type-verified property mapping for Task Proposal write-back.
 */
export class TasksSchemaInspector {
  /**
   * Resolves and verifies property mappings against actual data source schemas.
   */
  inspectAndResolveMapping(
    dataSourceId: string,
    databaseId: string,
    schemaProperties: Record<string, NotionPropertySchema>,
    userConfig: TasksPropertyMappingConfig = {}
  ): ResolvedTasksSchemaMapping {
    const diagnostics: ResolvedTasksSchemaMapping["diagnostics"] = [];
    const unsupportedFields: ResolvedTasksSchemaMapping["unsupportedFields"] = [];
    const missingRequiredFields: string[] = [];
    const mappedFields: ResolvedTasksSchemaMapping["mappedFields"] = {};

    // Track claimed property names to prevent mapping one property to multiple logical fields
    const claimedProperties = new Map<string, ProposalFieldKey>();

    // 1. Mandatory Title Property Check (Fails closed on ambiguity)
    const isExplicitTitle = Boolean(userConfig.titleField && userConfig.titleField.trim());
    const titleCandidates = this.getCandidates("title", userConfig.titleField);

    if (!isExplicitTitle) {
      const allTitleMatches = this.findAllPropertiesByName(schemaProperties, titleCandidates).filter(
        (p) => p.type === "title"
      );
      if (allTitleMatches.length > 1) {
        missingRequiredFields.push("title");
        diagnostics.push({
          level: "ERROR",
          message: `Multiple candidate title properties found in schema: ${allTitleMatches.map((p) => `"${p.name}"`).join(", ")}. Ambiguous mappings must be explicitly configured in TasksPropertyMappingConfig (titleField). Field left unmapped.`,
        });
      }
    }

    if (!missingRequiredFields.includes("title")) {
      const resolvedTitle = this.findMatchingProperty(
        schemaProperties,
        titleCandidates,
        ["title"]
      );

      if (resolvedTitle) {
        mappedFields.title = {
          propertyName: resolvedTitle.name,
          propertyType: resolvedTitle.type,
        };
        claimedProperties.set(resolvedTitle.name.toLowerCase(), "title");
        diagnostics.push({
          level: "INFO",
          message: `Mapped Task Title to property "${resolvedTitle.name}" (type: title)`,
        });
      } else {
        const titleProps = Object.entries(schemaProperties)
          .map(([name, p]) => ({ ...p, name: p.name || name }))
          .filter((p) => p.type === "title");
        if (titleProps.length === 1 && !isExplicitTitle) {
          const fallbackTitle = titleProps[0];
          mappedFields.title = {
            propertyName: fallbackTitle.name,
            propertyType: fallbackTitle.type,
          };
          claimedProperties.set(fallbackTitle.name.toLowerCase(), "title");
          diagnostics.push({
            level: "INFO",
            message: `Auto-mapped Task Title to first available title property "${fallbackTitle.name}"`,
          });
        } else {
          missingRequiredFields.push("title");
          diagnostics.push({
            level: "ERROR",
            message:
              titleProps.length > 1
                ? `Multiple properties of type 'title' found (${titleProps.map((p) => `"${p.name}"`).join(", ")}). Explicit configuration required.`
                : "No valid property of type 'title' found in Tasks data source. Notion requires a title property to create pages.",
          });
        }
      }
    }

    // 2. Assignee Property Check (must be 'people')
    this.inspectField(
      "assignee",
      userConfig.assigneeField,
      ["people"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 3. Due Date Property Check (must be 'date')
    this.inspectField(
      "dueDate",
      userConfig.dueDateField,
      ["date"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 4. Project Property Check (supports 'relation', 'select', 'rich_text')
    this.inspectField(
      "project",
      userConfig.projectField,
      ["relation", "select", "rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 4b. Dependencies Property Check (must be 'relation' targeting Tasks self-relation)
    this.inspectField(
      "dependencies",
      userConfig.dependenciesField,
      ["relation"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    if (mappedFields.dependencies) {
      const prop = schemaProperties[mappedFields.dependencies.propertyName];
      if (prop?.type === "relation") {
        const target = prop.relation?.data_source_id ?? prop.relation?.database_id;
        const cleanTarget = target ? target.replace(/-/g, "").toLowerCase() : "";
        const cleanDb = databaseId ? databaseId.replace(/-/g, "").toLowerCase() : "";
        const cleanDs = dataSourceId ? dataSourceId.replace(/-/g, "").toLowerCase() : "";

        if (cleanTarget && cleanTarget !== cleanDb && cleanTarget !== cleanDs) {
          diagnostics.push({
            level: "ERROR",
            message: `Relation property "${mappedFields.dependencies.propertyName}" targets "${target}", but must be a self-relation targeting the Tasks data source/database ("${dataSourceId}" or "${databaseId}").`,
          });
          delete mappedFields.dependencies;
        }
      }
    }

    // 5. Execution Status Property Check (supports 'status', 'select')
    this.inspectField(
      "executionStatus",
      userConfig.executionStatusField,
      ["status", "select"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 6. Review Status Property Check (supports 'status', 'select', 'multi_select')
    this.inspectField(
      "reviewStatus",
      userConfig.reviewStatusField,
      ["status", "select", "multi_select"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // Review Status is mandatory for Tasks write-back: cannot create tasks without established review state
    if (!mappedFields.reviewStatus) {
      missingRequiredFields.push("reviewStatus");
      diagnostics.push({
        level: "ERROR",
        message: "A verified 'reviewStatus' property is required for Tasks write-back. Proposals cannot be created without an established review state.",
      });
    } else {
      const opts = mappedFields.reviewStatus.options;
      if (opts && opts.length > 0) {
        const hasDraftOrReady = opts.some(
          (o) => o.toLowerCase().includes("ready for approval") || o.toLowerCase().includes("draft")
        );
        if (!hasDraftOrReady) {
          missingRequiredFields.push("reviewStatus");
          diagnostics.push({
            level: "ERROR",
            message: `Review status property "${mappedFields.reviewStatus.propertyName}" lacks an option for draft/ready proposals (expected an option containing 'Ready for Approval' or 'Draft', found: ${opts.join(", ")}).`,
          });
        }
      }
    }

    // 7. Source Meeting Property Check (supports 'relation', 'url', 'rich_text')
    this.inspectField(
      "sourceMeeting",
      userConfig.sourceMeetingField,
      ["relation", "url", "rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 8. Proposal ID Property Check (supports 'rich_text', 'title')
    this.inspectField(
      "proposalId",
      userConfig.proposalIdField,
      ["rich_text", "title"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 9. Proposal Version Property Check (supports 'number', 'rich_text')
    this.inspectField(
      "proposalVersion",
      userConfig.proposalVersionField,
      ["number", "rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 10. Proposal Hash Property Check (supports 'rich_text')
    this.inspectField(
      "proposalHash",
      userConfig.proposalHashField,
      ["rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    if (userConfig.requireProposalHash && !mappedFields.proposalHash) {
      missingRequiredFields.push("proposalHash");
      diagnostics.push({
        level: "ERROR",
        message: "Configuration specifies requireProposalHash, but no valid 'Proposal Hash' rich_text property was found in schema.",
      });
    }

    // 11. Ambiguity Flags Property Check (supports 'multi_select', 'rich_text')
    this.inspectField(
      "ambiguityFlags",
      userConfig.ambiguityFlagsField,
      ["multi_select", "rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 12. Reviewed By Property Check (supports 'people', 'rich_text')
    this.inspectField(
      "reviewedBy",
      userConfig.reviewedByField,
      ["people", "rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // 13. Reviewed At Property Check (supports 'date', 'rich_text')
    this.inspectField(
      "reviewedAt",
      userConfig.reviewedAtField,
      ["date", "rich_text"],
      schemaProperties,
      mappedFields,
      unsupportedFields,
      diagnostics,
      claimedProperties,
      userConfig
    );

    // Fail closed: mapping is invalid if any required fields are missing OR any ERROR diagnostics were generated
    const hasErrors = diagnostics.some((d) => d.level === "ERROR");
    const isValid = missingRequiredFields.length === 0 && !hasErrors;

    return {
      isValid,
      dataSourceId,
      databaseId,
      mappedFields,
      unsupportedFields,
      missingRequiredFields,
      diagnostics,
    };
  }

  private inspectField(
    fieldKey: ProposalFieldKey,
    userConfiguredName: string | undefined,
    supportedTypes: string[],
    schemaProperties: Record<string, NotionPropertySchema>,
    mappedFields: ResolvedTasksSchemaMapping["mappedFields"],
    unsupportedFields: ResolvedTasksSchemaMapping["unsupportedFields"],
    diagnostics: ResolvedTasksSchemaMapping["diagnostics"],
    claimedProperties: Map<string, ProposalFieldKey>,
    userConfig: TasksPropertyMappingConfig
  ): void {
    const isExplicitlyConfigured = Boolean(userConfiguredName && userConfiguredName.trim());
    const candidates = this.getCandidates(fieldKey, userConfiguredName);
    
    // Check for multiple candidate matches in schema when not explicitly configured
    if (!isExplicitlyConfigured) {
      const allMatches = this.findAllPropertiesByName(schemaProperties, candidates);
      if (allMatches.length > 1) {
        diagnostics.push({
          level: "WARNING",
          message: `Multiple candidate properties found in schema for '${fieldKey}': ${allMatches.map((p) => `"${p.name}"`).join(", ")}. Ambiguous mappings must be explicitly configured in TasksPropertyMappingConfig. Field left unmapped.`,
        });
        return; // Fail closed: leave field unmapped rather than arbitrarily choosing the first
      }
    }

    let prop = this.findPropertyByName(schemaProperties, candidates);

    // Fallback disambiguation for generic "Status" / "State" property
    if (!prop && !isExplicitlyConfigured) {
      if (fieldKey === "reviewStatus") {
        const genericStatus = this.findPropertyByName(schemaProperties, ["Status", "State"]);
        if (genericStatus) {
          const options = extractOptions(genericStatus);
          const isRev = isLikelyReviewStatus(options);
          const isExec = isLikelyExecutionStatus(options);
          if (isRev && !isExec) {
            prop = genericStatus;
          }
        }
      } else if (fieldKey === "executionStatus") {
        const genericStatus = this.findPropertyByName(schemaProperties, ["Status", "State"]);
        if (genericStatus) {
          const options = extractOptions(genericStatus);
          const isRev = isLikelyReviewStatus(options);
          const isExec = isLikelyExecutionStatus(options);
          if (isExec && !isRev) {
            prop = genericStatus;
          } else if (!isExec && !isRev && options.length > 0) {
            diagnostics.push({
              level: "WARNING",
              message: `Generic property "${genericStatus.name}" has ambiguous options (${options.join(", ")}). Cannot safely distinguish execution vs review status without explicit configuration.`,
            });
          }
        }
      }
    }

    if (!prop) {
      diagnostics.push({
        level: "INFO",
        message: `Property for field '${fieldKey}' not found in schema. Content will be preserved in page body callout.`,
      });
      return;
    }

    // Check if property is already claimed by another logical field
    const propKey = prop.name.toLowerCase();
    if (claimedProperties.has(propKey)) {
      const existingField = claimedProperties.get(propKey)!;
      diagnostics.push({
        level: "ERROR",
        message: `Property "${prop.name}" is already claimed by logical field '${existingField}'. Cannot map to '${fieldKey}'. Each logical field must map to a distinct property.`,
      });
      return;
    }

    if (supportedTypes.includes(prop.type)) {
      const options = extractOptions(prop);

      // Specific validation for project relations
      if (fieldKey === "project") {
        if (prop.type === "relation") {
          const target = prop.relation?.data_source_id ?? prop.relation?.database_id;
          if (userConfig.expectedProjectDataSourceId && target && target !== userConfig.expectedProjectDataSourceId) {
            diagnostics.push({
              level: "ERROR",
              message: `Relation property "${prop.name}" points to target "${target}", which does not match expected project data source "${userConfig.expectedProjectDataSourceId}".`,
            });
            return;
          }
          if (target) {
            diagnostics.push({
              level: "INFO",
              message: `Mapped field 'project' to relation property "${prop.name}" linking to target ${prop.relation?.data_source_id ? "data source" : "database"} "${target}".`,
            });
          } else {
            diagnostics.push({
              level: "WARNING",
              message: `Mapped field 'project' to relation property "${prop.name}", but relation target schema does not expose data_source_id or database_id.`,
            });
          }
        } else if (prop.type === "select") {
          if (userConfig.expectedProjectDataSourceId) {
            diagnostics.push({
              level: "ERROR",
              message: `Field 'project' was expected to be a relation to "${userConfig.expectedProjectDataSourceId}", but property "${prop.name}" is a select property.`,
            });
            return;
          }
          diagnostics.push({
            level: "INFO",
            message: `Mapped field 'project' to select property "${prop.name}". Predefined options: ${options.join(", ") || "none"}. Arbitrary option creation is disabled.`,
          });
        }
      }

      mappedFields[fieldKey] = {
        propertyName: prop.name,
        propertyType: prop.type,
        options: options.length > 0 ? options : undefined,
      };

      claimedProperties.set(propKey, fieldKey);

      if (fieldKey !== "project") {
        diagnostics.push({
          level: "INFO",
          message: `Mapped field '${fieldKey}' to property "${prop.name}" (type: ${prop.type})`,
        });
      }
    } else {
      // Incompatible property type
      unsupportedFields.push({
        field: fieldKey,
        propertyName: prop.name,
        expectedType: supportedTypes.join(" | "),
        actualType: prop.type,
        reason: `Property "${prop.name}" exists but has unsupported type '${prop.type}'. Expected: ${supportedTypes.join(" | ")}. Field will not be written to this property to prevent corruption.`,
      });
      diagnostics.push({
        level: "WARNING",
        message: `Field '${fieldKey}' could not be mapped to property "${prop.name}" due to type mismatch (actual: ${prop.type}, expected: ${supportedTypes.join(" | ")}).`,
      });
    }
  }

  private getCandidates(
    fieldKey: ProposalFieldKey,
    userConfiguredName?: string
  ): string[] {
    if (userConfiguredName && userConfiguredName.trim()) {
      return [userConfiguredName.trim()];
    }
    return DEFAULT_CANDIDATE_NAMES[fieldKey] ?? [];
  }

  private findMatchingProperty(
    schemaProperties: Record<string, NotionPropertySchema>,
    candidateNames: string[],
    allowedTypes?: string[]
  ): NotionPropertySchema | undefined {
    for (const name of candidateNames) {
      for (const [propName, prop] of Object.entries(schemaProperties)) {
        if (propName.toLowerCase() === name.toLowerCase()) {
          if (!allowedTypes || allowedTypes.includes(prop.type)) {
            return { ...prop, name: prop.name || propName };
          }
        }
      }
    }
    return undefined;
  }

  private findPropertyByName(
    schemaProperties: Record<string, NotionPropertySchema>,
    candidateNames: string[]
  ): NotionPropertySchema | undefined {
    for (const name of candidateNames) {
      for (const [propName, prop] of Object.entries(schemaProperties)) {
        if (propName.toLowerCase() === name.toLowerCase()) {
          return { ...prop, name: prop.name || propName };
        }
      }
    }
    return undefined;
  }

  private findAllPropertiesByName(
    schemaProperties: Record<string, NotionPropertySchema>,
    candidateNames: string[]
  ): NotionPropertySchema[] {
    const matches: NotionPropertySchema[] = [];
    const lowerCandidates = candidateNames.map((c) => c.toLowerCase());
    for (const [propName, prop] of Object.entries(schemaProperties)) {
      if (lowerCandidates.includes(propName.toLowerCase())) {
        matches.push({ ...prop, name: prop.name || propName });
      }
    }
    return matches;
  }
}

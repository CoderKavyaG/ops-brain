import type { NotionApiClient } from "./client.js";
import { TasksSchemaInspector } from "./schema-mapper.js";
import type {
  TasksPropertyMappingConfig,
  ResolvedTasksSchemaMapping,
  NotionPropertySchema,
  NotionPageResponse,
} from "./types.js";

/**
 * Assignee details parsed from a Notion page's 'people' property.
 */
export interface LiveTaskAssignee {
  id: string;
  name: string | null;
  email: string | null;
}

/**
 * Strongly typed representation of a live task record in Notion.
 */
export interface LiveTaskRecord {
  id: string;
  url: string;
  title: string | null;
  reviewStatus: string | null;
  executionStatus: string | null;
  dueDate: string | null;
  projectIds: string[];
  dependencyIds: string[];
  assignees: LiveTaskAssignee[];
  proposalId: string | null;
  proposalHash: string | null;
  lastEditedTime: string | null;
  rawProperties?: Record<string, any>;
}

export interface TaskReaderDiagnostic {
  level: "INFO" | "WARNING" | "ERROR";
  message: string;
  pageId?: string;
}

export interface ReadTasksResult {
  tasks: LiveTaskRecord[];
  totalRetrieved: number;
  pagesQueried: number;
  reachedSafetyCap: boolean;
  dataSourceId: string;
  databaseId: string;
  diagnostics: TaskReaderDiagnostic[];
}

export interface TaskReaderOptions {
  client: NotionApiClient;
  inspector?: TasksSchemaInspector;
  mappingConfig?: TasksPropertyMappingConfig;
  maxPagesSafetyCap?: number;
}

function cleanId(id: string): string {
  return id.replace(/-/g, "").toLowerCase();
}

function extractTitleFromProperty(prop: any): string | null {
  if (prop?.type === "title" && Array.isArray(prop.title)) {
    const text = prop.title.map((t: any) => t.plain_text).join("").trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

function extractStatusFromProperty(prop: any): string | null {
  if (prop?.type === "select" && prop.select?.name) {
    return String(prop.select.name).trim();
  }
  if (prop?.type === "status" && prop.status?.name) {
    return String(prop.status.name).trim();
  }
  return null;
}

function extractDateFromProperty(prop: any): string | null {
  if (prop?.type === "date" && prop.date?.start) {
    return String(prop.date.start).trim();
  }
  return null;
}

function extractPlainTextFromProperty(prop: any): string | null {
  if (prop?.type === "rich_text" && Array.isArray(prop.rich_text)) {
    const text = prop.rich_text.map((t: any) => t.plain_text).join("").trim();
    return text.length > 0 ? text : null;
  }
  if (prop?.type === "title" && Array.isArray(prop.title)) {
    const text = prop.title.map((t: any) => t.plain_text).join("").trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

function extractRelationIdsFromProperty(prop: any): string[] {
  if (prop?.type === "relation" && Array.isArray(prop.relation)) {
    return prop.relation
      .map((r: any) => r.id ? cleanId(r.id) : null)
      .filter((id: string | null): id is string => Boolean(id));
  }
  return [];
}

function extractAssigneesFromProperty(prop: any): LiveTaskAssignee[] {
  if (prop?.type === "people" && Array.isArray(prop.people)) {
    return prop.people
      .map((p: any) => {
        if (!p?.id) return null;
        return {
          id: p.id,
          name: p.name ?? null,
          email: p.person?.email ?? null,
        };
      })
      .filter((p: LiveTaskAssignee | null): p is LiveTaskAssignee => Boolean(p));
  }
  return [];
}

/**
 * NotionTasksReader retrieves and parses task records directly from a Notion Tasks database.
 *
 * Requirements:
 * - Exhausts pagination using has_more and next_cursor
 * - Resolves data sources via Notion API 2026-03-11 contracts
 * - Strictly maps properties without inventing missing owners, dates, or statuses
 * - NEVER defaults a missing Review Status to "Ready for Approval"
 * - Preserves missing values as null
 */
export class NotionTasksReader {
  private readonly client: NotionApiClient;
  private readonly inspector: TasksSchemaInspector;
  private readonly mappingConfig: TasksPropertyMappingConfig;
  private readonly maxPagesSafetyCap: number;

  constructor(options: TaskReaderOptions) {
    this.client = options.client;
    this.inspector = options.inspector ?? new TasksSchemaInspector();
    this.mappingConfig = options.mappingConfig ?? {};
    this.maxPagesSafetyCap = options.maxPagesSafetyCap ?? 50; // 50 * 100 = 5,000 tasks
  }

  /**
   * Reads all tasks from the specified database or data source ID.
   */
  async readAllTasks(databaseOrDataSourceId: string): Promise<ReadTasksResult> {
    const cleanDbId = cleanId(databaseOrDataSourceId);
    const diagnostics: TaskReaderDiagnostic[] = [];

    // Phase 1: Resolve Data Source ID and Schema Properties
    let dataSourceId = cleanDbId;
    let schemaProperties: Record<string, NotionPropertySchema> = {};

    try {
      const dbResponse = await this.client.getDatabase(cleanDbId);
      if (dbResponse.data_sources && dbResponse.data_sources.length > 0) {
        dataSourceId = cleanId(dbResponse.data_sources[0].id);
        diagnostics.push({
          level: "INFO",
          message: `Discovered data source "${dataSourceId}" from database "${cleanDbId}"`,
        });

        try {
          const dsResponse = await this.client.getDataSource(dataSourceId);
          schemaProperties = dsResponse.properties ?? {};
        } catch (dsErr) {
          diagnostics.push({
            level: "WARNING",
            message: `Could not fetch data source properties directly: ${dsErr instanceof Error ? dsErr.message : String(dsErr)}`,
          });
          schemaProperties = dbResponse.properties ?? {};
        }
      } else {
        schemaProperties = dbResponse.properties ?? {};
      }
    } catch {
      // Direct data source resolution fallback
      try {
        const dsResponse = await this.client.getDataSource(cleanDbId);
        dataSourceId = cleanDbId;
        schemaProperties = dsResponse.properties ?? {};
        diagnostics.push({
          level: "INFO",
          message: `Target ID "${cleanDbId}" resolved directly as data source ID`,
        });
      } catch (directErr) {
        diagnostics.push({
          level: "WARNING",
          message: `Could not inspect schema for "${cleanDbId}": ${directErr instanceof Error ? directErr.message : String(directErr)}`,
        });
      }
    }

    // Phase 2: Schema Inspection and Property Resolution
    const mapping: ResolvedTasksSchemaMapping = this.inspector.inspectAndResolveMapping(
      dataSourceId,
      cleanDbId,
      schemaProperties,
      this.mappingConfig
    );

    for (const d of mapping.diagnostics) {
      diagnostics.push({ level: d.level, message: d.message });
    }

    // Determine target property names (falling back to common defaults)
    const titlePropName = mapping.mappedFields.title?.propertyName ?? "Task Name";
    const reviewStatusPropName = mapping.mappedFields.reviewStatus?.propertyName ?? "Review Status";
    const execStatusPropName = mapping.mappedFields.executionStatus?.propertyName ?? "Execution Status";
    const dueDatePropName = mapping.mappedFields.dueDate?.propertyName ?? "Due Date";
    const projectPropName = mapping.mappedFields.project?.propertyName ?? "Project";
    const depPropName = mapping.mappedFields.dependencies?.propertyName ?? "Dependencies";
    const assigneePropName = mapping.mappedFields.assignee?.propertyName ?? "Assignee";
    const proposalIdPropName = mapping.mappedFields.proposalId?.propertyName ?? "Proposal ID";
    const proposalHashPropName = mapping.mappedFields.proposalHash?.propertyName ?? "Proposal Hash";

    // Phase 3: Exhaustive Paginated Querying
    const rawPages: NotionPageResponse[] = [];
    let hasMore = true;
    let startCursor: string | undefined = undefined;
    let pagesQueried = 0;
    let reachedSafetyCap = false;

    while (hasMore) {
      pagesQueried++;
      if (pagesQueried > this.maxPagesSafetyCap) {
        reachedSafetyCap = true;
        diagnostics.push({
          level: "WARNING",
          message: `Pagination reached safety cap of ${this.maxPagesSafetyCap} pages. Stopping fetch to prevent memory exhaustion.`,
        });
        break;
      }

      let queryResult: { results: NotionPageResponse[]; has_more: boolean; next_cursor: string | null };
      try {
        queryResult = await this.client.queryDataSource(dataSourceId, {
          page_size: 100,
          start_cursor: startCursor,
        });
      } catch (queryErr) {
        diagnostics.push({
          level: "ERROR",
          message: `Failed to query data source "${dataSourceId}" at page ${pagesQueried}: ${queryErr instanceof Error ? queryErr.message : String(queryErr)}`,
        });
        break;
      }

      if (Array.isArray(queryResult.results)) {
        rawPages.push(...queryResult.results);
      }

      hasMore = queryResult.has_more;
      startCursor = queryResult.next_cursor ?? undefined;
      if (!queryResult.next_cursor) break;
    }

    // Phase 4: Parse Raw Pages into LiveTaskRecord
    const tasks: LiveTaskRecord[] = [];

    for (const page of rawPages) {
      const pageId = cleanId(page.id);
      const url = (page as any).url || `https://www.notion.so/${pageId}`;
      const props = page.properties || {};

      if (!page.properties || typeof page.properties !== "object") {
        diagnostics.push({
          level: "WARNING",
          message: `Page "${pageId}" has missing or non-object properties`,
          pageId,
        });
      }

      const title = extractTitleFromProperty(props[titlePropName]) ??
        extractTitleFromProperty(props["Name"]) ??
        extractTitleFromProperty(props["Task"]);

      if (!title) {
        diagnostics.push({
          level: "WARNING",
          message: `Page "${pageId}" is missing title or has empty title in property "${titlePropName}"`,
          pageId,
        });
      }

      // Review Status: NEVER default missing value to Ready for Approval
      const reviewStatus = extractStatusFromProperty(props[reviewStatusPropName]);

      // Execution Status
      const executionStatus = extractStatusFromProperty(props[execStatusPropName]);

      // Due Date
      const dueDate = extractDateFromProperty(props[dueDatePropName]);

      // Projects
      const projectIds = extractRelationIdsFromProperty(props[projectPropName]);

      // Dependencies
      const dependencyIds = extractRelationIdsFromProperty(props[depPropName]);

      // Assignees
      const assignees = extractAssigneesFromProperty(props[assigneePropName]);

      // Proposal ID & Hash
      const proposalId = extractPlainTextFromProperty(props[proposalIdPropName]) ??
        extractPlainTextFromProperty(props["External ID"]);
      const proposalHash = extractPlainTextFromProperty(props[proposalHashPropName]);

      tasks.push({
        id: pageId,
        url,
        title,
        reviewStatus,
        executionStatus,
        dueDate,
        projectIds,
        dependencyIds,
        assignees,
        proposalId,
        proposalHash,
        lastEditedTime: page.last_edited_time ?? null,
        rawProperties: props,
      });
    }

    return {
      tasks,
      totalRetrieved: tasks.length,
      pagesQueried,
      reachedSafetyCap,
      dataSourceId,
      databaseId: cleanDbId,
      diagnostics,
    };
  }
}

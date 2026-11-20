import type { TaskProposal } from "../../contracts/task-proposal.js";
import { NotionApiClient, NotionApiError } from "./client.js";
import { TasksSchemaInspector } from "./schema-mapper.js";
import { NotionProposalSerializer } from "./proposal-serializer.js";
import type {
  TasksPropertyMappingConfig,
  ResolvedTasksSchemaMapping,
  TaskBatchWriteResult,
  ProposalWriteResult,
  NotionPropertySchema,
  NotionPageResponse,
} from "./types.js";

export interface TaskWriterOptions {
  client: NotionApiClient;
  inspector?: TasksSchemaInspector;
  serializer?: NotionProposalSerializer;
  mappingConfig?: TasksPropertyMappingConfig;
  resolveNotionUserId?: (memberId: string) => string | undefined;
  resolveNotionProjectId?: (projectId: string) => string | undefined;
}

export interface WriteBatchOptions {
  proposals: TaskProposal[];
  meetingId: string;
  databaseId: string;
  sourceMeetingUrl?: string;
  proposalVersion?: number;
}

/**
 * Writes Task Proposals directly into the team's existing Notion Tasks database.
 * Enforces single-page lifecycle (a proposal becomes the task), deterministic
 * idempotency, human-edit conflict preservation, and type-verified schema mapping.
 */
export class NotionTaskWriter {
  private readonly client: NotionApiClient;
  private readonly inspector: TasksSchemaInspector;
  private readonly serializer: NotionProposalSerializer;
  private readonly mappingConfig: TasksPropertyMappingConfig;
  private readonly resolveNotionUserId?: (memberId: string) => string | undefined;
  private readonly resolveNotionProjectId?: (projectId: string) => string | undefined;

  // In-memory registry of created proposal external IDs for mock/local idempotency testing
  private readonly localProposalRegistry = new Map<
    string,
    { pageId: string; version: number; isHumanEdited?: boolean }
  >();

  constructor(options: TaskWriterOptions) {
    this.client = options.client;
    this.inspector = options.inspector ?? new TasksSchemaInspector();
    this.serializer = options.serializer ?? new NotionProposalSerializer();
    this.mappingConfig = options.mappingConfig ?? {};
    this.resolveNotionUserId = options.resolveNotionUserId;
    this.resolveNotionProjectId = options.resolveNotionProjectId;
  }

  /**
   * Inspects the database and underlying data source, resolves schema mapping,
   * and writes the complete batch of task proposals into Notion.
   */
  async writeProposalBatch(
    options: WriteBatchOptions
  ): Promise<TaskBatchWriteResult> {
    const {
      proposals,
      meetingId,
      databaseId,
      sourceMeetingUrl,
      proposalVersion = 1,
    } = options;

    const cleanDbId = databaseId.trim();
    const batchDiagnostics: Array<{
      level: "INFO" | "WARNING" | "ERROR";
      message: string;
    }> = [];

    // Phase 1: Retrieve Database and resolve Data Source (API 2026-03-11)
    let dataSourceId = cleanDbId;
    let schemaProperties: Record<string, NotionPropertySchema> = {};

    try {
      const dbResponse = await this.client.getDatabase(cleanDbId);
      if (dbResponse.data_sources && dbResponse.data_sources.length > 0) {
        dataSourceId = dbResponse.data_sources[0].id;
        batchDiagnostics.push({
          level: "INFO",
          message: `Discovered primary data source "${dataSourceId}" from database "${cleanDbId}"`,
        });

        // Fetch properties from data source
        try {
          const dsResponse = await this.client.getDataSource(dataSourceId);
          schemaProperties = dsResponse.properties ?? {};
        } catch (dsErr) {
          // Fall back to database properties if data source endpoint is unexposed
          schemaProperties = dbResponse.properties ?? {};
        }
      } else {
        schemaProperties = dbResponse.properties ?? {};
      }
    } catch (err: unknown) {
      const message = `Failed to access Tasks database (${cleanDbId}): ${
        err instanceof Error ? err.message : String(err)
      }`;
      batchDiagnostics.push({ level: "ERROR", message });

      return {
        meetingId,
        dataSourceId: cleanDbId,
        databaseId: cleanDbId,
        totalProposals: proposals.length,
        created: 0,
        updated: 0,
        skippedDuplicate: 0,
        conflicts: 0,
        failed: proposals.length,
        proposals: proposals.map((p) => ({
          proposalId: p.id,
          status: "FAILED",
          error: message,
          diagnostics: [{ level: "ERROR", message }],
        })),
        diagnostics: batchDiagnostics,
      };
    }

    // Phase 2: Schema Inspection & Mapping Layer
    const mapping = this.inspector.inspectAndResolveMapping(
      dataSourceId,
      cleanDbId,
      schemaProperties,
      this.mappingConfig
    );

    batchDiagnostics.push(...mapping.diagnostics);

    if (!mapping.isValid) {
      const message = `Tasks data source schema is incompatible: missing required fields: ${mapping.missingRequiredFields.join(
        ", "
      )}`;
      batchDiagnostics.push({ level: "ERROR", message });

      return {
        meetingId,
        dataSourceId,
        databaseId: cleanDbId,
        totalProposals: proposals.length,
        created: 0,
        updated: 0,
        skippedDuplicate: 0,
        conflicts: 0,
        failed: proposals.length,
        proposals: proposals.map((p) => ({
          proposalId: p.id,
          status: "FAILED",
          error: message,
          diagnostics: [{ level: "ERROR", message }],
        })),
        diagnostics: batchDiagnostics,
      };
    }

    // Phase 3 & 4: Process proposals individually (partial batch resilient)
    const proposalResults: ProposalWriteResult[] = [];
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let conflictCount = 0;
    let failedCount = 0;

    for (const proposal of proposals) {
      const result = await this.writeSingleProposal(
        proposal,
        meetingId,
        dataSourceId,
        cleanDbId,
        sourceMeetingUrl,
        proposalVersion,
        mapping
      );

      proposalResults.push(result);

      switch (result.status) {
        case "CREATED":
          createdCount++;
          break;
        case "UPDATED":
          updatedCount++;
          break;
        case "SKIPPED_DUPLICATE":
          skippedCount++;
          break;
        case "CONFLICT_PRESERVED_HUMAN_EDIT":
          conflictCount++;
          break;
        case "FAILED":
          failedCount++;
          break;
      }
    }

    return {
      meetingId,
      dataSourceId,
      databaseId: cleanDbId,
      totalProposals: proposals.length,
      created: createdCount,
      updated: updatedCount,
      skippedDuplicate: skippedCount,
      conflicts: conflictCount,
      failed: failedCount,
      proposals: proposalResults,
      diagnostics: batchDiagnostics,
    };
  }

  private async writeSingleProposal(
    proposal: TaskProposal,
    meetingId: string,
    dataSourceId: string,
    databaseId: string,
    sourceMeetingUrl: string | undefined,
    proposalVersion: number,
    mapping: ResolvedTasksSchemaMapping
  ): Promise<ProposalWriteResult> {
    const serialized = this.serializer.serialize({
      proposal,
      meetingId,
      sourceMeetingUrl,
      proposalVersion,
      mapping,
      resolveNotionUserId: this.resolveNotionUserId,
      resolveNotionProjectId: this.resolveNotionProjectId,
    });

    const externalId = serialized.externalProposalId;
    const diagnostics: Array<{
      level: "INFO" | "WARNING" | "ERROR";
      message: string;
    }> = [];

    // Idempotency check: Look for existing proposal page in Notion or local registry
    let existingPage: { pageId: string; version: number; isHumanEdited?: boolean } | null =
      null;

    // 1. Check local registry
    const registered = this.localProposalRegistry.get(externalId);
    if (registered) {
      existingPage = registered;
    } else {
      // 2. Query data source in Notion
      try {
        const queryResult = await this.client.queryDataSource(dataSourceId, {
          page_size: 10,
        });

        // Scan for matching proposal external ID in page properties
        for (const p of queryResult.results) {
          const propIdProp = p.properties["Proposal ID"] ?? p.properties["External ID"];
          if (
            propIdProp &&
            propIdProp.type === "rich_text" &&
            Array.isArray(propIdProp.rich_text)
          ) {
            const text = propIdProp.rich_text.map((t) => t.plain_text).join("").trim();
            if (text === externalId) {
              // Found existing page in Notion
              const statusProp = p.properties["Status"] ?? p.properties["Review Status"];
              let isHumanEdited = false;
              if (
                statusProp &&
                statusProp.type === "status" &&
                "status" in statusProp &&
                statusProp.status &&
                typeof statusProp.status === "object" &&
                "name" in statusProp.status &&
                typeof (statusProp.status as { name: string }).name === "string"
              ) {
                const sName = (statusProp.status as { name: string }).name.toLowerCase();
                if (
                  sName.includes("approved") ||
                  sName.includes("done") ||
                  sName.includes("in progress") ||
                  sName.includes("active")
                ) {
                  isHumanEdited = true;
                }
              }

              const verProp =
                p.properties["Proposal Version"] ?? p.properties["Version"];
              let ver = 1;
              if (verProp && verProp.type === "number" && typeof verProp.number === "number") {
                ver = verProp.number;
              }

              existingPage = { pageId: p.id, version: ver, isHumanEdited };
              this.localProposalRegistry.set(externalId, existingPage);
              break;
            }
          }
        }
      } catch (queryErr) {
        // Query failure does not block creation attempt
      }
    }

    // Handle existing proposal page
    if (existingPage) {
      const pageUrl = `https://www.notion.so/${existingPage.pageId.replace(/-/g, "")}`;

      // Conflict Check: Never overwrite human edits silently
      if (existingPage.isHumanEdited) {
        const msg = `Proposal ${proposal.id} already exists (page: ${existingPage.pageId}) and has progressed beyond draft status. Human edits were preserved.`;
        diagnostics.push({ level: "WARNING", message: msg });
        return {
          proposalId: proposal.id,
          status: "CONFLICT_PRESERVED_HUMAN_EDIT",
          pageId: existingPage.pageId,
          pageUrl,
          diagnostics,
        };
      }

      // Duplicate Check: Same version
      if (proposalVersion <= existingPage.version) {
        const msg = `Proposal ${proposal.id} already exists with version ${existingPage.version} (page: ${existingPage.pageId}). Skipped duplicate page creation.`;
        diagnostics.push({ level: "INFO", message: msg });
        return {
          proposalId: proposal.id,
          status: "SKIPPED_DUPLICATE",
          pageId: existingPage.pageId,
          pageUrl,
          diagnostics,
        };
      }

      // Version Upgrade: Update existing page
      try {
        await this.client.updatePage(existingPage.pageId, {
          properties: serialized.properties,
        });

        this.localProposalRegistry.set(externalId, {
          pageId: existingPage.pageId,
          version: proposalVersion,
        });

        const msg = `Updated existing proposal ${proposal.id} from v${existingPage.version} to v${proposalVersion}`;
        diagnostics.push({ level: "INFO", message: msg });

        return {
          proposalId: proposal.id,
          status: "UPDATED",
          pageId: existingPage.pageId,
          pageUrl,
          diagnostics,
        };
      } catch (err: unknown) {
        const message = `Failed to update existing proposal page ${existingPage.pageId}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        diagnostics.push({ level: "ERROR", message });
        return {
          proposalId: proposal.id,
          status: "FAILED",
          pageId: existingPage.pageId,
          pageUrl,
          error: message,
          diagnostics,
        };
      }
    }

    // Create new proposal page in Notion
    try {
      const newPage = await this.client.createPage({
        parent: {
          type: "data_source_id",
          data_source_id: dataSourceId,
        },
        properties: serialized.properties,
        children: serialized.children,
      });

      const pageUrl = `https://www.notion.so/${newPage.id.replace(/-/g, "")}`;
      this.localProposalRegistry.set(externalId, {
        pageId: newPage.id,
        version: proposalVersion,
      });

      diagnostics.push({
        level: "INFO",
        message: `Successfully created reviewable proposal page in Notion Tasks data source (pageId: ${newPage.id})`,
      });

      return {
        proposalId: proposal.id,
        status: "CREATED",
        pageId: newPage.id,
        pageUrl,
        diagnostics,
      };
    } catch (err: unknown) {
      const message = `Failed to create proposal page for ${proposal.id}: ${
        err instanceof Error ? err.message : String(err)
      }`;
      diagnostics.push({ level: "ERROR", message });

      return {
        proposalId: proposal.id,
        status: "FAILED",
        error: message,
        diagnostics,
      };
    }
  }

  /**
   * Helper for tests or administrative resets of the in-memory registry.
   */
  registerExistingProposal(
    externalId: string,
    pageId: string,
    version: number,
    isHumanEdited = false
  ): void {
    this.localProposalRegistry.set(externalId, {
      pageId,
      version,
      isHumanEdited,
    });
  }
}

import type { TaskProposal } from "../../contracts/task-proposal.js";
import { NotionApiClient } from "./client.js";
import { TasksSchemaInspector } from "./schema-mapper.js";
import {
  NotionProposalSerializer,
  type ManagedFieldsSnapshot,
} from "./proposal-serializer.js";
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

interface LocalProposalEntry {
  pageId: string;
  version: number;
  isHumanEdited?: boolean;
  humanEditReason?: string;
  managedHash?: string;
  snapshot?: ManagedFieldsSnapshot;
}

function extractTitleFromProperty(prop: any): string | null {
  if (prop?.type === "title" && Array.isArray(prop.title)) {
    return prop.title.map((t: any) => t.plain_text).join("").trim();
  }
  return null;
}

function extractDateFromProperty(prop: any): string | null {
  if (prop?.type === "date" && prop.date?.start) {
    return prop.date.start;
  }
  return null;
}

function extractRichTextFromProperty(prop: any): string | null {
  if (prop?.type === "rich_text" && Array.isArray(prop.rich_text)) {
    return prop.rich_text.map((t: any) => t.plain_text).join("").trim();
  }
  return null;
}

function isStatusBeyondDraft(properties: Record<string, any>): boolean {
  for (const [key, prop] of Object.entries(properties)) {
    if (key.toLowerCase().includes("status") || key.toLowerCase().includes("state")) {
      if (prop?.type === "status" && prop.status?.name) {
        const name = String(prop.status.name).toLowerCase();
        if (
          name.includes("approved") ||
          name.includes("done") ||
          name.includes("in progress") ||
          name.includes("active") ||
          name.includes("rejected") ||
          name.includes("complete")
        ) {
          return true;
        }
      } else if (prop?.type === "select" && prop.select?.name) {
        const name = String(prop.select.name).toLowerCase();
        if (
          name.includes("approved") ||
          name.includes("done") ||
          name.includes("in progress") ||
          name.includes("active") ||
          name.includes("rejected")
        ) {
          return true;
        }
      }
    }
  }
  return false;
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

  // In-memory registry of created proposal external IDs for local idempotency & conflict tracking
  private readonly localProposalRegistry = new Map<string, LocalProposalEntry>();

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
    let dataSourceId = "";
    let schemaProperties: Record<string, NotionPropertySchema> = {};

    try {
      const dbResponse = await this.client.getDatabase(cleanDbId);
      if (!dbResponse.data_sources || dbResponse.data_sources.length === 0) {
        const message = `Database container (${cleanDbId}) does not expose any data sources under Notion API 2026-03-11. Target Tasks database must have an associated data source to create pages.`;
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
    let existingPage: LocalProposalEntry | null = null;
    let actualPageProperties: Record<string, any> | null = null;

    const registered = this.localProposalRegistry.get(externalId);

    if (registered) {
      existingPage = { ...registered };
      try {
        const pageResp = await this.client.getPage(registered.pageId);
        actualPageProperties = pageResp.properties;
      } catch {
        // If getPage fails, continue with registered data
      }
    } else {
      // Query data source in Notion with pagination handling
      try {
        let hasMore = true;
        let startCursor: string | undefined = undefined;
        const matchingPages: NotionPageResponse[] = [];

        while (hasMore && matchingPages.length === 0) {
          const queryResult = await this.client.queryDataSource(dataSourceId, {
            page_size: 100,
            start_cursor: startCursor,
          });

          for (const p of queryResult.results) {
            const propIdProp =
              p.properties["Proposal ID"] ??
              p.properties["External ID"] ??
              (mapping.mappedFields.proposalId
                ? p.properties[mapping.mappedFields.proposalId.propertyName]
                : undefined);

            if (
              propIdProp &&
              propIdProp.type === "rich_text" &&
              Array.isArray(propIdProp.rich_text)
            ) {
              const text = propIdProp.rich_text
                .map((t) => t.plain_text)
                .join("")
                .trim();
              if (text === externalId) {
                matchingPages.push(p);
              }
            }
          }

          hasMore = queryResult.has_more;
          startCursor = queryResult.next_cursor ?? undefined;
          if (!queryResult.next_cursor) break;
        }

        if (matchingPages.length > 1) {
          diagnostics.push({
            level: "WARNING",
            message: `Detected ${matchingPages.length} duplicate pages in Notion with Proposal ID "${externalId}". Selecting primary page ${matchingPages[0].id}.`,
          });
        }

        if (matchingPages.length > 0) {
          const matchedPage = matchingPages[0];
          actualPageProperties = matchedPage.properties;

          const verProp =
            matchedPage.properties["Proposal Version"] ??
            matchedPage.properties["Version"] ??
            (mapping.mappedFields.proposalVersion
              ? matchedPage.properties[mapping.mappedFields.proposalVersion.propertyName]
              : undefined);

          let ver = 1;
          if (verProp && verProp.type === "number" && typeof verProp.number === "number") {
            ver = verProp.number;
          }

          existingPage = {
            pageId: matchedPage.id,
            version: ver,
          };
          this.localProposalRegistry.set(externalId, existingPage);
        }
      } catch (queryErr) {
        // Query failure does not block creation attempt
      }
    }

    // Inspect actualPageProperties if available to detect human edits
    if (existingPage && actualPageProperties) {
      // Check 1: Status progressed beyond draft
      if (isStatusBeyondDraft(actualPageProperties)) {
        existingPage.isHumanEdited = true;
        existingPage.humanEditReason = "Task status progressed beyond draft";
      }

      // Check 2: Draft fields modified while in draft
      if (!existingPage.isHumanEdited) {
        const titlePropName = mapping.mappedFields.title?.propertyName ?? "Task Name";
        const dueDatePropName = mapping.mappedFields.dueDate?.propertyName ?? "Due Date";
        const hashPropName = mapping.mappedFields.proposalHash?.propertyName ?? "Proposal Hash";

        const currentTitle = extractTitleFromProperty(actualPageProperties[titlePropName]);
        const currentDate = extractDateFromProperty(actualPageProperties[dueDatePropName]);
        const currentHash = extractRichTextFromProperty(actualPageProperties[hashPropName]);

        const prevSnapshot = existingPage.snapshot ?? registered?.snapshot;
        const prevHash = existingPage.managedHash ?? registered?.managedHash;

        if (prevSnapshot) {
          const prevTitle = prevSnapshot.title.trim().toLowerCase();
          const prevDueDate = prevSnapshot.dueDate;
          const curTitleClean = (currentTitle ?? "").trim().toLowerCase();
          if (curTitleClean && prevTitle !== curTitleClean) {
            existingPage.isHumanEdited = true;
            existingPage.humanEditReason = `Human modified draft fields in Notion (title: "${prevSnapshot.title}" -> "${currentTitle}")`;
          } else if (currentDate && prevDueDate !== currentDate) {
            existingPage.isHumanEdited = true;
            existingPage.humanEditReason = `Human modified draft fields in Notion (due date: "${prevSnapshot.dueDate}" -> "${currentDate}")`;
          }
        } else if (prevHash && currentHash && currentHash !== prevHash) {
          existingPage.isHumanEdited = true;
          existingPage.humanEditReason = `Managed fields hash mismatch on draft proposal (page: ${currentHash}, expected: ${prevHash})`;
        }
      }
    }

    // Handle existing proposal page
    if (existingPage) {
      const pageUrl = `https://www.notion.so/${existingPage.pageId.replace(/-/g, "")}`;

      // Conflict Check: Never overwrite human edits silently (even if in draft)
      if (existingPage.isHumanEdited) {
        const reason = existingPage.humanEditReason ?? "Human modified draft fields or status";
        const msg = `Proposal ${proposal.id} already exists (page: ${existingPage.pageId}) and was edited by a human (${reason}). Human edits were preserved; update was skipped to prevent clobbering.`;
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
          managedHash: serialized.managedFieldsHash,
          snapshot: serialized.snapshot,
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
        managedHash: serialized.managedFieldsHash,
        snapshot: serialized.snapshot,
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
    isHumanEdited = false,
    managedHash?: string,
    snapshot?: ManagedFieldsSnapshot,
    humanEditReason?: string
  ): void {
    this.localProposalRegistry.set(externalId, {
      pageId,
      version,
      isHumanEdited,
      humanEditReason,
      managedHash,
      snapshot,
    });
  }
}

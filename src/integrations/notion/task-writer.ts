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

  // Single-process concurrency lock map to serialize parallel calls for identical proposal IDs
  private readonly inFlightWrites = new Map<string, Promise<ProposalWriteResult>>();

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
        } catch {
          schemaProperties = dbResponse.properties ?? {};
        }
      } else if (dbResponse.properties && Object.keys(dbResponse.properties).length > 0) {
        dataSourceId = cleanDbId;
        schemaProperties = dbResponse.properties;
        batchDiagnostics.push({
          level: "INFO",
          message: `Using database container "${cleanDbId}" directly (schema has ${Object.keys(schemaProperties).length} properties)`,
        });
      } else {
        // Try direct data source lookup in case cleanDbId was already a data source ID
        try {
          const dsResponse = await this.client.getDataSource(cleanDbId);
          dataSourceId = cleanDbId;
          schemaProperties = dsResponse.properties ?? {};
          batchDiagnostics.push({
            level: "INFO",
            message: `Target ID "${cleanDbId}" verified directly as a data source ID`,
          });
        } catch {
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
      }
    } catch (err: unknown) {
      // Direct data source resolution fallback when getDatabase fails (e.g. ID is a data source)
      try {
        const dsResponse = await this.client.getDataSource(cleanDbId);
        dataSourceId = cleanDbId;
        schemaProperties = dsResponse.properties ?? {};
        batchDiagnostics.push({
          level: "INFO",
          message: `Target ID "${cleanDbId}" resolved directly as data source ID`,
        });
      } catch {
        const message = `Failed to access Tasks database or data source (${cleanDbId}): ${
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

    // Phase 5: Second Pass - Notion Dependency Relations Write-Back
    let relationsLinked = 0;
    let relationsSkippedDuplicate = 0;
    let relationsFailed = 0;

    const depMapping = mapping.mappedFields.dependencies;
    if (depMapping) {
      const depPropName = depMapping.propertyName;
      // Build lookup map from proposalId / externalId to Notion pageId
      const proposalToPageMap = new Map<string, string>();
      for (const res of proposalResults) {
        if (res.pageId) {
          proposalToPageMap.set(res.proposalId, res.pageId);
          proposalToPageMap.set(`${meetingId}:${res.proposalId}`, res.pageId);
        }
      }
      for (const [extId, reg] of this.localProposalRegistry.entries()) {
        if (reg.pageId) {
          proposalToPageMap.set(extId, reg.pageId);
          const parts = extId.split(":");
          if (parts.length > 1) {
            proposalToPageMap.set(parts.slice(1).join(":"), reg.pageId);
          }
        }
      }

      for (const proposal of proposals) {
        const sourcePageId =
          proposalToPageMap.get(proposal.id) ||
          proposalToPageMap.get(`${meetingId}:${proposal.id}`);
        if (!sourcePageId) continue;

        // Collect active dependencies (EXPLICIT or CONFIRMED, non-cyclic, resolved)
        const activeDependencies = proposal.dependencies.relationships.filter(
          (d) =>
            d.resolutionStatus === "RESOLVED" &&
            (d.provenance === "EXPLICIT" || d.provenance === "CONFIRMED") &&
            !d.isCycleParticipant &&
            Boolean(d.targetTaskId)
        );

        if (activeDependencies.length === 0) continue;

        const targetPageIds: string[] = [];
        for (const dep of activeDependencies) {
          const targetTaskId = dep.targetTaskId!;
          const targetPageId =
            proposalToPageMap.get(targetTaskId) ||
            proposalToPageMap.get(`${meetingId}:${targetTaskId}`);

          if (targetPageId) {
            targetPageIds.push(targetPageId);
          } else {
            batchDiagnostics.push({
              level: "WARNING",
              message: `Could not resolve target proposal ID "${targetTaskId}" to a Notion page ID for proposal "${proposal.id}". Relation omitted.`,
            });
          }
        }

        if (targetPageIds.length === 0) continue;

        // Fetch current relations on the source page to ensure idempotency
        try {
          const currentPage = await this.client.getPage(sourcePageId);
          const currentRelations: Array<{ id: string }> =
            (currentPage.properties[depPropName] as any)?.relation || [];
          const currentRelIds = new Set(
            currentRelations.map((r) => r.id.replace(/-/g, "").toLowerCase())
          );
          const newRelIds = targetPageIds.map((id) => id.replace(/-/g, "").toLowerCase());

          const isFullyPresent = newRelIds.every((id) => currentRelIds.has(id));
          if (isFullyPresent) {
            relationsSkippedDuplicate++;
            batchDiagnostics.push({
              level: "INFO",
              message: `Dependencies relation for proposal "${proposal.id}" already up-to-date in Notion. Skipped duplicate relation write.`,
            });
            continue;
          }

          // Merge without duplicates
          const mergedPageIds = Array.from(
            new Set([...currentRelations.map((r) => r.id), ...targetPageIds])
          );

          await this.client.updatePage(sourcePageId, {
            properties: {
              [depPropName]: {
                relation: mergedPageIds.map((id) => ({ id })),
              },
            },
          });

          relationsLinked++;
          batchDiagnostics.push({
            level: "INFO",
            message: `Successfully linked Notion Dependencies relation for proposal "${proposal.id}" -> [${targetPageIds.join(", ")}].`,
          });
        } catch (relErr) {
          relationsFailed++;
          batchDiagnostics.push({
            level: "ERROR",
            message: `Failed to link Notion Dependencies relation for proposal "${proposal.id}": ${
              relErr instanceof Error ? relErr.message : String(relErr)
            }`,
          });
        }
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
      relationsLinked,
      relationsSkippedDuplicate,
      relationsFailed,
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
    const externalId = `${meetingId}:${proposal.id}`;

    // Single-process concurrency lock: serialize concurrent calls for identical proposal ID
    const inFlight = this.inFlightWrites.get(externalId);
    if (inFlight) {
      return inFlight;
    }

    const writePromise = this.executeWriteSingleProposal(
      proposal,
      meetingId,
      dataSourceId,
      databaseId,
      sourceMeetingUrl,
      proposalVersion,
      mapping,
      externalId
    );

    this.inFlightWrites.set(externalId, writePromise);
    try {
      return await writePromise;
    } finally {
      this.inFlightWrites.delete(externalId);
    }
  }

  private async executeWriteSingleProposal(
    proposal: TaskProposal,
    meetingId: string,
    dataSourceId: string,
    databaseId: string,
    sourceMeetingUrl: string | undefined,
    proposalVersion: number,
    mapping: ResolvedTasksSchemaMapping,
    externalId: string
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

    const diagnostics: Array<{
      level: "INFO" | "WARNING" | "ERROR";
      message: string;
    }> = [];

    if (serialized.diagnostics && serialized.diagnostics.length > 0) {
      diagnostics.push(...serialized.diagnostics);
    }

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
      // Query data source in Notion with exhaustive pagination handling
      try {
        let hasMore = true;
        let startCursor: string | undefined = undefined;
        const matchingPages: NotionPageResponse[] = [];
        const MAX_PAGES = 50; // Safety cap of 50 pages * 100 = 5,000 records
        let pagesQueried = 0;
        let reachedSafetyCap = false;

        while (hasMore) {
          pagesQueried++;
          if (pagesQueried > MAX_PAGES) {
            reachedSafetyCap = true;
            break;
          }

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

        if (reachedSafetyCap) {
          const message = `Query pagination exceeded safety cap of ${MAX_PAGES} pages while searching data source "${dataSourceId}". Incomplete scan cannot safely determine if proposal exists.`;
          diagnostics.push({ level: "ERROR", message });
          return {
            proposalId: proposal.id,
            status: "FAILED",
            error: message,
            diagnostics,
          };
        }

        // Multiple duplicate pages detected: Fail closed without arbitrary picking
        if (matchingPages.length > 1) {
          const duplicateIds = matchingPages.map((p) => p.id).join(", ");
          const message = `Duplicate pages detected in Notion for Proposal ID "${externalId}": [${duplicateIds}]. Cannot safely determine target page; halting without arbitrary choice.`;
          diagnostics.push({ level: "ERROR", message });
          return {
            proposalId: proposal.id,
            status: "FAILED",
            error: message,
            diagnostics,
          };
        }

        if (matchingPages.length === 1) {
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
        } else if (!prevSnapshot && !prevHash && !mapping.mappedFields.proposalHash) {
          // If no Proposal Hash property exists and no in-memory baseline exists (e.g. after restart),
          // fail closed to protect human edits
          existingPage.isHumanEdited = true;
          existingPage.humanEditReason =
            "Data source lacks 'Proposal Hash' property and in-memory baseline was lost across process restart; update halted to prevent clobbering human edits";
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
        const updateProperties = { ...serialized.properties };
        // Ensure execution status on existing page is never overwritten during version upgrade
        if (mapping.mappedFields.executionStatus) {
          delete updateProperties[mapping.mappedFields.executionStatus.propertyName];
        }

        await this.client.updatePage(existingPage.pageId, {
          properties: updateProperties,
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
      const parentPayload =
        dataSourceId === databaseId
          ? ({ type: "database_id" as const, database_id: databaseId })
          : ({ type: "data_source_id" as const, data_source_id: dataSourceId });

      const newPage = await this.client.createPage({
        parent: parentPayload,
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

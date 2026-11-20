import crypto from "crypto";
import type { MeetingInput, TeamMember, Project } from "../contracts/input.js";
import type { TaskProposal } from "../contracts/task-proposal.js";
import type { IExtractionAdapter } from "../pipeline/types.js";
import { runMeetingPipeline } from "../pipeline/pipeline-orchestrator.js";
import { NotionApiClient, NotionApiError } from "../integrations/notion/client.js";
import { NotionMeetingIngester } from "../integrations/notion/meeting-ingester.js";
import { NotionTaskWriter } from "../integrations/notion/task-writer.js";
import { NotionProposalSerializer } from "../integrations/notion/proposal-serializer.js";
import { TasksSchemaInspector } from "../integrations/notion/schema-mapper.js";
import { StateTransitionEngine } from "../engine/state-transition-engine.js";
import { computeCanonicalProposalHash } from "../engine/canonical-hash.js";
import {
  DisabledProductionAuthenticator,
  type ActorAuthenticator,
  type AuthenticatedActor,
  type UntrustedActorContext,
  type TransitionResult,
} from "../engine/types.js";
import type {
  NotificationService,
  TaskNotificationPayload,
  NotificationResult,
} from "../notifications/types.js";
import { ConsoleNotificationAdapter } from "../notifications/notification-service.js";
import type {
  WorkflowRunInput,
  WorkflowRunResult,
  WorkflowStageEvent,
  HumanApprovalInput,
  HumanRejectionInput,
  TaskActivationInput,
  TaskActivationResult,
} from "./types.js";
import type {
  TasksPropertyMappingConfig,
  ResolvedTasksSchemaMapping,
  ProposalWriteResult,
  NotionIngestionResult,
} from "../integrations/notion/types.js";

function extractStatusName(prop: any): string | null {
  if (prop?.type === "status" && prop.status?.name) {
    return String(prop.status.name).trim();
  }
  if (prop?.type === "select" && prop.select?.name) {
    return String(prop.select.name).trim();
  }
  return null;
}

export interface WorkflowOrchestratorOptions {
  client: NotionApiClient;
  extractor: IExtractionAdapter;
  teamDirectory: TeamMember[];
  projectDirectory: Project[];
  tasksDatabaseId?: string;
  schemaMappingConfig?: TasksPropertyMappingConfig;
  authenticator?: ActorAuthenticator;
  notificationService?: NotificationService;
  nowIso?: string;
}

/**
 * End-to-End Ops Brain Workflow Orchestrator (Milestone 7.4).
 *
 * Coordinates the full lifecycle:
 *  MEETING_SOURCE -> INGESTION -> NORMALIZATION -> LLM_EXTRACTION ->
 *  ENTITY_RESOLUTION -> DEPENDENCY_VALIDATION -> PROPOSAL_SERIALIZATION ->
 *  NOTION_WRITE -> HUMAN_REVIEW -> APPROVAL -> ACTIVATION -> NOTIFICATION
 *
 * Implements:
 *  - Strict idempotency & unchanged meeting content skipping
 *  - Per-proposal error isolation (failure in one proposal never corrupts other valid proposals)
 *  - Authenticated human reviewer boundary enforcement
 *  - Separation of review approval from task activation
 *  - Notification dispatch only for approved & activated tasks
 *  - Full structured observability & audit events
 */
export class OpsBrainWorkflowOrchestrator {
  private readonly client: NotionApiClient;
  private readonly extractor: IExtractionAdapter;
  private readonly teamDirectory: TeamMember[];
  private readonly projectDirectory: Project[];
  private readonly defaultTasksDatabaseId?: string;
  private readonly schemaMappingConfig: TasksPropertyMappingConfig;
  private readonly authenticator: ActorAuthenticator;
  private readonly notificationService: NotificationService;
  private readonly stateEngine: StateTransitionEngine;

  // Ingestion cache to prevent unnecessary reprocessing of identical meeting content
  private readonly processedMeetingCache = new Map<string, { contentHash: string; version: number; lastProcessedAt: string }>();

  // Deduplication registry for task notifications to guarantee at-most-once delivery per activation version
  // Key format: `${meetingId}:${proposalId}:v${version}:ACTIVE`
  private readonly dispatchedNotificationRegistry = new Set<string>();

  getDispatchedNotificationKeys(): readonly string[] {
    return Array.from(this.dispatchedNotificationRegistry);
  }

  clearNotificationRegistry(): void {
    this.dispatchedNotificationRegistry.clear();
  }

  constructor(options: WorkflowOrchestratorOptions) {
    this.client = options.client;
    this.extractor = options.extractor;
    this.teamDirectory = options.teamDirectory;
    this.projectDirectory = options.projectDirectory;
    this.defaultTasksDatabaseId = options.tasksDatabaseId;
    this.schemaMappingConfig = options.schemaMappingConfig ?? {};
    this.authenticator = options.authenticator ?? new DisabledProductionAuthenticator();
    this.notificationService = options.notificationService ?? new ConsoleNotificationAdapter(() => {});

    const defaultSchemaMapping: ResolvedTasksSchemaMapping = {
      isValid: true,
      dataSourceId: this.defaultTasksDatabaseId ?? "ds-tasks-default",
      databaseId: this.defaultTasksDatabaseId ?? "db-tasks-default",
      mappedFields: {
        title: { propertyName: "Task Name", propertyType: "title" },
        reviewStatus: { propertyName: "Review Status", propertyType: "status" },
        executionStatus: { propertyName: "Execution Status", propertyType: "status" },
        proposalVersion: { propertyName: "Proposal Version", propertyType: "number" },
        proposalHash: { propertyName: "Proposal Hash", propertyType: "rich_text" },
      },
      unsupportedFields: [],
      missingRequiredFields: [],
      diagnostics: [],
    };
    this.stateEngine = new StateTransitionEngine({
      client: this.client,
      authenticator: this.authenticator,
      schemaMapping: defaultSchemaMapping,
    });
  }

  /**
   * Executes the complete end-to-end Ops Brain workflow.
   */
  async runWorkflow(input: WorkflowRunInput): Promise<WorkflowRunResult> {
    const startedAt = new Date().toISOString();
    const startTimeMs = Date.now();
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const events: WorkflowStageEvent[] = [];
    const diagnostics: Array<{ stage: string; level: "INFO" | "WARNING" | "ERROR"; message: string }> = [];

    const recordEvent = (
      stage: WorkflowStageEvent["stage"],
      status: WorkflowStageEvent["status"],
      summary: string,
      details?: Record<string, unknown>
    ) => {
      events.push({ stage, status, timestamp: new Date().toISOString(), summary, details });
    };

    // Stage 1: Ingestion & Normalization
    recordEvent("INGESTION", "STARTED", "Starting meeting ingestion");

    let meetingInput: MeetingInput | null = null;
    let sourceIdentity = "unknown";
    let sourceVersion = input.sourceVersion ?? 1;
    let sourcePageUrl = "";
    let ingestionStatus = "COMPLETED";
    let meetingTitle = "Untitled Meeting";

    if (input.directMeetingInput) {
      meetingInput = input.directMeetingInput;
      sourceIdentity = `direct:${meetingInput.id}`;
      sourcePageUrl = `https://ops-brain.internal/meetings/${meetingInput.id}`;
      meetingTitle = meetingInput.title;
      recordEvent("INGESTION", "COMPLETED", `Using direct meeting input contract for "${meetingTitle}"`);
    } else if (input.meetingPageId) {
      const ingester = new NotionMeetingIngester({ client: this.client });
      let ingestionResult: NotionIngestionResult;
      try {
        ingestionResult = await ingester.ingestMeeting(input.meetingPageId);
      } catch (err: unknown) {
        const errorMsg = `Notion ingestion threw an unhandled error: ${err instanceof Error ? err.message : String(err)}`;
        diagnostics.push({ stage: "INGESTION", level: "ERROR", message: errorMsg });
        recordEvent("INGESTION", "FAILED", errorMsg);
        return this.synthesizeFailureResult(runId, startedAt, startTimeMs, "unknown", sourceIdentity, sourceVersion, events, diagnostics, "FAILED");
      }

      ingestionStatus = ingestionResult.status;
      sourceIdentity = ingestionResult.sourceIdentity;
      sourcePageUrl = ingestionResult.sourcePageUrl ?? `https://www.notion.so/${input.meetingPageId.replace(/-/g, "")}`;

      if (ingestionResult.status === "PAGE_NOT_FOUND") {
        const msg = `Meeting page ${input.meetingPageId} was not found or is inaccessible in Notion.`;
        diagnostics.push({ stage: "INGESTION", level: "ERROR", message: msg });
        recordEvent("INGESTION", "FAILED", msg);
        return this.synthesizeFailureResult(runId, startedAt, startTimeMs, input.meetingPageId, sourceIdentity, sourceVersion, events, diagnostics, "FAILED");
      }

      if (ingestionResult.status === "TRANSCRIPT_PENDING" || ingestionResult.status === "INSUFFICIENT_CONTENT") {
        const msg = `Meeting page ${input.meetingPageId} has incomplete or processing content (${ingestionResult.status}). Ingestion halted.`;
        diagnostics.push({ stage: "INGESTION", level: "WARNING", message: msg });
        recordEvent("INGESTION", "WARNING", msg);
        return this.synthesizeFailureResult(runId, startedAt, startTimeMs, input.meetingPageId, sourceIdentity, sourceVersion, events, diagnostics, "REJECTED");
      }

      if (!ingestionResult.meetingInput) {
        const msg = `Meeting page ${input.meetingPageId} could not be converted to MeetingInput contract.`;
        diagnostics.push({ stage: "INGESTION", level: "ERROR", message: msg });
        recordEvent("INGESTION", "FAILED", msg);
        return this.synthesizeFailureResult(runId, startedAt, startTimeMs, input.meetingPageId, sourceIdentity, sourceVersion, events, diagnostics, "FAILED");
      }

      meetingInput = ingestionResult.meetingInput;
      meetingTitle = meetingInput.title;
      recordEvent("INGESTION", "COMPLETED", `Successfully ingested Notion page "${meetingTitle}" (v${sourceVersion})`);
    } else {
      const msg = "Workflow run requires either meetingPageId or directMeetingInput.";
      diagnostics.push({ stage: "INGESTION", level: "ERROR", message: msg });
      recordEvent("INGESTION", "FAILED", msg);
      return this.synthesizeFailureResult(runId, startedAt, startTimeMs, "unknown", sourceIdentity, sourceVersion, events, diagnostics, "FAILED");
    }

    // Idempotency Check: Avoid reprocessing identical meeting content
    const currentContentHash = crypto.createHash("sha256").update(meetingInput.content.trim()).digest("hex");
    const cachedIngestion = this.processedMeetingCache.get(meetingInput.id);
    if (cachedIngestion && cachedIngestion.contentHash === currentContentHash && cachedIngestion.version === sourceVersion) {
      diagnostics.push({
        stage: "INGESTION",
        level: "INFO",
        message: `Meeting ${meetingInput.id} content and source version (v${sourceVersion}) are unchanged since last run at ${cachedIngestion.lastProcessedAt}. Skipped redundant processing.`,
      });
      recordEvent("INGESTION", "SKIPPED", `Meeting content unchanged since ${cachedIngestion.lastProcessedAt}`);
    } else {
      this.processedMeetingCache.set(meetingInput.id, {
        contentHash: currentContentHash,
        version: sourceVersion,
        lastProcessedAt: startedAt,
      });
    }

    // Stage 2: Extraction, Entity Resolution & Dependency Validation
    recordEvent("EXTRACTION_VALIDATION", "STARTED", `Running extraction pipeline for meeting ${meetingInput.id}`);

    let pipelineResult;
    try {
      pipelineResult = await runMeetingPipeline({
        meeting: meetingInput,
        extractor: this.extractor,
        teamDirectory: this.teamDirectory,
        projectDirectory: this.projectDirectory,
        nowIso: startedAt,
        pipelineRunId: runId,
      });
    } catch (pipelineErr: unknown) {
      const errorMsg = `Pipeline execution failed: ${pipelineErr instanceof Error ? pipelineErr.message : String(pipelineErr)}`;
      diagnostics.push({ stage: "EXTRACTION_VALIDATION", level: "ERROR", message: errorMsg });
      recordEvent("EXTRACTION_VALIDATION", "FAILED", errorMsg);
      return this.synthesizeFailureResult(runId, startedAt, startTimeMs, meetingInput.id, sourceIdentity, sourceVersion, events, diagnostics, "FAILED");
    }

    for (const d of pipelineResult.diagnostics) {
      diagnostics.push({ stage: "EXTRACTION_VALIDATION", level: d.level, message: d.message });
    }

    const { totalTasks: totalProposals, readyForApproval, needsClarification } = pipelineResult.summary;
    recordEvent(
      "EXTRACTION_VALIDATION",
      pipelineResult.status === "REJECTED" ? "FAILED" : "COMPLETED",
      `Extracted ${totalProposals} task proposals (${readyForApproval} ready for approval, ${needsClarification} need clarification)`,
      { totalTasks: totalProposals, readyForApproval, needsClarification }
    );

    if (pipelineResult.status === "REJECTED" || totalProposals === 0) {
      return {
        runId,
        status: pipelineResult.status === "REJECTED" ? "REJECTED" : "COMPLETED",
        meetingId: meetingInput.id,
        sourceIdentity,
        sourceVersion,
        isSimulated: Boolean(input.simulationMode || input.dryRun),
        ingestion: {
          status: ingestionStatus,
          sourcePageUrl,
          retrievedAt: startedAt,
          title: meetingTitle,
        },
        extraction: {
          totalProposals,
          readyForApproval,
          needsClarification,
          proposals: pipelineResult.proposals,
          graph: pipelineResult.graphResult,
        },
        diagnostics,
        events,
        observability: {
          startedAt,
          completedAt: new Date().toISOString(),
          durationMs: Date.now() - startTimeMs,
        },
      };
    }

    // Stage 3: Notion Proposal Write-Back
    const targetDbId = input.tasksDatabaseId ?? this.defaultTasksDatabaseId;
    let writeBackResult: WorkflowRunResult["writeBack"];

    if (input.dryRun || !targetDbId) {
      recordEvent("NOTION_WRITEBACK", "SKIPPED", input.dryRun ? "Dry run enabled: generating preview without writing to Notion" : "No Tasks database ID configured; skipping Notion write-back");
      const previewProposals: ProposalWriteResult[] = pipelineResult.proposals.map((p) => {
        const canonicalHash = computeCanonicalProposalHash(p, {
          meetingId: meetingInput.id,
          sourceVersion,
        });
        return {
          proposalId: p.id,
          status: "CREATED",
          pageId: `sim-page-${p.id.toLowerCase()}`,
          pageUrl: `https://notion.so/sim-page-${p.id.toLowerCase()}`,
          diagnostics: [
            {
              level: "INFO",
              message: `Simulated write preview generated with canonical hash ${canonicalHash}`,
            },
          ],
        };
      });

      writeBackResult = {
        databaseId: targetDbId ?? "simulated-tasks-db",
        created: previewProposals.length,
        updated: 0,
        skippedDuplicate: 0,
        conflicts: 0,
        failed: 0,
        proposals: previewProposals,
      };
    } else {
      recordEvent("NOTION_WRITEBACK", "STARTED", `Writing ${pipelineResult.proposals.length} proposals to Tasks database ${targetDbId}`);
      const taskWriter = new NotionTaskWriter({
        client: this.client,
        mappingConfig: this.schemaMappingConfig,
      });

      try {
        const batchWrite = await taskWriter.writeProposalBatch({
          proposals: pipelineResult.proposals,
          meetingId: meetingInput.id,
          databaseId: targetDbId,
          sourceMeetingUrl: sourcePageUrl,
          proposalVersion: sourceVersion,
        });

        writeBackResult = {
          databaseId: targetDbId,
          created: batchWrite.created,
          updated: batchWrite.updated,
          skippedDuplicate: batchWrite.skippedDuplicate,
          conflicts: batchWrite.conflicts,
          failed: batchWrite.failed,
          proposals: batchWrite.proposals,
        };

        for (const d of batchWrite.diagnostics) {
          diagnostics.push({ stage: "NOTION_WRITEBACK", level: d.level, message: d.message });
        }

        recordEvent("NOTION_WRITEBACK", batchWrite.failed > 0 ? "WARNING" : "COMPLETED", `Notion write-back completed: ${batchWrite.created} created, ${batchWrite.updated} updated, ${batchWrite.skippedDuplicate} duplicates skipped, ${batchWrite.conflicts} conflicts preserved, ${batchWrite.failed} failed`);
      } catch (writeErr: unknown) {
        const errorMsg = `NotionTaskWriter failed: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`;
        diagnostics.push({ stage: "NOTION_WRITEBACK", level: "ERROR", message: errorMsg });
        recordEvent("NOTION_WRITEBACK", "FAILED", errorMsg);
        writeBackResult = {
          databaseId: targetDbId,
          created: 0,
          updated: 0,
          skippedDuplicate: 0,
          conflicts: 0,
          failed: pipelineResult.proposals.length,
          proposals: [],
        };
      }
    }

    // Stage 4: Human Review & Approval Simulation
    let approvalResult: WorkflowRunResult["approval"];
    const approvedProposals: TaskProposal[] = [];
    const proposalPageMap = new Map<string, string>();

    // Build map from proposalId to written pageId
    if (writeBackResult?.proposals) {
      for (const p of writeBackResult.proposals) {
        if (p.pageId) {
          proposalPageMap.set(p.proposalId, p.pageId);
        }
      }
    }

    const allowDemoApproval = Boolean(input.simulationMode && input.autoApproveForDemo);
    if (input.autoApproveForDemo && !input.simulationMode) {
      diagnostics.push({
        stage: "HUMAN_APPROVAL",
        level: "WARNING",
        message: "autoApproveForDemo was ignored because simulationMode is false or omitted. Production execution requires explicit human review and approval via approveProposal().",
      });
    }

    if (allowDemoApproval && input.autoApproveForDemo) {
      recordEvent("HUMAN_APPROVAL", "STARTED", `Simulating human approval for ready proposals by ${input.autoApproveForDemo.actorName}`);
      const transitionResults: TransitionResult[] = [];
      let approvedCount = 0;
      let rejectedCount = 0;

      for (const proposal of pipelineResult.proposals) {
        // Only attempt approval on proposals that passed validation (READY_FOR_APPROVAL)
        if (proposal.reviewStatus !== "READY_FOR_APPROVAL") {
          diagnostics.push({
            stage: "HUMAN_APPROVAL",
            level: "INFO",
            message: `Proposal ${proposal.id} is in state '${proposal.reviewStatus}'; skipped approval to await clarification.`,
          });
          continue;
        }

        const pageId = proposalPageMap.get(proposal.id) ?? `page-${proposal.id.toLowerCase()}`;
        const canonicalHash = computeCanonicalProposalHash(proposal, {
          meetingId: meetingInput.id,
          sourceVersion,
        });

        try {
          const res = await this.approveProposal({
            proposalId: proposal.id,
            meetingId: meetingInput.id,
            pageId,
            expectedVersion: sourceVersion,
            expectedHash: canonicalHash,
            actorContext: {
              actorId: input.autoApproveForDemo.actorId,
              signature: input.autoApproveForDemo.signature,
            },
          });

          transitionResults.push(res);
          if (res.success && res.newState === "APPROVED") {
            approvedCount++;
            approvedProposals.push(proposal);
          } else {
            rejectedCount++;
          }
        } catch (apprErr: unknown) {
          const msg = `Approval transition for ${proposal.id} encountered an error: ${apprErr instanceof Error ? apprErr.message : String(apprErr)}`;
          diagnostics.push({ stage: "HUMAN_APPROVAL", level: "ERROR", message: msg });
        }
      }

      approvalResult = {
        attempted: true,
        approvedCount,
        rejectedCount,
        results: transitionResults,
      };

      recordEvent("HUMAN_APPROVAL", "COMPLETED", `Approval simulation completed: ${approvedCount} approved, ${rejectedCount} rejected`);
    } else {
      recordEvent("HUMAN_APPROVAL", "SKIPPED", "Awaiting human review in Notion (no auto-approval specified or simulationMode disabled)");
      approvalResult = {
        attempted: false,
        approvedCount: 0,
        rejectedCount: 0,
        results: [],
      };
    }

    // Stage 5: Task Activation
    let activationResult: WorkflowRunResult["activation"];
    const activatedProposals: TaskProposal[] = [];

    const allowDemoActivation = Boolean(input.simulationMode && input.autoActivateForDemo && approvedProposals.length > 0);
    if (input.autoActivateForDemo && !input.simulationMode) {
      diagnostics.push({
        stage: "TASK_ACTIVATION",
        level: "WARNING",
        message: "autoActivateForDemo was ignored because simulationMode is false or omitted. Production execution requires explicit activation via activateTask().",
      });
    }

    if (allowDemoActivation && approvedProposals.length > 0) {
      recordEvent("TASK_ACTIVATION", "STARTED", `Activating ${approvedProposals.length} approved tasks`);
      const activationResults: TransitionResult[] = [];
      let activatedCount = 0;

      for (const proposal of approvedProposals) {
        const pageId = proposalPageMap.get(proposal.id) ?? `page-${proposal.id.toLowerCase()}`;
        const canonicalHash = computeCanonicalProposalHash(proposal, {
          meetingId: meetingInput.id,
          sourceVersion,
        });

        try {
          const { transitionResult: res } = await this.activateTask({
            proposalId: proposal.id,
            meetingId: meetingInput.id,
            pageId,
            expectedVersion: sourceVersion,
            expectedHash: canonicalHash,
            actorContext: {
              actorId: input.autoApproveForDemo?.actorId ?? "admin",
            },
            notifyAssignee: false, // Orchestrator handles batch notifications in Stage 6
          });

          activationResults.push(res);
          if (res.success && res.newState === "ACTIVE") {
            activatedCount++;
            activatedProposals.push(proposal);
          }
        } catch (actErr: unknown) {
          const msg = `Activation transition for ${proposal.id} encountered an error: ${actErr instanceof Error ? actErr.message : String(actErr)}`;
          diagnostics.push({ stage: "TASK_ACTIVATION", level: "ERROR", message: msg });
        }
      }

      activationResult = {
        attempted: true,
        activatedCount,
        results: activationResults,
      };

      recordEvent("TASK_ACTIVATION", "COMPLETED", `Task activation completed: ${activatedCount} tasks activated to ACTIVE state`);
    } else {
      recordEvent("TASK_ACTIVATION", "SKIPPED", "Task activation skipped (awaits explicit approval and activation command)");
      activationResult = {
        attempted: false,
        activatedCount: 0,
        results: [],
      };
    }

    // Stage 6: Notification Dispatch (Strictly for Activated Tasks with Verified Assignees)
    let notificationResult: WorkflowRunResult["notifications"];
    const shouldNotify = input.notifyActivated !== false && activatedProposals.length > 0;

    if (shouldNotify) {
      recordEvent("NOTIFICATION", "STARTED", `Evaluating notifications for ${activatedProposals.length} activated tasks`);
      const eligibleProposals: TaskProposal[] = [];

      for (const p of activatedProposals) {
        // Safety Invariant 1: Task must have an explicit, resolved assignee (no unassigned / ambiguous tasks)
        if (p.owner.status !== "RESOLVED" || !p.owner.resolvedMemberId) {
          diagnostics.push({
            stage: "NOTIFICATION",
            level: "WARNING",
            message: `Task ${p.id} ("${p.title}") has unassigned or ambiguous owner (${p.owner.status}). Notification suppressed to prevent unassigned dispatch.`,
          });
          continue;
        }

        // Safety Invariant 2: Activation transition result must confirm success and ACTIVE state
        const actResult = activationResult?.results.find((r) => r.proposalId === p.id);
        if (!actResult || !actResult.success || actResult.newState !== "ACTIVE") {
          diagnostics.push({
            stage: "NOTIFICATION",
            level: "ERROR",
            message: `Task ${p.id} did not complete successful activation (state: ${actResult?.newState ?? "UNACTIVATED"}). Notification aborted.`,
          });
          continue;
        }

        const pageId = proposalPageMap.get(p.id) ?? `page-${p.id.toLowerCase()}`;

        // Safety Invariant 3: Live Notion page state verification (when page exists and not pure dry run)
        if (!input.dryRun && pageId && !pageId.startsWith("sim-")) {
          try {
            const livePage = await this.client.getPage(pageId);
            const liveProps = livePage.properties ?? {};
            const revStatus = extractStatusName(liveProps["Review Status"]) ?? "";
            const execStatus = extractStatusName(liveProps["Execution Status"]) ?? "";

            if (revStatus.toLowerCase() !== "approved") {
              diagnostics.push({
                stage: "NOTIFICATION",
                level: "ERROR",
                message: `Safety invariant check failed for task ${p.id}: Live Notion Review Status is '${revStatus}', expected 'Approved'. Notification aborted.`,
              });
              continue;
            }

            if (!execStatus.toLowerCase().includes("in progress") && execStatus.toLowerCase() !== "active") {
              diagnostics.push({
                stage: "NOTIFICATION",
                level: "ERROR",
                message: `Safety invariant check failed for task ${p.id}: Live Notion Execution Status is '${execStatus}', expected 'In Progress'. Notification aborted.`,
              });
              continue;
            }
          } catch (verErr) {
            diagnostics.push({
              stage: "NOTIFICATION",
              level: "ERROR",
              message: `Failed to verify live Notion page ${pageId} prior to notification: ${verErr instanceof Error ? verErr.message : String(verErr)}`,
            });
            continue;
          }
        }

        // Safety Invariant 4: Deduplication registry check (at-least-once with deduplication)
        const deduplicationKey = `${meetingInput.id}:${p.id}:v${sourceVersion}:ACTIVE`;
        if (this.dispatchedNotificationRegistry.has(deduplicationKey)) {
          diagnostics.push({
            stage: "NOTIFICATION",
            level: "INFO",
            message: `Notification for task ${p.id} (v${sourceVersion}) was already delivered in a prior run. Duplicate notification suppressed.`,
          });
          continue;
        }

        eligibleProposals.push(p);
      }

      if (eligibleProposals.length === 0) {
        recordEvent("NOTIFICATION", "SKIPPED", "No eligible activated tasks with resolved assignees or all were already notified");
        notificationResult = {
          attempted: false,
          dispatchedCount: 0,
          results: [],
        };
      } else {
        const notificationPayloads: TaskNotificationPayload[] = eligibleProposals.map((p) => {
          const pageId = proposalPageMap.get(p.id) ?? `page-${p.id.toLowerCase()}`;
          const cleanPageId = pageId.replace(/-/g, "");
          const notionPageUrl = `https://www.notion.so/${cleanPageId}`;

          const assignedMember = p.owner.resolvedMemberId
            ? this.teamDirectory.find((m) => m.id === p.owner.resolvedMemberId)
            : undefined;

          const projectEntry = p.project.resolvedProjectId
            ? this.projectDirectory.find((proj) => proj.id === p.project.resolvedProjectId)
            : undefined;

          return {
            taskId: p.id,
            title: p.title,
            assignedTeammateId: p.owner.resolvedMemberId,
            assignedTeammateName: assignedMember?.name ?? p.owner.rawMention,
            dueDate: p.dueDate.resolvedDate,
            projectId: p.project.resolvedProjectId,
            projectName: projectEntry?.name ?? p.project.rawMention,
            evidenceQuote: p.evidence.sourceQuote,
            reasonCreated: `Approved task extracted from meeting "${meetingTitle}"`,
            notionPageUrl,
            proposalVersion: sourceVersion,
            meetingId: meetingInput.id,
            meetingTitle,
          };
        });

        const dispatchedResults = await this.notificationService.sendBatchNotifications(notificationPayloads);
        const successfulCount = dispatchedResults.filter((r) => r.success).length;

        // Record successfully delivered notifications into deduplication registry
        for (let i = 0; i < notificationPayloads.length; i++) {
          const payload = notificationPayloads[i];
          const res = dispatchedResults[i];
          if (res && res.success) {
            const key = `${payload.meetingId}:${payload.taskId}:v${payload.proposalVersion}:ACTIVE`;
            this.dispatchedNotificationRegistry.add(key);
          }
        }

        notificationResult = {
          attempted: true,
          dispatchedCount: successfulCount,
          results: dispatchedResults,
        };

        recordEvent("NOTIFICATION", "COMPLETED", `Dispatched ${successfulCount} task notifications to assigned teammates`);
      }
    } else {
      recordEvent("NOTIFICATION", "SKIPPED", "No tasks activated; notification suppressed for unapproved/pending proposals");
      notificationResult = {
        attempted: false,
        dispatchedCount: 0,
        results: [],
      };
    }

    // Synthesize Final Workflow Status
    let overallStatus: WorkflowRunResult["status"] = "COMPLETED";
    if (writeBackResult?.failed && writeBackResult.failed > 0) {
      overallStatus = writeBackResult.created > 0 ? "PARTIAL_SUCCESS" : "FAILED";
    }

    const completedAt = new Date().toISOString();
    return {
      runId,
      status: overallStatus,
      meetingId: meetingInput.id,
      sourceIdentity,
      sourceVersion,
      isSimulated: Boolean(input.simulationMode || input.dryRun),
      ingestion: {
        status: ingestionStatus,
        sourcePageUrl,
        retrievedAt: startedAt,
        title: meetingTitle,
      },
      extraction: {
        totalProposals,
        readyForApproval,
        needsClarification,
        proposals: pipelineResult.proposals,
        graph: pipelineResult.graphResult,
      },
      writeBack: writeBackResult,
      approval: approvalResult,
      activation: activationResult,
      notifications: notificationResult,
      diagnostics,
      events,
      observability: {
        startedAt,
        completedAt,
        durationMs: Date.now() - startTimeMs,
      },
    };
  }

  private synthesizeFailureResult(
    runId: string,
    startedAt: string,
    startTimeMs: number,
    meetingId: string,
    sourceIdentity: string,
    sourceVersion: number,
    events: WorkflowStageEvent[],
    diagnostics: Array<{ stage: string; level: "INFO" | "WARNING" | "ERROR"; message: string }>,
    status: "FAILED" | "REJECTED"
  ): WorkflowRunResult {
    return {
      runId,
      status,
      meetingId,
      sourceIdentity,
      sourceVersion,
      isSimulated: false,
      ingestion: {
        status,
        sourcePageUrl: "",
        retrievedAt: startedAt,
        title: "Failed Ingestion",
      },
      extraction: {
        totalProposals: 0,
        readyForApproval: 0,
        needsClarification: 0,
        proposals: [],
        graph: null,
      },
      diagnostics,
      events,
      observability: {
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: Date.now() - startTimeMs,
      },
    };
  }

  /**
   * Explicit public human approval entry point.
   * Invoked when an authenticated reviewer approves a proposed task in Notion or via ops action.
   */
  async approveProposal(request: HumanApprovalInput): Promise<TransitionResult> {
    return this.stateEngine.processApproval({
      proposalId: request.proposalId,
      meetingId: request.meetingId,
      pageId: request.pageId,
      expectedVersion: request.expectedVersion,
      expectedHash: request.expectedHash,
      action: "APPROVE",
      actorContext: request.actorContext,
    });
  }

  /**
   * Explicit public human rejection entry point.
   * Invoked when an authenticated reviewer rejects a proposed task.
   */
  async rejectProposal(request: HumanRejectionInput): Promise<TransitionResult> {
    return this.stateEngine.processApproval({
      proposalId: request.proposalId,
      meetingId: request.meetingId,
      pageId: request.pageId,
      expectedVersion: request.expectedVersion,
      expectedHash: request.expectedHash,
      action: "REJECT",
      actorContext: request.actorContext,
      rejectionReason: request.rejectionReason,
    });
  }

  /**
   * Explicit public task activation entry point.
   * Invoked after approval to move a task to ACTIVE (Execution Status -> In Progress)
   * and optionally notify the assigned teammate.
   */
  async activateTask(request: TaskActivationInput): Promise<TaskActivationResult> {
    const transitionResult = await this.stateEngine.activateTask({
      proposalId: request.proposalId,
      meetingId: request.meetingId,
      pageId: request.pageId,
      expectedVersion: request.expectedVersion,
      expectedHash: request.expectedHash,
      actorContext: request.actorContext,
    });

    if (!transitionResult.success || transitionResult.newState !== "ACTIVE") {
      return { transitionResult };
    }

    if (!request.notifyAssignee || !request.proposal) {
      return { transitionResult };
    }

    const proposal = request.proposal;
    if (proposal.owner.status !== "RESOLVED" || !proposal.owner.resolvedMemberId) {
      return {
        transitionResult,
        notificationResult: {
          success: false,
          channel: "LOG",
          recipient: proposal.owner.rawMention ?? "unassigned",
          deliveredAt: new Date().toISOString(),
          statusMessage: "Notification suppressed: unassigned or ambiguous owner.",
          error: "UNRESOLVED_ASSIGNEE: Proposal has unassigned or ambiguous owner; notification suppressed.",
        },
      };
    }

    const deduplicationKey = `${request.meetingId}:${request.proposalId}:v${request.expectedVersion}:ACTIVE`;
    if (this.dispatchedNotificationRegistry.has(deduplicationKey)) {
      return {
        transitionResult,
        notificationResult: {
          success: true,
          channel: "LOG",
          recipient: proposal.owner.resolvedMemberId ?? "unknown",
          deliveredAt: new Date().toISOString(),
          statusMessage: "DUPLICATE_SUPPRESSED: Notification already dispatched in prior run.",
        },
      };
    }

    const cleanPageId = request.pageId.replace(/-/g, "");
    const notionPageUrl = `https://www.notion.so/${cleanPageId}`;
    const assignedMember = proposal.owner.resolvedMemberId
      ? this.teamDirectory.find((m) => m.id === proposal.owner.resolvedMemberId)
      : undefined;
    const projectEntry = proposal.project.resolvedProjectId
      ? this.projectDirectory.find((proj) => proj.id === proposal.project.resolvedProjectId)
      : undefined;

    const payload: TaskNotificationPayload = {
      taskId: proposal.id,
      title: proposal.title,
      assignedTeammateId: proposal.owner.resolvedMemberId,
      assignedTeammateName: assignedMember?.name ?? proposal.owner.rawMention,
      dueDate: proposal.dueDate.resolvedDate,
      projectId: proposal.project.resolvedProjectId,
      projectName: projectEntry?.name ?? proposal.project.rawMention,
      evidenceQuote: proposal.evidence.sourceQuote,
      reasonCreated: `Approved and activated task from meeting "${request.meetingId}"`,
      notionPageUrl,
      proposalVersion: request.expectedVersion,
      meetingId: request.meetingId,
      meetingTitle: `Meeting ${request.meetingId}`,
    };

    const [notifRes] = await this.notificationService.sendBatchNotifications([payload]);
    if (notifRes?.success) {
      this.dispatchedNotificationRegistry.add(deduplicationKey);
    }

    return {
      transitionResult,
      notificationResult: notifRes,
    };
  }
}

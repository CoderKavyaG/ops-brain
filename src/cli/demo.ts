import { NotionApiClient } from "../integrations/notion/client.js";
import { MockExtractionAdapter } from "../pipeline/mock-adapter.js";
import { OpenRouterExtractionAdapter } from "../pipeline/openrouter-adapter.js";
import { OpsBrainWorkflowOrchestrator } from "../workflow/orchestrator.js";
import { ConsoleNotificationAdapter } from "../notifications/notification-service.js";
import {
  luminaTeamDirectory,
  luminaProjectDirectory,
  sampleLuminaMeetingInput,
  sampleLuminaExtractionResult,
} from "../fixtures/d2c-meeting-fixture.js";
import type {
  ActorAuthenticator,
  AuthenticatedActor,
  UntrustedActorContext,
} from "../engine/types.js";

/**
 * Test actor authenticator for the demo simulation.
 * Authorizes Maya Patel (Founder & CEO) as the reviewer.
 */
class DemoActorAuthenticator implements ActorAuthenticator {
  async authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor> {
    if (context.actorId === "usr-maya") {
      return {
        actorId: "usr-maya",
        actorName: "Maya Patel",
        actorEmail: "maya@luminaskincare.com",
        isAuthorizedReviewer: true,
        authMethod: "MOCK_TEST_ADAPTER",
      };
    }
    return {
      actorId: context.actorId ?? "unknown",
      actorName: "Guest Actor",
      isAuthorizedReviewer: false,
      authMethod: "MOCK_TEST_ADAPTER",
    };
  }
}

async function runDemo() {
  console.log("\n================================================================================");
  console.log("       OPS BRAIN — END-TO-END WORKFLOW DEMONSTRATION (MILESTONE 7.4)          ");
  console.log("================================================================================\n");

  const apiKey = process.env.OPENROUTER_API_KEY;
  const useLiveModel = Boolean(apiKey && apiKey.startsWith("sk-or-"));
  const modelName = useLiveModel ? "meta-llama/llama-3.3-70b-instruct" : "Deterministic D2C Extraction Engine (Offline)";

  console.log(`[CONFIG] Provider: ${useLiveModel ? "Live OpenRouter API" : "Simulated Offline Engine"}`);
  console.log(`[CONFIG] Model:    ${modelName}`);
  console.log(`[CONFIG] Brand:    Lumina Skincare (Fictional D2C Organic Beauty)`);
  console.log(`[CONFIG] Meeting:  "${sampleLuminaMeetingInput.title}"\n`);

  // Initialize extractor
  const extractor = useLiveModel
    ? new OpenRouterExtractionAdapter({ apiKey: apiKey!, model: modelName })
    : new MockExtractionAdapter(sampleLuminaExtractionResult);

  // Initialize mock/live Notion client
  const notionToken = process.env.NOTION_TOKEN ?? "mock_notion_secret_token";
  const pageStateMap = new Map<string, { reviewStatus: string; execStatus: string }>();
  const client = new NotionApiClient({
    apiKey: notionToken,
    fetchFn: async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = url.toString();
      const pageIdMatch = urlStr.match(/pages\/([^/?]+)/);
      const pageId = pageIdMatch ? pageIdMatch[1] : "default-page";
      if (!pageStateMap.has(pageId)) {
        pageStateMap.set(pageId, { reviewStatus: "Ready for Approval", execStatus: "Not Started" });
      }
      const state = pageStateMap.get(pageId)!;

      if (init?.method === "PATCH") {
        const body = init.body ? JSON.parse(init.body.toString()) : {};
        if (body.properties?.["Review Status"]?.status?.name) {
          state.reviewStatus = body.properties["Review Status"].status.name;
        }
        if (body.properties?.["Execution Status"]?.status?.name) {
          state.execStatus = body.properties["Execution Status"].status.name;
        }
      }

      return new Response(
        JSON.stringify({
          id: pageId,
          properties: {
            "Review Status": { type: "status", status: { name: state.reviewStatus } },
            "Execution Status": { type: "status", status: { name: state.execStatus } },
            "Proposal Version": { type: "number", number: 1 },
          },
        }),
        { status: 200 }
      );
    },
  });

  const authenticator = new DemoActorAuthenticator();
  const deliveredNotificationCards: string[] = [];
  const notificationAdapter = new ConsoleNotificationAdapter((msg) => {
    deliveredNotificationCards.push(msg);
  });

  const orchestrator = new OpsBrainWorkflowOrchestrator({
    client,
    extractor,
    teamDirectory: luminaTeamDirectory,
    projectDirectory: luminaProjectDirectory,
    tasksDatabaseId: "db-lumina-tasks-101",
    authenticator,
    notificationService: notificationAdapter,
  });

  const result = await orchestrator.runWorkflow({
    directMeetingInput: sampleLuminaMeetingInput,
    tasksDatabaseId: "db-lumina-tasks-101",
    dryRun: true, // Use simulated preview for write-back
    simulationMode: true,
    autoApproveForDemo: {
      actorId: "usr-maya",
      actorName: "Maya Patel (Founder & CEO)",
    },
    autoActivateForDemo: true,
    notifyActivated: true,
  });

  console.log("--------------------------------------------------------------------------------");
  console.log(">> STAGE 1 & 2: INGESTION, EXTRACTION & ENTITY RESOLUTION");
  console.log("--------------------------------------------------------------------------------");
  console.log(`[ORCHESTRATOR] Workflow Run ID:   ${result.runId}`);
  console.log(`[ORCHESTRATOR] Overall Status:    ${result.status}`);
  console.log(`[ORCHESTRATOR] Meeting ID:        ${result.meetingId}`);
  console.log(`[ORCHESTRATOR] Source Version:    v${result.sourceVersion}`);
  console.log(`[ORCHESTRATOR] Execution Time:    ${result.observability.durationMs}ms\n`);

  console.log("--------------------------------------------------------------------------------");
  console.log(">> STAGE 3: EXTRACTED PROPOSALS & VALIDATION AUDIT");
  console.log("--------------------------------------------------------------------------------");
  console.log(`Total Extracted:        ${result.extraction.totalProposals}`);
  console.log(`Ready for Approval:     ${result.extraction.readyForApproval}`);
  console.log(`Needs Clarification:    ${result.extraction.needsClarification}\n`);

  result.extraction.proposals.forEach((p, idx) => {
    const statusIcon = p.reviewStatus === "READY_FOR_APPROVAL" ? "✓ READY" : "⚠️ NEEDS CLARIFICATION";
    console.log(`[${p.id}] ${p.title} (${statusIcon})`);
    console.log(`      Owner:        ${p.owner.resolvedMemberId ? `${p.owner.resolvedMemberId} (status: ${p.owner.status})` : `UNRESOLVED mention: "${p.owner.rawMention}"`}`);
    console.log(`      Due Date:     ${p.dueDate.resolvedDate ?? `UNSET (raw: "${p.dueDate.rawExpression}")`}`);
    console.log(`      Project:      ${p.project.resolvedProjectId ?? `UNRESOLVED mention: "${p.project.rawMention}"`}`);
    console.log(`      Conditional:  ${p.isConditional ? "YES (Contingent on external event)" : "NO"}`);
    if (p.dependencies.relationships.length > 0) {
      p.dependencies.relationships.forEach((dep) => {
        console.log(`      Dependency:   ${dep.relationshipType} -> target: "${dep.targetTaskId ?? dep.rawReference}" (${dep.resolutionStatus})`);
      });
    }
    if (p.clarificationReasons.length > 0) {
      console.log(`      Clarification Reasons:`);
      p.clarificationReasons.forEach((r) => console.log(`        - ${r}`));
    }
    console.log(`      Evidence:     "${p.evidence.sourceQuote}"\n`);
  });

  if (result.extraction.graph) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> DEPENDENCY GRAPH VALIDATION");
    console.log("--------------------------------------------------------------------------------");
    const topo = result.extraction.graph.topologicalOrder
      ? result.extraction.graph.topologicalOrder.join(" -> ")
      : "None";
    console.log(`Graph Topological Order: [${topo}]`);
    console.log(`Has Cycles:              ${result.extraction.graph.hasCycles ? "YES" : "NO"}`);
    console.log(`Approval Ready:          ${result.extraction.graph.isApprovalReady ? "YES" : "NO"}\n`);
  }

  if (result.writeBack) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> STAGE 4: [SIMULATION] NOTION WRITE-BACK PREVIEW");
    console.log("--------------------------------------------------------------------------------");
    console.log(`Tasks Database:    ${result.writeBack.databaseId}`);
    console.log(`Proposals Created: ${result.writeBack.created}`);
    result.writeBack.proposals.forEach((p) => {
      console.log(`  - [${p.proposalId}] -> ${p.pageUrl} (status: ${p.status})`);
    });
    console.log();
  }

  if (result.approval) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> STAGE 5: [SIMULATION] HUMAN APPROVAL SIMULATION");
    console.log("--------------------------------------------------------------------------------");
    console.log(`Authorized Reviewer: Maya Patel (usr-maya)`);
    console.log(`Approved Proposals:  ${result.approval.approvedCount}`);
    console.log(`Rejected/Deferred:   ${result.approval.rejectedCount}`);
    result.approval.results.forEach((r) => {
      console.log(`  - Proposal ${r.proposalId}: ${r.previousState} -> ${r.newState} (success: ${r.success})`);
    });
    console.log();
  }

  if (result.activation) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> STAGE 6: [SIMULATION] SEPARATE TASK ACTIVATION");
    console.log("--------------------------------------------------------------------------------");
    console.log(`Activated Tasks: ${result.activation.activatedCount}`);
    result.activation.results.forEach((r) => {
      console.log(`  - Proposal ${r.proposalId}: ${r.previousState} -> ${r.newState} (Execution Status: In Progress)`);
    });
    console.log();
  }

  if (result.notifications) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> STAGE 7: [SIMULATION] NOTIFICATION DISPATCH (ACTIVATED TASKS ONLY)");
    console.log("--------------------------------------------------------------------------------");
    console.log(`Dispatched Notifications: ${result.notifications.dispatchedCount}`);
    if (deliveredNotificationCards.length > 0) {
      console.log();
      deliveredNotificationCards.forEach((card) => {
        console.log(card);
        console.log();
      });
    }
    console.log("(Note: Unapproved, rejected, and ambiguous proposals were safely suppressed from notification.)\n");
  }

  console.log("--------------------------------------------------------------------------------");
  console.log("[AUDIT NOTICE] SIMULATION & HUMAN-IN-THE-LOOP SAFETY GUARANTEE:");
  console.log(" - This run executed in explicit SIMULATION MODE (simulationMode: true, dryRun: true).");
  console.log(" - In production, normal meeting ingestion STOPS after writing task proposals to Notion");
  console.log("   with status 'Ready for Approval'.");
  console.log(" - Tasks can NEVER be auto-approved or activated without explicit human actions.");
  console.log(" - Notifications are strictly blocked until both human approval and activation complete.");
  console.log(" - No real Notion pages were mutated and no real Slack messages were sent.");
  console.log("--------------------------------------------------------------------------------\n");

  console.log("================================================================================");
  console.log("                 DEMONSTRATION COMPLETED SUCCESSFULLY                           ");
  console.log("================================================================================\n");
}

runDemo().catch((err) => {
  console.error("Demo failed with fatal error:", err);
  process.exit(1);
});

import fs from "fs";
import path from "path";
import { NotionApiClient } from "../src/integrations/notion/client.js";
import { NotionMeetingIngester } from "../src/integrations/notion/meeting-ingester.js";
import { NotionTaskWriter } from "../src/integrations/notion/task-writer.js";
import { StateTransitionEngine } from "../src/engine/state-transition-engine.js";
import { TasksSchemaInspector } from "../src/integrations/notion/schema-mapper.js";
import { OpenRouterExtractionAdapter } from "../src/pipeline/openrouter-adapter.js";
import { MockExtractionAdapter } from "../src/pipeline/mock-adapter.js";
import { runMeetingPipeline } from "../src/pipeline/pipeline-orchestrator.js";
import { luminaTeamDirectory, luminaProjectDirectory } from "../src/fixtures/d2c-meeting-fixture.js";
import type { TeamMember } from "../src/contracts/input.js";
import type { ActorAuthenticator, UntrustedActorContext, AuthenticatedActor } from "../src/engine/types.js";

function loadEnv(): {
  token: string;
  tasksDbId: string;
  meetingsDbId?: string;
  openRouterApiKey?: string;
  openRouterModel?: string;
} {
  const envPath = path.resolve(process.cwd(), ".env");
  const env: Record<string, string> = {};

  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, "utf-8").split("\n");
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const [k, ...v] = line.split("=");
      const key = k.trim();
      const val = v.join("=").trim().replace(/^["']|["']$/g, "");
      if (key) env[key] = val;
    }
  }

  return {
    token: process.env.NOTION_TOKEN || env.NOTION_TOKEN || "",
    tasksDbId: process.env.NOTION_TASKS_DATABASE_ID || env.NOTION_TASKS_DATABASE_ID || "",
    meetingsDbId: process.env.NOTION_MEETINGS_DATABASE_ID || env.NOTION_MEETINGS_DATABASE_ID || "",
    openRouterApiKey: process.env.OPENROUTER_API_KEY || env.OPENROUTER_API_KEY || "",
    openRouterModel: process.env.OPENROUTER_MODEL || env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct",
  };
}

class DemoAuthenticator implements ActorAuthenticator {
  async authenticate(context: UntrustedActorContext): Promise<AuthenticatedActor> {
    return {
      actorId: context.actorId || "usr-kavya",
      actorName: "Kavya Goel",
      isAuthorizedReviewer: true,
      authMethod: "DEMO_VERIFIED_SESSION",
    };
  }
}

function cleanId(id: string): string {
  return id.replace(/-/g, "").toLowerCase();
}

function toUrl(id: string): string {
  return `https://www.notion.so/${cleanId(id)}`;
}

export async function runLiveDependencyDemo(): Promise<void> {
  console.log("\n================================================================================");
  console.log("   OPS BRAIN — MILESTONE 8.3: LIVE NOTION DEPENDENCY INTEGRITY DEMONSTRATION    ");
  console.log("================================================================================\n");

  const env = loadEnv();
  if (!env.token) {
    console.error("[FATAL] NOTION_TOKEN is not configured in .env. Halting.");
    process.exit(1);
  }
  if (!env.tasksDbId) {
    console.error("[FATAL] NOTION_TASKS_DATABASE_ID is not configured in .env. Halting.");
    process.exit(1);
  }

  const client = new NotionApiClient({ apiKey: env.token });

  // 1. Locate Meetings Database
  console.log(">> STEP 1: RESOLVING NOTION DATABASES");
  let meetingsDbId = env.meetingsDbId ? cleanId(env.meetingsDbId) : "";

  if (!meetingsDbId) {
    console.log("[DISCOVERY] NOTION_MEETINGS_DATABASE_ID not in .env, searching workspace...");
    const searchRes = await client.search({ page_size: 100 });
    const meetingsMatch = searchRes.results.find(
      (item: any) =>
        item.object === "database" &&
        item.title?.[0]?.plain_text?.toLowerCase().includes("meetings")
    );
    if (meetingsMatch) {
      meetingsDbId = cleanId(meetingsMatch.id);
      console.log(`[DISCOVERY] Discovered Meetings database: ${toUrl(meetingsDbId)}`);
    } else {
      // Fallback to known Meetings DB ID from workspace setup
      meetingsDbId = "41e17b1995ed814a8664ea16a7d8568b";
      console.log(`[RESOLVE] Using default Meetings database: ${toUrl(meetingsDbId)}`);
    }
  } else {
    console.log(`[RESOLVE] Using Meetings database from configuration: ${toUrl(meetingsDbId)}`);
  }

  const tasksDbId = cleanId(env.tasksDbId);
  console.log(`[RESOLVE] Using Tasks database from configuration:    ${toUrl(tasksDbId)}\n`);

  // 2. Discover workspace users to construct directory
  let workspaceUsers: Array<{ id: string; name?: string; email?: string }> = [];
  try {
    const userList = await client.listUsers();
    workspaceUsers = userList.results
      .filter((u) => u.type === "person")
      .map((u) => ({ id: u.id, name: u.name, email: u.person?.email }));
  } catch {
    // Restricted or fallback
  }

  const teamDirectory: TeamMember[] = [...luminaTeamDirectory];
  for (const wu of workspaceUsers) {
    if (wu.name && !teamDirectory.some((m) => m.name.toLowerCase() === wu.name!.toLowerCase())) {
      teamDirectory.push({
        id: wu.id,
        name: wu.name,
        email: wu.email ?? `${wu.id}@notion.internal`,
        role: "Team Member",
        aliases: [wu.name, wu.name.split(" ")[0]],
      });
    }
  }

  const resolveNotionUserId = (memberId: string): string | undefined => {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(memberId)) {
      return memberId;
    }
    const match = workspaceUsers.find(
      (u) =>
        u.id === memberId ||
        (u.name && teamDirectory.find((m) => m.id === memberId)?.name.toLowerCase() === u.name.toLowerCase())
    );
    return match?.id;
  };

  // 3. Create Fresh Meeting Page with Artifact Dependency Lifecycle
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 2: CREATING FRESH NOTION MEETING NOTE (ZERO MODIFICATION TO OLD PROPOSALS)");
  console.log("--------------------------------------------------------------------------------");

  const timestampIso = new Date().toISOString().slice(0, 19).replace("T", " ");
  const meetingTitle = `Q4 Photography & Landing Alignment (${timestampIso})`;

  const meetingPage = await client.createPage({
    parent: { type: "database_id", database_id: meetingsDbId },
    properties: {
      Name: {
        title: [{ type: "text", text: { content: meetingTitle } }],
      },
      "Meeting Date": {
        date: { start: "2026-11-20" },
      },
      Source: {
        select: { name: "Manual Notes" },
      },
    },
    children: [
      {
        object: "block",
        type: "heading_1",
        heading_1: {
          rich_text: [{ type: "text", text: { content: "Action items:" } }],
        },
      },
      {
        object: "block",
        type: "numbered_list_item",
        numbered_list_item: {
          rich_text: [{ type: "text", text: { content: "Rohan will prepare the product photography brief by 23 November 2026." } }],
        },
      },
      {
        object: "block",
        type: "numbered_list_item",
        numbered_list_item: {
          rich_text: [{ type: "text", text: { content: "Kavya will review and approve the photography brief by 24 November 2026." } }],
        },
      },
      {
        object: "block",
        type: "numbered_list_item",
        numbered_list_item: {
          rich_text: [{ type: "text", text: { content: "Rohan will prepare the landing page content by 26 November 2026, provided the photography brief is approved." } }],
        },
      },
      {
        object: "block",
        type: "heading_2",
        heading_2: {
          rich_text: [{ type: "text", text: { content: "Summary:" } }],
        },
      },
      {
        object: "block",
        type: "paragraph",
        paragraph: {
          rich_text: [{
            type: "text",
            text: { content: "Product photography brief is the critical path. Landing page copy directly depends on the photography brief being approved." },
          }],
        },
      },
    ],
  });

  const liveMeetingId = cleanId(meetingPage.id);
  console.log(`[MEETING CREATED] Title: "${meetingTitle}"`);
  console.log(`[MEETING CREATED] URL:   ${toUrl(liveMeetingId)}\n`);

  // 4. Ingest Meeting Notes from Notion
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 3: INGESTING MEETING NOTES FROM NOTION API");
  console.log("--------------------------------------------------------------------------------");

  const ingester = new NotionMeetingIngester({ client });
  const ingestionResult = await ingester.ingestMeeting(liveMeetingId);

  if (!ingestionResult.meetingInput) {
    console.error(`[ERROR] Failed to ingest meeting: ${ingestionResult.status}`);
    process.exit(1);
  }

  const meetingInput = ingestionResult.meetingInput;
  console.log(`[INGESTION] Retrieved Title:      "${meetingInput.title}"`);
  console.log(`[INGESTION] Retrieved Characters: ${meetingInput.content.length} chars\n`);

  // 5. Run Extraction & Inference Pipeline
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 4: EXTRACTION, DETERMINISTIC INFERENCE & DEPENDENCY VALIDATION");
  console.log("--------------------------------------------------------------------------------");

  const useLiveModel = Boolean(env.openRouterApiKey && env.openRouterApiKey.startsWith("sk-or-"));
  const extractor = useLiveModel
    ? new OpenRouterExtractionAdapter({ apiKey: env.openRouterApiKey!, model: env.openRouterModel! })
    : new MockExtractionAdapter({
        rawTasks: [
          {
            rawId: "task-1",
            title: "Prepare the product photography brief",
            description: "Rohan will prepare the product photography brief",
            rawOwner: "Rohan",
            rawDueDate: "23 November 2026",
            rawProject: "Holiday Launch",
            dependencies: [],
            evidenceQuote: "Rohan will prepare the product photography brief by 23 November 2026.",
            confidence: "HIGH",
          },
          {
            rawId: "task-2",
            title: "Review and approve the photography brief",
            description: "Kavya will review and approve the photography brief",
            rawOwner: "Kavya",
            rawDueDate: "24 November 2026",
            rawProject: "Holiday Launch",
            dependencies: [], // No explicit dependency stated in text
            evidenceQuote: "Kavya will review and approve the photography brief by 24 November 2026.",
            confidence: "HIGH",
          },
          {
            rawId: "task-3",
            title: "Prepare the landing page content",
            description: "Rohan will prepare the landing page content provided the photography brief is approved",
            rawOwner: "Rohan",
            rawDueDate: "26 November 2026",
            rawProject: "Holiday Launch",
            dependencies: [
              {
                rawReference: "Review and approve the photography brief",
                evidenceQuote: "provided the photography brief is approved",
                relationshipType: "DEPENDS_ON",
              },
            ],
            evidenceQuote: "Rohan will prepare the landing page content by 26 November 2026, provided the photography brief is approved.",
            confidence: "HIGH",
          },
        ],
        meetingSummary: "Photography brief preparation and approval precedes landing page content.",
        decisions: ["Photography brief must be approved before landing page is finalized"],
        issuesOrRisks: [],
        openQuestions: [],
      });

  console.log(`[PIPELINE] Model Provider: ${useLiveModel ? `OpenRouter (${env.openRouterModel})` : "Deterministic Adapter"}`);

  const pipelineResult = await runMeetingPipeline({
    meeting: meetingInput,
    extractor,
    teamDirectory,
    projectDirectory: luminaProjectDirectory,
    nowIso: new Date().toISOString(),
    pipelineRunId: `notion-dep-run-${Date.now()}`,
  });

  console.log(`[PIPELINE] Extracted Proposals: ${pipelineResult.proposals.length}`);
  for (const p of pipelineResult.proposals) {
    console.log(`  • [${p.id}] "${p.title}"`);
    console.log(`    Owner: ${p.owner.resolvedMemberId ?? p.owner.rawMention} | Due: ${p.dueDate.resolvedDate ?? p.dueDate.rawExpression}`);
    if (p.dependencies.relationships.length > 0) {
      for (const d of p.dependencies.relationships) {
        console.log(`    Dependency: [${d.provenance}] -> "${d.targetTaskId ?? d.rawReference}" (${d.relationshipType})`);
        if (d.inferenceReason) {
          console.log(`      Reason: ${d.inferenceReason}`);
        }
      }
    } else {
      console.log(`    Dependency: None`);
    }
  }
  console.log();

  // 6. Two-Pass Notion Proposal & Relation Write-Back
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 5: TWO-PASS NOTION PROPOSAL CREATION & RELATION WRITE-BACK");
  console.log("--------------------------------------------------------------------------------");

  const taskWriter = new NotionTaskWriter({
    client,
    resolveNotionUserId,
  });

  const batchWrite = await taskWriter.writeProposalBatch({
    proposals: pipelineResult.proposals,
    meetingId: liveMeetingId,
    databaseId: tasksDbId,
    sourceMeetingUrl: ingestionResult.sourcePageUrl,
    proposalVersion: 1,
  });

  console.log(`[BATCH WRITE] Results:`);
  console.log(`  • Proposals Created:          ${batchWrite.created}`);
  console.log(`  • Notion Relations Linked:    ${batchWrite.relationsLinked}`);
  console.log(`  • Relations Skipped (Idem):   ${batchWrite.relationsSkippedDuplicate}`);
  console.log(`  • Failed Writes:              ${batchWrite.failed}`);
  console.log(`  • Failed Relations:           ${batchWrite.relationsFailed}\n`);

  // Map proposal IDs to Notion page IDs
  const pageIdByPropId = new Map<string, string>();
  for (const p of batchWrite.proposals) {
    if (p.pageId) {
      pageIdByPropId.set(p.proposalId, cleanId(p.pageId));
      console.log(`  • ${p.proposalId} -> ${toUrl(p.pageId)}`);
    }
  }
  console.log();

  const p1PageId = pageIdByPropId.get("PROP-1");
  const p2PageId = pageIdByPropId.get("PROP-2");
  const p3PageId = pageIdByPropId.get("PROP-3");

  if (!p1PageId || !p2PageId || !p3PageId) {
    console.error("[FATAL] Could not resolve all three proposal page IDs from Notion response.");
    process.exit(1);
  }

  // 7. Live Inspection of Notion Relation Properties
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 6: VERIFYING LIVE NOTION RELATION PROPERTIES (GET /v1/pages/{id})");
  console.log("--------------------------------------------------------------------------------");

  const [p1Page, p2Page, p3Page] = await Promise.all([
    client.getPage(p1PageId),
    client.getPage(p2PageId),
    client.getPage(p3PageId),
  ]);

  const p1Relations = ((p1Page.properties.Dependencies as any)?.relation || []).map((r: any) => cleanId(r.id));
  const p2Relations = ((p2Page.properties.Dependencies as any)?.relation || []).map((r: any) => cleanId(r.id));
  const p3Relations = ((p3Page.properties.Dependencies as any)?.relation || []).map((r: any) => cleanId(r.id));

  console.log(`[PROP-1 Dependencies]: [${p1Relations.join(", ")}] (Expected: empty)`);
  console.log(`[PROP-2 Dependencies]: [${p2Relations.join(", ")}] (Expected: empty — inferred suggestion NOT auto-linked)`);
  console.log(`[PROP-3 Dependencies]: [${p3Relations.join(", ")}] (Expected: [${p2PageId}] — explicit relation linked)\n`);

  if (p2Relations.length !== 0) {
    console.error("[SAFETY VIOLATION] Inferred dependency on PROP-2 was illegally written to Notion relation property!");
    process.exit(1);
  }

  if (!p3Relations.includes(p2PageId)) {
    console.error(`[RELATION FAILED] Explicit dependency on PROP-3 does not contain PROP-2 (${p2PageId})!`);
    process.exit(1);
  }

  console.log(" [✓] INVARIANT VERIFIED: Inferred dependency was safely kept out of Notion relation property.");
  console.log(" [✓] INVARIANT VERIFIED: Explicit dependency was successfully written to Notion relation property.\n");

  // 8. Exercise Human Confirmation Path
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 7: HUMAN CONFIRMATION PATH (REVIEWER CONFIRMS INFERRED DEPENDENCY)");
  console.log("--------------------------------------------------------------------------------");

  const inspector = new TasksSchemaInspector();
  const dsResponse = await client.getDataSource("41e17b19-95ed-813b-ba14-000b534262af");
  const schemaMapping = inspector.inspectAndResolveMapping(
    "41e17b19-95ed-813b-ba14-000b534262af",
    tasksDbId,
    dsResponse.properties ?? {}
  );

  const transitionEngine = new StateTransitionEngine({
    client,
    authenticator: new DemoAuthenticator(),
    schemaMapping,
  });

  const p2Proposal = pipelineResult.proposals.find((p) => p.id === "PROP-2")!;
  const p2Hash =
    (p2Page.properties["Proposal Hash"] as any)?.rich_text?.[0]?.plain_text ||
    (p2Page.properties["Proposal Hash"] as any)?.rich_text?.[0]?.text?.content;

  console.log(`[APPROVAL] Submitting authorized human approval for PROP-2 (hash: ${p2Hash}) with confirmed dependency on PROP-1 (${p1PageId})...`);

  const approvalResult = await transitionEngine.processApproval({
    proposalId: "PROP-2",
    meetingId: liveMeetingId,
    pageId: p2PageId,
    expectedVersion: 1,
    expectedHash: p2Hash,
    action: "APPROVE",
    actorContext: { actorId: "usr-kavya" },
    confirmedDependencyPageIds: [p1PageId],
  });

  console.log(`[APPROVAL RESULT] Success: ${approvalResult.success}, New State: ${approvalResult.newState}`);
  if (!approvalResult.success) {
    console.error(`[APPROVAL ERROR] ${approvalResult.error}`);
    process.exit(1);
  }

  // Verify PROP-2 in Notion now has PROP-1 linked
  const p2UpdatedPage = await client.getPage(p2PageId);
  const p2UpdatedRelations = ((p2UpdatedPage.properties.Dependencies as any)?.relation || []).map((r: any) => cleanId(r.id));
  console.log(`[PROP-2 POST-APPROVAL Dependencies]: [${p2UpdatedRelations.join(", ")}] (Expected: [${p1PageId}])\n`);

  if (!p2UpdatedRelations.includes(p1PageId)) {
    console.error("[CONFIRMATION FAILED] PROP-2 relation property does not contain confirmed PROP-1 page ID!");
    process.exit(1);
  }
  console.log(" [✓] INVARIANT VERIFIED: Human-confirmed dependency successfully linked to Notion relation property.\n");

  // 9. Verify Idempotency on Second Run
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 8: IDEMPOTENCY VERIFICATION (RE-RUNNING IDENTICAL BATCH)");
  console.log("--------------------------------------------------------------------------------");

  const retryWrite = await taskWriter.writeProposalBatch({
    proposals: pipelineResult.proposals,
    meetingId: liveMeetingId,
    databaseId: tasksDbId,
    sourceMeetingUrl: ingestionResult.sourcePageUrl,
    proposalVersion: 1,
  });

  console.log(`[IDEMPOTENCY RETRY] Proposals Created: ${retryWrite.created} (Expected: 0)`);
  console.log(`[IDEMPOTENCY RETRY] Skipped Duplicate: ${retryWrite.skippedDuplicate} (Expected: 3)`);
  console.log(`[IDEMPOTENCY RETRY] Relations Linked:  ${retryWrite.relationsLinked} (Expected: 0)`);
  console.log(`[IDEMPOTENCY RETRY] Relations Skipped: ${retryWrite.relationsSkippedDuplicate} (Expected: >= 1)\n`);

  if (retryWrite.created !== 0 || retryWrite.relationsLinked !== 0) {
    console.error("[IDEMPOTENCY FAILURE] Duplicate pages or redundant relations were created on retry!");
    process.exit(1);
  }
  console.log(" [✓] INVARIANT VERIFIED: Exact idempotency maintained across retries.\n");

  // 10. Final Verification Summary
  console.log("================================================================================");
  console.log("             MILESTONE 8.3: LIVE DEMONSTRATION COMPLETE & VERIFIED              ");
  console.log("================================================================================");
  console.log(`Live Meeting Note:  ${toUrl(liveMeetingId)}`);
  console.log(`PROP-1 (Prep Brief):  ${toUrl(p1PageId)}`);
  console.log(`  • Review Status:    ${((p1Page.properties["Review Status"] as any)?.select?.name)}`);
  console.log(`  • Dependencies:     [] (None)`);
  console.log(`PROP-2 (Review Brief): ${toUrl(p2PageId)}`);
  console.log(`  • Review Status:    ${((p2UpdatedPage.properties["Review Status"] as any)?.select?.name)}`);
  console.log(`  • Dependencies:     [${toUrl(p1PageId)}] (Confirmed by Reviewer)`);
  console.log(`PROP-3 (Landing Content): ${toUrl(p3PageId)}`);
  console.log(`  • Review Status:    ${((p3Page.properties["Review Status"] as any)?.select?.name)}`);
  console.log(`  • Dependencies:     [${toUrl(p2PageId)}] (Explicit in Notes)`);
  console.log("================================================================================\n");
}

if (process.argv[1] && process.argv[1].endsWith("live-dependency-demo.ts")) {
  runLiveDependencyDemo().catch((err) => {
    console.error("\n[FATAL ERROR] Live dependency demo failed:", err);
    process.exit(1);
  });
}

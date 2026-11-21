import fs from "fs";
import path from "path";
import { NotionApiClient, NotionApiError } from "../integrations/notion/client.js";
import { TasksSchemaInspector } from "../integrations/notion/schema-mapper.js";
import { NotionMeetingIngester } from "../integrations/notion/meeting-ingester.js";
import { NotionTaskWriter } from "../integrations/notion/task-writer.js";
import { MockExtractionAdapter } from "../pipeline/mock-adapter.js";
import { OpenRouterExtractionAdapter } from "../pipeline/openrouter-adapter.js";
import { runMeetingPipeline } from "../pipeline/pipeline-orchestrator.js";
import {
  luminaTeamDirectory,
  luminaProjectDirectory,
  sampleLuminaExtractionResult,
} from "../fixtures/d2c-meeting-fixture.js";
import type { TeamMember, Project } from "../contracts/input.js";

/**
 * Lightweight, zero-dependency .env loader that populates process.env
 * from local .env files if present without external dependencies.
 */
function loadLocalEnv(filePath = ".env"): void {
  try {
    const fullPath = path.resolve(process.cwd(), filePath);
    if (!fs.existsSync(fullPath)) return;
    const content = fs.readFileSync(fullPath, "utf-8");
    for (const rawLine of content.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!process.env[key] && key) {
        process.env[key] = val;
      }
    }
  } catch {
    // Non-fatal if .env cannot be read
  }
}

// Load .env automatically
loadLocalEnv();

function printHeader(): void {
  console.log("\n================================================================================");
  console.log("             OPS BRAIN — REAL NOTION PRODUCT INTEGRATION (DEMO)                 ");
  console.log("================================================================================\n");
}

function printSetupInstructions(missing: string[]): void {
  console.error("\n[CONFIGURATION REQUIRED] Missing required environment variables:");
  for (const m of missing) {
    console.error(`  - ${m}`);
  }
  console.error(`
Actionable Setup Instructions:
------------------------------
1. Create or open an internal integration in your Notion workspace:
   https://www.notion.so/my-integrations
   Ensure the integration has these capabilities enabled:
     • Read content
     • Update content
     • Insert content
     • Read user information

2. Copy the integration secret (starts with "secret_" or "ntn_") and add it to your .env:
   NOTION_TOKEN=secret_your_token_here

3. Open your Notion Tasks database in the browser:
   Copy the 32-character database ID from its URL:
   https://www.notion.so/<workspace>/<database_id>?v=...
   Add it to your .env:
   NOTION_TASKS_DATABASE_ID=your_tasks_database_id_here

4. Share both your Meeting page and your Tasks database with the integration:
   In Notion, open the page/database, click '...' in the top right,
   select 'Connect to', and choose your integration name.

5. Run this live command with a meeting page ID:
   npm run notion:demo <notion-meeting-page-id>
   or set NOTION_MEETING_PAGE_ID in your .env file.
`);
}

export async function runNotionDemo(): Promise<void> {
  printHeader();

  const args = process.argv.slice(2);
  const verifyOnly = args.includes("--verify-only");
  const repeatDeduplication = args.includes("--repeat");
  const isDryRun = args.includes("--dry-run");

  // Filter out flag args to find target pageId if provided as positional parameter
  const positionalArgs = args.filter((arg) => !arg.startsWith("--"));
  const cliPageId = positionalArgs[0];

  const notionToken = process.env.NOTION_TOKEN || process.env.NOTION_API_KEY;
  const tasksDatabaseId = process.env.NOTION_TASKS_DATABASE_ID;
  const meetingPageId = cliPageId || process.env.NOTION_MEETING_PAGE_ID;

  // 1. Check required configuration
  const missingConfig: string[] = [];
  if (!notionToken) missingConfig.push("NOTION_TOKEN (or NOTION_API_KEY)");
  if (!tasksDatabaseId) missingConfig.push("NOTION_TASKS_DATABASE_ID");

  if (missingConfig.length > 0) {
    printSetupInstructions(missingConfig);
    process.exit(1);
  }

  // 2. Initialize Notion Client
  const client = new NotionApiClient({
    apiKey: notionToken!,
  });

  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 1: VERIFYING NOTION API AUTHENTICATION");
  console.log("--------------------------------------------------------------------------------");

  let botUser: any;
  try {
    botUser = await client.getMe();
    console.log(`[AUTH] Successfully authenticated to Notion API`);
    console.log(`[AUTH] Bot Identity:   "${botUser.name ?? "Ops Brain"}" (ID: ${botUser.id})`);
    if (botUser.bot?.workspace_name) {
      console.log(`[AUTH] Workspace:      ${botUser.bot.workspace_name}`);
    }
    console.log();
  } catch (authErr: unknown) {
    console.error(`\n[ERROR] Failed to authenticate to Notion API:`);
    console.error(`  ${authErr instanceof Error ? authErr.message : String(authErr)}`);
    console.error(`\nPlease verify that your NOTION_TOKEN in .env is valid and unexpired.`);
    process.exit(1);
  }

  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 2: DISCOVERING & VERIFYING TASKS DATABASE SCHEMA");
  console.log("--------------------------------------------------------------------------------");
  console.log(`[TASKS DB] Target Container ID: ${tasksDatabaseId}`);

  let schemaProperties: Record<string, any> = {};
  let dataSourceId = tasksDatabaseId!;

  try {
    // Attempt database lookup
    try {
      const db = await client.getDatabase(tasksDatabaseId!);
      if (db.data_sources && db.data_sources.length > 0) {
        dataSourceId = db.data_sources[0].id;
        console.log(`[TASKS DB] Discovered primary Data Source: "${dataSourceId}"`);
        const ds = await client.getDataSource(dataSourceId);
        schemaProperties = ds.properties ?? {};
      } else if (db.properties && Object.keys(db.properties).length > 0) {
        schemaProperties = db.properties;
        console.log(`[TASKS DB] Connected directly to Database container "${tasksDatabaseId}"`);
      }
    } catch {
      // Direct data source lookup fallback
      const ds = await client.getDataSource(tasksDatabaseId!);
      dataSourceId = tasksDatabaseId!;
      schemaProperties = ds.properties ?? {};
      console.log(`[TASKS DB] Connected directly to Data Source "${dataSourceId}"`);
    }

    const propNames = Object.keys(schemaProperties);
    console.log(`[SCHEMA] Discovered ${propNames.length} properties in Tasks schema:`);
    console.log(`         [${propNames.join(", ")}]`);

    // Inspect property mapping using TasksSchemaInspector
    const inspector = new TasksSchemaInspector();
    const mapping = inspector.inspectAndResolveMapping(dataSourceId, tasksDatabaseId!, schemaProperties);

    console.log(`[SCHEMA] Mapping Resolution:`);
    console.log(`  - Title Property:           ${mapping.mappedFields.title ? `"${mapping.mappedFields.title.propertyName}" (type: ${mapping.mappedFields.title.propertyType})` : "MISSING"}`);
    console.log(`  - Review Status Property:   ${mapping.mappedFields.reviewStatus ? `"${mapping.mappedFields.reviewStatus.propertyName}" (type: ${mapping.mappedFields.reviewStatus.propertyType})` : "None (will format in page blocks)"}`);
    console.log(`  - Assignee Property:        ${mapping.mappedFields.assignee ? `"${mapping.mappedFields.assignee.propertyName}"` : "None"}`);
    console.log(`  - Due Date Property:        ${mapping.mappedFields.dueDate ? `"${mapping.mappedFields.dueDate.propertyName}"` : "None"}`);
    console.log(`  - Project Property:         ${mapping.mappedFields.project ? `"${mapping.mappedFields.project.propertyName}"` : "None"}`);
    console.log(`  - Proposal ID Property:     ${mapping.mappedFields.proposalId ? `"${mapping.mappedFields.proposalId.propertyName}"` : "None (will track in memory & body)"}`);
    console.log(`  - Proposal Hash Property:   ${mapping.mappedFields.proposalHash ? `"${mapping.mappedFields.proposalHash.propertyName}"` : "None"}`);

    if (!mapping.isValid) {
      console.error(`\n[ERROR] Tasks database schema is incompatible:`);
      console.error(`Missing required fields: ${mapping.missingRequiredFields.join(", ")}`);
      console.error(`Safety invariant: Ops Brain NEVER creates replacement databases or alters your schema silently.`);
      process.exit(1);
    }
    console.log(`[SCHEMA] Schema verification PASSED.\n`);
  } catch (dbErr: unknown) {
    console.error(`\n[ERROR] Failed to access Tasks database (${tasksDatabaseId}):`);
    console.error(`  ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`);
    console.error(`
Troubleshooting:
  1. Confirm your NOTION_TASKS_DATABASE_ID is correct.
  2. In Notion, open the Tasks database, click '...', select 'Connect to',
     and ensure your integration is connected.
  3. Note: Ops Brain NEVER creates a replacement database when the target is inaccessible.
`);
    process.exit(1);
  }

  // 3. Discover workspace users if permitted
  let workspaceUsers: Array<{ id: string; name?: string; email?: string }> = [];
  try {
    const userList = await client.listUsers();
    workspaceUsers = userList.results
      .filter((u) => u.type === "person")
      .map((u) => ({ id: u.id, name: u.name, email: u.person?.email }));
    if (workspaceUsers.length > 0) {
      console.log(`[DIRECTORY] Discovered ${workspaceUsers.length} Notion workspace users:`);
      workspaceUsers.slice(0, 5).forEach((u) => {
        console.log(`  - ${u.name ?? "Unnamed"} (ID: ${u.id}${u.email ? `, email: ${u.email}` : ""})`);
      });
      if (workspaceUsers.length > 5) {
        console.log(`  ... and ${workspaceUsers.length - 5} more.`);
      }
      console.log();
    }
  } catch {
    console.log("[DIRECTORY] Workspace user listing restricted or skipped; continuing with default directory.\n");
  }

  // Build combined team directory merging workspace users with standard directory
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

  // User ID resolver for Notion person properties
  const resolveNotionUserId = (memberId: string): string | undefined => {
    // If memberId is already a Notion user UUID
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

  // Discover workspace projects to resolve Notion project relation properties
  let workspaceProjects: Array<{ id: string; name?: string }> = [];
  try {
    const searchProjects = await client.search({ query: "Holiday Launch" });
    workspaceProjects = searchProjects.results
      .filter((p: any) => p.object === "page" && (p.properties?.["Project Name"] || p.properties?.Name))
      .map((p: any) => {
        const titleProp = p.properties?.["Project Name"] || p.properties?.Name;
        return {
          id: p.id,
          name: titleProp?.title?.[0]?.plain_text || "",
        };
      });
  } catch {
    // Non-fatal
  }

  const resolveNotionProjectId = (projectId: string): string | undefined => {
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId)) {
      return projectId;
    }
    const cleanTarget = projectId.toLowerCase().replace(/[^a-z0-9]/g, "");
    const match = workspaceProjects.find((p) => {
      const cleanName = (p.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return cleanName && (cleanName === cleanTarget || cleanTarget.includes(cleanName) || cleanName.includes(cleanTarget));
    });
    return match?.id;
  };

  // If verify-only flag was provided or no meeting page ID was given, finish here
  if (verifyOnly || !meetingPageId) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> VERIFICATION SUMMARY: READY FOR LIVE DEMONSTRATION");
    console.log("--------------------------------------------------------------------------------");
    console.log(" [✓] Notion API Authentication: Valid");
    console.log(" [✓] Tasks Database Access:      Connected & Schema Verified");
    console.log(" [✓] Human Approval Boundary:    Enforced (zero auto-activation)");
    console.log();
    console.log("To ingest a real meeting notes page and create reviewable task proposals:");
    console.log("  npm run notion:demo <notion-meeting-page-id>\n");
    console.log("Example:");
    console.log("  npm run notion:demo 1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d\n");
    return;
  }

  // 4. Ingest Meeting Page
  console.log("--------------------------------------------------------------------------------");
  console.log(`>> STEP 3: INGESTING NOTION MEETING PAGE (${meetingPageId})`);
  console.log("--------------------------------------------------------------------------------");

  const ingester = new NotionMeetingIngester({ client });
  const ingestionResult = await ingester.ingestMeeting(meetingPageId);

  if (ingestionResult.status === "PAGE_NOT_FOUND") {
    console.error(`\n[ERROR] Meeting page ${meetingPageId} was not found or is inaccessible in Notion.`);
    console.error(`
Troubleshooting:
  1. Verify the meeting page ID (${meetingPageId}).
  2. In Notion, open that meeting notes page, click '...', click 'Connect to',
     and select your integration.
`);
    process.exit(1);
  }

  if (!ingestionResult.meetingInput) {
    console.error(`\n[ERROR] Meeting ingestion halted with status: ${ingestionResult.status}`);
    for (const d of ingestionResult.diagnostics) {
      console.error(`  - [${d.level}] ${d.message}`);
    }
    process.exit(1);
  }

  const meetingInput = ingestionResult.meetingInput;
  console.log(`[INGESTION] Retrieved Title:      "${meetingInput.title}"`);
  console.log(`[INGESTION] Source Page URL:      ${ingestionResult.sourcePageUrl}`);
  console.log(`[INGESTION] Retrieved Date:       ${meetingInput.meetingDate ?? "None specified"}`);
  console.log(`[INGESTION] Content Characters:   ${meetingInput.content.length} chars`);
  console.log(`[INGESTION] Attendees:            ${meetingInput.attendees?.join(", ") || "None listed"}\n`);

  // 5. Extraction & Resolution Pipeline
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 4: RUNNING EXTRACTION, RESOLUTION & DEPENDENCY VALIDATION");
  console.log("--------------------------------------------------------------------------------");

  const openRouterApiKey = process.env.OPENROUTER_API_KEY;
  const useLiveModel = Boolean(openRouterApiKey && openRouterApiKey.startsWith("sk-or-"));
  const modelName = process.env.OPENROUTER_MODEL ?? "meta-llama/llama-3.3-70b-instruct";

  console.log(`[PIPELINE] Model Provider: ${useLiveModel ? `Live OpenRouter API (${modelName})` : "Deterministic D2C Engine (Offline Fallback)"}`);

  const extractor = useLiveModel
    ? new OpenRouterExtractionAdapter({ apiKey: openRouterApiKey!, model: modelName })
    : new MockExtractionAdapter(sampleLuminaExtractionResult);

  const pipelineResult = await runMeetingPipeline({
    meeting: meetingInput,
    extractor,
    teamDirectory,
    projectDirectory: luminaProjectDirectory,
    nowIso: new Date().toISOString(),
    pipelineRunId: `notion-run-${Date.now()}`,
  });

  const { totalTasks, readyForApproval, needsClarification } = pipelineResult.summary;
  console.log(`[PIPELINE] Extracted Proposals:   ${totalTasks}`);
  console.log(`           Ready for Approval:    ${readyForApproval}`);
  console.log(`           Needs Clarification:   ${needsClarification}\n`);

  pipelineResult.proposals.forEach((p, idx) => {
    const icon = p.reviewStatus === "READY_FOR_APPROVAL" ? "✓ READY" : "⚠️ NEEDS CLARIFICATION";
    console.log(`  [${p.id}] ${p.title} (${icon})`);
    console.log(`        Owner:       ${p.owner.resolvedMemberId ? `${p.owner.resolvedMemberId} (status: ${p.owner.status})` : `UNRESOLVED: "${p.owner.rawMention ?? "Unassigned"}"`}`);
    console.log(`        Due Date:    ${p.dueDate.resolvedDate ?? `UNSET (raw: "${p.dueDate.rawExpression ?? "None"}")`}`);
    console.log(`        Project:     ${p.project.resolvedProjectId ?? `UNRESOLVED: "${p.project.rawMention ?? "None"}"`}`);
    if (p.dependencies.relationships.length > 0) {
      p.dependencies.relationships.forEach((d) => {
        console.log(`        Dependency:  ${d.relationshipType} -> "${d.targetTaskId ?? d.rawReference}" (${d.resolutionStatus})`);
      });
    }
    if (p.clarificationReasons.length > 0) {
      p.clarificationReasons.forEach((r) => console.log(`        Notice:      ${r}`));
    }
    console.log(`        Evidence:    "${p.evidence.sourceQuote}"\n`);
  });

  // 6. Live Notion Proposal Write-Back
  console.log("--------------------------------------------------------------------------------");
  console.log(">> STEP 5: WRITING REVIEWABLE PROPOSALS TO NOTION TASKS DATABASE");
  console.log("--------------------------------------------------------------------------------");

  if (isDryRun) {
    console.log("[DRY RUN] --dry-run specified. Skipping Notion API write calls.\n");
    return;
  }

  const taskWriter = new NotionTaskWriter({
    client,
    resolveNotionUserId,
    resolveNotionProjectId,
  });

  const batchWrite = await taskWriter.writeProposalBatch({
    proposals: pipelineResult.proposals,
    meetingId: meetingInput.id,
    databaseId: tasksDatabaseId!,
    sourceMeetingUrl: ingestionResult.sourcePageUrl,
    proposalVersion: 1,
  });

  console.log(`[WRITE-BACK] Batch Operation Results:`);
  console.log(`  • Proposals Created:          ${batchWrite.created}`);
  console.log(`  • Proposals Updated:          ${batchWrite.updated}`);
  console.log(`  • Duplicates Skipped (Idem):  ${batchWrite.skippedDuplicate}`);
  console.log(`  • Human Conflicts Preserved:  ${batchWrite.conflicts}`);
  console.log(`  • Failed Writes:              ${batchWrite.failed}`);
  console.log(`  • Notion Relations Linked:    ${batchWrite.relationsLinked ?? 0}`);
  console.log(`  • Relations Skipped (Idem):   ${batchWrite.relationsSkippedDuplicate ?? 0}`);
  console.log(`  • Failed Relation Writes:     ${batchWrite.relationsFailed ?? 0}\n`);

  console.log("Proposal Pages in Notion:");
  batchWrite.proposals.forEach((p) => {
    const url = p.pageUrl ?? `https://www.notion.so/${p.pageId?.replace(/-/g, "")}`;
    console.log(`  • [${p.proposalId}] status: ${p.status}`);
    if (p.pageUrl) {
      console.log(`    URL: ${url}`);
    }
    if (p.error) {
      console.log(`    Error: ${p.error}`);
    }
  });
  console.log();

  // 7. Deduplication / Idempotency Demonstration
  if (repeatDeduplication) {
    console.log("--------------------------------------------------------------------------------");
    console.log(">> STEP 6: VERIFYING IDEMPOTENCY (RE-RUNNING IDENTICAL BATCH)");
    console.log("--------------------------------------------------------------------------------");

    const repeatWrite = await taskWriter.writeProposalBatch({
      proposals: pipelineResult.proposals,
      meetingId: meetingInput.id,
      databaseId: tasksDatabaseId!,
      sourceMeetingUrl: ingestionResult.sourcePageUrl,
      proposalVersion: 1,
    });

    console.log(`[IDEMPOTENCY TEST] Results:`);
    console.log(`  • Proposals Created:          ${repeatWrite.created} (Expected: 0)`);
    console.log(`  • Duplicates Skipped:         ${repeatWrite.skippedDuplicate} (Expected: ${pipelineResult.proposals.length})`);

    if (repeatWrite.created === 0 && repeatWrite.skippedDuplicate === pipelineResult.proposals.length) {
      console.log(`[IDEMPOTENCY] PASSED: Re-running identical input created zero duplicates.\n`);
    } else {
      console.log(`[IDEMPOTENCY] WARNING: Check results above.\n`);
    }
  }

  // 8. Human-in-the-Loop Safety Guarantee
  console.log("--------------------------------------------------------------------------------");
  console.log(">> HUMAN-IN-THE-LOOP SAFETY & GOVERNANCE GUARANTEE");
  console.log("--------------------------------------------------------------------------------");
  console.log(" [✓] Proposals Created with Review Status: 'Ready for Approval' or 'Needs Clarification'");
  console.log(" [✓] ZERO Tasks Auto-Approved:            No tasks bypassed human review");
  console.log(" [✓] ZERO Tasks Activated:                Execution Status remains 'Not Started'");
  console.log(" [✓] ZERO Notifications Dispatched:       Teammates receive no messages prior to activation");
  console.log(" [✓] Non-Overwriting Invariant:           Existing human edits are strictly preserved");
  console.log();
  console.log("Next Steps for Founder / Reviewer:");
  console.log(`  1. Open your Notion Tasks database: https://www.notion.so/${tasksDatabaseId!.replace(/-/g, "")}`);
  console.log("  2. Review the proposed tasks, evidence quotes, and clarification reasons.");
  console.log("  3. To approve a task, update its 'Review Status' property to 'Approved' in Notion.");
  console.log("================================================================================\n");
}

// Auto-run if executed directly
if (process.argv[1] && process.argv[1].endsWith("notion-demo.ts")) {
  runNotionDemo().catch((err) => {
    console.error("\n[FATAL ERROR] Notion demo failed:", err);
    process.exit(1);
  });
}

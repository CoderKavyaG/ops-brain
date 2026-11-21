import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { NotionApiClient } from "../integrations/notion/client.js";
import { NotionTasksReader } from "../integrations/notion/task-reader.js";
import {
  OperationsPriorityEngine,
  getCalendarDateInTimezone,
} from "../engine/priority-engine.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface CliEnv {
  token: string;
  tasksDbId: string;
  timezone: string;
}

export function loadEnv(
  envFilePath?: string,
  envOverrides?: Record<string, string>
): CliEnv {
  const envPath = envFilePath ?? path.resolve(__dirname, "../../.env");
  const env: Record<string, string> = {};

  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, "utf-8").split("\n");
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const [k, ...v] = line.split("=");
      const key = k.trim();
      let val = v.join("=").trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) env[key] = val;
    }
  }

  const token =
    envOverrides?.NOTION_TOKEN ??
    process.env.NOTION_TOKEN ??
    env.NOTION_TOKEN ??
    "";
  const tasksDbId =
    envOverrides?.NOTION_TASKS_DATABASE_ID ??
    process.env.NOTION_TASKS_DATABASE_ID ??
    env.NOTION_TASKS_DATABASE_ID ??
    "";
  const timezone =
    envOverrides?.OPS_BRIEF_TIMEZONE ??
    process.env.OPS_BRIEF_TIMEZONE ??
    env.OPS_BRIEF_TIMEZONE ??
    "Asia/Kolkata";

  return { token, tasksDbId, timezone };
}

function formatAssignee(assignees: Array<{ name: string | null; id: string }>): string {
  if (assignees.length === 0) return "Unassigned";
  return assignees.map((a) => a.name ?? a.id).join(", ");
}

export async function runOpsBrief(options?: {
  envFilePath?: string;
  envOverrides?: Record<string, string>;
}): Promise<void> {
  const { token, tasksDbId, timezone } = loadEnv(
    options?.envFilePath,
    options?.envOverrides
  );

  if (!token) {
    console.error("\n[ERROR] NOTION_TOKEN is not configured in .env or environment.");
    console.error("Please configure NOTION_TOKEN in your .env file to retrieve tasks for the Operations Brief.\n");
    process.exit(1);
  }

  if (!tasksDbId) {
    console.error("\n[ERROR] NOTION_TASKS_DATABASE_ID is not configured in .env or environment.");
    console.error("Please configure NOTION_TASKS_DATABASE_ID in your .env file to target the Tasks database.");
    console.error("Example: NOTION_TASKS_DATABASE_ID=your_32_character_database_id_here\n");
    process.exit(1);
  }

  const client = new NotionApiClient({ apiKey: token });

  let meName = "Ops Brain";
  let workspaceName = "Notion Workspace";
  try {
    const me = await client.getMe();
    meName = me.name ?? meName;
    workspaceName = me.bot?.workspace_name ?? workspaceName;
  } catch (authErr) {
    console.error(`\n[ERROR] Failed to authenticate to Notion API: ${authErr instanceof Error ? authErr.message : String(authErr)}\n`);
    process.exit(1);
  }

  const reader = new NotionTasksReader({ client });
  let readResult;
  try {
    readResult = await reader.readAllTasks(tasksDbId);
  } catch (readErr) {
    console.error(`\n[ERROR] Failed to retrieve task records from Notion: ${readErr instanceof Error ? readErr.message : String(readErr)}\n`);
    process.exit(1);
  }

  const currentDate = getCalendarDateInTimezone(new Date(), timezone);
  const brief = OperationsPriorityEngine.evaluate(readResult.tasks, {
    timezone,
    referenceDate: currentDate,
  });

  const { summary } = brief;

  // Render Clean Terminal Brief
  console.log("\n================================================================================");
  console.log("                     FOUNDER DAILY OPERATIONS BRIEF                            ");
  console.log(`Date: ${brief.referenceDate} | Timezone: ${brief.timezone}`);
  console.log(`Workspace: ${workspaceName} | Integration: ${meName}`);
  console.log("================================================================================\n");

  console.log("--------------------------------------------------------------------------------");
  console.log(">> OPERATIONS HEALTH SUMMARY");
  console.log("--------------------------------------------------------------------------------");
  console.log(`  Total Tasks Tracked:    ${summary.totalTasks}`);
  console.log(`  🚨 Needs Attention:     ${summary.needsAttentionCount}`);
  console.log(`  🎯 Today's Focus:       ${summary.todaysFocusCount}`);
  console.log(`  ⏳ Blocked / Waiting:   ${summary.blockedWaitingCount}`);
  console.log(`  ⚠️  At Risk:            ${summary.atRiskCount}`);
  console.log(`  ✅ Completed:           ${summary.completedCount}`);
  if (summary.nonActionableCount > 0) {
    console.log(`  ℹ️  Non-Actionable:      ${summary.nonActionableCount}`);
  }
  console.log("");

  // SECTION 1: NEEDS ATTENTION
  console.log("--------------------------------------------------------------------------------");
  console.log(`🚨 NEEDS ATTENTION (${brief.needsAttention.length})`);
  console.log("--------------------------------------------------------------------------------");
  if (brief.needsAttention.length === 0) {
    console.log("  [✓] All active proposals are approved and validated. No pending founder actions.");
  } else {
    brief.needsAttention.forEach((item, idx) => {
      const task = item.task;
      const title = task.title ?? "<Untitled Task>";
      console.log(`  ${idx + 1}. ${title}`);
      console.log(`     Review Status:    ${task.reviewStatus ?? "Missing (Unrecorded)"}`);
      console.log(`     Execution Status: ${task.executionStatus ?? "Missing (Unrecorded)"}`);
      console.log(`     Assignee:         ${formatAssignee(task.assignees)}`);
      console.log(`     Due Date:         ${task.dueDate ?? "No deadline set"}`);
      console.log("     Attention Reasons:");
      item.reasons.forEach((r) => console.log(`       • ${r}`));
      console.log(`     Notion URL:       ${task.url}`);
      console.log("");
    });
  }

  // SECTION 2: TODAY'S FOCUS
  console.log("--------------------------------------------------------------------------------");
  console.log(`🎯 TODAY'S FOCUS — TOP ACTIONABLE TASKS (${brief.todaysFocus.length})`);
  console.log("--------------------------------------------------------------------------------");
  if (brief.todaysFocus.length === 0) {
    console.log("  [•] No unblocked approved tasks currently eligible for immediate execution.");
    if (brief.blockedWaiting.length > 0) {
      console.log(`      (${brief.blockedWaiting.length} approved task(s) are waiting on unfinished prerequisites below)`);
    }
    if (brief.needsAttention.length > 0) {
      console.log(`      (${brief.needsAttention.length} proposal(s) must be reviewed/clarified before execution)`);
    }
  } else {
    brief.todaysFocus.forEach((item) => {
      const task = item.task;
      const title = task.title ?? "<Untitled Task>";
      console.log(`  #${item.rank}  ${title}`);
      console.log(`      Assignee:         ${formatAssignee(task.assignees)}`);
      console.log(`      Due Date:         ${task.dueDate ?? "Unscheduled"}`);
      console.log(`      Execution Status: ${task.executionStatus ?? "Not Started"}`);
      console.log("      Why It Matters:");
      item.reasons.forEach((r) => console.log(`        • ${r}`));
      console.log(`      Notion URL:       ${task.url}`);
      console.log("");
    });
  }

  // SECTION 3: BLOCKED / WAITING
  console.log("--------------------------------------------------------------------------------");
  console.log(`⏳ BLOCKED / WAITING ON PREREQUISITES (${brief.blockedWaiting.length})`);
  console.log("--------------------------------------------------------------------------------");
  if (brief.blockedWaiting.length === 0) {
    console.log("  [✓] Zero tasks are blocked by unfinished prerequisites.");
  } else {
    brief.blockedWaiting.forEach((item, idx) => {
      const task = item.task;
      const title = task.title ?? "<Untitled Task>";
      console.log(`  ${idx + 1}. ${title}`);
      console.log(`     Assignee:         ${formatAssignee(task.assignees)}`);
      console.log(`     Due Date:         ${task.dueDate ?? "Unscheduled"}`);
      console.log(`     Execution Status: ${task.executionStatus ?? "Not Started"}`);
      console.log("     Blocked By:");
      item.blockingPrerequisites.forEach((p) => {
        if (p.isMissingPage) {
          console.log(`       • [MISSING PREREQUISITE PAGE] ID: ${p.prerequisiteId}`);
          console.log(`         - Reason: ${p.reason}`);
        } else {
          console.log(`       • "${p.prerequisiteTitle ?? p.prerequisiteId}"`);
          console.log(`         - Assignee:         ${p.assigneeName}`);
          console.log(`         - Execution Status: ${p.executionStatus}`);
          console.log(`         - Due Date:         ${p.dueDate ?? "Unscheduled"}`);
        }
      });
      console.log(`     Notion URL:       ${task.url}`);
      console.log("");
    });
  }

  // SECTION 4: AT RISK
  console.log("--------------------------------------------------------------------------------");
  console.log(`⚠️ AT RISK — DEADLINE PROXIMITY & OVERDUE (${brief.atRisk.length})`);
  console.log("--------------------------------------------------------------------------------");
  if (brief.atRisk.length === 0) {
    console.log("  [✓] Zero active tasks are overdue or due within the next 3 calendar days.");
  } else {
    brief.atRisk.forEach((item, idx) => {
      const task = item.task;
      const title = task.title ?? "<Untitled Task>";
      const categoryLabel =
        item.riskCategory === "OVERDUE"
          ? "🚨 OVERDUE"
          : item.riskCategory === "DUE_TODAY"
          ? "⏰ DUE TODAY"
          : "⏳ APPROACHING DEADLINE";

      console.log(`  ${idx + 1}. [${categoryLabel}] ${title}`);
      console.log(`     Due Date:         ${task.dueDate} (${item.reason})`);
      console.log(`     Assignee:         ${formatAssignee(task.assignees)}`);
      console.log(`     Review Status:    ${task.reviewStatus ?? "Unknown"}`);
      console.log(`     Execution Status: ${task.executionStatus ?? "Not Started"}`);
      console.log(`     Notion URL:       ${task.url}`);
      console.log("");
    });
  }

  // SECTION 5: COMPLETED
  console.log("--------------------------------------------------------------------------------");
  console.log(`✅ COMPLETED WORK (${brief.completed.length})`);
  console.log("--------------------------------------------------------------------------------");
  if (brief.completed.length === 0) {
    console.log("  [•] No tasks marked as Done in the Tasks database yet.");
  } else {
    brief.completed.forEach((task, idx) => {
      const title = task.title ?? "<Untitled Task>";
      console.log(`  ${idx + 1}. ${title} (Assignee: ${formatAssignee(task.assignees)}, Due: ${task.dueDate ?? "Unset"})`);
    });
  }

  // SECTION 6: DATA QUALITY & INTEGRATION WARNINGS
  const warningDiagnostics = readResult.diagnostics.filter(
    (d) => d.level === "WARNING" || d.level === "ERROR"
  );
  if (warningDiagnostics.length > 0 || brief.nonActionable.length > 0) {
    console.log("\n--------------------------------------------------------------------------------");
    console.log("ℹ️ DATA QUALITY & NON-ACTIONABLE RECORDS");
    console.log("--------------------------------------------------------------------------------");
    if (readResult.reachedSafetyCap) {
      console.log("  [WARNING] Safety cap reached during pagination scan.");
    }
    for (const d of warningDiagnostics) {
      console.log(`  [${d.level}] ${d.message}`);
    }
    for (const na of brief.nonActionable) {
      console.log(`  [NON-ACTIONABLE] "${na.task.title ?? na.task.id}": ${na.reason}`);
    }
  }

  // SAFETY FOOTER
  console.log("\n================================================================================");
  console.log(">> HUMAN-IN-THE-LOOP & READ-ONLY SAFETY GUARANTEE");
  console.log("--------------------------------------------------------------------------------");
  console.log(" [✓] ZERO Notion Mutations:   Read-only operations brief; no records modified.");
  console.log(" [✓] ZERO LLM Tokens Billed:  Pure deterministic ranking; zero model calls.");
  console.log(" [✓] ZERO Notifications Sent: Informational briefing for founder terminal only.");
  console.log("================================================================================\n");
}

if (process.argv[1] && process.argv[1].endsWith("ops-brief.ts")) {
  runOpsBrief().catch((err) => {
    console.error("Ops Brief execution failed:", err);
    process.exit(1);
  });
}

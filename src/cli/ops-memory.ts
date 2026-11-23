#!/usr/bin/env node
/**
 * Ops Brain — Persistent Operational Memory Inspection CLI
 *
 * Inspects canonical tasks, task history, people, decisions, and blocked work.
 */

import path from "path";
import fs from "fs";
import { createStorageEngine } from "../storage/database.js";
import { OperationalMemory } from "../storage/operational-memory.js";
import { OperationalContextService } from "../services/operational-context.js";

async function main() {
  const args = process.argv.slice(2);
  let dbArg = ".state/ops-brain.sqlite";
  let mode = "tasks";
  let targetId: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--db" && args[i + 1]) {
      dbArg = args[++i];
    } else if (a === "--task" && args[i + 1]) {
      mode = "task";
      targetId = args[++i];
    } else if (a === "--tasks" || a === "tasks") {
      mode = "tasks";
    } else if (a === "--people" || a === "people") {
      mode = "people";
    } else if (a === "--decisions" || a === "decisions") {
      mode = "decisions";
    } else if (a === "--blocked" || a === "blocked") {
      mode = "blocked";
    }
  }

  const dbPath =
    dbArg === ":memory:"
      ? ":memory:"
      : path.isAbsolute(dbArg)
      ? dbArg
      : path.resolve(process.cwd(), dbArg);

  console.log(`\n================================================================`);
  console.log(`       OPS BRAIN — PERSISTENT OPERATIONAL MEMORY INSPECTOR`);
  console.log(`================================================================\n`);
  console.log(`[TARGET DATABASE] ${dbPath}`);
  console.log(`[INSPECTION MODE] ${mode.toUpperCase()}`);

  if (dbArg !== ":memory:" && !fs.existsSync(dbPath)) {
    console.log(`[INFO] Database file does not exist at '${dbPath}'. Operational memory is empty.`);
    process.exit(0);
  }

  const engine = createStorageEngine({ dbPath });
  const memory = new OperationalMemory(engine);
  const context = new OperationalContextService(memory);

  try {
    if (mode === "task" && targetId) {
      const task = memory.getCanonicalTaskById(targetId);
      if (!task) {
        console.log(`[NOT FOUND] Canonical task '${targetId}' not found.`);
        process.exit(0);
      }

      console.log(`\n[CANONICAL TASK DETAILS]`);
      console.log(`ID:           ${task.id}`);
      console.log(`Title:        ${task.title}`);
      console.log(`Status:       ${task.status} (Review: ${task.reviewStatus})`);
      console.log(`Owner:        ${task.primaryOwnerId ?? "Unassigned"}`);
      console.log(`Project:      ${task.projectId ?? "Unassigned"}`);
      console.log(`Due Date:     ${task.dueDate ?? "Unset"}`);
      console.log(`Version:      v${task.version}`);
      console.log(`Fingerprint:  ${task.canonicalFingerprint}`);
      console.log(`First Seen:   ${task.firstObservedAt} (Meeting: ${task.firstObservedMeetingId})`);
      console.log(`Last Seen:    ${task.lastObservedAt} (Meeting: ${task.lastObservedMeetingId})`);

      const statusExpl = context.getWhyTaskHasStatus(task.id);
      console.log(`\n[STATUS EXPLANATION]`);
      console.log(statusExpl.explanation);

      const history = memory.getTaskHistory(task.id);
      console.log(`\n[TASK CHANGE HISTORY] (${history.length} events)`);
      for (const h of history) {
        console.log(` - [${h.createdAt}] ${h.changeType} (${h.fieldName ?? ""}): "${h.oldValue ?? ""}" -> "${h.newValue ?? ""}" [Meeting: ${h.sourceMeetingId ?? "N/A"}]`);
      }

      const dependents = context.getTasksDependentOn(task.id);
      if (dependents.length > 0) {
        console.log(`\n[DOWNSTREAM DEPENDENT TASKS] (${dependents.length} tasks)`);
        for (const dep of dependents) {
          console.log(` - ${dep.id}: ${dep.title} (${dep.status})`);
        }
      }
    } else if (mode === "people") {
      const people = memory.getAllPeople();
      console.log(`\n[REGISTERED IDENTITIES] (${people.length} people)\n`);
      for (const p of people) {
        console.log(`- ${p.displayName} [ID: ${p.id}]`);
        console.log(`  Email:   ${p.primaryEmail ?? "N/A"}`);
        console.log(`  Role:    ${p.role ?? "N/A"}`);
        console.log(`  Aliases: [${p.aliases.join(", ")}]`);
        console.log(`  Status:  ${p.status}`);
      }

      const mappings = memory.getAllIdentityMappings();
      if (mappings.length > 0) {
        console.log(`\n[EXPLICIT IDENTITY MAPPINGS] (${mappings.length} mappings)`);
        for (const m of mappings) {
          console.log(`  "${m.rawMention}" -> ${m.canonicalPersonId} (${m.source}, confidence: ${m.confidence})`);
        }
      }
    } else if (mode === "decisions") {
      const decisions = memory.getAllDecisions();
      console.log(`\n[ORGANIZATIONAL DECISIONS] (${decisions.length} decisions)\n`);
      for (const d of decisions) {
        console.log(`- [${d.id}] (${d.status}) "${d.decisionText}"`);
        console.log(`  Meeting: ${d.sourceMeetingId} | Date: ${d.decisionDate ?? "N/A"}`);
        console.log(`  Evidence: "${d.evidenceQuote}"`);
        if (d.supersededById) {
          console.log(`  Superseded By: ${d.supersededById}`);
        }
        if (d.conflictWithId) {
          console.log(`  Conflicts With: ${d.conflictWithId}`);
        }
      }
    } else if (mode === "blocked") {
      const blocked = context.getBlockedTasks();
      console.log(`\n[BLOCKED TASKS] (${blocked.length} tasks)\n`);
      for (const t of blocked) {
        const blockerOwners = context.getBlockerOwner(t.id);
        const ownerNames = blockerOwners.map((o) => o.owner?.name ?? "unassigned").join(", ");
        console.log(`- [${t.id}] ${t.title} (Status: ${t.status})`);
        console.log(`  Owner: ${t.primaryOwnerId ?? "Unassigned"} | Blocked by owner(s): ${ownerNames}`);
      }
    } else {
      // Default: list tasks
      const tasks = memory.getAllCanonicalTasks();
      console.log(`\n[CANONICAL TASKS] (${tasks.length} tasks)\n`);
      for (const t of tasks) {
        console.log(`- [${t.id}] ${t.title}`);
        console.log(`  Status: ${t.status} | Priority: ${t.priority} | Owner: ${t.primaryOwnerId ?? "Unassigned"} | Due: ${t.dueDate ?? "Unset"}`);
      }
    }
  } finally {
    if (engine.isOpen) {
      engine.close();
    }
  }
}

main().catch((err) => {
  console.error("[FATAL] Memory inspection failed:", err);
  process.exit(1);
});

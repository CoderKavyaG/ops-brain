#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { createStorageEngine } from "../storage/database.js";
import { OperationalMemory } from "../storage/operational-memory.js";
import { RiskRepository } from "../storage/risk-repository.js";
import { OperationalRiskEngine } from "../engine/risk-engine.js";
import { RiskSnapshotService } from "../services/risk-snapshot-service.js";
import { BriefingEngine } from "../services/briefing-engine.js";

const DEFAULT_DB_PATH = path.resolve(process.cwd(), ".state", "ops-brain.sqlite");

function printHelp(): void {
  console.log(`
Ops Brain — Operational Risk Engine & Briefings CLI (TASK-M2.2)

Usage:
  npm run ops:risk -- [options]

Inspection Commands:
  --snapshot         Display full operational risk snapshot and severity breakdown
  --critical         Display active CRITICAL and HIGH severity risks
  --blocked          Display blocked tasks, blocker age, and prerequisites
  --cascades         Display root bottleneck cascades threatening multiple deliverables
  --stale            Display stale commitments with no recent confirmation
  --unowned          Display active deliverables with ownership gaps
  --decisions        Display conflicting or superseded decision risks
  --goals            Display strategic goal drift and blocked outcomes
  --briefing         Generate and display the full proactive operational briefing
  --delta            Display what changed since the last generated briefing

Human Lifecycle Actions:
  --acknowledge <id> [--by <name>]              Acknowledge an active risk
  --mitigate <id> --owner <id> --notes <text>   Assign mitigation owner and notes
  --resolve <id> [--reason <text>]              Mark a risk as resolved
  --dismiss <id> --reason <text> [--by <name>]  Dismiss a false positive with reason

Configuration:
  --db <path>        Custom SQLite database path (default: .state/ops-brain.sqlite)
  --as-of <date>     Evaluation timestamp (ISO format, default: current time)
  --help             Show this help guide
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.length === 0) {
    printHelp();
    return;
  }

  let dbPath = DEFAULT_DB_PATH;
  const dbIdx = args.indexOf("--db");
  if (dbIdx !== -1 && args[dbIdx + 1]) {
    dbPath = path.resolve(process.cwd(), args[dbIdx + 1]);
  }

  let asOfDate = new Date().toISOString();
  const asOfIdx = args.indexOf("--as-of");
  if (asOfIdx !== -1 && args[asOfIdx + 1]) {
    asOfDate = args[asOfIdx + 1];
  }

  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const storage = createStorageEngine({ dbPath });
  const memory = new OperationalMemory(storage);
  const riskRepo = new RiskRepository(storage.db);
  const riskEngine = new OperationalRiskEngine(memory, riskRepo);
  const snapshotService = new RiskSnapshotService(riskEngine, riskRepo);
  const briefingEngine = new BriefingEngine(riskRepo, memory);

  console.log(`\n================================================================`);
  console.log(`       OPS BRAIN — OPERATIONAL RISK INTELLIGENCE & BRIEFINGS      `);
  console.log(`================================================================`);
  console.log(`[DATABASE] ${dbPath}`);
  console.log(`[AS OF]    ${asOfDate}`);

  // Handle Lifecycle Actions
  const ackIdx = args.indexOf("--acknowledge");
  if (ackIdx !== -1 && args[ackIdx + 1]) {
    const riskId = args[ackIdx + 1];
    const by = args.includes("--by") ? args[args.indexOf("--by") + 1] : "Operator";
    const updated = riskRepo.acknowledgeRisk(riskId, by);
    console.log(`\n[ACKNOWLEDGED] Risk '${riskId}' acknowledged by ${by}. Status is now ${updated.status}.`);
    storage.close();
    return;
  }

  const resolveIdx = args.indexOf("--resolve");
  if (resolveIdx !== -1 && args[resolveIdx + 1]) {
    const riskId = args[resolveIdx + 1];
    const reason = args.includes("--reason") ? args[args.indexOf("--reason") + 1] : "Resolved by human operator";
    const updated = riskRepo.resolveRisk(riskId, reason, "Operator");
    console.log(`\n[RESOLVED] Risk '${riskId}' marked resolved. Status is now ${updated.status}.`);
    storage.close();
    return;
  }

  const dismissIdx = args.indexOf("--dismiss");
  if (dismissIdx !== -1 && args[dismissIdx + 1]) {
    const riskId = args[dismissIdx + 1];
    const reasonIdx = args.indexOf("--reason");
    if (reasonIdx === -1 || !args[reasonIdx + 1]) {
      console.error(`Error: --dismiss requires --reason <text>`);
      process.exit(1);
    }
    const reason = args[reasonIdx + 1];
    const by = args.includes("--by") ? args[args.indexOf("--by") + 1] : "Operator";
    const updated = riskRepo.dismissRisk(riskId, reason, by);
    console.log(`\n[DISMISSED] Risk '${riskId}' dismissed by ${by}. Status: ${updated.status}. Reason: "${reason}"`);
    storage.close();
    return;
  }

  // Handle Inspection / Briefing Commands
  if (args.includes("--briefing")) {
    const snapshot = snapshotService.generateSnapshot(asOfDate);
    const briefing = briefingEngine.generateBriefing(snapshot);
    console.log(`\n${briefing.markdown}\n`);
    storage.close();
    return;
  }

  const snapshot = snapshotService.generateSnapshot(asOfDate);

  if (args.includes("--snapshot")) {
    console.log(`\n--- RISK SNAPSHOT SUMMARY ---`);
    console.log(`Total Active Risks: ${snapshot.totalRisks}`);
    console.log(`Critical:           ${snapshot.countsBySeverity.CRITICAL}`);
    console.log(`High:               ${snapshot.countsBySeverity.HIGH}`);
    console.log(`Medium:             ${snapshot.countsBySeverity.MEDIUM}`);
    console.log(`Low:                ${snapshot.countsBySeverity.LOW}`);
    console.log(`\nBreakdown by Type:`);
    for (const [type, count] of Object.entries(snapshot.countsByType)) {
      console.log(`  - ${type.padEnd(22)}: ${count}`);
    }
  }

  if (args.includes("--critical")) {
    console.log(`\n--- CRITICAL & HIGH SEVERITY RISKS (${snapshot.criticalRisks.length + snapshot.highRisks.length}) ---`);
    const list = [...snapshot.criticalRisks, ...snapshot.highRisks];
    if (list.length === 0) {
      console.log(`None! Operational health is clear of high/critical failures.`);
    } else {
      for (const r of list) {
        console.log(`\n[${r.severity}] ${r.riskType} (ID: ${r.id}, score: ${r.score})`);
        console.log(`  Explanation: ${r.explanation}`);
        console.log(`  Impact:      ${r.impactSummary}`);
        console.log(`  Action:      ${r.recommendedAction}`);
      }
    }
  }

  if (args.includes("--blocked") || args.includes("--cascades")) {
    console.log(`\n--- BLOCKER CASCADES & BOTTLENECK RISKS (${snapshot.blockerCascades.length}) ---`);
    for (const c of snapshot.blockerCascades) {
      console.log(`\n[CASCADE] ${c.explanation}`);
      console.log(`  Affected Deliverables (${c.affectedTaskIds.length}): ${c.affectedTaskIds.join(", ")}`);
      console.log(`  Recommended Action: ${c.recommendedAction}`);
    }
  }

  if (args.includes("--stale")) {
    console.log(`\n--- STALE COMMITMENTS (${snapshot.staleCommitments.length}) ---`);
    for (const s of snapshot.staleCommitments) {
      console.log(`- [${s.severity}] ${s.explanation}`);
    }
  }

  if (args.includes("--unowned")) {
    console.log(`\n--- OWNERSHIP GAPS (${snapshot.unownedTasks.length}) ---`);
    for (const u of snapshot.unownedTasks) {
      console.log(`- [${u.severity}] ${u.explanation}`);
    }
  }

  if (args.includes("--decisions")) {
    console.log(`\n--- DECISION CONFLICTS (${snapshot.decisionConflicts.length}) ---`);
    for (const d of snapshot.decisionConflicts) {
      console.log(`- [${d.severity}] ${d.explanation}`);
    }
  }

  if (args.includes("--goals")) {
    console.log(`\n--- STRATEGIC GOAL DRIFT (${snapshot.goalDrifts.length}) ---`);
    for (const g of snapshot.goalDrifts) {
      console.log(`- [${g.severity}] ${g.explanation}`);
    }
  }

  if (args.includes("--delta")) {
    const briefing = briefingEngine.generateBriefing(snapshot);
    if (!briefing.delta) {
      console.log(`\nNo prior briefing snapshot found for delta comparison.`);
    } else {
      console.log(`\n--- WHAT CHANGED SINCE PRIOR BRIEFING ---`);
      console.log(`Net Risk Change: ${briefing.delta.netRiskCountChange >= 0 ? "+" : ""}${briefing.delta.netRiskCountChange}`);
      console.log(`New Risks:       ${briefing.delta.newRisks.length}`);
      console.log(`Resolved:        ${briefing.delta.resolvedRisks.length}`);
      console.log(`Escalated:       ${briefing.delta.escalatedRisks.length}`);
    }
  }

  console.log(`\n================================================================\n`);
  storage.close();
}

main().catch((err) => {
  console.error("Ops Risk CLI failed with error:", err);
  process.exit(1);
});

import path from "path";
import { DatabaseSync } from "node:sqlite";
import { StorageEngine } from "../storage/database.js";
import { runMigrations } from "../storage/migration-runner.js";
import { CoordinationRepository } from "../storage/coordination-repository.js";
import { RiskRepository } from "../storage/risk-repository.js";
import { OperationalMemory } from "../storage/operational-memory.js";
import { NotificationOutbox } from "../notifications/outbox.js";
import { ConsoleNotificationAdapter } from "../notifications/notification-service.js";
import { NotificationPolicyEngine } from "../engine/notification-policy-engine.js";
import { ProactiveDispatchService } from "../services/proactive-dispatch-service.js";
import { ScheduledDigestService } from "../services/scheduled-digest-service.js";
import { EscalationEngine } from "../engine/escalation-engine.js";
import { MitigationService } from "../services/mitigation-service.js";

async function main() {
  const args = process.argv.slice(2);
  const dbPath = process.env.OPS_BRAIN_DB_PATH || path.join(process.cwd(), ".state", "ops-brain.sqlite");

  console.log("================================================================");
  console.log("   OPS BRAIN — PROACTIVE NOTIFICATIONS & COORDINATION CLI      ");
  console.log("================================================================");
  console.log(`[DATABASE] ${dbPath}`);

  const storage = new StorageEngine({ dbPath });
  const rawDb = storage.db;

  const coordinationRepo = new CoordinationRepository(storage);
  const riskRepo = new RiskRepository(storage.db);
  const operationalMemory = new OperationalMemory(storage);
  const outbox = new NotificationOutbox(storage);
  const consoleAdapter = new ConsoleNotificationAdapter();
  const policyEngine = new NotificationPolicyEngine({}, coordinationRepo, operationalMemory);
  const dispatchService = new ProactiveDispatchService(coordinationRepo, outbox, consoleAdapter);
  const digestService = new ScheduledDigestService(coordinationRepo, riskRepo, policyEngine.getConfig());
  const escalationEngine = new EscalationEngine(coordinationRepo, riskRepo, operationalMemory, policyEngine.getConfig());
  const mitigationService = new MitigationService(coordinationRepo);

  if (args.includes("--policies")) {
    console.log("\n--- NOTIFICATION POLICY CONFIGURATION ---");
    console.log(JSON.stringify(policyEngine.getConfig(), null, 2));
    return;
  }

  if (args.includes("--pending")) {
    const pending = coordinationRepo.getNotifications({ status: "PENDING_APPROVAL" });
    console.log(`\n--- PENDING NOTIFICATIONS (${pending.length}) ---`);
    if (pending.length === 0) {
      console.log("No notifications awaiting human approval.");
    } else {
      for (const p of pending) {
        console.log(`\n[ID: ${p.id}] ${p.severity} | Event: ${p.eventType} | Recipient: ${p.recipientId}`);
        console.log(`Title: ${p.title}`);
        console.log(`Message:\n${p.messageText}`);
      }
    }
    return;
  }

  if (args.includes("--digest")) {
    console.log("\n--- GENERATING OPERATIONAL DIGEST ---");
    const res = await digestService.generateDigest({ force: true });
    if (res.generated && res.notification) {
      console.log(`Digest generated successfully! Notification ID: ${res.notification.id}`);
      console.log(`\n${res.notification.messageText}`);
    } else {
      console.log(`Digest skipped: ${res.reason}`);
    }
    return;
  }

  if (args.includes("--outbox")) {
    const dispatches = outbox.getAllDispatches();
    console.log(`\n--- NOTIFICATION OUTBOX (${dispatches.length} records) ---`);
    for (const d of dispatches) {
      console.log(`[${d.status}] ${d.dispatchKey} -> Recipient: ${d.recipientId} | Attempts: ${d.attemptCount}/${d.maxAttempts}`);
      if (d.errorMessage) console.log(`  Error: ${d.errorMessage}`);
    }
    return;
  }

  if (args.includes("--escalations")) {
    const stmt = rawDb.prepare("SELECT * FROM risk_escalations ORDER BY escalated_at DESC;");
    const rows = stmt.all() as any[];
    console.log(`\n--- ESCALATION HISTORY (${rows.length} records) ---`);
    for (const r of rows) {
      console.log(`[Level ${r.escalation_level}] Risk: ${r.risk_id} -> ${r.recipient_id} at ${r.escalated_at}`);
      console.log(`  Reason: ${r.reason}`);
    }
    return;
  }

  if (args.includes("--mitigations")) {
    const mitigations = mitigationService.getProposals();
    console.log(`\n--- MITIGATION PROPOSALS (${mitigations.length}) ---`);
    for (const m of mitigations) {
      console.log(`\n[ID: ${m.id}] ${m.approvalStatus} | Action: ${m.actionType} | Target: ${m.targetEntityType}:${m.targetEntityId}`);
      console.log(`Proposed: ${m.proposedAction}`);
      console.log(`Rationale: ${m.rationale}`);
      console.log(`Impact: ${m.expectedImpact}`);
    }
    return;
  }

  const approveIdx = args.indexOf("--approve");
  if (approveIdx !== -1 && args[approveIdx + 1]) {
    const id = args[approveIdx + 1];
    const res = coordinationRepo.approveNotification(id, "cli-operator");
    if (res.success) {
      console.log(`Notification ${id} approved! Ready for dispatch.`);
    } else {
      console.error(`Approval failed: ${res.error}`);
    }
    return;
  }

  const rejectIdx = args.indexOf("--reject");
  if (rejectIdx !== -1 && args[rejectIdx + 1]) {
    const id = args[rejectIdx + 1];
    const res = coordinationRepo.rejectNotification(id, "cli-operator", "Rejected via CLI");
    if (res.success) {
      console.log(`Notification ${id} rejected.`);
    } else {
      console.error(`Rejection failed: ${res.error}`);
    }
    return;
  }

  if (args.includes("--dispatch")) {
    console.log("\n--- DISPATCHING APPROVED NOTIFICATIONS ---");
    const res = await dispatchService.dispatchApproved();
    console.log(`Attempted: ${res.attempted} | Dispatched: ${res.dispatched} | Suppressed: ${res.suppressed} | Failed: ${res.failed}`);
    return;
  }

  const ackNotifIdx = args.indexOf("--ack-notification");
  if (ackNotifIdx !== -1 && args[ackNotifIdx + 1]) {
    const notifId = args[ackNotifIdx + 1];
    const ack = coordinationRepo.recordAcknowledgement({
      notificationId: notifId,
      actorId: "cli-operator",
      comment: "Acknowledged via CLI",
    });
    console.log(`Notification ${notifId} acknowledged by ${ack.actorId}. (Acknowledgement ID: ${ack.id})`);
    return;
  }

  const ackRiskIdx = args.indexOf("--ack-risk");
  if (ackRiskIdx !== -1 && args[ackRiskIdx + 1]) {
    const riskId = args[ackRiskIdx + 1];
    const ack = coordinationRepo.recordAcknowledgement({
      riskId,
      actorId: "cli-operator",
      comment: "Acknowledged via CLI",
    });
    console.log(`Risk ${riskId} acknowledged by ${ack.actorId}. (Acknowledgement ID: ${ack.id})`);
    return;
  }

  if (args.includes("--escalate")) {
    console.log("\n--- RUNNING ESCALATION EVALUATION ---");
    const res = escalationEngine.evaluateEscalations();
    console.log(`Evaluated: ${res.evaluatedCount} | Escalated: ${res.escalatedCount} | Suppressed: ${res.suppressedCount}`);
    for (const esc of res.escalations) {
      if (esc.notification) {
        console.log(`  [ESCALATED L${esc.level}] Risk: ${esc.riskId} -> Recipient: ${esc.recipientId}`);
      } else if (esc.suppressedReason) {
        console.log(`  [SUPPRESSED L${esc.level}] Risk: ${esc.riskId} -> ${esc.suppressedReason}`);
      }
    }
    return;
  }

  const proposeMitIdx = args.indexOf("--propose-mitigation");
  if (proposeMitIdx !== -1 && args[proposeMitIdx + 1]) {
    const riskId = args[proposeMitIdx + 1];
    const risk = riskRepo.getRiskById(riskId);
    if (!risk) {
      console.error(`Risk ${riskId} not found.`);
      return;
    }
    const prop = mitigationService.proposeMitigationFromRisk(risk);
    console.log(`Mitigation proposal created! ID: ${prop.id}`);
    console.log(`Action: ${prop.actionType} — ${prop.proposedAction}`);
    return;
  }

  const appMitIdx = args.indexOf("--approve-mitigation");
  if (appMitIdx !== -1 && args[appMitIdx + 1]) {
    const id = args[appMitIdx + 1];
    const res = mitigationService.approveMitigation(id, "cli-operator");
    if (res.success) {
      console.log(`Mitigation proposal ${id} approved by human reviewer.`);
    } else {
      console.error(`Approval failed: ${res.error}`);
    }
    return;
  }

  // Default overview
  console.log("\nUsage:");
  console.log("  npm run ops:notify -- --pending           Inspect notifications pending human approval");
  console.log("  npm run ops:notify -- --digest            Generate daily operational digest");
  console.log("  npm run ops:notify -- --outbox            Inspect durable outbox dispatches");
  console.log("  npm run ops:notify -- --escalations       Inspect risk escalation history");
  console.log("  npm run ops:notify -- --mitigations       Inspect mitigation proposals");
  console.log("  npm run ops:notify -- --policies          Show notification policy configuration");
  console.log("  npm run ops:notify -- --approve <id>      Approve notification for dispatch");
  console.log("  npm run ops:notify -- --reject <id>       Reject notification");
  console.log("  npm run ops:notify -- --dispatch          Dispatch all approved notifications");
  console.log("  npm run ops:notify -- --ack-notification <id>  Acknowledge notification receipt");
  console.log("  npm run ops:notify -- --ack-risk <id>          Acknowledge operational risk");
  console.log("  npm run ops:notify -- --escalate          Evaluate active risks for escalation");
  console.log("  npm run ops:notify -- --propose-mitigation <riskId>  Propose mitigation for risk");
  console.log("  npm run ops:notify -- --approve-mitigation <id>      Approve mitigation proposal");
}

main().catch((err) => {
  console.error("FATAL CLI ERROR:", err);
  process.exit(1);
});

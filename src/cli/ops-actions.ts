import path from "path";
import { StorageEngine } from "../storage/database.js";
import { ActionRepository } from "../storage/action-repository.js";
import { OperationalMemory } from "../storage/operational-memory.js";
import { RiskRepository } from "../storage/risk-repository.js";
import { AuditLedger } from "../storage/audit-ledger.js";
import { MockNotionActionAdapter } from "../integrations/notion/action-adapter.js";
import { ActionProposalService } from "../services/action-proposal-service.js";
import { ActionExecutionService } from "../services/action-execution-service.js";
import { ActionReconciliationService } from "../services/action-reconciliation-service.js";

async function main() {
  const args = process.argv.slice(2);
  const dbPath =
    process.env.OPS_BRAIN_DB_PATH ||
    path.join(process.cwd(), ".state", "ops-brain.sqlite");

  console.log("================================================================");
  console.log("   OPS BRAIN — CLOSED-LOOP ACTION EXECUTION & VERIFICATION CLI ");
  console.log("================================================================");
  console.log(`[DATABASE] ${dbPath}`);

  const storage = new StorageEngine({ dbPath });
  const actionRepo = new ActionRepository(storage);
  const opMemory = new OperationalMemory(storage);
  const riskRepo = new RiskRepository(storage.db);
  const auditLedger = new AuditLedger(storage);

  // Default to mock adapter for safe CLI operation
  const adapter = new MockNotionActionAdapter();
  const proposalService = new ActionProposalService(
    actionRepo,
    opMemory,
    riskRepo,
    adapter,
    auditLedger
  );
  const executionService = new ActionExecutionService(
    actionRepo,
    opMemory,
    riskRepo,
    adapter,
    auditLedger
  );
  const reconciliationService = new ActionReconciliationService(
    actionRepo,
    opMemory,
    adapter,
    auditLedger
  );

  if (args.includes("--list")) {
    const actions = actionRepo.getActions();
    console.log(`\n--- ALL OPERATIONAL ACTIONS (${actions.length}) ---`);
    if (actions.length === 0) {
      console.log("No actions recorded in repository.");
    } else {
      for (const a of actions) {
        console.log(
          `[ID: ${a.id}] ${a.actionType} | Target: ${a.externalPageId} | Status: ${a.status} | Execution: ${a.executionStatus} | Verification: ${a.verificationStatus}`
        );
        console.log(`  Rationale: ${a.rationale}`);
      }
    }
    return;
  }

  if (args.includes("--pending")) {
    const pending = actionRepo.getActions({ status: "PROPOSED" });
    console.log(`\n--- PENDING ACTION PROPOSALS (${pending.length}) ---`);
    if (pending.length === 0) {
      console.log("No actions awaiting human review.");
    } else {
      for (const a of pending) {
        console.log(`\n[ID: ${a.id}] ${a.actionType} | Target: ${a.externalPageId}`);
        console.log(`Rationale: ${a.rationale}`);
        console.log(`Proposed Change: ${JSON.stringify(a.proposedState)}`);
      }
    }
    return;
  }

  const inspectIdx = args.indexOf("--inspect");
  if (inspectIdx !== -1 && args[inspectIdx + 1]) {
    const actionId = args[inspectIdx + 1];
    const action = actionRepo.getAction(actionId);
    if (!action) {
      console.error(`Action not found: ${actionId}`);
      process.exit(1);
    }
    console.log(`\n--- ACTION DETAILS: ${action.id} ---`);
    console.log(JSON.stringify(action, null, 2));
    return;
  }

  const previewIdx = args.indexOf("--preview");
  if (previewIdx !== -1 && args[previewIdx + 1]) {
    const actionId = args[previewIdx + 1];
    const action = actionRepo.getAction(actionId);
    if (!action) {
      console.error(`Action not found: ${actionId}`);
      process.exit(1);
    }
    console.log(`\n--- READ-ONLY ACTION PREVIEW: ${action.id} ---`);
    console.log(`Action Type:     ${action.actionType}`);
    console.log(`Target Page ID:  ${action.externalPageId}`);
    console.log(`Target Property: ${action.targetProperty}`);
    console.log(`Approval Status: ${action.status}`);
    console.log(`\nBEFORE STATE:\n${JSON.stringify(action.beforeState, null, 2)}`);
    console.log(`\nPROPOSED STATE:\n${JSON.stringify(action.proposedState, null, 2)}`);
    return;
  }

  const approveIdx = args.indexOf("--approve");
  if (approveIdx !== -1 && args[approveIdx + 1]) {
    const actionId = args[approveIdx + 1];
    const res = executionService.approveProposal(actionId, "CLI_HUMAN_OPERATOR");
    if (res.success) {
      console.log(`[SUCCESS] Action ${actionId} approved by CLI_HUMAN_OPERATOR.`);
    } else {
      console.error(`[ERROR] Approval failed: ${res.error}`);
    }
    return;
  }

  const rejectIdx = args.indexOf("--reject");
  if (rejectIdx !== -1 && args[rejectIdx + 1]) {
    const actionId = args[rejectIdx + 1];
    const reason = args[rejectIdx + 2] ?? "Rejected via CLI";
    const res = executionService.rejectProposal(actionId, "CLI_HUMAN_OPERATOR", reason);
    if (res.success) {
      console.log(`[SUCCESS] Action ${actionId} rejected. Reason: ${reason}`);
    } else {
      console.error(`[ERROR] Rejection failed: ${res.error}`);
    }
    return;
  }

  const executeIdx = args.indexOf("--execute");
  if (executeIdx !== -1 && args[executeIdx + 1]) {
    const actionId = args[executeIdx + 1];
    console.log(`[EXECUTION] Executing approved action ${actionId}...`);
    const res = await executionService.executeAction(actionId, {
      actorId: "CLI_HUMAN_OPERATOR",
    });
    if (res.success) {
      console.log(`[SUCCESS] Action executed and verified! Status: ${res.status}`);
      console.log(`Verification Evidence: ${JSON.stringify(res.verificationEvidence)}`);
    } else {
      console.error(`[ERROR] Execution halted: ${res.error} (Status: ${res.status})`);
    }
    return;
  }

  const reconcileIdx = args.indexOf("--reconcile");
  if (reconcileIdx !== -1 && args[reconcileIdx + 1]) {
    const actionId = args[reconcileIdx + 1];
    const res = await reconciliationService.reconcileAction(actionId);
    console.log(`\n--- RECONCILIATION RESULT FOR ${actionId} ---`);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (args.includes("--history")) {
    const actions = actionRepo.getActions();
    console.log(`\n--- EXECUTION ATTEMPT HISTORY ---`);
    let totalAttempts = 0;
    for (const a of actions) {
      const attempts = actionRepo.getExecutionAttempts(a.id);
      if (attempts.length > 0) {
        totalAttempts += attempts.length;
        console.log(`\n[ACTION: ${a.id}] ${a.actionType} (${attempts.length} attempts)`);
        for (const att of attempts) {
          console.log(
            `  Attempt #${att.attemptNumber} | Status: ${att.status} | Started: ${att.startedAt}`
          );
          if (att.errorMessage) {
            console.log(`    Error: ${att.errorMessage}`);
          }
        }
      }
    }
    if (totalAttempts === 0) {
      console.log("No execution attempts recorded.");
    }
    return;
  }

  // Help text
  console.log("\nUSAGE:");
  console.log("  npm run ops:actions -- --list");
  console.log("  npm run ops:actions -- --pending");
  console.log("  npm run ops:actions -- --inspect <actionId>");
  console.log("  npm run ops:actions -- --preview <actionId>");
  console.log("  npm run ops:actions -- --approve <actionId>");
  console.log("  npm run ops:actions -- --reject <actionId> [reason]");
  console.log("  npm run ops:actions -- --execute <actionId>");
  console.log("  npm run ops:actions -- --reconcile <actionId>");
  console.log("  npm run ops:actions -- --history");
}

main().catch((err) => {
  console.error("CLI Execution failed:", err);
  process.exit(1);
});

import path from "path";
import { StorageEngine } from "../storage/database.js";
import { SlackInteractionRepository } from "../storage/slack-interaction-repository.js";
import { SlackAuthorizer } from "../integrations/slack/authorizer.js";
import {
  type SlackRole,
  type SlackPermission,
  SlackRoleSchema,
  SlackPermissionSchema,
} from "../contracts/slack-interaction.js";

async function main() {
  const args = process.argv.slice(2);
  const dbPath =
    process.env.OPS_BRAIN_DB_PATH ||
    path.join(process.cwd(), ".state", "ops-brain.sqlite");

  console.log("================================================================");
  console.log("   OPS BRAIN — SLACK INTERACTIVE CONTROL PLANE CLI ");
  console.log("================================================================");
  console.log(`[DATABASE] ${dbPath}`);

  const storage = new StorageEngine({ dbPath });
  const interactionRepo = new SlackInteractionRepository(storage);
  const authorizer = new SlackAuthorizer(interactionRepo);

  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(`
Usage:
  npm run ops:slack -- --status
  npm run ops:slack -- --interactions
  npm run ops:slack -- --inspect <interactionId>
  npm run ops:slack -- --actors
  npm run ops:slack -- --authorize <slackUserId> <actorId> <role1,role2...> [workspaceId]
  npm run ops:slack -- --revoke <slackUserId> [workspaceId]
  npm run ops:slack -- --check-auth <slackUserId> <permission> [workspaceId]

Examples:
  npm run ops:slack -- --status
  npm run ops:slack -- --authorize U12345 alice OPERATIONS_LEAD,TASK_OWNER T0001
  npm run ops:slack -- --check-auth U12345 APPROVE_ACTION T0001
  npm run ops:slack -- --interactions
  npm run ops:slack -- --inspect act_01
    `);
    return;
  }

  if (args.includes("--status")) {
    const authorizations = interactionRepo.getAllAuthorizations();
    const activeAuths = authorizations.filter((a) => a.isActive);
    const recent = interactionRepo.getRecentInteractions(100);

    const countsByState: Record<string, number> = {};
    for (const item of recent) {
      countsByState[item.state] = (countsByState[item.state] ?? 0) + 1;
    }

    console.log("\n--- SLACK CONTROL PLANE STATUS ---");
    console.log(`Total Authorizations: ${authorizations.length} (${activeAuths.length} active)`);
    console.log(`Recorded Interactions (last 100): ${recent.length}`);
    console.log("Interactions by State:");
    if (Object.keys(countsByState).length === 0) {
      console.log("  (none)");
    } else {
      for (const [state, count] of Object.entries(countsByState)) {
        console.log(`  - ${state}: ${count}`);
      }
    }
    return;
  }

  if (args.includes("--actors")) {
    const authorizations = interactionRepo.getAllAuthorizations();
    console.log(`\n--- AUTHORIZED SLACK ACTORS (${authorizations.length}) ---`);
    if (authorizations.length === 0) {
      console.log("No authorized Slack actors configured.");
    } else {
      for (const a of authorizations) {
        const status = a.isActive ? "ACTIVE" : "REVOKED";
        console.log(
          `[${status}] Workspace: ${a.workspaceId} | Slack User: ${a.slackUserId} -> Actor: ${a.actorId}`
        );
        console.log(`  Roles: [${a.roles.join(", ")}]`);
        console.log(`  Permissions: [${a.permissions.join(", ")}]`);
        console.log(`  Updated: ${a.updatedAt}`);
      }
    }
    return;
  }

  if (args.includes("--interactions")) {
    const interactions = interactionRepo.getRecentInteractions(50);
    console.log(`\n--- RECENT SLACK INTERACTIONS (${interactions.length}) ---`);
    if (interactions.length === 0) {
      console.log("No interactions recorded.");
    } else {
      for (const inter of interactions) {
        console.log(
          `[ID: ${inter.id}] Action: ${inter.actionId} | Target: ${inter.targetEntityType}:${inter.targetEntityId} | Actor: ${inter.actorId} | State: ${inter.state}`
        );
        console.log(`  Timestamp: ${inter.createdAt} | Workspace: ${inter.workspaceId}`);
        if (inter.errorMessage) {
          console.log(`  Error: ${inter.errorMessage}`);
        }
      }
    }
    return;
  }

  if (args.includes("--inspect")) {
    const idx = args.indexOf("--inspect");
    const interactionId = args[idx + 1];
    if (!interactionId) {
      console.error("Error: --inspect requires an interaction ID.");
      process.exit(1);
    }

    const inter = interactionRepo.getInteraction(interactionId);
    if (!inter) {
      console.log(`Interaction '${interactionId}' not found.`);
      return;
    }

    console.log(`\n--- INTERACTION DETAILS: ${inter.id} ---`);
    console.log(`Action ID:        ${inter.actionId}`);
    console.log(`State:            ${inter.state}`);
    console.log(`Workspace ID:     ${inter.workspaceId}`);
    console.log(`Slack User ID:    ${inter.slackUserId}`);
    console.log(`Actor ID:         ${inter.actorId}`);
    console.log(`Target Type:      ${inter.targetEntityType}`);
    console.log(`Target ID:        ${inter.targetEntityId}`);
    console.log(`Idempotency Key:  ${inter.idempotencyKey}`);
    console.log(`Channel ID:       ${inter.channelId}`);
    console.log(`Message TS:       ${inter.messageTs}`);
    console.log(`Trigger ID:       ${inter.triggerId ?? "(none)"}`);
    console.log(`Created At:       ${inter.createdAt}`);
    console.log(`Processed At:     ${inter.processedAt ?? "(none)"}`);
    if (inter.errorMessage) {
      console.log(`Error Message:    ${inter.errorMessage}`);
    }
    if (inter.responseOutcomeJson) {
      console.log("Response Outcome:");
      console.log(JSON.stringify(inter.responseOutcomeJson, null, 2));
    }
    return;
  }

  if (args.includes("--authorize")) {
    const idx = args.indexOf("--authorize");
    const slackUserId = args[idx + 1]?.trim();
    const actorId = args[idx + 2]?.trim();
    const rolesStr = args[idx + 3]?.trim();
    const workspaceId = args[idx + 4]?.trim() || "default-workspace";

    if (!slackUserId || !actorId || !rolesStr) {
      console.error(
        "Error: --authorize requires <slackUserId> <actorId> <roles> [workspaceId]"
      );
      process.exit(1);
    }

    const rawRoles = rolesStr.split(",").map((r) => r.trim());
    const validRoles: SlackRole[] = [];

    for (const r of rawRoles) {
      const parsed = SlackRoleSchema.safeParse(r);
      if (!parsed.success) {
        console.error(
          `Error: Invalid role '${r}'. Allowed roles are: ${SlackRoleSchema.options.join(", ")}`
        );
        process.exit(1);
      }
      validRoles.push(parsed.data);
    }

    const auth = interactionRepo.authorizeActor({
      workspaceId,
      slackUserId,
      actorId,
      roles: validRoles,
    });

    console.log(
      `Successfully authorized Slack User '${slackUserId}' as Actor '${actorId}' in Workspace '${workspaceId}'.`
    );
    console.log(`Assigned Roles: [${auth.roles.join(", ")}]`);
    console.log(`Resolved Permissions: [${auth.permissions.join(", ")}]`);
    return;
  }

  if (args.includes("--revoke")) {
    const idx = args.indexOf("--revoke");
    const slackUserId = args[idx + 1]?.trim();
    const workspaceId = args[idx + 2]?.trim() || "default-workspace";

    if (!slackUserId) {
      console.error("Error: --revoke requires <slackUserId> [workspaceId]");
      process.exit(1);
    }

    const ok = interactionRepo.revokeAuthorization(workspaceId, slackUserId);
    if (ok) {
      console.log(
        `Successfully revoked authorization for Slack User '${slackUserId}' in Workspace '${workspaceId}'.`
      );
    } else {
      console.log(`Authorization record for '${slackUserId}' not found.`);
    }
    return;
  }

  if (args.includes("--check-auth")) {
    const idx = args.indexOf("--check-auth");
    const slackUserId = args[idx + 1]?.trim();
    const rawPermission = args[idx + 2]?.trim();
    const workspaceId = args[idx + 3]?.trim() || "default-workspace";

    if (!slackUserId || !rawPermission) {
      console.error(
        "Error: --check-auth requires <slackUserId> <permission> [workspaceId]"
      );
      process.exit(1);
    }

    const parsedPermission = SlackPermissionSchema.safeParse(rawPermission);
    if (!parsedPermission.success) {
      console.error(
        `Error: Invalid permission '${rawPermission}'. Allowed permissions are: ${SlackPermissionSchema.options.join(", ")}`
      );
      process.exit(1);
    }

    const permission = parsedPermission.data;
    const permitted = authorizer.hasPermission(workspaceId, slackUserId, permission);
    console.log(
      `Permission Check: User '${slackUserId}' in Workspace '${workspaceId}' has '${permission}'? => ${permitted ? "YES (ALLOWED)" : "NO (DENIED)"}`
    );
    return;
  }

  if (args.includes("--recover-stale")) {
    const idx = args.indexOf("--recover-stale");
    const staleSecStr = args[idx + 1];
    const staleSec = staleSecStr ? parseInt(staleSecStr, 10) : 300;

    const result = interactionRepo.recoverStaleInteractions(staleSec);
    console.log(`\n--- STALE INTERACTION CRASH RECOVERY ---`);
    console.log(`Recovered Stale Interactions: ${result.recoveredCount}`);
    for (const inter of result.interactions) {
      console.log(`  - Interaction ${inter.id}: transitioned to ${inter.state} (${inter.errorMessage})`);
    }
    return;
  }
}

main().catch((err) => {
  console.error("Fatal error in CLI:", err);
  process.exit(1);
});

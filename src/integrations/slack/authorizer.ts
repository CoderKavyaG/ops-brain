import type { SlackInteractionRepository } from "../../storage/slack-interaction-repository.js";
import type {
  SlackPermission,
  SlackRole,
  SlackAuthorizationRecord,
} from "../../contracts/slack-interaction.js";

export interface SlackAuthorizerOptions {
  allowedWorkspaceIds?: string[];
}

export interface ActorResolutionResult {
  isAuthorized: boolean;
  actorId?: string;
  roles?: SlackRole[];
  permissions?: SlackPermission[];
  error?: string;
  record?: SlackAuthorizationRecord;
}

/**
 * Authorization engine for Slack interactive control plane.
 *
 * Rules:
 * 1. Must belong to an allowlisted Slack workspace.
 * 2. Slack user ID must map to an active authorized Ops Brain actor record in SQLite.
 * 3. Never treats presence of Slack user ID as authorization.
 * 4. Granular role-based permissions strictly enforced.
 */
export class SlackAuthorizer {
  private readonly allowedWorkspaces: Set<string>;

  constructor(
    private readonly interactionRepo: SlackInteractionRepository,
    options: SlackAuthorizerOptions = {}
  ) {
    this.allowedWorkspaces = new Set(options.allowedWorkspaceIds ?? []);
  }

  isWorkspaceAllowed(workspaceId: string): boolean {
    if (this.allowedWorkspaces.size === 0) {
      return true; // No workspace filter configured
    }
    return this.allowedWorkspaces.has(workspaceId);
  }

  resolveActor(workspaceId: string, slackUserId: string): ActorResolutionResult {
    if (!this.isWorkspaceAllowed(workspaceId)) {
      return {
        isAuthorized: false,
        error: `Workspace '${workspaceId}' is not authorized to interact with this Ops Brain instance.`,
      };
    }

    const auth = this.interactionRepo.getAuthorization(workspaceId, slackUserId);
    if (!auth) {
      return {
        isAuthorized: false,
        error: "User is not registered or mapped to an authorized Ops Brain actor identity.",
      };
    }

    if (!auth.isActive) {
      return {
        isAuthorized: false,
        error: "User authorization has been revoked or deactivated.",
      };
    }

    return {
      isAuthorized: true,
      actorId: auth.actorId,
      roles: auth.roles,
      permissions: auth.permissions,
      record: auth,
    };
  }

  canPerformAction(
    workspaceId: string,
    slackUserId: string,
    permission: SlackPermission
  ): boolean {
    if (!this.isWorkspaceAllowed(workspaceId)) {
      return false;
    }
    return this.interactionRepo.hasPermission(workspaceId, slackUserId, permission);
  }

  hasPermission(
    workspaceId: string,
    slackUserId: string,
    permission: SlackPermission
  ): boolean {
    return this.canPerformAction(workspaceId, slackUserId, permission);
  }

}

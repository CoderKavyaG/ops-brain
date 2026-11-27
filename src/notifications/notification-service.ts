import type {
  TaskNotificationPayload,
  NotificationResult,
  NotificationService,
} from "./types.js";
import {
  type ISlackApiClient,
  SlackApiClient,
  SlackApiError,
} from "./slack-client.js";
import {
  type SlackUserMappingProvider,
  StaticSlackUserMappingProvider,
} from "./slack-user-mapping.js";
import type { NotificationOutbox } from "./outbox.js";

/**
 * Deterministic console notification adapter for local testing, demo CLI, and observability.
 */
export class ConsoleNotificationAdapter implements NotificationService {
  private readonly sentNotifications: TaskNotificationPayload[] = [];

  constructor(private readonly logger: (msg: string) => void = console.log) {}

  async sendTaskNotification(payload: TaskNotificationPayload): Promise<NotificationResult> {
    const deliveredAt = new Date().toISOString();

    if (!payload.assignedTeammateId) {
      return {
        success: false,
        channel: "CONSOLE",
        recipient: payload.assignedTeammateName ?? "Unassigned",
        deliveredAt,
        statusMessage: "Task lacks a resolved assignee ID; console notification suppressed.",
        error: "UNRESOLVED_ASSIGNEE",
      };
    }

    this.sentNotifications.push(payload);

    const recipient = payload.assignedTeammateName ?? payload.assignedTeammateId;
    const projectDisplay = payload.projectName ?? payload.projectId ?? "None";
    const dateDisplay = payload.dueDate ?? "No deadline set";

    const banner = `[NOTIFICATION DISPATCHED] -> ${recipient}`;
    const card = [
      banner,
      `  Task:       ${payload.title}`,
      `  Assignee:   ${recipient}`,
      `  Due Date:   ${dateDisplay}`,
      `  Project:    ${projectDisplay}`,
      `  Provenance: "${payload.evidenceQuote}"`,
      `  Notion URL: ${payload.notionPageUrl}`,
    ].join("\n");

    this.logger(card);

    return {
      success: true,
      channel: "CONSOLE",
      recipient,
      deliveredAt,
      statusMessage: `Console notification dispatched for task ${payload.taskId} to ${recipient}`,
    };
  }

  async sendBatchNotifications(payloads: TaskNotificationPayload[]): Promise<NotificationResult[]> {
    const results: NotificationResult[] = [];
    for (const p of payloads) {
      results.push(await this.sendTaskNotification(p));
    }
    return results;
  }

  getDeliveredNotifications(): readonly TaskNotificationPayload[] {
    return Object.freeze([...this.sentNotifications]);
  }

  clear(): void {
    this.sentNotifications.length = 0;
  }
}

export interface SlackNotificationAdapterConfig {
  botToken?: string;
  defaultChannel?: string;
  isEnabled?: boolean;
  slackClient?: ISlackApiClient;
  userMappingProvider?: SlackUserMappingProvider;
  outbox?: NotificationOutbox;
}

/**
 * Production-ready outbound Slack Notification Adapter.
 *
 * Dispatches Block Kit formatted direct messages to task assignees via Slack Web API
 * once tasks are activated.
 *
 * Invariants:
 * - Fails closed if Slack is not configured or disabled (never reports fake success).
 * - Requires resolved Notion teammate ID.
 * - Resolves Slack user ID strictly via SlackUserMappingProvider (never fuzzy-matches).
 * - Opens a direct message conversation via conversations.open.
 * - Dispatches message via chat.postMessage with Block Kit layout and fallback text.
 * - Enforces durable outbox deduplication when provided, preventing duplicate posts across restarts.
 * - Clearly documents that API acceptance does not guarantee human read receipt.
 * - Never leaks bot tokens or credentials in logs or errors.
 */
export class SlackNotificationAdapter implements NotificationService {
  private readonly config: SlackNotificationAdapterConfig;
  private readonly slackClient: ISlackApiClient | null;
  private readonly userMappingProvider: SlackUserMappingProvider;
  private readonly outbox: NotificationOutbox | null;
  private readonly sentTaskIds = new Set<string>();

  constructor(config: SlackNotificationAdapterConfig = {}) {
    this.config = config;
    this.userMappingProvider =
      config.userMappingProvider ?? new StaticSlackUserMappingProvider({});
    this.outbox = config.outbox ?? null;

    if (config.slackClient) {
      this.slackClient = config.slackClient;
    } else if (config.botToken && config.botToken.trim() !== "") {
      this.slackClient = new SlackApiClient({ botToken: config.botToken });
    } else {
      this.slackClient = null;
    }
  }

  getOutbox(): NotificationOutbox | null {
    return this.outbox;
  }

  async sendTaskNotification(payload: TaskNotificationPayload): Promise<NotificationResult> {
    const deliveredAt = new Date().toISOString();
    const recipient = payload.assignedTeammateName ?? payload.assignedTeammateId ?? "Unassigned";
    const dispatchKey = `${payload.meetingId ?? "meeting"}:${payload.taskId}:v${payload.proposalVersion ?? 1}:ACTIVE`;

    // 1. Validate assignee presence
    if (!payload.assignedTeammateId) {
      return {
        success: false,
        channel: "SLACK",
        recipient,
        deliveredAt,
        statusMessage: "Task lacks a resolved assignee ID; cannot resolve Slack recipient.",
        error: "UNRESOLVED_ASSIGNEE: Missing teammate ID for Slack recipient mapping.",
      };
    }

    // 2. Validate configuration
    if (!this.config.isEnabled || !this.slackClient) {
      return {
        success: false,
        channel: "SLACK",
        recipient,
        deliveredAt,
        statusMessage: "Slack notifications are not configured in this environment.",
        error: "SLACK_NOT_CONFIGURED: Missing bot token or workspace webhook. Messages will not be dispatched.",
      };
    }

    // 3. Deduplication check (Durable Outbox priority, fallback to in-memory)
    if (this.outbox) {
      const enqueueRes = this.outbox.enqueue({
        dispatchKey,
        taskId: payload.taskId,
        channel: "SLACK",
        recipientId: payload.assignedTeammateId,
        notificationType: "TASK_ACTIVATED",
        payload: payload as unknown as Record<string, unknown>,
      });

      if (enqueueRes.action === "ALREADY_SENT") {
        return {
          success: true,
          channel: "SLACK",
          recipient,
          deliveredAt: enqueueRes.record.deliveredAt ?? deliveredAt,
          statusMessage: `DURABLE_DEDUPLICATION: Notification for task ${payload.taskId} (${dispatchKey}) was already delivered in prior run; duplicate suppressed.`,
        };
      }

      if (enqueueRes.action === "DELIVERY_UNCERTAIN") {
        return {
          success: false,
          channel: "SLACK",
          recipient,
          deliveredAt,
          statusMessage: `DELIVERY_UNCERTAIN: Notification ${dispatchKey} was previously in-flight during a crash or network drop. Blind retry suppressed to avoid duplicate message.`,
          error: "DELIVERY_UNCERTAIN: Previous delivery outcome is unknown; duplicate dispatch suppressed.",
        };
      }

      if (enqueueRes.action === "ALREADY_PROCESSING") {
        return {
          success: false,
          channel: "SLACK",
          recipient,
          deliveredAt,
          statusMessage: `CONCURRENT_DISPATCH_CONFLICT: Notification ${dispatchKey} is currently claimed by another active worker.`,
          error: "CONCURRENT_DISPATCH_CONFLICT: Notification is actively claimed by another worker.",
        };
      }

      // Claim dispatch lock atomically
      const claimToken = `worker-${crypto.randomUUID()}`;
      const claimed = this.outbox.claim(dispatchKey, claimToken);
      if (!claimed) {
        return {
          success: false,
          channel: "SLACK",
          recipient,
          deliveredAt,
          statusMessage: `CLAIM_FAILED: Could not acquire atomic lock for dispatch ${dispatchKey}.`,
          error: "CLAIM_FAILED: Dispatch already claimed or max attempts exhausted.",
        };
      }
    } else {
      // Intra-process fallback when no outbox is configured
      if (this.sentTaskIds.has(payload.taskId)) {
        return {
          success: true,
          channel: "SLACK",
          recipient,
          deliveredAt,
          statusMessage: `Notification for task ${payload.taskId} was already sent in this process; duplicate suppressed.`,
        };
      }
    }

    // 4. Resolve Slack user ID
    let slackUserId: string | null = null;
    try {
      slackUserId = await this.userMappingProvider.resolveSlackUserId(
        payload.assignedTeammateId
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.outbox) {
        this.outbox.markFailed(dispatchKey, {
          errorMessage: `MAPPING_RESOLUTION_ERROR: ${msg}`,
          isPermanent: true,
        });
      }
      return {
        success: false,
        channel: "SLACK",
        recipient,
        deliveredAt,
        statusMessage: `Error resolving Slack recipient for Notion teammate ID '${payload.assignedTeammateId}': ${msg}`,
        error: `MAPPING_RESOLUTION_ERROR: ${msg}`,
      };
    }

    if (!slackUserId) {
      if (this.outbox) {
        this.outbox.markFailed(dispatchKey, {
          errorMessage: `UNMAPPED_SLACK_USER: Teammate '${recipient}' has no mapped Slack user ID.`,
          isPermanent: true,
        });
      }
      return {
        success: false,
        channel: "SLACK",
        recipient,
        deliveredAt,
        statusMessage: `No Slack user mapping found for Notion teammate ID '${payload.assignedTeammateId}'.`,
        error: `UNMAPPED_SLACK_USER: Teammate '${recipient}' has no mapped Slack user ID.`,
      };
    }

    // 5. Open DM and post message
    try {
      const channelId = await this.slackClient.openConversation(slackUserId);

      const message = this.buildTaskMessage(payload, recipient, slackUserId);

      let postResult: { channel: string; ts: string };
      try {
        postResult = await this.slackClient.postMessage(channelId, message);
      } catch (postErr: unknown) {
        if (
          postErr instanceof SlackApiError &&
          (postErr.category === "NETWORK_ERROR" || postErr.category === "TIMEOUT")
        ) {
          if (this.outbox) {
            this.outbox.markDeliveryUncertain(dispatchKey, {
              errorMessage: `Network error or timeout during postMessage: ${postErr.message}`,
            });
          }
          return {
            success: false,
            channel: "SLACK",
            recipient: `${recipient} (${slackUserId})`,
            deliveredAt,
            statusMessage: `DELIVERY_UNCERTAIN: Network error or timeout during postMessage: ${postErr.message}. Blind retry suppressed.`,
            error: `DELIVERY_UNCERTAIN: ${postErr.message}`,
          };
        }
        throw postErr;
      }

      // Record dispatch in outbox and memory
      if (this.outbox) {
        this.outbox.markSent(dispatchKey, {
          deliveredAt,
          responseMetadata: { channel: postResult.channel, ts: postResult.ts },
        });
      }
      this.sentTaskIds.add(payload.taskId);

      return {
        success: true,
        channel: "SLACK",
        recipient: `${recipient} (${slackUserId})`,
        deliveredAt,
        statusMessage: `Slack notification accepted by Slack API for delivery to channel ${postResult.channel} (ts: ${postResult.ts}). Note: This confirms Slack API receipt, not human read confirmation.`,
      };
    } catch (err: unknown) {
      if (err instanceof SlackApiError) {
        if (err.isTransient) {
          if (this.outbox) {
            this.outbox.markRetryableFailure(dispatchKey, {
              errorMessage: err.message,
              retryAfterSeconds: err.retryAfterSeconds,
            });
          }
        } else {
          if (this.outbox) {
            this.outbox.markFailed(dispatchKey, {
              errorMessage: `${err.slackErrorCode}: ${err.message}`,
              isPermanent: true,
            });
          }
        }

        return {
          success: false,
          channel: "SLACK",
          recipient: `${recipient} (${slackUserId})`,
          deliveredAt,
          statusMessage: `Slack API error during notification dispatch: ${err.message}`,
          error: `${err.slackErrorCode}: ${err.message}`,
        };
      }

      // Network abort, timeout, or unexpected drop -> mark DELIVERY_UNCERTAIN
      const msg = err instanceof Error ? err.message : String(err);
      if (this.outbox) {
        this.outbox.markDeliveryUncertain(dispatchKey, {
          errorMessage: `Unexpected failure or connection drop: ${msg}`,
        });
      }

      return {
        success: false,
        channel: "SLACK",
        recipient: `${recipient} (${slackUserId})`,
        deliveredAt,
        statusMessage: `Unexpected error during Slack notification dispatch: ${msg}`,
        error: `DISPATCH_FAILED: ${msg}`,
      };
    }
  }

  async sendBatchNotifications(payloads: TaskNotificationPayload[]): Promise<NotificationResult[]> {
    const results: NotificationResult[] = [];
    for (const p of payloads) {
      results.push(await this.sendTaskNotification(p));
    }
    return results;
  }

  clearDeduplicationCache(): void {
    this.sentTaskIds.clear();
  }

  private buildTaskMessage(
    payload: TaskNotificationPayload,
    recipientName: string,
    slackUserId: string
  ): { text: string; blocks: Array<Record<string, unknown>> } {
    const projectDisplay = payload.projectName ?? payload.projectId ?? "None";
    const dateDisplay = payload.dueDate ?? "No deadline set";
    const fallbackText = `🎯 New Task Activated: ${payload.title} (Due: ${dateDisplay}) - Assigned to <@${slackUserId}>`;

    const blocks: Array<Record<string, unknown>> = [
      {
        type: "header",
        text: {
          type: "plain_text",
          text: "🎯 New Task Activated",
          emoji: true,
        },
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*<${payload.notionPageUrl}|${escapeSlackMrkdwn(payload.title)}>*\nYou have been assigned a new task in Ops Brain:`,
        },
      },
      {
        type: "section",
        fields: [
          {
            type: "mrkdwn",
            text: `*Assignee:*\n<@${slackUserId}> (${escapeSlackMrkdwn(recipientName)})`,
          },
          {
            type: "mrkdwn",
            text: `*Due Date:*\n${escapeSlackMrkdwn(dateDisplay)}`,
          },
          {
            type: "mrkdwn",
            text: `*Project:*\n${escapeSlackMrkdwn(projectDisplay)}`,
          },
          {
            type: "mrkdwn",
            text: `*Proposal Version:*\nv${payload.proposalVersion}`,
          },
        ],
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Evidence Quote:*\n> "${escapeSlackMrkdwn(payload.evidenceQuote)}"`,
        },
      },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: `Task ID: \`${payload.taskId}\` | Meeting ID: \`${payload.meetingId}\` | Ops Brain Automated Notification`,
          },
        ],
      },
    ];

    return { text: fallbackText, blocks };
  }
}

function escapeSlackMrkdwn(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * In-memory mock notification adapter strictly for unit testing.
 */
export class MockNotificationAdapter implements NotificationService {
  public readonly dispatched: TaskNotificationPayload[] = [];
  public shouldFail: boolean = false;

  async sendTaskNotification(payload: TaskNotificationPayload): Promise<NotificationResult> {
    const deliveredAt = new Date().toISOString();

    if (!payload.assignedTeammateId) {
      return {
        success: false,
        channel: "MOCK",
        recipient: payload.assignedTeammateName ?? "Unassigned",
        deliveredAt,
        statusMessage: "Mock notification suppressed: task lacks a resolved assignee ID",
        error: "UNRESOLVED_ASSIGNEE",
      };
    }

    const recipient = payload.assignedTeammateName ?? payload.assignedTeammateId;

    if (this.shouldFail) {
      return {
        success: false,
        channel: "MOCK",
        recipient,
        deliveredAt,
        statusMessage: "Simulated dispatch failure",
        error: "DISPATCH_FAILED",
      };
    }

    this.dispatched.push(payload);
    return {
      success: true,
      channel: "MOCK",
      recipient,
      deliveredAt,
      statusMessage: `Mock notification dispatched for ${payload.taskId}`,
    };
  }

  async sendBatchNotifications(payloads: TaskNotificationPayload[]): Promise<NotificationResult[]> {
    const results: NotificationResult[] = [];
    for (const p of payloads) {
      results.push(await this.sendTaskNotification(p));
    }
    return results;
  }
}

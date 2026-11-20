import type {
  TaskNotificationPayload,
  NotificationResult,
  NotificationService,
} from "./types.js";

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

/**
 * Slack Notification Adapter interface / stub for future Slack integration.
 * Discloses that Slack is not yet configured and never claims fake message delivery.
 */
export class SlackNotificationAdapter implements NotificationService {
  constructor(
    private readonly config: {
      botToken?: string;
      defaultChannel?: string;
      isEnabled?: boolean;
    } = {}
  ) {}

  async sendTaskNotification(payload: TaskNotificationPayload): Promise<NotificationResult> {
    const deliveredAt = new Date().toISOString();

    if (!payload.assignedTeammateId) {
      return {
        success: false,
        channel: "SLACK",
        recipient: payload.assignedTeammateName ?? "Unassigned",
        deliveredAt,
        statusMessage: "Task lacks a resolved assignee ID; cannot resolve Slack recipient.",
        error: "UNRESOLVED_ASSIGNEE: Missing teammate ID for Slack recipient mapping.",
      };
    }

    const recipient = payload.assignedTeammateName ?? payload.assignedTeammateId;

    if (!this.config.isEnabled || !this.config.botToken) {
      return {
        success: false,
        channel: "SLACK",
        recipient,
        deliveredAt,
        statusMessage: "Slack notifications are not configured in this environment.",
        error: "SLACK_NOT_CONFIGURED: Missing bot token or workspace webhook. Messages will not be dispatched.",
      };
    }

    // In a future milestone when Slack credentials are provided, live WebClient calls will land here
    return {
      success: false,
      channel: "SLACK",
      recipient,
      deliveredAt,
      statusMessage: "Slack integration stub pending workspace credential authorization.",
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

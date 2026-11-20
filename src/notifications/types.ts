/**
 * Payload delivered to an assigned teammate when their task is approved and activated.
 */
export interface TaskNotificationPayload {
  taskId: string;
  title: string;
  assignedTeammateId: string | null;
  assignedTeammateName: string | null;
  dueDate: string | null;
  projectId: string | null;
  projectName?: string | null;
  evidenceQuote: string;
  reasonCreated: string;
  notionPageUrl: string;
  proposalVersion: number;
  meetingId: string;
  meetingTitle?: string;
  priority?: "HIGH" | "MEDIUM" | "LOW";
}

/**
 * Result of attempting to dispatch a task notification.
 */
export interface NotificationResult {
  success: boolean;
  channel: "CONSOLE" | "SLACK" | "LOG" | "MOCK";
  recipient: string;
  deliveredAt: string;
  statusMessage: string;
  error?: string;
  diagnosticDetails?: Record<string, unknown>;
}

/**
 * Abstract interface for teammate task notifications.
 * Decouples workflow orchestration from specific messaging providers (Slack, Console, etc.).
 */
export interface NotificationService {
  /**
   * Dispatches a single task notification.
   */
  sendTaskNotification(payload: TaskNotificationPayload): Promise<NotificationResult>;

  /**
   * Dispatches notifications for a batch of activated tasks.
   */
  sendBatchNotifications(payloads: TaskNotificationPayload[]): Promise<NotificationResult[]>;
}

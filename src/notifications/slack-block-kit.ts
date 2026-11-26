import { escapeSlackMrkdwn } from "./slack-formatter.js";
import type { RiskAssessment } from "../contracts/risk-engine.js";
import type { OperationalAction } from "../contracts/action-execution.js";

export interface FormattedBlockKitMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

/**
 * Builds interactive Slack Block Kit cards for Operational Risks.
 */
export function buildInteractiveRiskBlockKit(
  risk: RiskAssessment,
  options: {
    isAcknowledged?: boolean;
    acknowledgedBy?: string;
    acknowledgedAt?: string;
  } = {}
): FormattedBlockKitMessage {
  const isAck = options.isAcknowledged || risk.status === "ACKNOWLEDGED";
  const title = escapeSlackMrkdwn(risk.explanation || "Operational Risk Flagged");
  const impact = escapeSlackMrkdwn(risk.impactSummary);
  const action = escapeSlackMrkdwn(risk.recommendedAction);
  const evidence = escapeSlackMrkdwn(risk.evidenceQuote ?? "Direct meeting observation");
  const riskId = escapeSlackMrkdwn(risk.id);
  const severityEmoji = risk.severity === "CRITICAL" ? "🚨" : risk.severity === "HIGH" ? "⚠️" : "ℹ️";

  const fallbackText = `${severityEmoji} [${risk.severity}] ${title}`;

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `${severityEmoji} Ops Brain — ${risk.severity} Risk Alert`,
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${title}*\n\n*Impact*\n• ${impact}\n\n*Recommended Mitigation*\n👉 ${action}`,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `*Evidence:* "${evidence}" | *Risk ID:* \`${riskId}\` | *Status:* *${isAck ? "ACKNOWLEDGED" : "OPEN"}*`,
        },
      ],
    },
  ];

  if (isAck) {
    const ackBy = options.acknowledgedBy ? ` by <@${escapeSlackMrkdwn(options.acknowledgedBy)}>` : "";
    const ackAt = options.acknowledgedAt ? ` at ${options.acknowledgedAt}` : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `✅ *Risk Acknowledged*${ackBy}${ackAt}. Awareness is noted; risk remains open until condition clears.`,
      },
    });
  } else {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Acknowledge Risk",
            emoji: true,
          },
          action_id: "acknowledge_risk",
          value: JSON.stringify({ riskId: risk.id }),
          style: "primary",
        },
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "View Context",
            emoji: true,
          },
          action_id: "view_context",
          value: JSON.stringify({ riskId: risk.id, type: "RISK" }),
        },
      ],
    });
  }

  return { text: fallbackText, blocks };
}

/**
 * Builds interactive Slack Block Kit cards for Action Proposals.
 */
export function buildInteractiveActionBlockKit(
  action: OperationalAction,
  options: {
    risk?: RiskAssessment | null;
    outcomeSummary?: string;
  } = {}
): FormattedBlockKitMessage {
  const actionTypeLabel = escapeSlackMrkdwn(action.actionType.replace(/_/g, " "));
  const rationale = escapeSlackMrkdwn(action.rationale);
  const targetId = escapeSlackMrkdwn(action.externalPageId);
  const beforeStateSummary = formatStateSummary(action.beforeState);
  const proposedStateSummary = formatStateSummary(action.proposedState as any);
  const actionId = escapeSlackMrkdwn(action.id);
  const version = action.version;
  const shortHash = action.proposalHash.slice(0, 10);

  const fallbackText = `⚡ [ACTION PROPOSAL] ${actionTypeLabel} for ${targetId}`;

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `⚡ Ops Brain Action Proposal: ${actionTypeLabel}`,
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Target Task:* \`${targetId}\`\n*Rationale:* ${rationale}`,
      },
    },
    {
      type: "section",
      fields: [
        {
          type: "mrkdwn",
          text: `*Current State:*\n${beforeStateSummary}`,
        },
        {
          type: "mrkdwn",
          text: `*Proposed State:*\n${proposedStateSummary}`,
        },
      ],
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `*Action ID:* \`${actionId}\` | *Version:* \`v${version}\` | *Hash:* \`${shortHash}...\` | *Status:* *${action.status}*`,
        },
      ],
    },
  ];

  if (action.status === "PROPOSED" || action.status === "PENDING_APPROVAL") {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Approve Action",
            emoji: true,
          },
          action_id: "approve_action",
          value: JSON.stringify({
            actionId: action.id,
            version: action.version,
            proposalHash: action.proposalHash,
          }),
          style: "primary",
        },
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Reject",
            emoji: true,
          },
          action_id: "reject_action",
          value: JSON.stringify({
            actionId: action.id,
            version: action.version,
          }),
          style: "danger",
        },
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "View Context",
            emoji: true,
          },
          action_id: "view_context",
          value: JSON.stringify({ actionId: action.id, type: "ACTION" }),
        },
      ],
    });
  } else if (action.status === "APPROVED") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⏳ *Action Approved by ${action.approvedBy ?? "authorized reviewer"}* at ${action.approvedAt}. Execution and external verification in progress...`,
      },
    });
  } else if (action.status === "EXECUTED" || action.status === "VERIFIED") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `✅ *Action Executed & Verified*. External Notion state was verified via read-after-write inspection. Outcome recorded in operational memory.`,
      },
    });
  } else if (action.status === "REJECTED") {
    const reasonText = action.rejectionReason ? `\n_Reason: ${escapeSlackMrkdwn(action.rejectionReason)}_` : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `❌ *Action Proposal Rejected by ${action.rejectedBy ?? "reviewer"}* at ${action.rejectedAt}.${reasonText}`,
      },
    });
  } else if (action.status === "RECONCILIATION_REQUIRED") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⚠️ *Action Execution Uncertain*. External state was ambiguous or network dropped during mutation. Reconciliation is required.`,
      },
    });
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          text: {
            type: "plain_text",
            text: "Request Reconciliation",
            emoji: true,
          },
          action_id: "request_reconciliation",
          value: JSON.stringify({ actionId: action.id }),
          style: "danger",
        },
      ],
    });
  } else if (action.status === "EXPIRED") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⏰ *Action Proposal Expired*. This proposal expired at ${action.approvalExpiresAt ?? "deadline"} and can no longer be approved. A new proposal must be evaluated.`,
      },
    });
  } else if (action.status === "FAILED") {
    const errorDetails = action.errorMessage ? `\n_Error: ${escapeSlackMrkdwn(action.errorMessage)}_` : "";
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `❌ *Action Execution Failed*. The attempted external modification could not be completed.${errorDetails}`,
      },
    });
  } else if (action.status === "DELIVERY_UNCERTAIN") {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `⚠️ *Delivery Uncertain*. Network connection timed out during external mutation. Status is unverified and requires manual or automated reconciliation.`,
      },
    });
  } else {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `🔒 *Action Terminal State: ${action.status}*. Interactive buttons are deactivated.`,
      },
    });
  }

  return { text: fallbackText, blocks };
}

export function buildUnauthorizedMessage(reason = "You are not authorized to perform this operation."): FormattedBlockKitMessage {
  return {
    text: `⚠️ Access Denied: ${reason}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `🚫 *Access Denied*\n${escapeSlackMrkdwn(reason)}`,
        },
      },
    ],
  };
}

export function buildOutcomeFeedbackBlockKit(
  title: string,
  message: string,
  statusType: "SUCCESS" | "WARNING" | "ERROR" = "SUCCESS"
): FormattedBlockKitMessage {
  const icon = statusType === "SUCCESS" ? "✅" : statusType === "WARNING" ? "⚠️" : "❌";
  return {
    text: `${icon} ${title}`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${icon} *${escapeSlackMrkdwn(title)}*\n${escapeSlackMrkdwn(message)}`,
        },
      },
    ],
  };
}

function formatStateSummary(state: Record<string, unknown> | null): string {
  if (!state) return "_No properties set_";
  const items: string[] = [];
  for (const [k, v] of Object.entries(state)) {
    if (v !== undefined && v !== null) {
      items.push(`• *${k}:* ${String(v)}`);
    }
  }
  return items.length > 0 ? items.join("\n") : "_No properties_";
}

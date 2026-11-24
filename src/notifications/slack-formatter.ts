import type { RiskAssessment } from "../contracts/risk-engine.js";
import type { OperationalNotification } from "../contracts/notification-policy.js";

/**
 * Escapes special characters for Slack mrkdwn (<, >, &).
 */
export function escapeSlackMrkdwn(text: string): string {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface FormattedSlackMessage {
  text: string;
  blocks?: Array<Record<string, unknown>>;
}

/**
 * Formats a standalone Critical Risk Alert for Slack.
 */
export function formatCriticalRiskAlert(
  risk: RiskAssessment,
  recipientName?: string
): FormattedSlackMessage {
  const title = escapeSlackMrkdwn(risk.explanation || "Operational Critical Risk Detected");
  const impact = escapeSlackMrkdwn(risk.impactSummary);
  const action = escapeSlackMrkdwn(risk.recommendedAction);
  const evidence = escapeSlackMrkdwn(risk.evidenceQuote ?? "Direct operational observation");
  const riskId = escapeSlackMrkdwn(risk.id);
  const greeting = recipientName ? `Hello ${escapeSlackMrkdwn(recipientName)},\n` : "";

  const text = [
    `🚨 *OPS BRAIN — CRITICAL RISK ALERT*`,
    greeting,
    `*${title}*`,
    ``,
    `*Impact*`,
    `• ${impact}`,
    ``,
    `*Recommended Action*`,
    `👉 ${action}`,
    ``,
    `*Evidence Provenance*`,
    `> "${evidence}"`,
    ``,
    `_Risk ID: \`${riskId}\`_`,
  ].join("\n");

  const blocks: Array<Record<string, unknown>> = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: "🚨 Ops Brain — Critical Risk Alert",
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${title}*\n\n*Impact*\n• ${impact}\n\n*Recommended Action*\n👉 ${action}`,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `*Evidence:* "${evidence}" | *Risk ID:* \`${riskId}\``,
        },
      ],
    },
  ];

  return { text, blocks };
}

/**
 * Formats a High Priority Risk Alert for Slack.
 */
export function formatHighPriorityAlert(
  risk: RiskAssessment,
  recipientName?: string
): FormattedSlackMessage {
  const title = escapeSlackMrkdwn(risk.explanation || "Operational Risk Flagged");
  const impact = escapeSlackMrkdwn(risk.impactSummary);
  const action = escapeSlackMrkdwn(risk.recommendedAction);
  const riskId = escapeSlackMrkdwn(risk.id);
  const greeting = recipientName ? `Hi ${escapeSlackMrkdwn(recipientName)},\n` : "";

  const text = [
    `⚠️ *OPS BRAIN — HIGH RISK NOTICE*`,
    greeting,
    `*${title}*`,
    `*Impact:* ${impact}`,
    `*Action:* ${action}`,
    `_Risk ID: \`${riskId}\`_`,
  ].join("\n");

  return { text };
}

/**
 * Formats an Escalation Notice for Slack.
 */
export function formatEscalationAlert(
  risk: RiskAssessment,
  level: number,
  reason: string,
  recipientName?: string
): FormattedSlackMessage {
  const title = escapeSlackMrkdwn(risk.explanation);
  const safeReason = escapeSlackMrkdwn(reason);
  const impact = escapeSlackMrkdwn(risk.impactSummary);
  const action = escapeSlackMrkdwn(risk.recommendedAction);
  const riskId = escapeSlackMrkdwn(risk.id);

  const text = [
    `🚨 *OPS BRAIN — ESCALATION LEVEL ${level}*`,
    recipientName ? `Attention ${escapeSlackMrkdwn(recipientName)}:` : "",
    `*${title}*`,
    ``,
    `*Escalation Reason:* ${safeReason}`,
    `*Impact:* ${impact}`,
    `*Recommended Immediate Action:* 👉 ${action}`,
    ``,
    `_Risk ID: \`${riskId}\` | Human review required_`,
  ].filter(Boolean).join("\n");

  return { text };
}

/**
 * Formats a Consolidated Operational Digest for Slack.
 */
export function formatDigestMessage(params: {
  title: string;
  asOfDate: string;
  criticalRisks: RiskAssessment[];
  highRisks: RiskAssessment[];
  blockerCount: number;
  upcomingCount: number;
  resolvedRisksCount?: number;
  newRisksCount?: number;
  topRecommendations: string[];
}): FormattedSlackMessage {
  const {
    title,
    asOfDate,
    criticalRisks,
    highRisks,
    blockerCount,
    upcomingCount,
    resolvedRisksCount = 0,
    newRisksCount = 0,
    topRecommendations,
  } = params;

  const lines: string[] = [
    `📋 *${escapeSlackMrkdwn(title)}* (${escapeSlackMrkdwn(asOfDate.split("T")[0])})`,
    ``,
    `*Overview:*`,
    `• Critical Risks: *${criticalRisks.length}*`,
    `• High Risks: *${highRisks.length}*`,
    `• Active Blockers: *${blockerCount}*`,
    `• Upcoming Deadlines: *${upcomingCount}*`,
    `• New Risks: *${newRisksCount}* | Resolved: *${resolvedRisksCount}*`,
    ``,
  ];

  if (criticalRisks.length > 0) {
    lines.push(`*🚨 Critical Attention Needed:*`);
    for (const r of criticalRisks.slice(0, 3)) {
      lines.push(`• *${escapeSlackMrkdwn(r.explanation)}* — ${escapeSlackMrkdwn(r.recommendedAction)}`);
    }
    lines.push(``);
  }

  if (topRecommendations.length > 0) {
    lines.push(`*👉 Recommended Actions Today:*`);
    for (const rec of topRecommendations.slice(0, 5)) {
      lines.push(`• ${escapeSlackMrkdwn(rec)}`);
    }
    lines.push(``);
  }

  lines.push(`_Generated deterministically by Ops Brain persistent operational memory._`);

  return { text: lines.join("\n") };
}

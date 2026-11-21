/**
 * Provider interface for resolving a canonical Notion member ID to a Slack User ID (e.g. "U0123456789").
 */
export interface SlackUserMappingProvider {
  /**
   * Resolves a Notion member UUID to an exact Slack User ID.
   * Returns null if unmapped; never guesses or fuzzy-matches.
   */
  resolveSlackUserId(notionMemberId: string): Promise<string | null> | (string | null);
}

function cleanId(id: string): string {
  return id.replace(/-/g, "").toLowerCase().trim();
}

/**
 * In-memory static dictionary mapping provider.
 */
export class StaticSlackUserMappingProvider implements SlackUserMappingProvider {
  private readonly mapping = new Map<string, string>();

  constructor(mappingDict: Record<string, string> = {}) {
    for (const [notionId, slackId] of Object.entries(mappingDict)) {
      if (notionId && slackId && slackId.trim() !== "") {
        this.mapping.set(cleanId(notionId), slackId.trim());
      }
    }
  }

  resolveSlackUserId(notionMemberId: string): string | null {
    if (!notionMemberId || notionMemberId.trim() === "") {
      return null;
    }
    return this.mapping.get(cleanId(notionMemberId)) ?? null;
  }
}

/**
 * Creates a SlackUserMappingProvider from environment variable value.
 * Supports:
 *  - JSON object: {"f8d21a61-0ecb-4c5e-a379-db2652198a31": "U0123456789"}
 *  - Comma-separated pairs: f8d21a61-0ecb-4c5e-a379-db2652198a31:U0123456789,usr-2:U987654321
 */
export function createSlackUserMappingFromEnv(
  rawMapping?: string
): SlackUserMappingProvider {
  if (!rawMapping || rawMapping.trim() === "") {
    return new StaticSlackUserMappingProvider({});
  }

  const trimmed = rawMapping.trim();

  // Try parsing as JSON first
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        return new StaticSlackUserMappingProvider(parsed as Record<string, string>);
      }
    } catch {
      // Fall through to delimiter-separated parser
    }
  }

  // Parse comma-separated key:value pairs
  const dict: Record<string, string> = {};
  const pairs = trimmed.split(",");
  for (const pair of pairs) {
    const parts = pair.split(":");
    if (parts.length >= 2) {
      const notionId = parts[0].trim();
      const slackId = parts.slice(1).join(":").trim();
      if (notionId && slackId) {
        dict[notionId] = slackId;
      }
    }
  }

  return new StaticSlackUserMappingProvider(dict);
}

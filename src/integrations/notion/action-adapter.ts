import type {
  OperationalAction,
  ExternalTaskSnapshot,
  VerificationEvidence,
} from "../../contracts/action-execution.js";
import { NotionApiClient, NotionApiError } from "./client.js";

export interface ExternalMutationResult {
  success: boolean;
  status: "SUCCESS" | "FAILED" | "DELIVERY_UNCERTAIN" | "TIMEOUT" | "CONFLICT";
  externalResponseJson?: string;
  errorMessage?: string;
  errorStatusCode?: number;
}

export interface NotionActionAdapter {
  readExternalState(pageId: string): Promise<ExternalTaskSnapshot>;
  applyAction(action: OperationalAction): Promise<ExternalMutationResult>;
  verifyExternalState(
    pageId: string,
    action: OperationalAction
  ): Promise<VerificationEvidence>;
}

/**
 * Mock Notion Action Adapter for isolated testing and simulation.
 * Simulates external task databases, optimistic concurrency, transient network timeouts,
 * rate limiting, and verification discrepancies without network access.
 */
export class MockNotionActionAdapter implements NotionActionAdapter {
  private pages: Map<string, ExternalTaskSnapshot> = new Map();

  // Adversarial Simulation Flags
  public simulateRateLimit = false;
  public simulateTimeout = false;
  public simulateTimeoutWithSuccess = false;
  public simulateVerificationMismatch = false;
  public simulateNetworkDrop = false;
  public simulatePermanentError = false;

  constructor(initialPages: ExternalTaskSnapshot[] = []) {
    for (const p of initialPages) {
      this.pages.set(p.pageId, { ...p });
    }
  }

  setPage(page: ExternalTaskSnapshot): void {
    const existing = this.pages.get(page.pageId);
    this.pages.set(page.pageId, { ...existing, ...page });
  }

  getPage(pageId: string): ExternalTaskSnapshot | undefined {
    return this.pages.get(pageId);
  }

  async readExternalState(pageId: string): Promise<ExternalTaskSnapshot> {
    if (this.simulateRateLimit) {
      throw new NotionApiError("Rate limited (429)", 429, "rate_limited");
    }
    if (this.simulateNetworkDrop) {
      throw new NotionApiError("Connection reset by peer (simulateNetworkDrop)", 500, "network_failure");
    }

    const page = this.pages.get(pageId);
    if (!page) {
      throw new NotionApiError(`Notion page not found: ${pageId}`, 404, "object_not_found");
    }

    return { ...page };
  }

  async applyAction(action: OperationalAction): Promise<ExternalMutationResult> {
    if (this.simulateRateLimit) {
      return {
        success: false,
        status: "FAILED",
        errorMessage: "Notion rate limit encountered (429)",
        errorStatusCode: 429,
      };
    }

    if (this.simulatePermanentError) {
      return {
        success: false,
        status: "FAILED",
        errorMessage: "Notion validation error: invalid property schema",
        errorStatusCode: 400,
      };
    }

    if (this.simulateTimeoutWithSuccess) {
      // The mutation actually applied externally, but caller's socket timed out!
      this.executeInternalMutation(action);
      return {
        success: false,
        status: "TIMEOUT",
        errorMessage: "Connection timed out after request dispatched",
      };
    }

    if (this.simulateTimeout) {
      return {
        success: false,
        status: "TIMEOUT",
        errorMessage: "Socket timeout before mutation committed",
      };
    }

    if (this.simulateNetworkDrop) {
      return {
        success: false,
        status: "DELIVERY_UNCERTAIN",
        errorMessage: "Network socket terminated abruptly (ECONNRESET)",
      };
    }

    const page = this.pages.get(action.externalPageId);
    if (!page) {
      return {
        success: false,
        status: "FAILED",
        errorMessage: `Target Notion page not found: ${action.externalPageId}`,
        errorStatusCode: 404,
      };
    }

    this.executeInternalMutation(action);

    return {
      success: true,
      status: "SUCCESS",
      externalResponseJson: JSON.stringify({
        id: action.externalPageId,
        object: "page",
        updatedAt: new Date().toISOString(),
      }),
    };
  }

  private executeInternalMutation(action: OperationalAction): void {
    const page = this.pages.get(action.externalPageId);
    if (!page) return;

    if (this.simulateVerificationMismatch) {
      // Simulate buggy or partial mutation: modify a different property or wrong value
      page.lastEditedTime = new Date().toISOString();
      this.pages.set(action.externalPageId, page);
      return;
    }

    const updated = { ...page, lastEditedTime: new Date().toISOString() };

    switch (action.actionType) {
      case "CHANGE_OWNER": {
        const payload = action.proposedState as { ownerId: string; ownerName?: string };
        updated.ownerId = payload.ownerId;
        updated.ownerName = payload.ownerName ?? payload.ownerId;
        break;
      }
      case "CHANGE_DEADLINE": {
        const payload = action.proposedState as { dueDate: string };
        updated.dueDate = payload.dueDate;
        break;
      }
      case "CHANGE_STATUS": {
        const payload = action.proposedState as { status: string };
        updated.status = payload.status;
        break;
      }
      case "CHANGE_PRIORITY": {
        const payload = action.proposedState as { priority: string };
        updated.priority = payload.priority;
        break;
      }
      case "UPDATE_DESCRIPTION": {
        const payload = action.proposedState as { description: string };
        updated.description = payload.description;
        break;
      }
    }

    this.pages.set(action.externalPageId, updated);
  }

  async verifyExternalState(
    pageId: string,
    action: OperationalAction
  ): Promise<VerificationEvidence> {
    const page = this.pages.get(pageId);
    const verifiedAt = new Date().toISOString();

    if (!page) {
      return {
        verified: false,
        property: action.targetProperty,
        expectedValue: action.proposedState,
        observedValue: null,
        verifiedAt,
        externalObjectId: pageId,
        error: `Page ${pageId} not found during verification read`,
      };
    }

    switch (action.actionType) {
      case "CHANGE_OWNER": {
        const expected = (action.proposedState as any).ownerId;
        const observed = page.ownerId;
        const verified = Boolean(observed && observed === expected);
        return {
          verified,
          property: "owner",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed owner (${observed}) does not match expected (${expected})`,
        };
      }
      case "CHANGE_DEADLINE": {
        const expected = (action.proposedState as any).dueDate;
        const observed = page.dueDate;
        const verified = Boolean(observed && observed === expected);
        return {
          verified,
          property: "dueDate",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed deadline (${observed}) does not match expected (${expected})`,
        };
      }
      case "CHANGE_STATUS": {
        const expected = (action.proposedState as any).status;
        const observed = page.status;
        const verified = Boolean(observed && observed === expected);
        return {
          verified,
          property: "status",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed status (${observed}) does not match expected (${expected})`,
        };
      }
      case "CHANGE_PRIORITY": {
        const expected = (action.proposedState as any).priority;
        const observed = page.priority;
        const verified = Boolean(observed && observed === expected);
        return {
          verified,
          property: "priority",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed priority (${observed}) does not match expected (${expected})`,
        };
      }
      case "UPDATE_DESCRIPTION": {
        const expected = (action.proposedState as any).description;
        const observed = page.description;
        const verified = Boolean(observed && observed === expected);
        return {
          verified,
          property: "description",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed description does not match expected description`,
        };
      }
      default:
        return {
          verified: false,
          property: action.targetProperty,
          expectedValue: action.proposedState,
          observedValue: null,
          verifiedAt,
          externalObjectId: pageId,
          error: `Unsupported verification action type: ${action.actionType}`,
        };
    }
  }
}

/**
 * Live Notion Action Adapter.
 * Connects to the official Notion REST API.
 * Safety: Mutations are strictly disabled by default unless explicitly opted-in via allowLiveMutations.
 */
export class LiveNotionActionAdapter implements NotionActionAdapter {
  constructor(
    private readonly client: NotionApiClient,
    private readonly allowLiveMutations = false
  ) {}

  async readExternalState(pageId: string): Promise<ExternalTaskSnapshot> {
    const page = await this.client.getPage(pageId);
    const properties = page.properties ?? {};

    // AUD-M4.2-201: Initialize to undefined (NOT null) to distinguish
    // unmapped/absent properties from properties explicitly observed as empty.
    let title: string | undefined = undefined;
    let ownerId: string | null | undefined = undefined;
    let ownerName: string | null | undefined = undefined;
    let dueDate: string | null | undefined = undefined;
    let status: string | null | undefined = undefined;
    let priority: string | null | undefined = undefined;
    let description: string | null | undefined = undefined;

    for (const [key, prop] of Object.entries(properties)) {
      const lower = key.toLowerCase();
      const p = prop as any;
      if (p.type === "title" && Array.isArray(p.title)) {
        title = p.title.map((t: any) => t.plain_text).join("").trim();
      } else if (p.type === "people" && Array.isArray(p.people)) {
        if (p.people.length > 0) {
          ownerId = p.people[0].id;
          ownerName = p.people[0].name ?? null;
        } else {
          ownerId = null;
          ownerName = null;
        }
      } else if (p.type === "date") {
        if (p.date?.start) {
          dueDate = p.date.start.split("T")[0];
        } else if (p.date === null) {
          dueDate = null;
        }
      } else if (p.type === "status") {
        if (p.status?.name) {
          status = p.status.name;
        } else if (p.status === null) {
          status = null;
        }
      } else if (p.type === "select") {
        if (lower.includes("priority")) {
          if (p.select?.name) {
            priority = p.select.name;
          } else if (p.select === null) {
            priority = null;
          }
        } else if (lower.includes("status")) {
          if (p.select?.name) {
            status = p.select.name;
          } else if (p.select === null) {
            status = null;
          }
        }
      } else if (p.type === "rich_text") {
        if (lower.includes("desc") || lower.includes("summary")) {
          if (Array.isArray(p.rich_text)) {
            if (p.rich_text.length > 0) {
              description = p.rich_text.map((t: any) => t.plain_text).join("").trim();
            } else {
              description = null;
            }
          }
        }
      }
    }

    const isArchived = Boolean((page as any).archived || (page as any).in_trash);

    return {
      pageId,
      title,
      ownerId,
      ownerName,
      dueDate,
      status,
      priority,
      description,
      lastEditedTime: page.last_edited_time,
      isArchived,
    };
  }

  async applyAction(action: OperationalAction): Promise<ExternalMutationResult> {
    if (!this.allowLiveMutations) {
      return {
        success: false,
        status: "FAILED",
        errorMessage: "SAFETY_INVARIANT: Live Notion mutations are strictly disabled.",
      };
    }

    try {
      const properties: Record<string, any> = {};

      switch (action.actionType) {
        case "CHANGE_OWNER": {
          const payload = action.proposedState as { notionUserId?: string; ownerId: string };
          const userId = payload.notionUserId ?? payload.ownerId;
          properties[action.targetProperty] = {
            people: [{ id: userId }],
          };
          break;
        }
        case "CHANGE_DEADLINE": {
          const payload = action.proposedState as { dueDate: string };
          properties[action.targetProperty] = {
            date: { start: payload.dueDate },
          };
          break;
        }
        case "CHANGE_STATUS": {
          const payload = action.proposedState as { status: string };
          properties[action.targetProperty] = {
            status: { name: payload.status },
          };
          break;
        }
        case "CHANGE_PRIORITY": {
          const payload = action.proposedState as { priority: string };
          properties[action.targetProperty] = {
            select: { name: payload.priority },
          };
          break;
        }
        case "UPDATE_DESCRIPTION": {
          const payload = action.proposedState as { description: string };
          properties[action.targetProperty] = {
            rich_text: [{ type: "text", text: { content: payload.description } }],
          };
          break;
        }
      }

      const res = await this.client.updatePage(action.externalPageId, { properties });
      return {
        success: true,
        status: "SUCCESS",
        externalResponseJson: JSON.stringify(res),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const statusCode = err instanceof NotionApiError ? err.statusCode : undefined;
      return {
        success: false,
        status: statusCode === 429 ? "FAILED" : "DELIVERY_UNCERTAIN",
        errorMessage: msg,
        errorStatusCode: statusCode,
      };
    }
  }

  async verifyExternalState(
    pageId: string,
    action: OperationalAction
  ): Promise<VerificationEvidence> {
    const currentState = await this.readExternalState(pageId);
    const verifiedAt = new Date().toISOString();

    switch (action.actionType) {
      case "CHANGE_DEADLINE": {
        const expected = (action.proposedState as any).dueDate;
        const observed = currentState.dueDate;
        const verified = observed === expected;
        return {
          verified,
          property: "dueDate",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed deadline ${observed} does not match expected ${expected}`,
        };
      }
      case "CHANGE_STATUS": {
        const expected = (action.proposedState as any).status;
        const observed = currentState.status;
        const verified = observed?.toLowerCase() === expected.toLowerCase();
        return {
          verified,
          property: "status",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed status ${observed} does not match expected ${expected}`,
        };
      }
      case "CHANGE_PRIORITY": {
        const expected = (action.proposedState as any).priority;
        const observed = currentState.priority;
        const verified = observed?.toUpperCase() === expected.toUpperCase();
        return {
          verified,
          property: "priority",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed priority ${observed} does not match expected ${expected}`,
        };
      }
      case "CHANGE_OWNER": {
        const expected = (action.proposedState as any).ownerId;
        const observed = currentState.ownerId;
        const verified = observed === expected;
        return {
          verified,
          property: "owner",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed owner ${observed} does not match expected ${expected}`,
        };
      }
      case "UPDATE_DESCRIPTION": {
        const expected = (action.proposedState as any).description;
        const observed = currentState.description;
        const verified = observed === expected;
        return {
          verified,
          property: "description",
          expectedValue: expected,
          observedValue: observed,
          verifiedAt,
          externalObjectId: pageId,
          error: verified ? undefined : `Observed description does not match expected description`,
        };
      }
      default:
        return {
          verified: false,
          property: action.targetProperty,
          expectedValue: action.proposedState,
          observedValue: null,
          verifiedAt,
          externalObjectId: pageId,
          error: `Verification not supported for action type ${action.actionType}`,
        };
    }
  }
}

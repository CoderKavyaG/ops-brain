import {
  NOTION_API_VERSION,
  NOTION_LEGACY_API_VERSION,
  NOTION_BASE_URL,
  type NotionPageResponse,
  type NotionBlockObject,
  type NotionBlockChildrenResponse,
  type NotionDatabaseResponse,
  type NotionDataSourceResponse,
} from "./types.js";

export interface NotionClientOptions {
  apiKey: string;
  apiVersion?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export class NotionApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code?: string,
    public readonly rawBody?: unknown
  ) {
    super(message);
    this.name = "NotionApiError";
  }
}

function sanitizeBlockForNotionApi(block: Record<string, unknown>): Record<string, unknown> {
  const sanitized = { ...block };
  if (
    typeof sanitized.id === "string" &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sanitized.id)
  ) {
    delete sanitized.id;
  }
  delete sanitized.has_children;
  if (Array.isArray(sanitized.children)) {
    sanitized.children = sanitized.children.map((child: any) =>
      typeof child === "object" && child !== null ? sanitizeBlockForNotionApi(child) : child
    );
  }
  return sanitized;
}

/**
 * Robust HTTP client for the Notion REST API.
 * Uses Node's native fetch, enforces the official 2022-06-28 API version,
 * handles pagination, and provides sanitized error diagnostics.
 */
export class NotionApiClient {
  private readonly apiKey: string;
  private readonly apiVersion: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: NotionClientOptions) {
    if (!options.apiKey || options.apiKey.trim() === "") {
      throw new Error("Notion API key must be provided and non-empty");
    }
    this.apiKey = options.apiKey.trim();
    this.apiVersion = options.apiVersion ?? NOTION_API_VERSION;
    this.baseUrl = (options.baseUrl ?? NOTION_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  private getHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Notion-Version": this.apiVersion,
      "Content-Type": "application/json",
    };
  }

  /**
   * Fetches the bot user associated with the API token (GET /v1/users/me).
   * Verifies authentication and returns workspace identity information.
   */
  async getMe(): Promise<{
    id: string;
    name?: string;
    type?: string;
    avatar_url?: string | null;
    bot?: { owner?: { type?: string; workspace?: boolean }; workspace_name?: string };
  }> {
    const url = `${this.baseUrl}/users/me`;
    return this.request(url);
  }

  /**
   * Lists users in the workspace (GET /v1/users).
   * Useful for discovering teammates and resolving assignees to Notion user IDs.
   */
  async listUsers(cursor?: string, pageSize = 100): Promise<{
    results: Array<{
      id: string;
      name?: string;
      type?: "person" | "bot";
      avatar_url?: string | null;
      person?: { email?: string };
    }>;
    has_more: boolean;
    next_cursor: string | null;
  }> {
    const params = new URLSearchParams();
    params.set("page_size", Math.min(pageSize, 100).toString());
    if (cursor) {
      params.set("start_cursor", cursor);
    }
    const url = `${this.baseUrl}/users?${params.toString()}`;
    return this.request(url);
  }

  /**
   * Fetches a single page by ID.
   */
  async getPage(pageId: string): Promise<NotionPageResponse> {
    const cleanId = pageId.replace(/-/g, "");
    const url = `${this.baseUrl}/pages/${cleanId}`;
    return this.request<NotionPageResponse>(url);
  }

  /**
   * Fetches a Notion Database by ID.
   * In Notion API 2026-03-11, this returns the database container and its referenced data sources.
   */
  async getDatabase(databaseId: string): Promise<NotionDatabaseResponse> {
    const cleanId = databaseId.replace(/-/g, "");
    const url = `${this.baseUrl}/databases/${cleanId}`;
    return this.request<NotionDatabaseResponse>(url);
  }

  /**
   * Creates a new database in a parent page (POST /v1/databases).
   * Uses 2022-06-28 legacy database creation contract to ensure property schemas
   * are synchronously initialized and mapped into the underlying 2026-03-11 data source.
   */
  async createDatabase(payload: {
    parent: { type: "page_id"; page_id: string };
    title?: Array<{ type: "text"; text: { content: string } }>;
    properties: Record<string, unknown>;
  }): Promise<NotionDatabaseResponse> {
    const url = `${this.baseUrl}/databases`;
    return this.request<NotionDatabaseResponse>(url, {
      method: "POST",
      headers: {
        "Notion-Version": NOTION_LEGACY_API_VERSION,
      },
      body: JSON.stringify(payload),
    });
  }

  /**
   * Updates an existing database properties or title (PATCH /v1/databases/{id}).
   */
  async updateDatabase(
    databaseId: string,
    payload: {
      title?: Array<{ type: "text"; text: { content: string } }>;
      properties?: Record<string, unknown>;
      in_trash?: boolean;
    }
  ): Promise<NotionDatabaseResponse> {
    const cleanId = databaseId.replace(/-/g, "");
    const url = `${this.baseUrl}/databases/${cleanId}`;
    return this.request<NotionDatabaseResponse>(url, {
      method: "PATCH",
      headers: {
        "Notion-Version": NOTION_LEGACY_API_VERSION,
      },
      body: JSON.stringify(payload),
    });
  }

  /**
   * Queries pages in a database (API 2022-06-28 legacy database query endpoint).
   */
  async queryDatabase(
    databaseId: string,
    payload: Record<string, unknown> = {}
  ): Promise<{ results: NotionPageResponse[]; has_more: boolean; next_cursor: string | null }> {
    const cleanId = databaseId.replace(/-/g, "");
    const url = `${this.baseUrl}/databases/${cleanId}/query`;
    return this.request<{
      results: NotionPageResponse[];
      has_more: boolean;
      next_cursor: string | null;
    }>(url, {
      method: "POST",
      headers: {
        "Notion-Version": NOTION_LEGACY_API_VERSION,
      },
      body: JSON.stringify(payload),
    });
  }

  /**
   * Searches pages and databases accessible to the integration (POST /v1/search).
   */
  async search(payload: {
    query?: string;
    filter?: { value: "page" | "database" | "data_source"; property: "object" };
    sort?: { direction: "ascending" | "descending"; timestamp: "last_edited_time" };
    start_cursor?: string;
    page_size?: number;
  } = {}): Promise<{
    results: Array<any>;
    has_more: boolean;
    next_cursor: string | null;
  }> {
    const url = `${this.baseUrl}/search`;
    return this.request(url, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  /**
   * Fetches a Notion Data Source by ID (API 2026-03-11).
   * Data sources define the property schemas and contain records.
   */
  async getDataSource(dataSourceId: string): Promise<NotionDataSourceResponse> {
    const cleanId = dataSourceId.replace(/-/g, "");
    const url = `${this.baseUrl}/data_sources/${cleanId}`;
    return this.request<NotionDataSourceResponse>(url);
  }

  /**
   * Queries pages in a data source (API 2026-03-11).
   * Under Notion API 2026-03-11, queries target /v1/data_sources/{id}/query.
   * A 404 must be surfaced as a resource/access/ID error, not interpreted
   * as permission to switch endpoint models.
   */
  async queryDataSource(
    dataSourceId: string,
    filterPayload: Record<string, unknown> = {}
  ): Promise<{ results: NotionPageResponse[]; has_more: boolean; next_cursor: string | null }> {
    const cleanId = dataSourceId.replace(/-/g, "");
    const dsUrl = `${this.baseUrl}/data_sources/${cleanId}/query`;
    return this.request<{
      results: NotionPageResponse[];
      has_more: boolean;
      next_cursor: string | null;
    }>(dsUrl, {
      method: "POST",
      body: JSON.stringify(filterPayload),
    });
  }

  /**
   * Creates a new page in a data source or database.
   */
  async createPage(payload: {
    parent:
      | { type: "data_source_id"; data_source_id: string }
      | { type: "database_id"; database_id: string }
      | { type: "page_id"; page_id: string };
    properties: Record<string, unknown>;
    children?: NotionBlockObject[] | Array<Record<string, unknown>>;
  }): Promise<NotionPageResponse> {
    const url = `${this.baseUrl}/pages`;
    const sanitizedPayload: Record<string, unknown> = {
      ...payload,
    };
    if (Array.isArray(payload.children)) {
      sanitizedPayload.children = payload.children.map((child: any) =>
        typeof child === "object" && child !== null ? sanitizeBlockForNotionApi(child) : child
      );
    }
    return this.request<NotionPageResponse>(url, {
      method: "POST",
      body: JSON.stringify(sanitizedPayload),
    });
  }

  /**
   * Updates an existing page properties or archive status.
   */
  async updatePage(
    pageId: string,
    payload: {
      properties?: Record<string, unknown>;
      archived?: boolean;
      in_trash?: boolean;
    }
  ): Promise<NotionPageResponse> {
    const cleanId = pageId.replace(/-/g, "");
    const url = `${this.baseUrl}/pages/${cleanId}`;
    const bodyPayload: Record<string, unknown> = { ...payload };
    if (this.apiVersion === "2026-03-11" && "archived" in bodyPayload) {
      if (bodyPayload.in_trash === undefined) {
        bodyPayload.in_trash = bodyPayload.archived;
      }
      delete bodyPayload.archived;
    }
    return this.request<NotionPageResponse>(url, {
      method: "PATCH",
      body: JSON.stringify(bodyPayload),
    });
  }

  /**
   * Appends block children to a parent block or page (PATCH /v1/blocks/{id}/children).
   */
  async appendBlockChildren(
    blockId: string,
    children: NotionBlockObject[] | Array<Record<string, unknown>>
  ): Promise<NotionBlockChildrenResponse> {
    const cleanId = blockId.replace(/-/g, "");
    const url = `${this.baseUrl}/blocks/${cleanId}/children`;
    const sanitizedChildren = children.map((child: any) =>
      typeof child === "object" && child !== null ? sanitizeBlockForNotionApi(child) : child
    );
    return this.request<NotionBlockChildrenResponse>(url, {
      method: "PATCH",
      body: JSON.stringify({ children: sanitizedChildren }),
    });
  }

  /**
   * Fetches one page of block children.
   */
  async getBlockChildren(
    blockId: string,
    cursor?: string,
    pageSize = 100
  ): Promise<NotionBlockChildrenResponse> {
    const cleanId = blockId.replace(/-/g, "");
    const params = new URLSearchParams();
    params.set("page_size", Math.min(pageSize, 100).toString());
    if (cursor) {
      params.set("start_cursor", cursor);
    }
    const url = `${this.baseUrl}/blocks/${cleanId}/children?${params.toString()}`;
    return this.request<NotionBlockChildrenResponse>(url);
  }

  /**
   * Recursively fetches all block children for a given parent block or page,
   * handling pagination across multiple pages and nested blocks.
   */
  async getAllBlockChildren(
    blockId: string,
    maxDepth = 5,
    currentDepth = 0
  ): Promise<NotionBlockObject[]> {
    if (currentDepth > maxDepth) {
      return [];
    }

    const allBlocks: NotionBlockObject[] = [];
    let nextCursor: string | null = null;
    let hasMore = true;

    while (hasMore) {
      const response = await this.getBlockChildren(
        blockId,
        nextCursor ?? undefined
      );
      for (const block of response.results) {
        if (block.has_children && currentDepth < maxDepth) {
          // Recursively fetch nested children (e.g. toggle, nested list item, callout)
          const children = await this.getAllBlockChildren(
            block.id,
            maxDepth,
            currentDepth + 1
          );
          block.children = children;
        }
        allBlocks.push(block);
      }
      hasMore = response.has_more;
      nextCursor = response.next_cursor;
    }

    return allBlocks;
  }

  private async request<T>(url: string, options: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(url, {
        ...options,
        headers: {
          ...this.getHeaders(),
          ...(options.headers as Record<string, string> | undefined),
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        let errBody: any = null;
        try {
          errBody = await response.json();
        } catch {
          // ignore json parse errors
        }

        const message =
          errBody?.message ??
          `Notion API error HTTP ${response.status}: ${response.statusText}`;
        const code = errBody?.code ?? `HTTP_${response.status}`;
        throw new NotionApiError(message, response.status, code, errBody);
      }

      return (await response.json()) as T;
    } catch (err: unknown) {
      if (err instanceof NotionApiError) {
        throw err;
      }
      if (
        (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) ||
        controller.signal.aborted
      ) {
        throw new NotionApiError(
          `Notion API request timed out after ${this.timeoutMs}ms`,
          408,
          "REQUEST_TIMEOUT"
        );
      }
      throw new NotionApiError(
        `Failed to reach Notion API: ${
          err instanceof Error ? err.message : String(err)
        }`,
        500,
        "NETWORK_ERROR"
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

import {
  NOTION_API_VERSION,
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
   * Fetches a Notion Data Source by ID (API 2026-03-11).
   * Data sources define the property schemas and contain records.
   */
  async getDataSource(dataSourceId: string): Promise<NotionDataSourceResponse> {
    const cleanId = dataSourceId.replace(/-/g, "");
    const url = `${this.baseUrl}/data_sources/${cleanId}`;
    return this.request<NotionDataSourceResponse>(url);
  }

  /**
   * Queries pages in a data source or database.
   * Under Notion API 2026-03-11, queries target /v1/data_sources/{id}/query.
   * Falls back to /v1/databases/{id}/query if querying a database container.
   */
  async queryDataSource(
    dataSourceOrDbId: string,
    filterPayload: Record<string, unknown> = {}
  ): Promise<{ results: NotionPageResponse[]; has_more: boolean; next_cursor: string | null }> {
    const cleanId = dataSourceOrDbId.replace(/-/g, "");
    const dsUrl = `${this.baseUrl}/data_sources/${cleanId}/query`;
    try {
      return await this.request<{
        results: NotionPageResponse[];
        has_more: boolean;
        next_cursor: string | null;
      }>(dsUrl, {
        method: "POST",
        body: JSON.stringify(filterPayload),
      });
    } catch (err: unknown) {
      if (err instanceof NotionApiError && err.statusCode === 404) {
        // Fallback to database endpoint if ID refers to database container
        const dbUrl = `${this.baseUrl}/databases/${cleanId}/query`;
        return this.request<{
          results: NotionPageResponse[];
          has_more: boolean;
          next_cursor: string | null;
        }>(dbUrl, {
          method: "POST",
          body: JSON.stringify(filterPayload),
        });
      }
      throw err;
    }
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
    children?: NotionBlockObject[];
  }): Promise<NotionPageResponse> {
    const url = `${this.baseUrl}/pages`;
    return this.request<NotionPageResponse>(url, {
      method: "POST",
      body: JSON.stringify(payload),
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
    }
  ): Promise<NotionPageResponse> {
    const cleanId = pageId.replace(/-/g, "");
    const url = `${this.baseUrl}/pages/${cleanId}`;
    return this.request<NotionPageResponse>(url, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  }

  /**
   * Appends block children to a parent block or page (PATCH /v1/blocks/{id}/children).
   */
  async appendBlockChildren(
    blockId: string,
    children: NotionBlockObject[]
  ): Promise<NotionBlockChildrenResponse> {
    const cleanId = blockId.replace(/-/g, "");
    const url = `${this.baseUrl}/blocks/${cleanId}/children`;
    return this.request<NotionBlockChildrenResponse>(url, {
      method: "PATCH",
      body: JSON.stringify({ children }),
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
      if (err instanceof Error && err.name === "AbortError") {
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

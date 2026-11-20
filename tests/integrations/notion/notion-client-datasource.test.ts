import { describe, it, expect, vi } from "vitest";
import { NotionApiClient, NotionApiError } from "../../../src/integrations/notion/client.js";

describe("NotionApiClient queryDataSource (Milestone 7.3.1)", () => {
  it("fails closed on 404 from data_sources query endpoint without falling back to databases query", async () => {
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = url.toString();
      requestedUrls.push(urlStr);

      if (urlStr.includes("/data_sources/")) {
        return new Response(
          JSON.stringify({
            object: "error",
            status: 404,
            code: "object_not_found",
            message: "Could not find data source with ID: ds-invalid-404.",
          }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
      }

      if (urlStr.includes("/databases/")) {
        // If the client erroneously fell back to databases endpoint, this would be hit
        return new Response(
          JSON.stringify({ results: [], has_more: false, next_cursor: null }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    const client = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: mockFetch as any,
    });

    let thrownError: unknown;
    try {
      await client.queryDataSource("ds-invalid-404", {});
    } catch (err) {
      thrownError = err;
    }

    // Must throw NotionApiError with 404
    expect(thrownError).toBeInstanceOf(NotionApiError);
    expect((thrownError as NotionApiError).statusCode).toBe(404);
    expect((thrownError as NotionApiError).message).toContain("Could not find data source");

    // CRITICAL: Must NOT have attempted fallback to /databases/{id}/query
    expect(requestedUrls.some((u) => u.includes("/databases/"))).toBe(false);
    expect(requestedUrls.filter((u) => u.includes("/data_sources/dsinvalid404/query"))).toHaveLength(1);
  });

  it("successfully returns results when data source query succeeds", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = url.toString();
      if (urlStr.includes("/data_sources/dsvalid123/query")) {
        return new Response(
          JSON.stringify({
            results: [{ id: "page-1", object: "page", properties: {} }],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const client = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: mockFetch as any,
    });

    const res = await client.queryDataSource("ds-valid-123", {});
    expect(res.results).toHaveLength(1);
    expect(res.results[0].id).toBe("page-1");
  });

  it("fetches authenticated bot user information via getMe", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      if (url.toString().includes("/users/me")) {
        return new Response(
          JSON.stringify({
            object: "user",
            id: "bot-ops-brain",
            name: "Ops Brain Bot",
            type: "bot",
            bot: { workspace_name: "Lumina Workspace" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const client = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: mockFetch as any,
    });

    const bot = await client.getMe();
    expect(bot.id).toBe("bot-ops-brain");
    expect(bot.name).toBe("Ops Brain Bot");
    expect(bot.bot?.workspace_name).toBe("Lumina Workspace");
  });

  it("lists workspace users via listUsers", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      if (url.toString().includes("/users")) {
        return new Response(
          JSON.stringify({
            object: "list",
            results: [
              { object: "user", id: "usr-1", name: "Maya Patel", type: "person" },
              { object: "user", id: "usr-2", name: "Leo Chen", type: "person" },
            ],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const client = new NotionApiClient({
      apiKey: "secret_test_token",
      fetchFn: mockFetch as any,
    });

    const userList = await client.listUsers();
    expect(userList.results).toHaveLength(2);
    expect(userList.results[0].name).toBe("Maya Patel");
    expect(userList.results[1].name).toBe("Leo Chen");
  });
});

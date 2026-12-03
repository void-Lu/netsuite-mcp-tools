import { describe, expect, it, vi } from "vitest";
import { ConnectionProfile, McpUpstreamTarget, NetSuiteEndpoints } from "../domain/types";
import { EXTENSION_VERSION } from "../domain/version";
import { OAuthClient } from "../net/oauth-client";
import { McpAggregator } from "../transport/mcp-aggregator";

const profile: ConnectionProfile = { id: "profile-one", status: "verified", createdAt: "2026-01-01T00:00:00.000Z" };
const targets: McpUpstreamTarget[] = [
  { kind: "suiteapp", id: "com.first.tools", url: "https://first.test/mcp" },
  { kind: "suiteapp", id: "com.second.tools", url: "https://second.test/mcp" }
];
const endpoints: NetSuiteEndpoints = {
  accountId: "account",
  host: "account.suitetalk.api.netsuite.com",
  authorizationUrl: "https://account.test/auth",
  tokenUrl: "https://account.test/token",
  mcpUrl: targets[0].url,
  mcpTargets: targets
};
const route = { profile, endpoints, toolsSignature: "suiteapps:com.first.tools,com.second.tools" };

function createOAuthClient(): OAuthClient {
  return {
    getAccessToken: vi.fn(async () => "access-token"),
    invalidateAccessToken: vi.fn(async () => undefined)
  } as unknown as OAuthClient;
}

function createFetch(): typeof fetch {
  return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: { name?: string } };
    const targetName = url.includes("first.test") ? "first" : "second";
    if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { capabilities: { tools: {} } } }), { status: 200, headers: { "mcp-session-id": `${targetName}-session` } });
    if (body.method === "notifications/initialized") return new Response("", { status: 202 });
    if (body.method === "tools/list") {
      const tools = targetName === "first" ? [{ name: "shared", description: "first" }] : [{ name: "shared", description: "second" }, { name: "secondOnly" }];
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools } }), { status: 200 });
    }
    if (body.method === "tools/call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { targetName, name: body.params?.name } }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
}

describe("McpAggregator", () => {
  it("maps one virtual session, keeps the first duplicate, and routes calls to the owning SuiteApp", async () => {
    const aggregator = new McpAggregator(createOAuthClient(), createFetch());
    const initialized = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "test" } } })));
    const sessionId = initialized.headers?.["mcp-session-id"];
    expect(sessionId).toBeTruthy();

    await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), sessionId);
    const listed = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })), sessionId);
    const tools = JSON.parse(listed.body).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["shared", "secondOnly"]);
    expect(tools[0].description).toBe("first");

    const called = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "secondOnly" } })), sessionId);
    expect(JSON.parse(called.body).result).toEqual({ targetName: "second", name: "secondOnly" });
    expect(called.headers?.["mcp-session-id"]).toBe(sessionId);
    expect(await aggregator.handle(route, "DELETE", Buffer.alloc(0), sessionId)).toMatchObject({ status: 200, body: "" });
  });

  it("answers the empty tool mode locally", async () => {
    const aggregator = new McpAggregator(createOAuthClient());
    const emptyRoute = { ...route, endpoints: { ...endpoints, mcpTargets: [] } };
    const initialized = await aggregator.handleEmpty(emptyRoute, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })));
    const listed = await aggregator.handleEmpty(emptyRoute, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })));
    const called = await aggregator.handleEmpty(emptyRoute, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x" } })));
    const deleted = await aggregator.handleEmpty(emptyRoute, "DELETE", Buffer.alloc(0));
    expect(JSON.parse(initialized.body).result.serverInfo.version).toBe(EXTENSION_VERSION);
    expect(JSON.parse(listed.body).result.tools).toEqual([]);
    expect(JSON.parse(called.body).error.code).toBe(-32602);
    expect(deleted).toMatchObject({ status: 200, body: "" });
  });

  it("invalidates a 401 token once and does not replay a call", async () => {
    const oauth = createOAuthClient();
    let deny = false;
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": String(input).includes("first") ? "a" : "b" } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") return new Response(JSON.stringify({ result: { tools: [{ name: "one" }] } }), { status: 200 });
      if (deny) return new Response("unauthorized", { status: 401 });
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(oauth, fetchImplementation as unknown as typeof fetch);
    const initialized = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })));
    const sessionId = initialized.headers?.["mcp-session-id"];
    await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })), sessionId);
    deny = true;
    const before = fetchImplementation.mock.calls.length;
    const response = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "one" } })), sessionId);
    expect(response.status).toBe(401);
    expect(fetchImplementation.mock.calls.length - before).toBe(1);
    expect(oauth.invalidateAccessToken).toHaveBeenCalledOnce();
  });

  it("paginates and sanitizes tools, keeps the first duplicate, and logs the skipped target", async () => {
    const warn = vi.fn(async () => undefined);
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: { cursor?: string } };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": url.includes("first") ? "a" : "b" } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") {
        if (url.includes("second.test")) return new Response(JSON.stringify({ result: { tools: [{ name: "shared", description: "second" }] } }), { status: 200 });
        const tools = body.params?.cursor
          ? [{ name: "secondPage" }]
          : [{ name: "shared", description: "x".repeat(5000), inputSchema: { title: "root", type: "object" } }];
        return new Response(JSON.stringify({ result: { tools, ...(body.params?.cursor ? {} : { nextCursor: "page-2" }) } }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch, { info: vi.fn(), warn });
    const listed = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
    const tools = JSON.parse(listed.body).result.tools as Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;

    expect(tools.map((tool) => tool.name)).toEqual(["shared", "secondPage"]);
    expect(tools[0].description).toHaveLength(4000);
    expect(tools[0].inputSchema).toEqual({ type: "object" });
    expect(warn).toHaveBeenCalledWith("proxy_duplicate_tool_skipped", expect.objectContaining({
      toolName: "shared",
      keptTarget: "com.first.tools",
      skippedTarget: "com.second.tools"
    }));
  });

  it("degrades one failed target and normalizes an all-target JSON-RPC error", async () => {
    const oauth = createOAuthClient();
    const warn = vi.fn(async () => undefined);
    let failMode: "one" | "all" = "one";
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": url } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") {
        if (failMode === "all" || url.includes("second.test")) {
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "upstream failed" } }), { status: 400 });
        }
        return new Response(JSON.stringify({ result: { tools: [{ name: "one" }] } }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(oauth, fetchImplementation as unknown as typeof fetch, { info: vi.fn(), warn });
    const partial = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
    expect(partial.status).toBe(200);
    expect(JSON.parse(partial.body).result.tools).toEqual([{ name: "one" }]);
    expect(warn).toHaveBeenCalledWith("proxy_upstream_target_failed", expect.objectContaining({
      targetId: "com.second.tools",
      httpStatus: 400
    }));

    failMode = "all";
    aggregator.invalidate(profile.id);
    const failed = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
    expect(failed.status).toBe(200);
    expect(JSON.parse(failed.body).error.message).toBe("upstream failed");
  });

  it("builds the call route silently and does not broadcast an unknown tool", async () => {
    const calls: string[] = [];
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": url } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") return new Response(JSON.stringify({ result: { tools: [{ name: url.includes("first") ? "firstOnly" : "secondOnly" }] } }), { status: 200 });
      if (body.method === "tools/call") calls.push(url);
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch);
    const called = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing" } })));
    expect(JSON.parse(called.body).error.code).toBe(-32602);
    expect(calls).toEqual([]);
  });

  it("propagates a failed silent route build instead of reporting an unknown tool", async () => {
    const fetchImplementation = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") return new Response(JSON.stringify({ error: { code: -32000, message: "listing failed" } }), { status: 400 });
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch);
    const called = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "missing" } })));
    expect(called.status).toBe(200);
    expect(JSON.parse(called.body).error.message).toBe("listing failed");
  });

  it("lazily initializes a newly added target with the original initialize params", async () => {
    const initBodies: unknown[] = [];
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: unknown };
      if (body.method === "initialize") {
        initBodies.push(body.params);
        return new Response("{}", { status: 200, headers: { "mcp-session-id": String(input) } });
      }
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      return new Response(JSON.stringify({ result: { tools: [{ name: String(input).includes("first") ? "one" : "two" }] } }), { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch);
    const initParams = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "client", version: "1" } };
    const initialized = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams })));
    const sessionId = initialized.headers?.["mcp-session-id"];
    const updated = { ...route, toolsSignature: "suiteapps:com.first.tools,com.second.tools,com.third.tools", endpoints: { ...endpoints, mcpTargets: [...targets, { kind: "suiteapp" as const, id: "com.third.tools", url: "https://third.test/mcp" }] } };

    aggregator.invalidate(profile.id);
    const listed = await aggregator.handle(updated, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })), sessionId);
    expect(listed.status).toBe(200);
    expect(initBodies[1]).toEqual(initParams);
    expect(initBodies).toHaveLength(3);
    expect(initBodies[2]).toEqual(initParams);
  });

  it("preserves JSON-RPC 401 bodies during initialize, tools/list and tools/call", async () => {
    const unauthorizedBody = JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32001, message: "invalid token" } });
    const oauth = createOAuthClient();
    let denyInitialize = true;
    const initializeFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize" && String(input).includes("first.test") && denyInitialize) {
        return new Response(unauthorizedBody, { status: 401 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.method === "initialize" ? 1 : 2, result: { capabilities: { tools: {} }, tools: [{ name: "callMe" }] } }), {
        status: body.method === "notifications/initialized" ? 202 : 200,
        headers: body.method === "initialize" ? { "mcp-session-id": String(input) } : undefined
      });
    });
    const initializeAggregator = new McpAggregator(oauth, initializeFetch as unknown as typeof fetch);
    const initializeResponse = await initializeAggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })));
    expect(initializeResponse).toMatchObject({ status: 401, body: unauthorizedBody });
    expect(initializeFetch).toHaveBeenCalledTimes(2);

    denyInitialize = false;
    const listFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": String(input) } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list" && String(input).includes("first.test")) return new Response(unauthorizedBody, { status: 401 });
      if (body.method === "tools/list") return new Response(JSON.stringify({ result: { tools: [{ name: "callMe" }] } }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    const listAggregator = new McpAggregator(oauth, listFetch as unknown as typeof fetch);
    const listed = await listAggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })));
    expect(listed).toMatchObject({ status: 401, body: unauthorizedBody });
    expect(listFetch.mock.calls.filter((call) => JSON.parse(String(call[1]?.body ?? "{}")).method === "tools/list")).toHaveLength(2);

    const callFetch = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": String(input) } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") return new Response(JSON.stringify({ result: { tools: [{ name: "callMe" }] } }), { status: 200 });
      if (body.method === "tools/call") return new Response(unauthorizedBody, { status: 401 });
      return new Response("{}", { status: 200 });
    });
    const callAggregator = new McpAggregator(oauth, callFetch as unknown as typeof fetch);
    const initialized = await callAggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })));
    const sessionId = initialized.headers?.["mcp-session-id"];
    const called = await callAggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "callMe" } })), sessionId);
    expect(called).toMatchObject({ status: 401, body: unauthorizedBody });
    expect(callFetch.mock.calls.filter((call) => JSON.parse(String(call[1]?.body ?? "{}")).method === "tools/call")).toHaveLength(1);
  });

  it("keeps initialized partial targets available through notifications and tools/list", async () => {
    const warn = vi.fn(async () => undefined);
    const methods: Array<{ target: string; method: string }> = [];
    const fetchImplementation = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const target = String(input).includes("first.test") ? "com.first.tools" : "com.second.tools";
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      methods.push({ target, method: body.method ?? "" });
      if (body.method === "initialize" && target === "com.second.tools") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "offline" } }), { status: 400 });
      }
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": "first-session" } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "tools/list") return new Response(JSON.stringify({ result: { tools: [{ name: "available" }] } }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch, { info: vi.fn(), warn });
    const initialized = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })));
    const sessionId = initialized.headers?.["mcp-session-id"];
    expect(initialized.status).toBe(200);

    const notification = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), sessionId);
    expect(notification.status).toBe(202);
    expect(methods.filter((entry) => entry.method === "notifications/initialized")).toEqual([
      { target: "com.first.tools", method: "notifications/initialized" }
    ]);

    const listed = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })), sessionId);
    expect(JSON.parse(listed.body).result.tools).toEqual([{ name: "available" }]);
    expect(warn).toHaveBeenCalledWith("proxy_upstream_target_failed", expect.objectContaining({
      targetId: "com.second.tools",
      httpStatus: 400
    }));
  });

  it("throws when every implicit initialized notification target fails with a network error", async () => {
    const aggregator = new McpAggregator(createOAuthClient(), vi.fn<typeof fetch>(async () => {
      throw new TypeError("network unavailable");
    }));
    await expect(aggregator.handle(route, "POST", Buffer.from(JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized"
    })))).rejects.toThrow("network unavailable");
  });

  it("propagates a 401 from a non-tools request without replaying it", async () => {
    const oauth = createOAuthClient();
    const fetchImplementation = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      if (body.method === "resources/list") return new Response("unauthorized", { status: 401 });
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(oauth, fetchImplementation as unknown as typeof fetch);
    const initialized = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })));
    await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), initialized.headers?.["mcp-session-id"]);
    const before = fetchImplementation.mock.calls.length;
    const response = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "resources/list" })), initialized.headers?.["mcp-session-id"]);
    expect(response.status).toBe(401);
    expect(fetchImplementation.mock.calls.length - before).toBe(1);
  });

  it("parses an SSE event whose data line is not the first line", async () => {
    const fetchImplementation = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      return new Response(`event: message\ndata: ${JSON.stringify({ result: { tools: [{ name: "sseTool" }] } })}\n\n`, { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch);
    const listed = await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
    expect(JSON.parse(listed.body).result.tools[0].name).toBe("sseTool");
  });

  it("uses valid default initialize params for an implicit tools/list session", async () => {
    let initParams: unknown;
    const fetchImplementation = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: unknown };
      if (body.method === "initialize") {
        initParams = body.params;
        return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
      }
      if (body.method === "notifications/initialized") return new Response("", { status: 202 });
      return new Response(JSON.stringify({ result: { tools: [{ name: "one" }] } }), { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch);
    await aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })));
    expect(initParams).toMatchObject({ protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "netsuite-mcp-tools", version: EXTENSION_VERSION } });
  });

  it("fails initialization when the initialized notification is rejected", async () => {
    const fetchImplementation = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
      if (body.method === "notifications/initialized") return new Response("rejected", { status: 500 });
      return new Response("{}", { status: 200 });
    });
    const aggregator = new McpAggregator(createOAuthClient(), fetchImplementation as unknown as typeof fetch);
    await expect(aggregator.handle(route, "POST", Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))))
      .rejects.toMatchObject({ httpStatus: 500 });
  });
});

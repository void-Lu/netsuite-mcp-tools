import { createServer, Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProfile, McpUpstreamTarget, NetSuiteEndpoints } from "../domain/types";
import { OAuthClient } from "../net/oauth-client";
import { RedactedLogger } from "../services/redacted-logger";
import { McpProxy, ProxyRoute } from "../transport/mcp-proxy";

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("McpProxy Custom Tools routing", () => {
  it("aggregates, switches to a new single target, and serves an empty list", async () => {
    const first = await upstream("first", ["shared", "firstOnly"]);
    const second = await upstream("second", ["shared", "secondOnly"]);
    const third = await upstream("third", ["thirdOnly"]);
    const profile: ConnectionProfile = { id: "custom-profile", status: "verified", createdAt: "2026-01-01T00:00:00.000Z" };
    let targets: McpUpstreamTarget[] = [first.target, second.target];
    let signature = "suiteapps:com.first.tools,com.second.tools";
    const endpoints = (): NetSuiteEndpoints => ({
      accountId: "account",
      host: "account.suitetalk.api.netsuite.com",
      authorizationUrl: "https://account.test/auth",
      tokenUrl: "https://account.test/token",
      mcpUrl: targets[0]?.url ?? "",
      mcpTargets: targets
    });
    const oauth = {
      getAccessToken: vi.fn(async () => "token"),
      invalidateAccessToken: vi.fn(async () => undefined)
    } as unknown as OAuthClient;
    const proxy = new McpProxy(
      oauth,
      async () => ({ profile, endpoints: endpoints(), toolsSignature: signature } satisfies ProxyRoute),
      new RedactedLogger(join(await workspace(), "logs"))
    );
    const port = await proxy.start(0);
    const url = `http://127.0.0.1:${port}/${profile.id}/mcp`;

    const initialized = await post(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test" } } });
    const sessionId = initialized.headers.get("mcp-session-id") ?? undefined;
    expect(sessionId).toBeTruthy();
    await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
    const listed = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sessionId);
    expect(JSON.parse(await listed.text()).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["shared", "firstOnly", "secondOnly"]);

    targets = [third.target];
    signature = "suiteapps:com.third.tools";
    const switched = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/list" }, sessionId);
    expect(switched.status).toBe(200);
    expect(JSON.parse(await switched.text()).result.tools).toEqual([{ name: "thirdOnly" }]);
    expect(switched.headers.get("mcp-session-id")).toBe(sessionId);
    expect(third.methods).toContain("initialize");

    const reconnected = await post(url, { jsonrpc: "2.0", id: 4, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "reconnected" } } });
    expect(reconnected.status).toBe(200);
    expect(reconnected.headers.get("mcp-session-id")).toBe("third-session");
    const reconnectedSession = reconnected.headers.get("mcp-session-id") ?? undefined;
    const directList = await post(url, { jsonrpc: "2.0", id: 5, method: "tools/list" }, reconnectedSession);
    expect(JSON.parse(await directList.text()).result.tools).toEqual([{ name: "thirdOnly" }]);
    expect(third.methods.filter((method) => method === "initialize")).toHaveLength(2);

    targets = [];
    signature = "suiteapps:";
    const empty = await post(url, { jsonrpc: "2.0", id: 4, method: "tools/list" }, sessionId);
    expect(empty.status).toBe(200);
    expect(JSON.parse(await empty.text()).result.tools).toEqual([]);
    const emptyCall = await post(url, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "missing" } }, sessionId);
    expect(emptyCall.status).toBe(200);
    expect(JSON.parse(await emptyCall.text()).error.code).toBe(-32602);
    await proxy.stop();
  });

  it("routes tools/call to one SuiteApp and preserves its JSON-RPC 401 response", async () => {
    const first = await upstream("first-call", ["firstOnly"]);
    const second = await upstream("second-call", ["secondOnly"], 401);
    const profile: ConnectionProfile = { id: "custom-call-profile", status: "verified", createdAt: "2026-01-01T00:00:00.000Z" };
    const targets = [first.target, second.target];
    const endpoints: NetSuiteEndpoints = {
      accountId: "account",
      host: "account.suitetalk.api.netsuite.com",
      authorizationUrl: "https://account.test/auth",
      tokenUrl: "https://account.test/token",
      mcpUrl: first.target.url,
      mcpTargets: targets
    };
    const oauth = {
      getAccessToken: vi.fn(async () => "token"),
      invalidateAccessToken: vi.fn(async () => undefined)
    } as unknown as OAuthClient;
    const proxy = new McpProxy(
      oauth,
      async () => ({ profile, endpoints, toolsSignature: "suiteapps:one,two" } satisfies ProxyRoute),
      new RedactedLogger(join(await workspace(), "logs"))
    );
    const port = await proxy.start(0);
    const url = `http://127.0.0.1:${port}/${profile.id}/mcp`;
    const initialized = await post(url, { jsonrpc: "2.0", id: 1, method: "initialize" });
    const sessionId = initialized.headers.get("mcp-session-id") ?? undefined;
    await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
    await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, sessionId);

    const called = await post(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "secondOnly" } }, sessionId);
    expect(called.status).toBe(401);
    expect(JSON.parse(await called.text())).toMatchObject({ error: { code: -32001, message: "invalid token" } });
    expect(second.methods.filter((method) => method === "tools/call")).toHaveLength(1);
    expect(first.methods.filter((method) => method === "tools/call")).toHaveLength(0);
    expect(oauth.invalidateAccessToken).toHaveBeenCalledOnce();
    await proxy.stop();
  });
});

async function upstream(label: string, tools: string[], callStatus = 200): Promise<{ target: McpUpstreamTarget; methods: string[] }> {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method?: string; id?: unknown } : {};
      if (body.method) methods.push(body.method);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (body.method === "initialize") headers["mcp-session-id"] = `${label}-session`;
      if (body.method === "notifications/initialized") {
        response.writeHead(202, headers);
        response.end();
        return;
      }
      if (body.method === "tools/call" && callStatus === 401) {
        response.writeHead(401, headers);
        response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "invalid token" } }));
        return;
      }
      const result = body.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: label, version: "1" } }
        : body.method === "tools/list"
          ? { tools: tools.map((name) => ({ name })) }
          : {};
      response.writeHead(200, headers);
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("upstream port missing");
  return { target: { kind: "suiteapp", id: `com.${label}.tools`, url: `http://127.0.0.1:${address.port}/mcp` }, methods };
}

async function post(url: string, body: unknown, sessionId?: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
    body: JSON.stringify(body)
  });
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "netsuite-mcp-proxy-custom-"));
  roots.push(root);
  return root;
}

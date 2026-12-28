import { randomUUID } from "node:crypto";
import { ConnectionProfile, McpUpstreamTarget, NetSuiteEndpoints, NetSuiteMcpError } from "../domain/types";
import { EXTENSION_VERSION } from "../domain/version";
import { OAuthClient } from "../net/oauth-client";
import {
  parseJsonRpcMessage,
  shouldNormalizeJsonRpcErrorHttpStatus
} from "../util/mcp-jsonrpc";
import { sanitizeToolDefinition } from "../util/sanitize-mcp-tools";

const PROTOCOL_VERSION = "2025-06-18";
const MAX_TOOL_PAGES = 20;

export interface McpAggregatorLogger {
  info(event: string, fields?: Record<string, unknown>): Promise<void>;
  warn(event: string, fields?: Record<string, unknown>): Promise<void>;
}

export interface AggregateRoute {
  profile: ConnectionProfile;
  endpoints: NetSuiteEndpoints;
  toolsSignature: string;
}

interface UpstreamSession {
  sessionId?: string;
  initialized: boolean;
}

interface VirtualSession {
  id: string;
  profileId: string;
  initParams: Record<string, unknown>;
  upstreams: Map<string, UpstreamSession>;
}

export interface AggregateResult {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

interface TargetFailure {
  target: McpUpstreamTarget;
  result?: AggregateResult;
}

export class McpAggregator {
  private readonly sessions = new Map<string, VirtualSession>();
  private readonly routes = new Map<string, { signature: string; tools: Map<string, string> }>();

  public constructor(
    private readonly oauthClient: OAuthClient,
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly logger?: McpAggregatorLogger
  ) {}

  /** Drop routing snapshots while keeping client sessions available for hot updates. */
  public invalidate(profileId?: string): void {
    if (profileId) {
      this.routes.delete(profileId);
      return;
    }
    this.routes.clear();
  }

  public clearSessions(profileId?: string): void {
    if (profileId) {
      for (const [id, session] of this.sessions) {
        if (session.profileId === profileId) this.sessions.delete(id);
      }
      this.routes.delete(profileId);
      return;
    }
    this.sessions.clear();
    this.routes.clear();
  }

  public async handle(route: AggregateRoute, method: string, body: Buffer, sessionId?: string): Promise<AggregateResult> {
    if (method === "DELETE") return this.deleteSession(route, sessionId);

    const rpc = parseJsonRpcMessage(body.toString("utf8"));
    if (!rpc || typeof rpc.method !== "string") return result(400, { error: "Invalid JSON-RPC request." });
    if (rpc.method === "ping") return result(200, { jsonrpc: "2.0", id: rpc.id, result: {} });

    const targets = route.endpoints.mcpTargets;
    const token = await this.oauthClient.getAccessToken(route.profile, route.endpoints);
    if (rpc.method === "initialize") return this.initialize(route, targets, token, rpc);

    const session = this.getSession(route, sessionId);
    if (rpc.method === "notifications/initialized") {
      const candidates = session.upstreams.size > 0
        ? targets.filter((target) => session.upstreams.has(target.id))
        : targets;
      const pending = candidates.filter((target) => !session.upstreams.get(target.id)?.initialized);
      const outcomes = await Promise.all(pending.map(async (target) => {
        try {
          const response = await this.notifyInitialized(route, target, session, token);
          return response?.status === 401
            ? { target, unauthorized: await this.aggregateResponse(response, session.id) }
            : { target };
        } catch (error) {
          await this.warn("proxy_upstream_target_failed", {
            profile: route.profile.id.slice(0, 8),
            targetId: target.id,
            httpStatus: error instanceof NetSuiteMcpError ? error.httpStatus ?? null : null
          });
          return { target, error };
        }
      }));
      const unauthorized = outcomes.find((entry) => "unauthorized" in entry)?.unauthorized;
      if (unauthorized) return unauthorized;
      const failure = outcomes.find((entry) => "error" in entry);
      if (outcomes.length > 0 && failure && outcomes.every((entry) => "error" in entry)) throw failure.error;
      return { status: 202, body: "" };
    }

    if (rpc.method === "tools/list") return this.listTools(route, targets, session, token, rpc);
    if (rpc.method === "tools/call") return this.callTool(route, targets, session, token, rpc, body);

    const target = targets[0];
    const unauthorized = await this.ensureTarget(route, target, session, token);
    if (unauthorized) return this.aggregateResponse(unauthorized, session.id);
    return this.forwardRpc(target, token, body, session.upstreams.get(target.id)?.sessionId, session.id, route.profile.id);
  }

  public async handleEmpty(route: AggregateRoute, method: string, body: Buffer): Promise<AggregateResult> {
    if (method === "DELETE") return { status: 200, body: "" };
    const rpc = parseJsonRpcMessage(body.toString("utf8"));
    if (!rpc) return result(400, { error: "Invalid JSON-RPC request." });
    if (rpc.method === "initialize") {
      const id = randomUUID();
      const initParams = readInitParams(rpc.params);
      this.sessions.set(id, { id, profileId: route.profile.id, initParams, upstreams: new Map() });
      return result(200, {
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          protocolVersion: typeof initParams.protocolVersion === "string" ? initParams.protocolVersion : PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "netsuite-mcp-tools", version: EXTENSION_VERSION }
        }
      }, { "mcp-session-id": id });
    }
    if (rpc.method === "notifications/initialized") return { status: 202, body: "" };
    if (rpc.method === "tools/list") return result(200, { jsonrpc: "2.0", id: rpc.id, result: { tools: [] } });
    if (rpc.method === "tools/call") return result(200, rpcError(rpc.id, -32602, "当前未启用任何 SuiteApp MCP 工具。请通过插件添加 custom tools 或通过 CLI reset 初始化 tools 列表。"));
    if (rpc.method === "ping") return result(200, { jsonrpc: "2.0", id: rpc.id, result: {} });
    return result(200, rpcError(rpc.id, -32601, "Capability not supported."));
  }

  private async initialize(route: AggregateRoute, targets: readonly McpUpstreamTarget[], token: string, rpc: Record<string, unknown>): Promise<AggregateResult> {
    const sessionId = randomUUID();
    const session: VirtualSession = {
      id: sessionId,
      profileId: route.profile.id,
      initParams: readInitParams(rpc.params),
      upstreams: new Map()
    };
    this.sessions.set(sessionId, session);

    const outcomes = await Promise.all(targets.map(async (target) => {
      try {
        const response = await this.fetchTarget(
          target,
          token,
          { method: "POST", body: JSON.stringify(rpc), headers: { "content-type": "application/json" } },
          undefined,
          route.profile.id
        );
        const forwarded = await this.aggregateResponse(response);
        if (forwarded.status === 401) return { target, unauthorized: forwarded };
        const payload = parseJsonRpcMessage(forwarded.body);
        if (forwarded.status < 200 || forwarded.status >= 300 || !payload || payload.error) {
          await this.warn("proxy_upstream_target_failed", { profile: route.profile.id.slice(0, 8), targetId: target.id, httpStatus: response.status });
          return { target, failure: { target, result: forwarded } };
        }
        session.upstreams.set(target.id, { sessionId: response.headers.get("mcp-session-id") ?? undefined, initialized: false });
        return { target, payload };
      } catch {
        await this.warn("proxy_upstream_target_failed", { profile: route.profile.id.slice(0, 8), targetId: target.id, httpStatus: null });
        return { target, failure: { target } };
      }
    }));

    const unauthorized = outcomes.find((entry) => "unauthorized" in entry)?.unauthorized;
    if (unauthorized) {
      this.sessions.delete(sessionId);
      return unauthorized;
    }
    const successes = outcomes.filter((entry) => "payload" in entry) as Array<{ target: McpUpstreamTarget; payload: Record<string, unknown> }>;
    if (successes.length === 0) {
      this.sessions.delete(sessionId);
      const failure = outcomes.find((entry) => "failure" in entry)?.failure as TargetFailure | undefined;
      return failure?.result && (parseJsonRpcMessage(failure.result.body)?.error || shouldNormalizeJsonRpcErrorHttpStatus(failure.result.status, failure.result.body))
        ? failure.result
        : result(502, { error: "All SuiteApp MCP endpoints failed to initialize." });
    }
    const first = successes[0].payload;
    return result(200, {
      ...first,
      id: rpc.id,
      result: {
        ...(asRecord(first.result) ?? {}),
        capabilities: { ...(asRecord(asRecord(first.result)?.capabilities) ?? {}), tools: {} }
      }
    }, { "mcp-session-id": sessionId });
  }

  private async listTools(route: AggregateRoute, targets: readonly McpUpstreamTarget[], session: VirtualSession, token: string, rpc: Record<string, unknown>): Promise<AggregateResult> {
    const gathered = await Promise.all(targets.map(async (target): Promise<{ target: McpUpstreamTarget; tools: unknown[]; unauthorized?: AggregateResult; failure?: TargetFailure }> => {
      try {
        const unauthorized = await this.ensureTarget(route, target, session, token);
        if (unauthorized) return { target, tools: [], unauthorized: await this.aggregateResponse(unauthorized, session.id) };
        const tools: unknown[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
          const request = { ...rpc, params: cursor ? { cursor } : {} };
          const response = await this.fetchTarget(
            target,
            token,
            { method: "POST", body: JSON.stringify(request), headers: { "content-type": "application/json" } },
            session.upstreams.get(target.id)?.sessionId,
            route.profile.id
          );
          const forwarded = await this.aggregateResponse(response);
          if (forwarded.status === 401) return { target, tools: [], unauthorized: { ...forwarded, headers: { ...forwarded.headers, "mcp-session-id": session.id } } };
          const payload = parseJsonRpcMessage(forwarded.body);
          if (forwarded.status < 200 || forwarded.status >= 300 || !payload || payload.error) {
            await this.warn("proxy_upstream_target_failed", {
              profile: route.profile.id.slice(0, 8),
              targetId: target.id,
              httpStatus: response.status
            });
            return { target, tools: [], failure: { target, result: forwarded } };
          }
          const data = asRecord(payload.result);
          if (Array.isArray(data?.tools)) tools.push(...data.tools);
          cursor = typeof data?.nextCursor === "string" && data.nextCursor ? data.nextCursor : undefined;
          if (!cursor) break;
          if (page === MAX_TOOL_PAGES - 1) throw new NetSuiteMcpError("upstream-tools-list-pagination", "SuiteApp tools/list exceeded the pagination limit.");
        }
        return { target, tools };
      } catch (error) {
        await this.warn("proxy_upstream_target_failed", {
          profile: route.profile.id.slice(0, 8),
          targetId: target.id,
          httpStatus: error instanceof NetSuiteMcpError ? error.httpStatus ?? null : null
        });
        return { target, tools: [], failure: { target } };
      }
    }));

    const unauthorized = gathered.find((entry) => entry.unauthorized)?.unauthorized;
    if (unauthorized) return unauthorized;
    const available = gathered.filter((entry) => !entry.failure);
    if (available.length === 0) {
      const failures = gathered.flatMap((entry) => entry.failure ? [entry.failure] : []);
      const rpcErrorResult = failures.find((entry) => entry.result && (parseJsonRpcMessage(entry.result.body)?.error || shouldNormalizeJsonRpcErrorHttpStatus(entry.result.status, entry.result.body)))?.result;
      return rpcErrorResult ?? result(502, { error: "All SuiteApp MCP endpoints failed to list tools." });
    }

    const names = new Set<string>();
    const keptTargets = new Map<string, string>();
    const merged: unknown[] = [];
    const toolRoutes = new Map<string, string>();
    for (const entry of available) {
      for (const rawTool of entry.tools) {
        const tool = sanitizeToolDefinition(rawTool);
        const name = asRecord(tool)?.name;
        if (typeof name !== "string") continue;
        if (names.has(name)) {
          await this.warn("proxy_duplicate_tool_skipped", {
            profile: route.profile.id.slice(0, 8),
            toolName: name,
            keptTarget: keptTargets.get(name),
            skippedTarget: entry.target.id
          });
          continue;
        }
        names.add(name);
        keptTargets.set(name, entry.target.id);
        merged.push(tool);
        toolRoutes.set(name, entry.target.id);
      }
    }
    this.routes.set(route.profile.id, { signature: route.toolsSignature, tools: toolRoutes });
    return result(200, { jsonrpc: "2.0", id: rpc.id, result: { tools: merged } }, { "mcp-session-id": session.id });
  }

  private async callTool(route: AggregateRoute, targets: readonly McpUpstreamTarget[], session: VirtualSession, token: string, rpc: Record<string, unknown>, body: Buffer): Promise<AggregateResult> {
    const params = asRecord(rpc.params);
    if (typeof params?.name !== "string" || !params.name) return result(200, rpcError(rpc.id, -32602, "Tool name is required."), { "mcp-session-id": session.id });

    let table = this.routes.get(route.profile.id);
    if (!table || table.signature !== route.toolsSignature) {
      const listed = await this.listTools(route, targets, session, token, { ...rpc, method: "tools/list", params: {} });
      if (listed.status !== 200 || parseJsonRpcMessage(listed.body)?.error) return listed;
      table = this.routes.get(route.profile.id);
    }
    const targetId = table?.tools.get(params.name);
    const target = targets.find((candidate) => candidate.id === targetId);
    if (!target) return result(200, rpcError(rpc.id, -32602, `Unknown tool: ${params.name}`), { "mcp-session-id": session.id });

    const unauthorized = await this.ensureTarget(route, target, session, token);
    if (unauthorized) return this.aggregateResponse(unauthorized, session.id);
    return this.forwardRpc(target, token, body, session.upstreams.get(target.id)?.sessionId, session.id, route.profile.id);
  }

  private async ensureTarget(route: AggregateRoute, target: McpUpstreamTarget, session: VirtualSession, token: string): Promise<Response | undefined> {
    const current = session.upstreams.get(target.id);
    if (current?.initialized) return undefined;
    if (current?.sessionId) {
      return this.initializeNotification(route, target, session, token, current);
    }

    const init = await this.fetchTarget(
      target,
      token,
      {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: session.initParams }),
        headers: { "content-type": "application/json" }
      },
      undefined,
      route.profile.id
    );
    if (init.status === 401) return init;
    if (!init.ok) throw new NetSuiteMcpError("upstream-initialize-failed", `SuiteApp ${target.id} MCP initialize failed.`, undefined, init.status);
    const state: UpstreamSession = { sessionId: init.headers.get("mcp-session-id") ?? undefined, initialized: false };
    session.upstreams.set(target.id, state);
    return this.initializeNotification(route, target, session, token, state);
  }

  private async initializeNotification(route: AggregateRoute, target: McpUpstreamTarget, session: VirtualSession, token: string, state: UpstreamSession): Promise<Response | undefined> {
    const response = await this.fetchTarget(
      target,
      token,
      { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }), headers: { "content-type": "application/json" } },
      state.sessionId,
      route.profile.id
    );
    if (response.status === 401) return response;
    if (!response.ok) throw new NetSuiteMcpError("upstream-initialized-failed", `SuiteApp ${target.id} MCP initialization notification failed.`, undefined, response.status);
    state.initialized = true;
    session.upstreams.set(target.id, state);
    return undefined;
  }

  private async notifyInitialized(route: AggregateRoute, target: McpUpstreamTarget, session: VirtualSession, token: string): Promise<Response | undefined> {
    const state = session.upstreams.get(target.id);
    if (state?.initialized) return undefined;
    return state ? this.initializeNotification(route, target, session, token, state) : this.ensureTarget(route, target, session, token);
  }

  private async forwardRpc(target: McpUpstreamTarget, token: string, body: Buffer, upstreamSessionId: string | undefined, virtualSessionId: string, profileId: string): Promise<AggregateResult> {
    const response = await this.fetchTarget(
      target,
      token,
      { method: "POST", body: body.toString("utf8"), headers: { "content-type": "application/json" } },
      upstreamSessionId,
      profileId
    );
    return this.aggregateResponse(response, virtualSessionId);
  }

  private async fetchTarget(target: McpUpstreamTarget, token: string, init: RequestInit, sessionId?: string, profileId?: string): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("accept", "application/json, text/event-stream");
    if (sessionId) headers.set("mcp-session-id", sessionId);
    const response = await this.fetchImplementation(target.url, { ...init, headers });
    if (response.status === 401 && profileId) await this.oauthClient.invalidateAccessToken(profileId, token);
    return response;
  }

  private getSession(route: AggregateRoute, id: string | undefined): VirtualSession {
    const existing = id ? this.sessions.get(id) : undefined;
    if (existing?.profileId === route.profile.id) return existing;
    const sessionId = existing ? randomUUID() : (id || randomUUID());
    const session: VirtualSession = {
      id: sessionId,
      profileId: route.profile.id,
      initParams: defaultInitParams(),
      upstreams: new Map()
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  private async deleteSession(route: AggregateRoute, sessionId: string | undefined): Promise<AggregateResult> {
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (!session) return { status: 200, body: "" };
    try {
      const token = await this.oauthClient.getAccessToken(route.profile, route.endpoints);
      const upstreams = route.endpoints.mcpTargets.flatMap((target) => {
        const state = session.upstreams.get(target.id);
        return state?.sessionId ? [{ target, sessionId: state.sessionId }] : [];
      });
      await Promise.allSettled(upstreams.map(({ target, sessionId: upstreamSessionId }) => this.fetchTarget(
        target,
        token,
        { method: "DELETE" },
        upstreamSessionId,
        route.profile.id
      )));
    } catch {
      // The local session is discarded even when best-effort upstream cleanup fails.
    } finally {
      this.sessions.delete(session.id);
    }
    return { status: 200, body: "" };
  }

  private async aggregateResponse(response: Response, virtualSessionId?: string): Promise<AggregateResult> {
    const headers: Record<string, string> = {};
    const contentType = response.headers.get("content-type");
    if (contentType) headers["content-type"] = contentType;
    if (virtualSessionId) headers["mcp-session-id"] = virtualSessionId;
    const body = await response.text();
    const status = response.status !== 401 && shouldNormalizeJsonRpcErrorHttpStatus(response.status, body) ? 200 : response.status;
    return { status, body, headers };
  }

  private async warn(event: string, fields: Record<string, unknown>): Promise<void> {
    try {
      await this.logger?.warn(event, fields);
    } catch {
      // Diagnostics cannot interrupt proxy traffic.
    }
  }
}

function readInitParams(value: unknown): Record<string, unknown> {
  const params = asRecord(value);
  return params ? { ...params } : defaultInitParams();
}

function defaultInitParams(): Record<string, unknown> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "netsuite-mcp-tools", version: EXTENSION_VERSION }
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function result(status: number, payload: unknown, headers?: Record<string, string>): AggregateResult {
  return { status, body: JSON.stringify(payload), headers: { "content-type": "application/json; charset=utf-8", ...headers } };
}

import { ConnectionProfile, HealthCheckResult, HealthCheckTargetResult, McpUpstreamTarget, NetSuiteEndpoints, NetSuiteMcpError } from "../domain/types";
import { EXTENSION_VERSION } from "../domain/version";
import { OAuthClient } from "../net/oauth-client";
import { parseJsonRpcPayload } from "../util/mcp-jsonrpc";
import { redactIdentifier } from "../util/redaction";

const PROTOCOL_VERSION = "2025-06-18";
const MAX_TOOLS_LIST_PAGES = 20;

type HealthCheckPhase = "token" | "initialize" | "notifications/initialized" | "tools/list";

interface HealthCheckPhaseDefinition {
  phase: HealthCheckPhase;
  mcpMethod: string | null;
}

interface HealthCheckPhaseResult<T> {
  value: T;
  httpStatus: number | null;
}

export interface HealthCheckLogger {
  info(event: string, fields?: Record<string, unknown>): Promise<void>;
  error(event: string, fields?: Record<string, unknown>): Promise<void>;
}

export interface DiscoveredMcpTool {
  name: string;
  description?: string;
  category: "standard" | "custom";
}

const HEALTH_CHECK_PHASES = {
  token: { phase: "token", mcpMethod: null },
  initialize: { phase: "initialize", mcpMethod: "initialize" },
  initialized: { phase: "notifications/initialized", mcpMethod: "notifications/initialized" },
  toolsList: { phase: "tools/list", mcpMethod: "tools/list" }
} as const satisfies Record<string, HealthCheckPhaseDefinition>;

export class HealthCheckService {
  public constructor(
    private readonly oauthClient: OAuthClient,
    private readonly fetchImplementation: typeof fetch = fetch,
    private readonly logger?: HealthCheckLogger
  ) {}

  public async verify(profile: ConnectionProfile, endpoints: NetSuiteEndpoints): Promise<HealthCheckResult> {
    const token = await this.getAccessToken(profile, endpoints);
    const targets = endpoints.mcpTargets;
    if (targets.length === 0) {
      return { accountId: endpoints.accountId, profileId: profile.id, initialized: true, listedTools: true, toolCount: 0, targetResults: [] };
    }
    const results: HealthCheckTargetResult[] = [];
    for (const target of targets) {
      try {
        const verified = await this.verifyTarget(profile, endpoints, target, token);
        results.push({ targetId: target.id, ok: true, toolCount: verified.toolNames.length, toolNames: verified.toolNames });
      } catch (error) {
        if (targets.length === 1 || error instanceof NetSuiteMcpError && error.httpStatus === 401) throw error;
        results.push({
          targetId: target.id,
          ok: false,
          httpStatus: error instanceof NetSuiteMcpError ? error.httpStatus ?? null : null,
          errorCode: error instanceof NetSuiteMcpError ? error.code : "mcp-health-network-error"
        });
      }
    }
    const succeeded = results.filter((result) => result.ok);
    if (succeeded.length === 0) {
      const failed = results[0];
      throw new NetSuiteMcpError(failed.errorCode ?? "mcp-health-rejected", `${failed.targetId === "all" ? "全部 tools" : `SuiteApp ${failed.targetId}`} 健康检查失败${failed.httpStatus ? `（HTTP ${failed.httpStatus}）` : ""}。`, undefined, failed.httpStatus ?? undefined);
    }
    return {
      accountId: endpoints.accountId,
      profileId: profile.id,
      initialized: true,
      listedTools: true,
      toolCount: succeeded.reduce((total, result) => total + (result.toolCount ?? 0), 0),
      targetResults: results
    };
  }

  public async verifyTargets(profile: ConnectionProfile, endpoints: NetSuiteEndpoints, targets: readonly McpUpstreamTarget[]): Promise<HealthCheckTargetResult[]> {
    const token = await this.getAccessToken(profile, endpoints);
    const results: HealthCheckTargetResult[] = [];
    for (const target of targets) {
      try {
        const result = await this.verifyTarget(profile, endpoints, target, token);
        results.push({ targetId: target.id, ok: true, toolCount: result.toolNames.length, toolNames: result.toolNames });
      } catch (error) {
        const status = error instanceof NetSuiteMcpError ? error.httpStatus : undefined;
        throw new NetSuiteMcpError(
          error instanceof NetSuiteMcpError ? error.code : "mcp-health-network-error",
          `${target.kind === "all" ? "全部 tools" : `SuiteApp ${target.id}`} 健康检查失败${status ? `（HTTP ${status}）` : ""}。请检查 applicationId、SuiteApp、Role 与 OAuth scope。`,
          undefined,
          status
        );
      }
    }
    return results;
  }

  public async listTargetTools(profile: ConnectionProfile, endpoints: NetSuiteEndpoints, target: McpUpstreamTarget): Promise<DiscoveredMcpTool[]> {
    const token = await this.getAccessToken(profile, endpoints);
    const { tools } = await this.verifyTarget(profile, endpoints, target, token);
    return tools.map(({ name, description }) => {
      const summary = description?.replace(/\s+/g, " ").trim();
      return {
        name,
        ...(summary ? { description: summary.slice(0, 160) + (summary.length > 160 ? "…" : "") } : {}),
        category: name.startsWith("ns_") ? "standard" as const : "custom" as const
      };
    });
  }

  private async getAccessToken(profile: ConnectionProfile, endpoints: NetSuiteEndpoints): Promise<string> {
    return this.runPhase(profile, HEALTH_CHECK_PHASES.token, async () => {
      const result = await this.oauthClient.getAccessTokenWithMetadata(profile, endpoints);
      return { value: result.accessToken, httpStatus: result.httpStatus };
    });
  }

  private async verifyTarget(profile: ConnectionProfile, endpoints: NetSuiteEndpoints, target: McpUpstreamTarget, token: string): Promise<{ toolNames: string[]; tools: Array<{ name: string; description?: string }> }> {
    const initialization = await this.runPhase(profile, HEALTH_CHECK_PHASES.initialize, async () => {
      const response = await this.call(profile.id, target.url, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "netsuite-mcp-tools", version: EXTENSION_VERSION }
        }
      });
      return { value: response, httpStatus: response.status };
    }, target.id);
    const sessionId = initialization.headers.get("mcp-session-id");
    await this.runPhase(profile, HEALTH_CHECK_PHASES.initialized, async () => {
      const response = await this.call(profile.id, target.url, token, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {}
      }, sessionId);
      return { value: undefined, httpStatus: response.status };
    }, target.id);
    const tools = await this.runPhase(profile, HEALTH_CHECK_PHASES.toolsList, async () => {
      const tools: Array<{ name: string; description?: string }> = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let httpStatus: number | null = null;
      for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
        const response = await this.call(profile.id, target.url, token, {
          jsonrpc: "2.0",
          id: 2 + page,
          method: "tools/list",
          params: cursor === undefined ? {} : { cursor }
        }, sessionId);
        httpStatus = response.status;
        const payload = readTools(await response.text());
        if (payload.error) throw new NetSuiteMcpError("mcp-health-rejected", `${target.kind === "all" ? "全部 tools" : `SuiteApp ${target.id}`} 返回了 JSON-RPC 错误。`, undefined, response.status);
        tools.push(...payload.tools);
        if (payload.nextCursor === undefined) break;
        if (seenCursors.has(payload.nextCursor) || page === MAX_TOOLS_LIST_PAGES - 1) {
          throw new NetSuiteMcpError("mcp-health-pagination-limit", "NetSuite MCP 工具列表分页超过安全限制。", undefined, response.status);
        }
        seenCursors.add(payload.nextCursor);
        cursor = payload.nextCursor;
      }
      return { value: tools, httpStatus };
    }, target.id);
    return { toolNames: tools.map(({ name }) => name), tools };
  }

  private async call(profileId: string, url: string, token: string, body: Record<string, unknown>, sessionId?: string | null): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImplementation(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sessionId ? { "mcp-session-id": sessionId } : {})
        },
        body: JSON.stringify(body)
      });
    } catch (error) {
      throw new NetSuiteMcpError("mcp-health-network-error", "无法连接 NetSuite MCP 端点。", error);
    }
    if (!response.ok) {
      if (response.status === 401) await this.oauthClient.invalidateAccessToken(profileId, token);
      throw new NetSuiteMcpError(
        "mcp-health-rejected",
        `NetSuite MCP 健康检查失败（HTTP ${response.status}）。请检查 SuiteApp、Role 与 OAuth scope。`,
        undefined,
        response.status
      );
    }
    return response;
  }

  private async runPhase<T>(
    profile: ConnectionProfile,
    definition: HealthCheckPhaseDefinition,
    action: () => Promise<HealthCheckPhaseResult<T>>,
    targetId?: string
  ): Promise<T> {
    const fields = {
      profileId: redactIdentifier(profile.id),
      phase: definition.phase,
      mcpMethod: definition.mcpMethod,
      ...(targetId ? { target: targetId } : {})
    };
    await this.log("info", "health_check_phase_started", { ...fields, httpStatus: null });
    const startedAt = Date.now();
    try {
      const result = await action();
      await this.log("info", "health_check_phase_succeeded", {
        ...fields,
        durationMs: Date.now() - startedAt,
        httpStatus: result.httpStatus
      });
      return result.value;
    } catch (error) {
      await this.log("error", "health_check_phase_failed", {
        ...fields,
        durationMs: Date.now() - startedAt,
        httpStatus: error instanceof NetSuiteMcpError ? error.httpStatus ?? null : null
      });
      throw error;
    }
  }

  private async log(level: "info" | "error", event: string, fields: Record<string, unknown>): Promise<void> {
    try {
      await this.logger?.[level](event, fields);
    } catch {
      // 日志不可用不能改变健康检查的结果或面向用户的错误提示。
    }
  }
}

function readTools(body: string): { tools: Array<{ name: string; description?: string }>; nextCursor?: string; error: boolean } {
  const parsed = parseJsonRpcPayload(body);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { tools: [], error: true };
  const result = (parsed as { result?: { tools?: unknown[]; nextCursor?: unknown } }).result;
  if (!Array.isArray(result?.tools)) return { tools: [], error: true };
  return {
    tools: result.tools.flatMap((tool) => tool !== null && typeof tool === "object" && "name" in tool && typeof tool.name === "string"
      ? [{ name: tool.name, ...("description" in tool && typeof tool.description === "string" ? { description: tool.description } : {}) }]
      : []),
    ...(typeof result.nextCursor === "string" && result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    error: Object.prototype.hasOwnProperty.call(parsed, "error")
  };
}

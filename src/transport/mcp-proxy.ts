import { createServer, IncomingMessage, Server, ServerResponse, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { URL } from "node:url";
import { ConnectionProfile, NetSuiteEndpoints, NetSuiteMcpError } from "../domain/types";
import { OAuthClient } from "../net/oauth-client";
import { RedactedLogger } from "../services/redacted-logger";
import {
  buildEmptyListResultBody,
  parseJsonRpcRequest,
  shouldNormalizeJsonRpcErrorHttpStatus
} from "../util/mcp-jsonrpc";
import { isToolsListRequestBody, sanitizeToolsListResponseBody } from "../util/sanitize-mcp-tools";
import { AggregateResult, McpAggregator } from "./mcp-aggregator";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

export interface ProxyRoute {
  profile: ConnectionProfile;
  endpoints: NetSuiteEndpoints;
  toolsSignature?: string;
}

export type ResolveProxyRoute = (profileId: string) => Promise<ProxyRoute | undefined>;

export class McpProxy {
  private server: Server | undefined;
  private port: number | undefined;
  private readonly aggregator: McpAggregator;
  private readonly toolsSignatures = new Map<string, string>();
  private readonly switchedProfiles = new Set<string>();

  public constructor(
    private readonly oauthClient: OAuthClient,
    private readonly resolveRoute: ResolveProxyRoute,
    private readonly logger: RedactedLogger
  ) {
    this.aggregator = new McpAggregator(oauthClient, fetch, logger);
  }

  public async start(port: number): Promise<number> {
    if (this.server?.listening) {
      return this.port ?? port;
    }
    this.server = createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      const server = this.server;
      if (!server) {
        reject(new Error("代理服务器未初始化。"));
        return;
      }
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ host: "127.0.0.1", port, exclusive: true });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("无法确定本地代理端口。");
    }
    this.port = address.port;
    await this.logger.info("proxy_started", { port: this.port });
    return this.port;
  }

  public async stop(): Promise<void> {
    this.aggregator.clearSessions();
    this.toolsSignatures.clear();
    this.switchedProfiles.clear();
    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
    await this.logger.info("proxy_stopped");
  }

  public isListening(): boolean {
    return this.server?.listening ?? false;
  }

  public getUrl(profileId: string): string | undefined {
    return this.port ? `http://127.0.0.1:${this.port}/${profileId}/mcp` : undefined;
  }

  public getAuthorizationCallbackUrl(): string | undefined {
    return this.port ? `http://127.0.0.1:${this.port}/oauth/callback` : undefined;
  }

  public invalidateToolsConfig(profileId?: string): void {
    this.aggregator.invalidate(profileId);
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const localUrl = new URL(request.url ?? "/", "http://127.0.0.1");
      if (localUrl.pathname === "/oauth/callback") {
        if (request.method !== "GET") {
          this.respond(response, 405, "OAuth 回调只接受 GET 请求。");
          return;
        }
        const result = await this.oauthClient.completeAuthorizationCallback(localUrl);
        this.respondAuthorizationCallback(response, result.statusCode, result.message);
        return;
      }
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== `http://127.0.0.1:${this.port}` && origin !== `http://localhost:${this.port}`) {
        this.respond(response, 403, "Origin forbidden");
        return;
      }
      const segments = localUrl.pathname.split("/").filter(Boolean);
      if (segments.length !== 2 || segments[1] !== "mcp") {
        this.respond(response, 404, "未找到 MCP 入口。");
        return;
      }
      const route = await this.resolveRoute(segments[0]);
      if (!route) {
        this.respond(response, 503, "该 MCP 连接未启用。请通过 CLI 或插件启动连接。");
        return;
      }
      // Cline Streamable HTTP probes GET Accept: text/event-stream for SSE.
      // Oracle returns 406; Cline only treats 405 as "no SSE" and otherwise reconnect-loops.
      // Answer GET/HEAD locally — never forward to NetSuite.
      if (request.method === "GET" || request.method === "HEAD") {
        this.respondMethodNotAllowed(response);
        return;
      }
      const targets = route.endpoints.mcpTargets;
      const signature = route.toolsSignature ?? targets.map((target) => target.id).join(",");
      const previousSignature = this.toolsSignatures.get(route.profile.id);
      if (previousSignature !== undefined && previousSignature !== signature) {
        this.switchedProfiles.add(route.profile.id);
        this.aggregator.invalidate(route.profile.id);
      }
      this.toolsSignatures.set(route.profile.id, signature);
      const body = await readRequestBody(request);

      // NetSuite advertises resources but rejects templates/list with HTTP 400
      // "Capability not supported". Cline Streamable HTTP treats that as a
      // transport error and reconnect-loops. Answer locally with an empty list.
      const rpc = parseJsonRpcRequest(body);
      if (rpc?.hasId && rpc.id !== undefined) {
        const stub = buildEmptyListResultBody(rpc.method, rpc.id);
        if (stub) {
          this.respondJson(response, 200, stub);
          void this.logger.info("proxy_request", {
            profile: route.profile.id.slice(0, 8),
            statusCode: 200,
            method: request.method,
            localStub: rpc.method
          });
          return;
        }
      }

      const aggregateRoute = { ...route, endpoints: { ...route.endpoints, mcpTargets: targets }, toolsSignature: signature };
      const sessionHeader = request.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
      if (targets.length === 1 && this.switchedProfiles.has(route.profile.id) && (rpc?.method === "initialize" || !sessionId)) {
        this.switchedProfiles.delete(route.profile.id);
        this.aggregator.clearSessions(route.profile.id);
      }
      if (targets.length === 0) {
        this.writeAggregateResult(response, await this.aggregator.handleEmpty(aggregateRoute, request.method ?? "POST", body));
      } else if (targets.length > 1 || this.switchedProfiles.has(route.profile.id)) {
        this.writeAggregateResult(response, await this.aggregator.handle(aggregateRoute, request.method ?? "POST", body, sessionId));
      } else {
        await this.forward({ ...route, endpoints: { ...route.endpoints, mcpUrl: targets[0].url } }, request, response, localUrl.search, body);
      }
    } catch (error) {
      await this.logger.error("proxy_request_failed", { message: error instanceof Error ? error.message : "unknown" });
      if (!response.headersSent) {
        if (error instanceof NetSuiteMcpError && error.code === "authorization-required") {
          this.respond(response, 503, error.message);
          return;
        }
        this.respond(response, 502, "本地 MCP 代理无法完成请求。请检查连接状态和诊断日志。");
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    }
  }

  private writeAggregateResult(response: ServerResponse, result: AggregateResult): void {
    const headers: Record<string, string> = { "cache-control": "no-store", ...result.headers };
    if (result.body) headers["content-length"] = String(Buffer.byteLength(result.body));
    response.writeHead(result.status, headers);
    response.end(result.body);
  }

  private async forward(
    route: ProxyRoute,
    request: IncomingMessage,
    response: ServerResponse,
    query: string,
    body: Buffer
  ): Promise<void> {
    const token = await this.oauthClient.getAccessToken(route.profile, route.endpoints);
    const mcpUrl = new URL(route.endpoints.mcpUrl);
    const headers = filterRequestHeaders(request.headers);
    headers.host = route.endpoints.host;
    headers.authorization = `Bearer ${token}`;
    headers["content-length"] = String(body.byteLength);

    const sanitizeToolsList = isToolsListRequestBody(body);
    // tools/list is buffered + rewritten as plain UTF-8 JSON. Ask upstream for
    // identity encoding so we do not have to round-trip gzip, and always strip
    // content-encoding on the rewritten response (Cline gunzips → "incorrect header check").
    if (sanitizeToolsList) {
      headers["accept-encoding"] = "identity";
    }

    const requestFn = mcpUrl.protocol === "http:" ? httpRequest : httpsRequest;

    await new Promise<void>((resolve, reject) => {
      const upstream = requestFn(
        {
          protocol: mcpUrl.protocol,
          hostname: mcpUrl.hostname,
          port: mcpUrl.port || undefined,
          method: request.method,
          path: `${mcpUrl.pathname}${query}`,
          headers
        },
        (upstreamResponse) => {
          const relay = (): void => {
            const statusCode = upstreamResponse.statusCode ?? 502;
            // Buffer tools/list sanitize, or 4xx JSON-RPC errors that must become HTTP 200
            // for Streamable HTTP clients (Cline reconnects on non-2xx).
            const mayNormalizeJsonRpcError = statusCode >= 400 && statusCode !== 401;
            const bufferResponse = sanitizeToolsList || mayNormalizeJsonRpcError;

            const logAndResolve = (finalStatus: number): void => {
              void this.logger.info("proxy_request", {
                profile: route.profile.id.slice(0, 8),
                statusCode: finalStatus,
                method: request.method,
                sanitizedToolsList: sanitizeToolsList,
                normalizedJsonRpcErrorHttp: mayNormalizeJsonRpcError && finalStatus === 200 && statusCode >= 400
              });
              resolve();
            };

            if (!bufferResponse) {
              const responseHeaders = filterResponseHeaders(upstreamResponse.headers);
              response.writeHead(statusCode, responseHeaders);
              upstreamResponse.pipe(response);
              upstreamResponse.once("end", () => logAndResolve(statusCode));
              upstreamResponse.once("error", reject);
              return;
            }

            const chunks: Buffer[] = [];
            upstreamResponse.on("data", (chunk: Buffer | string) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            upstreamResponse.once("error", reject);
            upstreamResponse.once("end", () => {
              try {
                const compressed = Buffer.concat(chunks);
                const rawBuffer = decodeContentEncoding(compressed, upstreamResponse.headers["content-encoding"]);
                let outBuffer = rawBuffer;
                let finalStatus = statusCode;

                if (sanitizeToolsList) {
                  outBuffer = Buffer.from(sanitizeToolsListResponseBody(rawBuffer.toString("utf8")), "utf8");
                } else if (shouldNormalizeJsonRpcErrorHttpStatus(statusCode, rawBuffer.toString("utf8"))) {
                  finalStatus = 200;
                }

                const responseHeaders = filterResponseHeaders(upstreamResponse.headers);
                delete responseHeaders["transfer-encoding"];
                delete responseHeaders["content-length"];
                delete responseHeaders["content-encoding"];
                responseHeaders["content-length"] = String(outBuffer.byteLength);
                if (!responseHeaders["content-type"]) {
                  responseHeaders["content-type"] = "application/json; charset=utf-8";
                }
                response.writeHead(finalStatus, responseHeaders);
                response.end(outBuffer);
                logAndResolve(finalStatus);
              } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)));
              }
            });
          };
          if (upstreamResponse.statusCode !== 401) {
            relay();
            return;
          }
          // 绝不重放 MCP 工具调用。先等已保存 access token 过期写完（保留 refresh token），再原样返回本次 401。
          void this.oauthClient.invalidateAccessToken(route.profile.id, token).then(relay, reject);
        }
      );
      upstream.once("error", reject);
      upstream.end(body);
    });
  }

  private respond(response: ServerResponse, statusCode: number, message: string): void {
    response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ error: message }));
  }

  private respondJson(response: ServerResponse, statusCode: number, body: string): void {
    response.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": String(Buffer.byteLength(body))
    });
    response.end(body);
  }

  private respondMethodNotAllowed(response: ServerResponse): void {
    response.writeHead(405, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      allow: "POST"
    });
    response.end(JSON.stringify({ error: "MCP Streamable HTTP endpoint does not support GET/SSE; use POST." }));
  }

  private respondAuthorizationCallback(response: ServerResponse, statusCode: number, message: string): void {
    response.writeHead(statusCode, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff"
    });
    response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>NetSuite MCP 授权</title><body><p>${message}</p></body></html>`);
  }
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_REQUEST_BODY_BYTES) {
      throw new Error("MCP 请求体超过 1 MB 限制。");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}


function decodeContentEncoding(buffer: Buffer, contentEncoding: string | string[] | undefined): Buffer {
  const raw = Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding;
  const encoding = raw?.toLowerCase().trim();
  if (!encoding || encoding === "identity") {
    return buffer;
  }
  if (encoding === "gzip" || encoding === "x-gzip") {
    return gunzipSync(buffer);
  }
  if (encoding === "deflate") {
    return inflateSync(buffer);
  }
  if (encoding === "br") {
    return brotliDecompressSync(buffer);
  }
  return buffer;
}
function filterRequestHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) => {
      const normalized = name.toLowerCase();
      if (value === undefined || HOP_BY_HOP_HEADERS.has(normalized) || normalized === "host" || normalized === "authorization") {
        return [];
      }
      return [[name, value]];
    })
  );
}

function filterResponseHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[] | number | undefined> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP_BY_HOP_HEADERS.has(name.toLowerCase()))
  );
}

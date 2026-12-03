import { describe, expect, it, vi } from "vitest";
import { ConnectionProfile, NetSuiteMcpError } from "../domain/types";
import { EXTENSION_VERSION } from "../domain/version";
import { OAuthClient } from "../net/oauth-client";
import { HealthCheckLogger, HealthCheckService } from "../services/health-check";
import { redactIdentifier } from "../util/redaction";

const profile: ConnectionProfile = {
  id: "profile-123456789",
  status: "registered",
  clientId: "client-id-must-not-appear-in-logs",
  createdAt: "2026-07-28T00:00:00.000Z"
};

const endpoints = {
  accountId: "9832121-sb1",
  host: "9832121-sb1.suitetalk.api.netsuite.com",
  authorizationUrl: "https://9832121-sb1.app.netsuite.com/app/login/oauth2/authorize.nl",
  tokenUrl: "https://9832121-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token",
  mcpUrl: "https://9832121-sb1.suitetalk.api.netsuite.com/services/mcp",
  mcpTargets: [{ kind: "suiteapp" as const, id: "standard", url: "https://9832121-sb1.suitetalk.api.netsuite.com/services/mcp" }]
};

interface LogRecord {
  level: "info" | "error";
  event: string;
  fields: Record<string, unknown>;
}

function createLogger(records: LogRecord[]): HealthCheckLogger {
  return {
    async info(event, fields = {}) {
      records.push({ level: "info", event, fields });
    },
    async error(event, fields = {}) {
      records.push({ level: "error", event, fields });
    }
  };
}

function createOAuthClient(): OAuthClient {
  return {
    getAccessTokenWithMetadata: vi.fn(async () => ({
      accessToken: "access-token-must-not-appear-in-logs",
      httpStatus: 200
    }))
  } as unknown as OAuthClient;
}

describe("HealthCheckService phase logging", () => {
  it("returns an empty result after one token check when no targets are enabled", async () => {
    const fetchImplementation = vi.fn<typeof fetch>();
    const service = new HealthCheckService(createOAuthClient(), fetchImplementation);
    await expect(service.verify(profile, { ...endpoints, mcpTargets: [] })).resolves.toEqual({
      accountId: endpoints.accountId,
      profileId: profile.id,
      initialized: true,
      listedTools: true,
      toolCount: 0,
      targetResults: []
    });
    expect(fetchImplementation).not.toHaveBeenCalled();
  });

  it("reports partial multi-target failures while preserving successful results", async () => {
    const multiEndpoints = {
      ...endpoints,
      mcpTargets: [
        { kind: "suiteapp" as const, id: "com.first.tools", url: "https://first.test/mcp" },
        { kind: "suiteapp" as const, id: "com.second.tools", url: "https://second.test/mcp" }
      ]
    };
    const fetchImplementation = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes("second.test")) return new Response("rejected", { status: 403 });
      return new Response(JSON.stringify({ result: { tools: [{ name: "one" }] } }), { status: 200, headers: { "mcp-session-id": "safe" } });
    });
    const service = new HealthCheckService(createOAuthClient(), fetchImplementation);
    const result = await service.verify(profile, multiEndpoints);
    expect(result.toolCount).toBe(1);
    expect(result.targetResults).toEqual([
      expect.objectContaining({ targetId: "com.first.tools", ok: true, toolCount: 1 }),
      expect.objectContaining({ targetId: "com.second.tools", ok: false, httpStatus: 403 })
    ]);
  });

  it("fails verify when every target fails", async () => {
    const multiEndpoints = { ...endpoints, mcpTargets: [
      { kind: "suiteapp" as const, id: "com.first.tools", url: "https://first.test/mcp" },
      { kind: "suiteapp" as const, id: "com.second.tools", url: "https://second.test/mcp" }
    ] };
    const service = new HealthCheckService(createOAuthClient(), vi.fn<typeof fetch>(async () => new Response("rejected", { status: 500 })));
    await expect(service.verify(profile, multiEndpoints)).rejects.toMatchObject({ code: "mcp-health-rejected", httpStatus: 500 });
  });

  it("rejects a JSON-RPC error returned with HTTP 200 and parses standard SSE", async () => {
    const records: LogRecord[] = [];
    const rpcErrorService = new HealthCheckService(createOAuthClient(), vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "tools/list") return new Response(JSON.stringify({ error: { code: -32000, message: "failed" } }), { status: 200 });
      return new Response("{}", { status: 200, headers: { "mcp-session-id": "safe" } });
    }), createLogger(records));
    await expect(rpcErrorService.verifyTargets(profile, endpoints, [endpoints.mcpTargets[0]])).rejects.toMatchObject({ httpStatus: 200 });
    expect(records).toContainEqual(expect.objectContaining({
      level: "error",
      event: "health_check_phase_failed",
      fields: expect.objectContaining({ phase: "tools/list", httpStatus: 200 })
    }));
    expect(records).not.toContainEqual(expect.objectContaining({
      event: "health_check_phase_succeeded",
      fields: expect.objectContaining({ phase: "tools/list" })
    }));

    const sseService = new HealthCheckService(createOAuthClient(), vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "tools/list") return new Response(`event: message\ndata: ${JSON.stringify({ result: { tools: [{ name: "sse" }] } })}\n\n`, { status: 200 });
      return new Response("{}", { status: 200, headers: { "mcp-session-id": "safe" } });
    }));
    await expect(sseService.verifyTargets(profile, endpoints, [endpoints.mcpTargets[0]])).resolves.toEqual([
      expect.objectContaining({ targetId: "standard", toolNames: ["sse"] })
    ]);
  });

  it("checks every requested target and reports tool names without exposing response bodies", async () => {
    const fetchImplementation = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "mcp-session-id": "session-a" } }))
      .mockResolvedValueOnce(new Response("{}", { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { tools: [{ name: "alpha" }] } }), { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "mcp-session-id": "session-b" } }))
      .mockResolvedValueOnce(new Response("{}", { status: 202 }))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ result: { tools: [{ name: "beta" }] } })}\n\n`, { status: 200 }));
    const service = new HealthCheckService(createOAuthClient(), fetchImplementation);
    const targets = [
      { kind: "suiteapp" as const, id: "com.a.tools", url: "https://example.test/a" },
      { kind: "suiteapp" as const, id: "com.b.tools", url: "https://example.test/b" }
    ];

    await expect(service.verifyTargets(profile, endpoints, targets)).resolves.toEqual([
      { targetId: "com.a.tools", ok: true, toolCount: 1, toolNames: ["alpha"] },
      { targetId: "com.b.tools", ok: true, toolCount: 1, toolNames: ["beta"] }
    ]);
    expect(fetchImplementation).toHaveBeenCalledTimes(6);
  });

  it("expires the current token after a target returns 401 without retrying", async () => {
    const invalidateAccessToken = vi.fn(async () => undefined);
    const oauthClient = {
      getAccessTokenWithMetadata: vi.fn(async () => ({ accessToken: "expired-token", httpStatus: 200 })),
      invalidateAccessToken
    } as unknown as OAuthClient;
    const fetchImplementation = vi.fn<typeof fetch>(async () => new Response("unauthorized", { status: 401 }));
    const service = new HealthCheckService(oauthClient, fetchImplementation);

    await expect(service.verifyTargets(profile, endpoints, [endpoints.mcpTargets[0]])).rejects.toThrow("HTTP 401");
    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(invalidateAccessToken).toHaveBeenCalledWith(profile.id, "expired-token");
  });

  it("names the failed target and status in strict probing without logging the response body", async () => {
    const records: LogRecord[] = [];
    const target = { kind: "suiteapp" as const, id: "com.missing.tools", url: "https://missing.test/mcp" };
    const service = new HealthCheckService(
      createOAuthClient(),
      vi.fn<typeof fetch>(async () => new Response("private response body", { status: 404 })),
      createLogger(records)
    );
    await expect(service.verifyTargets(profile, endpoints, [target])).rejects.toMatchObject({
      message: expect.stringContaining("com.missing.tools"),
      httpStatus: 404
    });
    expect(JSON.stringify(records)).not.toContain("private response body");
    expect(JSON.stringify(records)).not.toContain("access-token-must-not-appear-in-logs");
  });

  it("records safe start and success events for all four zero-data phases", async () => {
    const records: LogRecord[] = [];
    const fetchImplementation = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "mcp-session-id": "session-id-must-not-appear-in-logs" } }))
      .mockResolvedValueOnce(new Response("{}", { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: { tools: [{ name: "one" }, { name: "two" }] } }), { status: 200 }));
    const service = new HealthCheckService(createOAuthClient(), fetchImplementation, createLogger(records));

    await expect(service.verify(profile, endpoints)).resolves.toMatchObject({ initialized: true, listedTools: true, toolCount: 2 });

    expect(JSON.parse(fetchImplementation.mock.calls[0][1]?.body as string)).toMatchObject({
      method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "netsuite-mcp-tools", version: EXTENSION_VERSION } }
    });

    expect(records.map(({ level, event, fields }) => [level, event, fields.phase, fields.mcpMethod, fields.httpStatus])).toEqual([
      ["info", "health_check_phase_started", "token", null, null],
      ["info", "health_check_phase_succeeded", "token", null, 200],
      ["info", "health_check_phase_started", "initialize", "initialize", null],
      ["info", "health_check_phase_succeeded", "initialize", "initialize", 200],
      ["info", "health_check_phase_started", "notifications/initialized", "notifications/initialized", null],
      ["info", "health_check_phase_succeeded", "notifications/initialized", "notifications/initialized", 202],
      ["info", "health_check_phase_started", "tools/list", "tools/list", null],
      ["info", "health_check_phase_succeeded", "tools/list", "tools/list", 200]
    ]);
    for (const record of records) {
      expect(record.fields.profileId).toBe(redactIdentifier(profile.id));
    }
    for (const record of records.filter(({ event }) => event === "health_check_phase_succeeded")) {
      expect(record.fields.durationMs).toEqual(expect.any(Number));
    }
    expect(JSON.stringify(records)).not.toContain("access-token-must-not-appear-in-logs");
    expect(JSON.stringify(records)).not.toContain("client-id-must-not-appear-in-logs");
    expect(JSON.stringify(records)).not.toContain("session-id-must-not-appear-in-logs");
  });

  it("logs an MCP rejection with its HTTP status but never its response body", async () => {
    const records: LogRecord[] = [];
    const rejectedBody = JSON.stringify({
      authorization: "Bearer should-not-be-logged",
      access_token: "access-token-must-not-appear-in-logs",
      client_id: "client-id-must-not-appear-in-logs",
      certificate_id: "certificate-id-must-not-appear-in-logs",
      private_key: "private-key-must-not-appear-in-logs"
    });
    const service = new HealthCheckService(
      createOAuthClient(),
      vi.fn<typeof fetch>(async () => new Response(rejectedBody, { status: 403 })),
      createLogger(records)
    );

    await expect(service.verify(profile, endpoints)).rejects.toThrow(
      "NetSuite MCP 健康检查失败（HTTP 403）。请检查 SuiteApp、Role 与 OAuth scope。"
    );

    expect(records).toHaveLength(4);
    expect(records.at(-1)).toMatchObject({
      level: "error",
      event: "health_check_phase_failed",
      fields: {
        profileId: redactIdentifier(profile.id),
        phase: "initialize",
        mcpMethod: "initialize",
        httpStatus: 403
      }
    });
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain(rejectedBody);
    expect(serialized).not.toContain("should-not-be-logged");
    expect(serialized).not.toContain("access-token-must-not-appear-in-logs");
    expect(serialized).not.toContain("private-key-must-not-appear-in-logs");
  });

  it("preserves token failure status in the token phase event", async () => {
    const records: LogRecord[] = [];
    const oauthClient = {
      getAccessTokenWithMetadata: vi.fn(async () => {
        throw new NetSuiteMcpError("token-request-rejected", "既有的 token 失败提示。", undefined, 401);
      })
    } as unknown as OAuthClient;
    const service = new HealthCheckService(oauthClient, vi.fn<typeof fetch>(), createLogger(records));

    await expect(service.verify(profile, endpoints)).rejects.toThrow("既有的 token 失败提示。");

    expect(records).toEqual([
      {
        level: "info",
        event: "health_check_phase_started",
        fields: { profileId: redactIdentifier(profile.id), phase: "token", mcpMethod: null, httpStatus: null }
      },
      {
        level: "error",
        event: "health_check_phase_failed",
        fields: {
          profileId: redactIdentifier(profile.id),
          phase: "token",
          mcpMethod: null,
          durationMs: expect.any(Number),
          httpStatus: 401
        }
      }
    ]);
  });

  it("lists all tools pages from JSON and SSE and returns safe categorized summaries", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(request);
      if (request.method === "initialize") return new Response("{}", { status: 200, headers: { "mcp-session-id": "session-secret" } });
      if (request.method === "notifications/initialized") return new Response("{}", { status: 202 });
      if ((request.params as { cursor?: string }).cursor === undefined) {
        return new Response(JSON.stringify({ result: { tools: [{ name: "ns_record", description: "standard\nsummary" }], nextCursor: "private-cursor" } }), { status: 200 });
      }
      return new Response(`data: ${JSON.stringify({ result: { tools: [
        { name: "acp_custom", description: "x".repeat(170) },
        { name: "blank_description", description: " \n " }
      ] } })}\n\n`, { status: 202 });
    });
    const records: LogRecord[] = [];
    const service = new HealthCheckService(createOAuthClient(), fetchImplementation, createLogger(records));

    await expect(service.listTargetTools(profile, endpoints, endpoints.mcpTargets[0])).resolves.toEqual([
      { name: "ns_record", description: "standard summary", category: "standard" },
      { name: "acp_custom", description: `${"x".repeat(160)}…`, category: "custom" },
      { name: "blank_description", category: "custom" }
    ]);
    expect(requests.filter(({ method }) => method === "tools/list").map(({ id, params }) => [id, params])).toEqual([
      [2, {}], [3, { cursor: "private-cursor" }]
    ]);
    expect(records.map(({ event, fields }) => [event, fields.phase, fields.mcpMethod, fields.httpStatus])).toEqual([
      ["health_check_phase_started", "token", null, null],
      ["health_check_phase_succeeded", "token", null, 200],
      ["health_check_phase_started", "initialize", "initialize", null],
      ["health_check_phase_succeeded", "initialize", "initialize", 200],
      ["health_check_phase_started", "notifications/initialized", "notifications/initialized", null],
      ["health_check_phase_succeeded", "notifications/initialized", "notifications/initialized", 202],
      ["health_check_phase_started", "tools/list", "tools/list", null],
      ["health_check_phase_succeeded", "tools/list", "tools/list", 202]
    ]);
    const logText = JSON.stringify(records);
    for (const secret of ["ns_record", "standard summary", "acp_custom", "private-cursor", "access-token-must-not-appear-in-logs", "session-secret", "client-id-must-not-appear-in-logs"]) {
      expect(logText).not.toContain(secret);
    }
  });

  it("guards repeated cursors and invalidates a token on a later-page 401 without replay", async () => {
    const loggerRecords: LogRecord[] = [];
    const repeated = new HealthCheckService(createOAuthClient(), vi.fn<typeof fetch>(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { method: string };
      return request.method === "tools/list"
        ? new Response(JSON.stringify({ result: { tools: [], nextCursor: "same-cursor" } }), { status: 200 })
        : new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
    }), createLogger(loggerRecords));
    await expect(repeated.verifyTargets(profile, endpoints, [endpoints.mcpTargets[0]])).rejects.toMatchObject({ code: "mcp-health-pagination-limit" });
    expect(loggerRecords.at(-1)).toMatchObject({ event: "health_check_phase_failed", fields: { phase: "tools/list" } });
    expect(JSON.stringify(loggerRecords)).not.toContain("same-cursor");

    const invalidateAccessToken = vi.fn(async () => undefined);
    const oauthClient = { getAccessTokenWithMetadata: vi.fn(async () => ({ accessToken: "token", httpStatus: 200 })), invalidateAccessToken } as unknown as OAuthClient;
    let page = 0;
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { method: string };
      if (request.method === "tools/list") {
        page += 1;
        return page === 1
          ? new Response(JSON.stringify({ result: { tools: [], nextCursor: "next" } }), { status: 200 })
          : new Response("unauthorized", { status: 401 });
      }
      return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
    });
    const unauthorized = new HealthCheckService(oauthClient, fetchImplementation);
    await expect(unauthorized.verifyTargets(profile, endpoints, [endpoints.mcpTargets[0]])).rejects.toMatchObject({ httpStatus: 401 });
    expect(fetchImplementation).toHaveBeenCalledTimes(4);
    expect(invalidateAccessToken).toHaveBeenCalledOnce();
  });

  it("stops after the twentieth tools/list page", async () => {
    let page = 0;
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { method: string };
      if (request.method === "tools/list") {
        page += 1;
        return new Response(JSON.stringify({ result: { tools: [], nextCursor: `cursor-${page}` } }), { status: 200 });
      }
      return new Response("{}", { status: 200, headers: { "mcp-session-id": "session" } });
    });
    const service = new HealthCheckService(createOAuthClient(), fetchImplementation);
    await expect(service.verifyTargets(profile, endpoints, [endpoints.mcpTargets[0]])).rejects.toMatchObject({ code: "mcp-health-pagination-limit" });
    expect(page).toBe(20);
    expect(fetchImplementation).toHaveBeenCalledTimes(22);
  });
});

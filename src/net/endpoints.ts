import { McpUpstreamTarget, NetSuiteEndpoints, NetSuiteMcpError, ToolsConfig } from "../domain/types";

const ACCOUNT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const DEFAULT_SUITEAPP_ID = "com.netsuite.mcpstandardtools";
const SUITEAPP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/;

export function normalizeSuiteAppId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized.length > 128 || !SUITEAPP_ID_PATTERN.test(normalized)) {
    throw new NetSuiteMcpError("invalid-suiteapp-id", `无效的 SuiteApp applicationId：${value.trim() || "（空）"}。`);
  }
  return normalized;
}

export function parseSuiteAppInput(raw: string): string[] {
  return parseSuiteAppList(raw.split(/[,，]/));
}

export function parseSuiteAppList(ids: readonly string[]): string[] {
  const normalized = ids.map((value) => value.trim()).filter(Boolean).map(normalizeSuiteAppId);
  if (normalized.length === 0) {
    throw new NetSuiteMcpError("invalid-suiteapp-id", "请输入至少一个有效的 applicationId（例如 com.xxx.yyy）。");
  }
  return [...new Set(normalized)];
}

export function buildMcpTargets(host: string, toolsConfig: ToolsConfig = { toolsMode: "suiteapps", suiteApps: [DEFAULT_SUITEAPP_ID] }): McpUpstreamTarget[] {
  return toolsConfig.toolsMode === "all"
    ? [{ kind: "all", id: "all", url: `https://${host}/services/mcp/v1/all` }]
    : toolsConfig.suiteApps.map((id) => {
      const normalized = normalizeSuiteAppId(id);
      return { kind: "suiteapp", id: normalized, url: `https://${host}/services/mcp/v1/suiteapp/${encodeURIComponent(normalized)}` };
    });
}

export function normalizeAccountId(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/_/g, "-");
  if (!ACCOUNT_ID_PATTERN.test(normalized)) {
    throw new NetSuiteMcpError("invalid-account-id", "accountId 只能包含字母、数字和连字符，例如 9832121-sb1。");
  }
  return normalized;
}

export function inferEnvironmentType(accountId: string): "sandbox" | "production" {
  return /-sb\d+$/.test(accountId) ? "sandbox" : "production";
}

export function buildNetSuiteEndpoints(accountIdInput: string, toolsConfig?: ToolsConfig): NetSuiteEndpoints {
  const accountId = normalizeAccountId(accountIdInput);
  const host = `${accountId}.suitetalk.api.netsuite.com`;
  const mcpTargets = buildMcpTargets(host, toolsConfig);
  return {
    accountId,
    host,
    authorizationUrl: `https://${accountId}.app.netsuite.com/app/login/oauth2/authorize.nl`,
    tokenUrl: `https://${host}/services/rest/auth/oauth2/v1/token`,
    mcpUrl: mcpTargets[0]?.url ?? "",
    mcpTargets
  };
}

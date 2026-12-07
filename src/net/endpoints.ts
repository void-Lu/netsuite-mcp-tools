import { McpUpstreamTarget, NetSuiteEndpoints, NetSuiteMcpError, ToolsConfig } from "../domain/types";

const ACCOUNT_ID_PATTERN = /^[a-z0-9]+(?:-sb[1-9]\d*)?$/;
export const ACCOUNT_ID_FORMAT_ERROR = "Account ID 格式无效。请输入生产账号（如 1234567），或在 -sb 后填写正整数编号（如 1234567-sb1）。";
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
    throw new NetSuiteMcpError("invalid-account-id", ACCOUNT_ID_FORMAT_ERROR);
  }
  return normalized;
}

export function isPlaceholderAccountId(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/_/g, "-");
  return normalized === "your-netsuite-account-id" || normalized === "your-production-account-id" ||
    /^your[-_]netsuite[-_]account[-_]id(?:[-_]sb[1-9]\d*)?$/i.test(value.trim());
}

export function suggestedAccountIdPrefix(value: string): string {
  try {
    const normalized = normalizeAccountId(value);
    return `${normalized.split("-", 1)[0]}-sb`;
  } catch {
    // A missing prefix is the safe default for placeholders and malformed legacy account IDs.
    return "";
  }
}

export function validatePublicClientId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.length > 256 || /\s/.test(trimmed) || [...trimmed].some((char) => char.charCodeAt(0) <= 31 || char.charCodeAt(0) === 127) || /^https?:\/\//i.test(trimmed) ||
      /-----BEGIN\b/i.test(trimmed) || /^bearer\s/i.test(trimmed) ||
      /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new NetSuiteMcpError("invalid-client-id", "Public Client ID 格式无效：请填写 NetSuite Integration 的 Consumer Key / Client ID，不能包含空白、URL、私钥或 Token。");
  }
  return trimmed;
}

export function inferEnvironmentType(accountId: string): "sandbox" | "production" {
  return normalizeAccountId(accountId).includes("-") ? "sandbox" : "production";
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

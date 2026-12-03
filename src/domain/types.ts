export type EnvironmentType = "sandbox" | "production";
export type ProfileStatus = "draft" | "registered" | "verified";
export type AgentTarget = "vscode" | "claude-code" | "codex" | "cline" | "antigravity";
export type ToolsMode = "suiteapps" | "all";

export interface ToolsConfig {
  toolsMode: ToolsMode;
  suiteApps: string[];
}

export interface McpUpstreamTarget {
  kind: "all" | "suiteapp";
  id: string;
  url: string;
}

export interface HealthCheckTargetResult {
  targetId: string;
  ok: boolean;
  toolCount?: number;
  toolNames?: string[];
  httpStatus?: number | null;
  errorCode?: string;
}

export interface ConnectionProfile {
  id: string;
  status: ProfileStatus;
  clientId?: string;
  createdAt: string;
  verifiedAt?: string;
}

export interface NetSuiteEnvironment {
  accountId: string;
  environmentType: EnvironmentType;
  profiles: ConnectionProfile[];
}

export interface EnvironmentState {
  workspaceId: string;
  listener: {
    host: "127.0.0.1";
    port: number;
  };
  /**
   * 已在其他工作区完成连接测试的端口清单。它只用于避免本机端口分配冲突；
   * 当前工作区的 OAuth 回调地址仍唯一由 listener.port 派生。
   */
  allocatedPorts: number[];
  toolsMode: ToolsMode;
  SuiteApps: string[];
  knownSuiteApps: string[];
  environments: Record<string, NetSuiteEnvironment>;
}

export interface WorkspacePaths {
  workspaceRoot: string;
  dataDirectory: string;
  logsDirectory: string;
  environmentFile: string;
}

export interface NetSuiteEndpoints {
  accountId: string;
  host: string;
  authorizationUrl: string;
  tokenUrl: string;
  mcpUrl: string;
  mcpTargets: readonly McpUpstreamTarget[];
}

export interface TokenValue {
  accessToken: string;
  expiresAt: number;
  /**
   * refresh token 不写入日志或配置文件。可随 access token 进入注入的凭据存储。
   */
  refreshToken?: string;
  /**
   * token 端点返回的 HTTP 状态。恢复自凭据库的条目没有该字段，不得编造。
   * 它不包含任何响应内容，仅供零数据健康检查记录脱敏诊断。
   */
  httpStatus?: number;
}

export interface HealthCheckResult {
  accountId: string;
  profileId: string;
  initialized: boolean;
  listedTools: boolean;
  toolCount?: number;
  targetResults?: HealthCheckTargetResult[];
}

export interface ManagedMcpServer {
  name: string;
  url: string;
}

export class NetSuiteMcpError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly cause?: unknown,
    public readonly httpStatus?: number
  ) {
    super(message);
    this.name = "NetSuiteMcpError";
  }
}

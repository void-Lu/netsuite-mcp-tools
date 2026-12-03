import { ConnectionProfile, EnvironmentType, HealthCheckResult, NetSuiteEnvironment, NetSuiteMcpError, ToolsConfig } from "../domain/types";
import { EnvironmentStore } from "../config/environment-store";
import { McpConfigWriter } from "../config/mcp-config-writer";
import { buildNetSuiteEndpoints, DEFAULT_SUITEAPP_ID, normalizeAccountId, parseSuiteAppInput, parseSuiteAppList } from "../net/endpoints";
import { AuthorizationBrowserOpener, OAuthClient } from "../net/oauth-client";
import { DiscoveredMcpTool, HealthCheckService } from "./health-check";
import { SuiteAppHistoryRegistry, noOpSuiteAppHistoryRegistry } from "./suiteapp-history-registry";
import { listenerPortOccupied, PortManager } from "./port-manager";
import { McpProxy, ProxyRoute } from "../transport/mcp-proxy";

const MAX_PROXY_START_ATTEMPTS = 3;

export interface ProfileSummary {
  environment: NetSuiteEnvironment;
  profile: ConnectionProfile;
}

export interface ProfileVerificationResult extends ProfileSummary {
  health: HealthCheckResult;
}

export type SuiteAppCandidateSource = "preset" | "workspace" | "machine";

export interface SuiteAppCandidate {
  id: string;
  isDefault: boolean;
  sources: SuiteAppCandidateSource[];
  inSuiteApps: boolean;
}

export interface SuiteAppCandidateList {
  toolsMode: "all" | "suiteapps";
  candidates: SuiteAppCandidate[];
}

export interface AllToolsPreviewResult {
  accountId: string;
  totalCount: number;
  currentToolsMode: "all" | "suiteapps";
  customTools: DiscoveredMcpTool[];
  standardTools: DiscoveredMcpTool[];
}

/** Coordinates persisted non-secret profile metadata with the in-memory OAuth session. */
export class ProfileManager {
  public constructor(
    private readonly store: EnvironmentStore,
    private readonly oauthClient: OAuthClient,
    private readonly healthCheck: HealthCheckService,
    private readonly portManager: PortManager,
    private readonly proxy: McpProxy,
    private readonly configWriter?: McpConfigWriter,
    private readonly suiteAppHistoryRegistry: SuiteAppHistoryRegistry = noOpSuiteAppHistoryRegistry
  ) {}

  public async initialize(): Promise<void> {
    await this.portManager.synchronizeAllocatedPorts();
    const profiles = await this.listProfiles();
    for (const { environment, profile } of profiles) {
      if (profile.status !== "verified") {
        continue;
      }
      try {
        await this.oauthClient.restorePersistedSession(profile, buildNetSuiteEndpoints(environment.accountId));
      } catch {
        // 单个档案恢复失败不能把激活标成代理故障。预期失败已在 OAuthClient 内消化。
      }
    }
    if (profiles.some(({ profile }) => this.hasActiveSession(profile.id))) {
      await this.ensureProxyStarted();
    }
  }

  public async listProfiles(): Promise<ProfileSummary[]> {
    const state = await this.store.reload();
    return Object.values(state.environments).flatMap((environment) => environment.profiles.map((profile) => ({ environment, profile })));
  }

  public async createDraftProfile(accountIdInput: string, environmentType: EnvironmentType): Promise<ProfileSummary> {
    const accountId = normalizeAccountId(accountIdInput);
    return this.store.createDraftProfile(accountId, environmentType);
  }

  /**
   * Starts a Public Client Authorization Code + PKCE exchange and only marks a
   * profile verified after the zero-data MCP health check succeeds.
   */
  public async authorizeAndVerify(profileId: string, openBrowser: AuthorizationBrowserOpener): Promise<ProfileVerificationResult> {
    const found = await this.requireProfile(profileId);
    if (!found.profile.clientId?.trim()) {
      throw new NetSuiteMcpError("profile-not-registered", "请先在 environment.json 填写 NetSuite Public Client ID。");
    }
    await this.ensureProxyStarted();
    const redirectUri = this.proxy.getAuthorizationCallbackUrl();
    if (!redirectUri) {
      throw new NetSuiteMcpError("oauth-callback-unavailable", "本机 OAuth 回调端口未启动。请重试。");
    }
    const toolsConfig = await this.store.getToolsConfig();
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, toolsConfig);
    await this.oauthClient.authorize(found.profile, endpoints, redirectUri, openBrowser);
    const health = await this.healthCheck.verify(found.profile, endpoints);
    const verified = await this.store.markVerified(profileId);
    await this.portManager.recordSuccessfulConnection();
    await this.ensureProxyStarted();
    return { environment: found.environment, profile: verified, health };
  }

  /**
   * Performs a health check with an already-authorized in-memory session. This
   * intentionally never opens a browser, so callers can distinguish missing
   * authorization from MCP/permission failures.
   */
  public async verify(profileId: string): Promise<ProfileVerificationResult> {
    const found = await this.requireProfile(profileId);
    const health = await this.healthCheck.verify(found.profile, buildNetSuiteEndpoints(found.environment.accountId, await this.store.getToolsConfig()));
    const verified = await this.store.markVerified(profileId);
    await this.portManager.recordSuccessfulConnection();
    await this.ensureProxyStarted();
    return { environment: found.environment, profile: verified, health };
  }

  public async disconnect(): Promise<void> {
    const profiles = await this.listProfiles();
    for (const { profile } of profiles) {
      await this.oauthClient.deleteStoredToken(profile.id);
      this.oauthClient.invalidate(profile.id);
      if (profile.status === "verified") {
        await this.store.markRegistered(profile.id);
      }
    }
    await this.proxy.stop();
  }

  public async remove(profileId: string): Promise<ProfileSummary> {
    await this.oauthClient.deleteStoredToken(profileId);
    this.oauthClient.invalidate(profileId);
    return this.store.removeProfile(profileId);
  }

  public async resolveProxyRoute(profileId: string): Promise<ProxyRoute | undefined> {
    const found = await this.store.findProfile(profileId);
    if (!found || found.profile.status !== "verified" || !this.oauthClient.hasActiveSession(profileId)) {
      return undefined;
    }
    const toolsConfig = await this.store.getToolsConfig();
    return {
      profile: found.profile,
      endpoints: buildNetSuiteEndpoints(found.environment.accountId, toolsConfig),
      toolsSignature: `${toolsConfig.toolsMode}:${toolsConfig.suiteApps.join(",")}`
    };
  }

  public async getToolsConfig(): Promise<ToolsConfig> {
    return this.store.getToolsConfig();
  }

  public async listSuiteAppCandidates(): Promise<SuiteAppCandidateList> {
    const [state, local] = await Promise.all([
      this.store.reload(),
      this.suiteAppHistoryRegistry.getKnownSuiteApps()
    ]);
    const candidates = new Map<string, SuiteAppCandidate>();
    const add = (id: string, source: SuiteAppCandidateSource): void => {
      const candidate = candidates.get(id) ?? { id, isDefault: id === DEFAULT_SUITEAPP_ID, sources: [], inSuiteApps: state.SuiteApps.includes(id) };
      if (!candidate.sources.includes(source)) candidate.sources.push(source);
      candidates.set(id, candidate);
    };
    add(DEFAULT_SUITEAPP_ID, "preset");
    for (const id of state.SuiteApps) if (id !== DEFAULT_SUITEAPP_ID) add(id, "workspace");
    for (const id of state.knownSuiteApps) if (id !== DEFAULT_SUITEAPP_ID) add(id, "workspace");
    for (const id of local) if (id !== DEFAULT_SUITEAPP_ID) add(id, "machine");
    return { toolsMode: state.toolsMode, candidates: [...candidates.values()] };
  }

  public async previewAllTools(profileId: string): Promise<AllToolsPreviewResult> {
    const found = await this.requireActiveProfile(profileId);
    const config = await this.store.getToolsConfig();
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, { ...config, toolsMode: "all" });
    const target = endpoints.mcpTargets[0];
    const discovered = target ? await this.healthCheck.listTargetTools(found.profile, endpoints, target) : [];
    const seen = new Set<string>();
    const tools = discovered.filter((tool) => {
      if (seen.has(tool.name)) return false;
      seen.add(tool.name);
      return true;
    });
    return {
      accountId: found.environment.accountId,
      totalCount: tools.length,
      currentToolsMode: config.toolsMode,
      customTools: tools.filter((tool) => tool.category === "custom"),
      standardTools: tools.filter((tool) => tool.category === "standard")
    };
  }

  public async switchToAllTools(profileId: string): Promise<{ config: ToolsConfig; toolCount: number }> {
    const found = await this.requireActiveProfile(profileId);
    const current = await this.store.getToolsConfig();
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, { ...current, toolsMode: "all" });
    const [checked] = await this.healthCheck.verifyTargets(found.profile, endpoints, [...endpoints.mcpTargets]);
    const config = await this.store.setToolsModeAll();
    this.proxy.invalidateToolsConfig(profileId);
    return { config, toolCount: checked?.toolCount ?? 0 };
  }

  public async addSuiteApps(profileId: string, input: string | readonly string[]): Promise<{ config: ToolsConfig; added: string[]; toolCount: number; duplicateToolNames: string[] }> {
    const found = await this.requireActiveProfile(profileId);
    const parsed = typeof input === "string" ? parseSuiteAppInput(input) : parseSuiteAppList(input);
    const current = await this.store.getToolsConfig();
    const combined = [...new Set([...current.suiteApps, ...parsed])];
    const newIds = parsed.filter((id) => !current.suiteApps.includes(id));
    if (current.toolsMode === "suiteapps" && newIds.length === 0) {
      return { config: current, added: [], toolCount: 0, duplicateToolNames: [] };
    }
    const verificationIds = current.toolsMode === "all" ? combined : newIds;
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, { toolsMode: "suiteapps", suiteApps: verificationIds });
    const checked = await this.healthCheck.verifyTargets(found.profile, endpoints, [...endpoints.mcpTargets]);
    const { config, added } = await this.store.addSuiteApps(parsed);
    await this.rememberSuiteApps(parsed);
    this.proxy.invalidateToolsConfig(profileId);
    let observed = checked;
    if (current.toolsMode === "suiteapps") {
      try {
        const combinedHealth = await this.healthCheck.verify(
          found.profile,
          buildNetSuiteEndpoints(found.environment.accountId, { toolsMode: "suiteapps", suiteApps: combined })
        );
        observed = combinedHealth.targetResults?.filter((target) => target.ok) ?? checked;
      } catch {
        // Duplicate-name diagnostics are best effort and cannot block a successfully probed addition.
      }
    }
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const target of observed) {
      for (const name of target.toolNames ?? []) {
        if (seen.has(name)) duplicates.add(name);
        else seen.add(name);
      }
    }
    return { config, added, toolCount: checked.reduce((count, target) => count + (target.toolCount ?? 0), 0), duplicateToolNames: [...duplicates] };
  }

  public async removeSuiteApps(profileId: string, ids: readonly string[]): Promise<{ config: ToolsConfig; removed: string[] }> {
    await this.requireActiveProfile(profileId);
    const result = await this.store.removeSuiteApps(ids);
    await this.rememberSuiteApps(result.removed);
    this.proxy.invalidateToolsConfig(profileId);
    return result;
  }

  public async resetToolsConfig(profileId: string): Promise<{ config: ToolsConfig; toolCount: number }> {
    const found = await this.requireActiveProfile(profileId);
    const previous = (await this.store.getToolsConfig()).suiteApps;
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, { toolsMode: "suiteapps", suiteApps: [DEFAULT_SUITEAPP_ID] });
    const [checked] = await this.healthCheck.verifyTargets(found.profile, endpoints, [...endpoints.mcpTargets]);
    const config = await this.store.resetToolsConfig();
    await this.rememberSuiteApps(previous);
    this.proxy.invalidateToolsConfig(profileId);
    return { config, toolCount: checked?.toolCount ?? 0 };
  }

  private async rememberSuiteApps(ids: readonly string[]): Promise<void> {
    const known = ids.filter((id) => id !== DEFAULT_SUITEAPP_ID);
    if (known.length === 0) return;
    try {
      await this.suiteAppHistoryRegistry.addSuiteApps(known);
    } catch {
      // Machine-level history is best effort; workspace configuration is already saved.
    }
  }

  /** profile 是否在当前会话中持有内存 token。用于状态栏区分"磁盘 verified"与"运行时可用"。 */
  public hasActiveSession(profileId: string): boolean {
    return this.oauthClient.hasActiveSession(profileId);
  }

  public async getMcpUrl(profileId: string): Promise<string> {
    const activeUrl = this.proxy.getUrl(profileId);
    if (activeUrl) {
      return activeUrl;
    }
    const port = await this.portManager.getOrAllocate();
    return `http://127.0.0.1:${port}/${profileId}/mcp`;
  }

  /** 为 NetSuite Integration 提供一个持久化的精确 loopback Redirect URI。 */
  public async prepareAuthorizationCallback(): Promise<string> {
    await this.ensureProxyStarted();
    const redirectUri = this.proxy.getAuthorizationCallbackUrl();
    if (!redirectUri) {
      throw new NetSuiteMcpError("oauth-callback-unavailable", "无法启动本机 OAuth 回调端口。");
    }
    return redirectUri;
  }

  public async stop(): Promise<void> {
    await this.oauthClient.clear();
    await this.proxy.stop();
  }

  private async ensureProxyStarted(): Promise<void> {
    if (this.proxy.isListening()) {
      return;
    }
    const previousPort = (await this.store.getState()).listener.port;
    let port = 0;
    for (let attempt = 0; attempt < MAX_PROXY_START_ATTEMPTS; attempt += 1) {
      port = await this.portManager.getOrAllocate();
      try {
        await this.proxy.start(port);
        if (previousPort > 0 && port !== previousPort) {
          await this.refreshMcpConfigs(port);
        }
        return;
      } catch (error) {
        if (!isAddressInUse(error)) {
          throw error;
        }
        // 可用性检查与 bind 之间出现竞态：getOrAllocate 会检测到旧端口被占用并分配新端口
      }
    }
    throw listenerPortOccupied(port);
  }

  /** 端口变更后同步更新已生成的 MCP 配置中的 URL。刷新失败不影响代理启动。 */
  private async refreshMcpConfigs(port: number): Promise<void> {
    if (!this.configWriter) {
      return;
    }
    try {
      const state = await this.store.getState();
      for (const environment of Object.values(state.environments)) {
        for (const profile of environment.profiles) {
          if (profile.status === "verified") {
            const url = `http://127.0.0.1:${port}/${profile.id}/mcp`;
            await this.configWriter.refreshExisting(state.workspaceId, url);
          }
        }
      }
    } catch {
      // 配置刷新失败不影响代理启动；用户可通过"生成 Agent 配置"手动更新
    }
  }

  private async requireProfile(profileId: string): Promise<ProfileSummary> {
    const found = await this.store.findProfile(profileId);
    if (!found) {
      throw new NetSuiteMcpError("profile-not-found", "找不到连接档案。");
    }
    return found;
  }

  private async requireActiveProfile(profileId: string): Promise<ProfileSummary> {
    const found = await this.requireProfile(profileId);
    if (found.profile.status !== "verified" || !this.oauthClient.hasActiveSession(profileId)) {
      throw new NetSuiteMcpError("authorization-required", "请先启动并验证该 NetSuite 连接。");
    }
    return found;
  }
}

function isAddressInUse(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { code?: unknown }).code === "EADDRINUSE";
}

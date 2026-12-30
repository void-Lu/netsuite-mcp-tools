import { ConnectionProfile, EnvironmentType, HealthCheckResult, NetSuiteEnvironment, NetSuiteMcpError, ToolsConfig } from "../domain/types";
import { CreateEnvironmentInput, CreateEnvironmentResult, EnvironmentStore, UpdateEnvironmentPatch, UpdateEnvironmentResult } from "../config/environment-store";
import { McpConfigWriter } from "../config/mcp-config-writer";
import { buildNetSuiteEndpoints, DEFAULT_SUITEAPP_ID, normalizeAccountId, parseSuiteAppInput, parseSuiteAppList } from "../net/endpoints";
import { AuthorizationBrowserOpener, OAuthClient } from "../net/oauth-client";
import { DiscoveredMcpTool, HealthCheckService } from "./health-check";
import { SuiteAppHistoryRegistry, noOpSuiteAppHistoryRegistry } from "./suiteapp-history-registry";
import { listenerPortOccupied, PortManager } from "./port-manager";
import { McpProxy, ProxyRoute } from "../transport/mcp-proxy";
import { RedactedLogger } from "./redacted-logger";
import { redactIdentifier } from "../util/redaction";
import { ActiveProfileStore, noOpActiveProfileStore } from "./active-profile-store";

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
    private readonly suiteAppHistoryRegistry: SuiteAppHistoryRegistry = noOpSuiteAppHistoryRegistry,
    private readonly logger?: RedactedLogger,
    private readonly activeProfileStore: ActiveProfileStore = noOpActiveProfileStore
  ) {}

  private readonly activeSessionSnapshots = new Map<string, { accountId: string; clientId: string }>();
  private activeProfileId?: string;
  public configWarning = false;
  private lastToolsSignature?: string;

  public async initialize(): Promise<void> {
    await this.portManager.synchronizeAllocatedPorts();
    const profiles = await this.listProfiles();
    const saved = await this.activeProfileStore.get();
    if (saved.disconnected) return;
    const candidates = saved.activeProfileId
      ? profiles.filter(({ profile }) => profile.id === saved.activeProfileId)
      : profiles.filter(({ profile }) => profile.status === "verified")
        .sort((a, b) => (b.profile.verifiedAt ?? "").localeCompare(a.profile.verifiedAt ?? ""));
    if (saved.activeProfileId && !candidates.some(({ profile }) => profile.status === "verified")) {
      await this.activeProfileStore.update({ disconnected: false });
    }
    for (const { environment, profile } of candidates) {
      if (profile.status !== "verified") continue;
      try {
        if (await this.oauthClient.restorePersistedSession(profile, buildNetSuiteEndpoints(environment.accountId))) {
          await this.activeProfileStore.update({ activeProfileId: profile.id, disconnected: false });
          this.activeSessionSnapshots.set(profile.id, sessionSnapshot(environment, profile));
          this.activeProfileId = profile.id;
          break;
        }
      } catch {
        // 单个档案恢复失败不能把激活标成代理故障。预期失败已在 OAuthClient 内消化。
      }
    }
    const tools = await this.store.getToolsConfig();
    this.lastToolsSignature = `${tools.toolsMode}:${tools.suiteApps.join(",")}`;
    if (this.activeProfileId) {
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
  public async authorizeAndVerify(profileId: string, openBrowser: AuthorizationBrowserOpener = async () => false): Promise<ProfileVerificationResult> {
    const found = await this.requireProfile(profileId);
    if (!found.profile.clientId?.trim()) {
      throw new NetSuiteMcpError("profile-not-registered", "请先在「管理环境配置」中填写 NetSuite Public Client ID。");
    }
    await this.ensureProxyStarted();
    const redirectUri = this.proxy.getAuthorizationCallbackUrl();
    if (!redirectUri) {
      throw new NetSuiteMcpError("oauth-callback-unavailable", "本机 OAuth 回调端口未启动。请重试。");
    }
    const toolsConfig = await this.store.getToolsConfig();
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, toolsConfig);
    const health = await this.verifyBinding(found, endpoints, () =>
      this.oauthClient.authorize(found.profile, endpoints, redirectUri, openBrowser));
    const verified = await this.store.markVerified(profileId);
    await this.portManager.recordSuccessfulConnection();
    await this.ensureProxyStarted();
    await this.activateProfile(found.environment, verified);
    return { environment: found.environment, profile: verified, health };
  }

  public async connectOrSwitch(profileId: string, openBrowser: AuthorizationBrowserOpener = async () => false): Promise<ProfileVerificationResult> {
    const found = await this.requireProfile(profileId);
    if (!found.profile.clientId?.trim()) {
      throw new NetSuiteMcpError("profile-not-registered", "请先在「管理环境配置」中填写 NetSuite Public Client ID。");
    }
    const endpoints = buildNetSuiteEndpoints(found.environment.accountId, await this.store.getToolsConfig());
    if (this.isConnected(profileId)) {
      const health: HealthCheckResult = { accountId: endpoints.accountId, profileId, initialized: true, listedTools: true };
      return { ...found, health };
    }
    const hasSession = this.oauthClient.hasActiveSession(profileId) || await this.oauthClient.restorePersistedSession(found.profile, endpoints);
    if (!hasSession) return this.authorizeAndVerify(profileId, openBrowser);
    try {
      const result = await this.verifyAndActivate(found, endpoints);
      return result;
    } catch (error) {
      if (!isMcpUnauthorized(error)) {
        if (profileId !== this.activeProfileId) this.oauthClient.invalidate(profileId);
        throw error;
      }
      if (await this.oauthClient.refreshSession(found.profile, endpoints)) {
        try { return await this.verifyAndActivate(found, endpoints); } catch (retryError) {
          if (!isMcpUnauthorized(retryError)) {
            if (profileId !== this.activeProfileId) this.oauthClient.invalidate(profileId);
            throw retryError;
          }
        }
      }
      if (profileId !== this.activeProfileId) this.oauthClient.invalidate(profileId);
    }
    return this.authorizeAndVerify(profileId, openBrowser);
  }

  /**
   * Performs a health check with an already-authorized in-memory session. This
   * intentionally never opens a browser, so callers can distinguish missing
   * authorization from MCP/permission failures.
   */
  public async verify(profileId: string): Promise<ProfileVerificationResult> {
    const found = await this.requireProfile(profileId);
    const health = await this.verifyBinding(found, buildNetSuiteEndpoints(found.environment.accountId, await this.store.getToolsConfig()));
    const verified = await this.store.markVerified(profileId);
    await this.portManager.recordSuccessfulConnection();
    await this.ensureProxyStarted();
    await this.activateProfile(found.environment, verified);
    return { environment: found.environment, profile: verified, health };
  }

  public async disconnect(): Promise<void> {
    await this.clearActiveProfile(true);
    this.activeSessionSnapshots.clear();
    await this.oauthClient.clear();
    await this.proxy.stop();
    this.configWarning = false;
  }

  public async remove(profileId: string): Promise<ProfileSummary> {
    return this.deleteEnvironment(profileId);
  }

  public async createEnvironment(input: CreateEnvironmentInput): Promise<CreateEnvironmentResult & { redirectUri: string }> {
    const created = await this.store.createEnvironment(input);
    const redirectUri = await this.getRedirectUri();
    await this.logInfo("environment_created", { profileId: redactIdentifier(created.profile.id), environmentType: created.environment.environmentType, status: created.profile.status });
    return { ...created, redirectUri };
  }

  public async previewEnvironmentUpdate(profileId: string, patch: UpdateEnvironmentPatch): Promise<{ willInvalidateCredentials: boolean; isActiveSession: boolean; wasVerified: boolean }> {
    const state = await this.store.reload();
    const found = await this.store.findProfile(profileId, state);
    if (!found) throw new NetSuiteMcpError("profile-not-found", "找不到连接档案。");
    const { credentialsInvalidated } = await this.store.validateEnvironmentUpdate(profileId, patch);
    return { willInvalidateCredentials: credentialsInvalidated, isActiveSession: this.oauthClient.hasActiveSession(profileId), wasVerified: found.profile.status === "verified" };
  }

  public async updateEnvironment(profileId: string, patch: UpdateEnvironmentPatch): Promise<UpdateEnvironmentResult> {
    const preview = await this.previewEnvironmentUpdate(profileId, patch);
    if (preview.willInvalidateCredentials) {
      await this.oauthClient.deleteStoredToken(profileId);
      this.invalidateSession(profileId);
      if (this.activeProfileId === profileId) {
        await this.clearActiveProfile(true);
      }
    }
    const result = await this.store.updateEnvironment(profileId, patch);
    if (result.credentialsInvalidated) await this.stopProxyIfUnused();
    await this.logInfo("environment_updated", { profileId: redactIdentifier(profileId), environmentType: result.environment.environmentType, status: result.profile.status, changedFields: result.changedFields, credentialsInvalidated: result.credentialsInvalidated });
    return result;
  }

  public async deleteEnvironment(profileId: string): Promise<ProfileSummary> {
    const found = await this.requireProfile(profileId);
    await this.oauthClient.deleteStoredToken(profileId);
    this.invalidateSession(profileId);
    if (this.activeProfileId === profileId) {
      await this.clearActiveProfile(true);
    }
    const removed = await this.store.removeProfile(profileId);
    await this.stopProxyIfUnused();
    await this.logInfo("environment_deleted", { profileId: redactIdentifier(profileId), environmentType: found.environment.environmentType });
    return removed;
  }

  public async backupAndResetCorruptedEnvironment(): Promise<{ backupPath: string }> {
    for (const profileId of this.activeSessionSnapshots.keys()) this.proxy.invalidateToolsConfig(profileId);
    this.activeSessionSnapshots.clear();
    await this.clearActiveProfile(true);
    await this.oauthClient.clear();
    await this.proxy.stop();
    const result = await this.store.backupAndResetCorrupted();
    this.configWarning = false;
    await this.logInfo("environment_reset_from_backup");
    return result;
  }

  public async syncWithDiskState(): Promise<{ invalidatedProfiles: string[]; toolsChanged: boolean }> {
    const state = await this.store.reload();
    const invalidatedProfiles: string[] = [];
    for (const [profileId, snapshot] of this.activeSessionSnapshots) {
      const found = await this.store.findProfile(profileId, state);
      if (!found || found.profile.status !== "verified" || !sameSnapshot(snapshot, found.environment, found.profile)) {
        this.invalidateSession(profileId);
        invalidatedProfiles.push(profileId);
        await this.logInfo("environment_session_invalidated", { profileId: redactIdentifier(profileId), reason: found ? "environment_changed" : "environment_removed" });
        if (profileId === this.activeProfileId) {
          await this.clearActiveProfile(true);
        }
      }
    }
    const signature = `${state.toolsMode}:${state.SuiteApps.join(",")}`;
    const toolsChanged = this.lastToolsSignature !== undefined && signature !== this.lastToolsSignature;
    if (toolsChanged) this.proxy.invalidateToolsConfig();
    this.lastToolsSignature = signature;
    await this.stopProxyIfUnused();
    return { invalidatedProfiles, toolsChanged };
  }

  public async resolveProxyRoute(profileId: string): Promise<ProxyRoute | undefined> {
    const state = await this.store.reload();
    const found = await this.store.findProfile(profileId, state);
    const snapshot = this.activeSessionSnapshots.get(profileId);
    if (!found || found.profile.status !== "verified" || profileId !== this.activeProfileId) {
      if (snapshot) this.invalidateSession(profileId);
      return undefined;
    }
    if (!this.oauthClient.hasActiveSession(profileId)) {
      return undefined;
    }
    if (snapshot && !sameSnapshot(snapshot, found.environment, found.profile)) {
      this.invalidateSession(profileId);
      return undefined;
    }
    const toolsConfig = { toolsMode: state.toolsMode, suiteApps: [...state.SuiteApps] };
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

  public isConnected(profileId: string): boolean {
    return this.activeProfileId === profileId && this.activeSessionSnapshots.has(profileId) && this.oauthClient.hasActiveSession(profileId);
  }

  public getActiveProfileId(): string | undefined {
    return this.activeProfileId;
  }

  public async getMcpUrl(profileId: string): Promise<string> {
    const activeUrl = this.proxy.getUrl(profileId);
    if (activeUrl) {
      return activeUrl;
    }
    const port = await this.portManager.getOrAllocate();
    return `http://127.0.0.1:${port}/${profileId}/mcp`;
  }

  private hasAnyActiveSession(): boolean {
    return this.activeProfileId !== undefined && this.oauthClient.hasActiveSession(this.activeProfileId);
  }

  private invalidateSession(profileId: string): void {
    this.oauthClient.invalidate(profileId);
    this.activeSessionSnapshots.delete(profileId);
    this.proxy.invalidateToolsConfig(profileId);
  }

  private async stopProxyIfUnused(): Promise<void> {
    if (!this.hasAnyActiveSession() && !this.oauthClient.hasPendingAuthorizations()) await this.proxy.stop();
  }

  private async verifyBinding(found: ProfileSummary, endpoints: ReturnType<typeof buildNetSuiteEndpoints>, authorize?: () => Promise<unknown>): Promise<HealthCheckResult> {
    const verify = async () => {
      if (authorize) await authorize();
      const health = await this.healthCheck.verify(found.profile, endpoints);
      const current = await this.requireProfile(found.profile.id);
      if (!sameSnapshot(sessionSnapshot(found.environment, found.profile), current.environment, current.profile)) {
        throw new NetSuiteMcpError("environment-changed", "授权期间配置已更改，请重试。");
      }
      return health;
    };
    try {
      return await (authorize ? this.oauthClient.preserveSessionOnFailure(found.profile.id, verify) : verify());
    } catch (error) {
      // Roll back the browser write before retiring the old binding's generation.
      if (error instanceof NetSuiteMcpError && error.code === "environment-changed") this.invalidateSession(found.profile.id);
      throw error;
    }
  }

  private async verifyAndActivate(found: ProfileSummary, endpoints: ReturnType<typeof buildNetSuiteEndpoints>): Promise<ProfileVerificationResult> {
    const health = await this.verifyBinding(found, endpoints);
    const verified = found.profile.status === "verified" ? found.profile : await this.store.markVerified(found.profile.id);
    await this.portManager.recordSuccessfulConnection();
    await this.ensureProxyStarted();
    await this.activateProfile(found.environment, verified);
    return { environment: found.environment, profile: verified, health };
  }

  private async activateProfile(environment: NetSuiteEnvironment, profile: ConnectionProfile): Promise<void> {
    await this.activeProfileStore.update({ activeProfileId: profile.id, disconnected: false });
    const previousProfileId = this.activeProfileId;
    this.activeProfileId = profile.id;
    if (previousProfileId && previousProfileId !== profile.id) {
      this.oauthClient.invalidate(previousProfileId);
      this.activeSessionSnapshots.delete(previousProfileId);
      this.proxy.invalidateToolsConfig(previousProfileId);
    }
    this.activeSessionSnapshots.set(profile.id, sessionSnapshot(environment, profile));
    const url = this.proxy.getUrl(profile.id);
    if (url) await this.refreshExistingMcpConfig(url);
  }

  private async clearActiveProfile(disconnected: boolean): Promise<void> {
    await this.activeProfileStore.update({ disconnected });
    this.activeProfileId = undefined;
  }

  private async refreshExistingMcpConfig(url: string): Promise<void> {
    if (!this.configWriter) return;
    try {
      const state = await this.store.getState();
      const profileIds = Object.values(state.environments).flatMap(({ profiles }) => profiles.map(({ id }) => id));
      this.configWarning = false;
      await this.configWriter.refreshExisting(state.workspaceId, url, profileIds);
    } catch {
      this.configWarning = true;
    }
  }

  private async logInfo(event: string, fields?: Record<string, unknown>): Promise<void> {
    try {
      await this.logger?.info(event, fields);
    } catch {
      // Logging is best effort; a disk failure must not undo a completed environment change.
    }
  }

  public async getRedirectUri(): Promise<string> {
    return this.proxy.getAuthorizationCallbackUrl() ?? `http://127.0.0.1:${await this.portManager.getOrAllocate()}/oauth/callback`;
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
    this.activeSessionSnapshots.clear();
    await this.oauthClient.clear();
    await this.proxy.stop();
  }

  private async ensureProxyStarted(): Promise<void> {
    if (this.proxy.isListening()) {
      return;
    }
    const port = await this.portManager.getOrAllocate();
    try {
      await this.proxy.start(port);
    } catch (error) {
      if (isAddressInUse(error)) throw listenerPortOccupied(port);
      throw error;
    }
  }

  private async requireProfile(profileId: string): Promise<ProfileSummary> {
    const state = await this.store.reload();
    const found = await this.store.findProfile(profileId, state);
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

function isMcpUnauthorized(error: unknown): error is NetSuiteMcpError {
  return error instanceof NetSuiteMcpError && error.code === "mcp-health-rejected" && error.httpStatus === 401;
}

export function sessionSnapshot(environment: NetSuiteEnvironment, profile: ConnectionProfile): { accountId: string; clientId: string } {
  return { accountId: normalizeAccountId(environment.accountId), clientId: profile.clientId?.trim() ?? "" };
}

function sameSnapshot(snapshot: { accountId: string; clientId: string }, environment: NetSuiteEnvironment, profile: ConnectionProfile): boolean {
  try { return snapshot.accountId === normalizeAccountId(environment.accountId) && snapshot.clientId === (profile.clientId?.trim() ?? ""); }
  catch {
    // Invalid external account edits cannot match a valid session snapshot.
    return false;
  }
}

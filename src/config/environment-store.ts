import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import {
  ConnectionProfile,
  EnvironmentState,
  EnvironmentType,
  NetSuiteEnvironment,
  NetSuiteMcpError,
  ToolsConfig,
  WorkspacePaths
} from "../domain/types";
import { atomicWriteFile, ensureDirectory, readBytesIfExists, readTextIfExists, stableHash } from "../util/files";
import { ACCOUNT_ID_FORMAT_ERROR, DEFAULT_SUITEAPP_ID, isPlaceholderAccountId, normalizeAccountId, normalizeSuiteAppId, validatePublicClientId } from "../net/endpoints";

const DATA_DIRECTORY_LOGS_GITIGNORE_RULE = "/.netsuite-mcp/logs/";
const LOCAL_GITIGNORE_RULES = [DATA_DIRECTORY_LOGS_GITIGNORE_RULE, "/.vscode/mcp.json", "/.mcp.json"];
const DATA_DIRECTORY_GITIGNORE_RULE = "/.netsuite-mcp";
const LEGACY_GITIGNORE_RULES = ["/.netsuite-mcp/"];
const TEMPLATE_ACCOUNT_ID = "YOUR_NETSUITE_ACCOUNT_ID";
const PRODUCTION_FALLBACK_ACCOUNT_ID = "YOUR_PRODUCTION_ACCOUNT_ID";
const TOP_LEVEL_FIELDS = ["workspaceId", "listener", "allocatedPorts", "toolsMode", "SuiteApps", "knownSuiteApps", "environments"] as const;
const LEGACY_TOP_LEVEL_FIELDS = ["schemaVersion", ...TOP_LEVEL_FIELDS] as const;
const PRE_ALLOCATION_TOP_LEVEL_FIELDS = ["workspaceId", "listener", "toolsMode", "SuiteApps", "knownSuiteApps", "environments"] as const;
const LISTENER_FIELDS = ["host", "port"] as const;
const ENVIRONMENT_FIELDS = ["accountId", "environmentType", "profiles"] as const;
const PROFILE_FIELDS = ["id", "status", "clientId", "createdAt", "verifiedAt"] as const;
const V2_PROFILE_FIELDS = ["id", "access", "status", "clientId", "createdAt", "verifiedAt"] as const;
const LEGACY_PROFILE_FIELDS = [
  "id", "access", "status", "clientId", "certificateId", "publicCertificatePath", "privateKeyPath", "expiresAt", "createdAt", "verifiedAt"
] as const;

export type ConfigurationTemplateResult = "initialized" | "completed" | "unchanged";
export type AddEnvironmentResult =
  | { status: "initialized" | "appended"; accountId: string }
  | { status: "skipped" };

export interface CreateEnvironmentInput {
  accountId: string;
  environmentType: EnvironmentType;
  clientId?: string;
  replaceEmptyPlaceholder?: boolean;
}
export interface CreateEnvironmentResult {
  environment: NetSuiteEnvironment;
  profile: ConnectionProfile;
  replacedPlaceholder?: string;
}
export interface UpdateEnvironmentPatch {
  accountId?: string;
  environmentType?: EnvironmentType;
  clientId?: string;
}
export interface UpdateEnvironmentResult {
  environment: NetSuiteEnvironment;
  profile: ConnectionProfile;
  changed: boolean;
  credentialsInvalidated: boolean;
  changedFields: Array<"accountId" | "environmentType" | "clientId">;
}

/**
 * 环境文件仅保存可审阅的 Public Client 元数据。本机 OAuth 的 state、PKCE
 * verifier、access/refresh token 均不写入此处。token 只进入注入的凭据存储。
 */
export class EnvironmentStore {
  public readonly paths: WorkspacePaths;
  private state: EnvironmentState | undefined;
  private mutationQueue: Promise<void> = Promise.resolve();

  public constructor(workspaceRoot: string) {
    const resolvedRoot = resolve(workspaceRoot);
    const dataDirectory = join(resolvedRoot, ".netsuite-mcp");
    this.paths = {
      workspaceRoot: resolvedRoot,
      dataDirectory,
      logsDirectory: join(dataDirectory, "logs"),
      environmentFile: join(dataDirectory, "environment.json")
    };
  }

  public async load(): Promise<EnvironmentState> {
    if (this.state) {
      return this.state;
    }
    const content = await readTextIfExists(this.paths.environmentFile);
    this.state = content?.trim() ? parseEnvironmentState(content) : this.createEmptyState();
    return this.state;
  }

  public async reload(): Promise<EnvironmentState> {
    const content = await readTextIfExists(this.paths.environmentFile);
    this.state = content?.trim() ? parseEnvironmentState(content) : this.createEmptyState();
    return this.state;
  }

  public async save(): Promise<void> {
    const state = await this.load();
    await this.enqueue(() => this.writeState(state));
  }

  public async getState(): Promise<EnvironmentState> {
    return this.load();
  }

  public getWorkspaceId(): string {
    return this.state?.workspaceId ?? stableHash(this.paths.workspaceRoot);
  }

  public async createEnvironment(input: CreateEnvironmentInput): Promise<CreateEnvironmentResult> {
    if (isPlaceholderAccountId(input.accountId)) {
      throw new NetSuiteMcpError("invalid-account-id", "请输入真实的 NetSuite Account ID，不能使用模板占位符。");
    }
    const accountId = normalizeAccountId(input.accountId);
    const clientId = validatePublicClientId(input.clientId ?? "");
    return this.mutate((state) => {
      if (Object.keys(state.environments).some((key) => !isPlaceholderAccountId(key) && normalizeAccountId(key) === accountId)) {
        throw new NetSuiteMcpError("duplicate-account-id", "该 NetSuite Account ID 已存在，请在「管理环境配置」中编辑现有环境。");
      }
      if (input.environmentType === "production" && Object.values(state.environments).some((env) => !isPlaceholderAccountId(env.accountId) && env.environmentType === "production")) {
        throw new NetSuiteMcpError("production-already-exists", "当前工作区已存在 production 环境配置，请在「管理环境配置」中直接编辑。");
      }
      let replacedPlaceholder: string | undefined;
      const entries = Object.entries(state.environments);
      if (input.replaceEmptyPlaceholder !== false && entries.length === 1) {
        const [key, env] = entries[0];
        if (isPlaceholderAccountId(key) && env.profiles.every((profile) => profile.status === "draft" && !profile.clientId?.trim())) {
          delete state.environments[key];
          replacedPlaceholder = key;
        }
      }
      const profile: ConnectionProfile = { id: randomUUID(), status: clientId ? "registered" : "draft", clientId, createdAt: new Date().toISOString() };
      const environment: NetSuiteEnvironment = { accountId, environmentType: input.environmentType, profiles: [profile] };
      state.environments[accountId] = environment;
      return { result: { environment, profile, ...(replacedPlaceholder ? { replacedPlaceholder } : {}) }, changed: true };
    });
  }

  public async updateEnvironment(profileId: string, patch: UpdateEnvironmentPatch): Promise<UpdateEnvironmentResult> {
    return this.mutate((state) => {
      const plan = planEnvironmentUpdate(state, profileId, patch);
      if (!plan.result.changed) return { result: plan.result, changed: false };
      if (plan.previousKey !== plan.result.environment.accountId) delete state.environments[plan.previousKey];
      state.environments[plan.result.environment.accountId] = plan.result.environment;
      return { result: plan.result, changed: true };
    });
  }

  public async validateEnvironmentUpdate(profileId: string, patch: UpdateEnvironmentPatch): Promise<{ credentialsInvalidated: boolean }> {
    const state = await this.reload();
    return { credentialsInvalidated: planEnvironmentUpdate(state, profileId, patch).result.credentialsInvalidated };
  }

  public async backupAndResetCorrupted(): Promise<{ backupPath: string }> {
    return this.enqueue(async () => {
      const original = await readBytesIfExists(this.paths.environmentFile);
      let backupPath = "";
      if (original) {
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
        backupPath = `${this.paths.environmentFile}.bak.${stamp}`;
        let suffix = 1;
        while (await readTextIfExists(backupPath) !== undefined) backupPath = `${this.paths.environmentFile}.bak.${stamp}.${suffix++}`;
        await atomicWriteFile(backupPath, original);
        const copied = await readBytesIfExists(backupPath);
        if (!copied?.equals(original)) throw new Error("环境配置备份校验失败。");
      }
      this.state = this.createEmptyState();
      await this.writeState(this.state);
      return { backupPath };
    });
  }

  public async getToolsConfig(): Promise<ToolsConfig> {
    const state = await this.reload();
    return { toolsMode: state.toolsMode, suiteApps: [...state.SuiteApps] };
  }

  public async getKnownSuiteApps(): Promise<string[]> {
    return [...(await this.reload()).knownSuiteApps];
  }

  public async setToolsModeAll(): Promise<ToolsConfig> {
    return this.mutate((state) => { state.toolsMode = "all"; return { result: { toolsMode: "all", suiteApps: [...state.SuiteApps] }, changed: true }; });
  }

  public async addSuiteApps(ids: readonly string[]): Promise<{ config: ToolsConfig; added: string[] }> {
    const normalized = [...new Set(ids.map(normalizeSuiteAppId))];
    return this.mutate((state) => {
      const existing = new Set(state.SuiteApps);
      const added = normalized.filter((id) => !existing.has(id));
      state.knownSuiteApps = mergeKnownSuiteApps(state.knownSuiteApps, normalized);
      state.SuiteApps = [...state.SuiteApps, ...added];
      state.toolsMode = "suiteapps";
      return { result: { config: { toolsMode: state.toolsMode, suiteApps: [...state.SuiteApps] }, added }, changed: true };
    });
  }

  public async removeSuiteApps(ids: readonly string[]): Promise<{ config: ToolsConfig; removed: string[] }> {
    const selected = new Set(ids.map(normalizeSuiteAppId));
    return this.mutate((state) => {
      const removed = state.SuiteApps.filter((id) => selected.has(id));
      state.knownSuiteApps = mergeKnownSuiteApps(state.knownSuiteApps, removed);
      state.SuiteApps = state.SuiteApps.filter((id) => !selected.has(id));
      state.toolsMode = "suiteapps";
      return { result: { config: { toolsMode: state.toolsMode, suiteApps: [...state.SuiteApps] }, removed }, changed: true };
    });
  }

  public async resetToolsConfig(): Promise<ToolsConfig> {
    return this.mutate((state) => {
      state.knownSuiteApps = mergeKnownSuiteApps(state.knownSuiteApps, state.SuiteApps);
      state.toolsMode = "suiteapps";
      state.SuiteApps = [DEFAULT_SUITEAPP_ID];
      return { result: { toolsMode: "suiteapps", suiteApps: [...state.SuiteApps] }, changed: true };
    });
  }

  public async ensureConfigurationTemplate(): Promise<ConfigurationTemplateResult> {
    return this.enqueue(async () => {
      const existing = await readTextIfExists(this.paths.environmentFile);
      if (existing === undefined || existing.trim().length === 0) {
        this.state = this.createTemplateState();
        await this.writeState(this.state);
        return "initialized";
      }
      const completed = this.completeEnvironmentState(existing);
      this.state = completed.state;
      if (completed.changed) await this.writeState(completed.state);
      return completed.changed ? "completed" : "unchanged";
    });
  }

  public async addEnvironmentTemplate(environmentType: EnvironmentType): Promise<AddEnvironmentResult> {
    return this.mutate<AddEnvironmentResult>((state) => {
      const keys = Object.keys(state.environments);
      if (environmentType === "production" && Object.values(state.environments).some((environment) => environment.environmentType === "production")) {
        return { result: { status: "skipped" }, changed: false };
      }
      const accountId = environmentType === "sandbox" ? nextSandboxAccountId(state.environments) : nextProductionAccountId(state.environments);
      state.environments[accountId] = { accountId, environmentType, profiles: [this.createTemplateProfile()] };
      return { result: { status: keys.length === 0 ? "initialized" : "appended", accountId }, changed: true };
    });
  }

  public async getEnvironment(accountId: string): Promise<NetSuiteEnvironment | undefined> {
    return (await this.load()).environments[accountId];
  }

  public async findProfile(profileId: string, state?: EnvironmentState): Promise<{ environment: NetSuiteEnvironment; profile: ConnectionProfile } | undefined> {
    const found = findProfileInState(state ?? await this.load(), profileId);
    return found && { environment: found.environment, profile: found.profile };
  }

  public async createDraftProfile(
    accountId: string,
    environmentType: EnvironmentType
  ): Promise<{ environment: NetSuiteEnvironment; profile: ConnectionProfile }> {
    return this.mutate((state) => {
      const environment = state.environments[accountId] ?? { accountId, environmentType, profiles: [] };
      if (environment.environmentType !== environmentType) throw new NetSuiteMcpError("environment-type-mismatch", "该 accountId 已使用不同的环境标签，请先确认现有配置。");
      const profile = this.createDraftProfileRecord();
      environment.profiles.push(profile);
      state.environments[accountId] = environment;
      return { result: { environment, profile }, changed: true };
    });
  }

  public async registerProfile(profileId: string, clientId: string): Promise<ConnectionProfile> {
    const normalizedClientId = validatePublicClientId(clientId);
    if (!normalizedClientId) {
      throw new NetSuiteMcpError("profile-not-registered", "NetSuite Public Client ID 不能为空。");
    }
    return this.updateProfile(profileId, (profile) => ({ ...profile, clientId: normalizedClientId, status: "registered" }));
  }

  public async markVerified(profileId: string): Promise<ConnectionProfile> {
    return this.updateProfile(profileId, (profile) => ({ ...profile, status: "verified", verifiedAt: new Date().toISOString() }));
  }

  public async markRegistered(profileId: string): Promise<ConnectionProfile> {
    return this.updateProfile(profileId, (profile) => {
      const rest = { ...profile };
      delete rest.verifiedAt;
      return { ...rest, status: "registered" };
    });
  }

  public async setListenerPort(port: number): Promise<void> {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new NetSuiteMcpError("invalid-port", "本地端口必须位于 1024 到 65535 之间。");
    }
    await this.mutate((state) => { state.listener.port = port; return { result: undefined, changed: true }; });
  }

  /**
   * 只记录已完成浏览器授权和零数据健康检查的端口。该列表用于通知其他
   * 工作区/用户避开已登记端口，并不改变当前 workspace 的 callback URI。
   */
  public async addAllocatedPort(port: number): Promise<void> {
    if (!isValidAllocatedPort(port)) {
      throw new NetSuiteMcpError("invalid-port", "已分配端口必须位于 1024 到 65535 之间。");
    }
    await this.mutate((state) => {
      if (state.allocatedPorts.includes(port)) return { result: undefined, changed: false };
      state.allocatedPorts.push(port);
      return { result: undefined, changed: true };
    });
  }

  /** 将其他 Windows 用户已成功登记的端口并入可共享的环境排除清单。 */
  public async mergeAllocatedPorts(ports: readonly number[]): Promise<void> {
    if (!ports.every(isValidAllocatedPort)) {
      throw new NetSuiteMcpError("invalid-port", "已分配端口必须位于 1024 到 65535 之间。");
    }
    await this.mutate((state) => {
      const merged = uniquePorts([...state.allocatedPorts, ...ports]);
      if (merged.length === state.allocatedPorts.length) return { result: undefined, changed: false };
      state.allocatedPorts = merged;
      return { result: undefined, changed: true };
    });
  }

  public async removeProfile(profileId: string): Promise<{ environment: NetSuiteEnvironment; profile: ConnectionProfile }> {
    return this.mutate((state) => {
      const found = findProfileInState(state, profileId);
      if (!found) throw new NetSuiteMcpError("profile-not-found", "找不到要移除的连接档案。");
      const index = found.environment.profiles.findIndex((candidate) => candidate.id === profileId);
      const [profile] = found.environment.profiles.splice(index, 1);
      if (!found.environment.profiles.length) delete state.environments[found.key];
      return { result: { environment: found.environment, profile }, changed: true };
    });
  }

  private async updateProfile(profileId: string, updater: (profile: ConnectionProfile) => ConnectionProfile): Promise<ConnectionProfile> {
    return this.mutate((state) => {
      const found = findProfileInState(state, profileId);
      if (!found) throw new NetSuiteMcpError("profile-not-found", "找不到连接档案。");
      const index = found.environment.profiles.findIndex((profile) => profile.id === profileId);
      const next = updater(found.profile);
      found.environment.profiles[index] = next;
      return { result: next, changed: true };
    });
  }

  private async mutate<T>(updater: (state: EnvironmentState) => { result: T; changed: boolean }): Promise<T> {
    return this.enqueue(async () => {
      const content = await readTextIfExists(this.paths.environmentFile);
      const state = content?.trim() ? parseEnvironmentState(content) : this.createEmptyState();
      const { result, changed } = updater(state);
      if (changed) {
        if (!isEnvironmentState(state)) throw invalidEnvironmentSchema();
        await this.writeState(state);
      }
      this.state = state;
      return result;
    });
  }

  private async enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async writeState(state: EnvironmentState): Promise<void> {
    await ensureDirectory(this.paths.dataDirectory);
    await ensureDirectory(this.paths.logsDirectory);
    await atomicWriteFile(this.paths.environmentFile, `${JSON.stringify(state, null, 2)}\n`);
    await this.ensureGitIgnore();
  }

  private createEmptyState(): EnvironmentState {
    return {
      workspaceId: stableHash(this.paths.workspaceRoot),
      listener: { host: "127.0.0.1", port: 0 },
      allocatedPorts: [],
      toolsMode: "suiteapps",
      SuiteApps: [DEFAULT_SUITEAPP_ID],
      knownSuiteApps: [],
      environments: {}
    };
  }

  private createTemplateState(): EnvironmentState {
    const state = this.createEmptyState();
    state.environments[TEMPLATE_ACCOUNT_ID] = {
      accountId: TEMPLATE_ACCOUNT_ID,
      environmentType: "sandbox",
      profiles: [this.createTemplateProfile()]
    };
    return state;
  }

  private createTemplateProfile(): ConnectionProfile {
    return { ...this.createDraftProfileRecord(), clientId: "" };
  }

  private createDraftProfileRecord(): ConnectionProfile {
    return { id: randomUUID(), status: "draft", createdAt: new Date().toISOString() };
  }

  private completeEnvironmentState(content: string): { state: EnvironmentState; changed: boolean } {
    const raw = parseEnvironmentDocument(content);
    if (!isRecord(raw)) {
      throw invalidEnvironmentSchema();
    }
    const schemaVersion = readLegacySchemaVersion(raw);
    if (schemaVersion === 1) {
      return { state: migrateLegacyState(raw), changed: true };
    }
    if (schemaVersion === 2) {
      return { state: migrateV2State(raw), changed: true };
    }
    assertOnlyKnownFields(raw, schemaVersion === undefined ? TOP_LEVEL_FIELDS : LEGACY_TOP_LEVEL_FIELDS);
    let changed = schemaVersion === 3;
    const state: EnvironmentState = {
      workspaceId: readDerivedString(raw, "workspaceId", stableHash(this.paths.workspaceRoot), () => { changed = true; }),
      listener: this.completeListener(raw.listener, () => { changed = true; }),
      allocatedPorts: this.completeAllocatedPorts(raw.allocatedPorts, () => { changed = true; }),
      toolsMode: this.completeToolsMode(raw.toolsMode, () => { changed = true; }),
      SuiteApps: this.completeSuiteApps(raw.SuiteApps, () => { changed = true; }),
      knownSuiteApps: this.completeKnownSuiteApps(raw.knownSuiteApps, () => { changed = true; }),
      environments: this.completeEnvironments(raw.environments, () => { changed = true; })
    };
    return { state, changed };
  }

  private completeToolsMode(value: unknown, markChanged: () => void): EnvironmentState["toolsMode"] {
    if (value === undefined) {
      markChanged();
      return "suiteapps";
    }
    if (value !== "suiteapps" && value !== "all") {
      throw invalidEnvironmentSchema();
    }
    return value;
  }

  private completeSuiteApps(value: unknown, markChanged: () => void): string[] {
    if (value === undefined) {
      markChanged();
      return [DEFAULT_SUITEAPP_ID];
    }
    if (!isSuiteApps(value)) {
      throw invalidEnvironmentSchema();
    }
    return [...value];
  }

  private completeKnownSuiteApps(value: unknown, markChanged: () => void): string[] {
    if (value === undefined) {
      markChanged();
      return [];
    }
    if (!isSuiteApps(value)) throw invalidEnvironmentSchema();
    return [...value];
  }

  private completeListener(value: unknown, markChanged: () => void): EnvironmentState["listener"] {
    if (value === undefined) {
      markChanged();
      return { host: "127.0.0.1", port: 0 };
    }
    if (!isRecord(value)) {
      throw invalidEnvironmentSchema();
    }
    assertOnlyKnownFields(value, LISTENER_FIELDS);
    if (value.host !== undefined && value.host !== "127.0.0.1") {
      throw invalidEnvironmentSchema();
    }
    if (value.host === undefined) {
      markChanged();
    }
    if (value.port !== undefined && !isValidListenerPort(value.port)) {
      throw invalidEnvironmentSchema();
    }
    if (value.port === undefined) {
      markChanged();
    }
    return { host: "127.0.0.1", port: (value.port as number | undefined) ?? 0 };
  }

  private completeAllocatedPorts(value: unknown, markChanged: () => void): number[] {
    if (value === undefined) {
      markChanged();
      return [];
    }
    if (!Array.isArray(value) || !value.every(isValidAllocatedPort)) {
      throw invalidEnvironmentSchema();
    }
    const ports = uniquePorts(value);
    if (ports.length !== value.length) {
      markChanged();
    }
    return ports;
  }

  private completeEnvironments(value: unknown, markChanged: () => void): Record<string, NetSuiteEnvironment> {
    if (value === undefined || (isRecord(value) && Object.keys(value).length === 0)) {
      markChanged();
      return this.createTemplateState().environments;
    }
    if (!isRecord(value)) {
      throw invalidEnvironmentSchema();
    }
    return Object.fromEntries(Object.entries(value).map(([accountId, environment]) => {
      if (isUnsafeObjectKey(accountId)) {
        throw invalidEnvironmentSchema();
      }
      return [accountId, this.completeEnvironment(accountId, environment, markChanged)];
    }));
  }

  private completeEnvironment(accountId: string, value: unknown, markChanged: () => void): NetSuiteEnvironment {
    if (!isRecord(value)) {
      throw invalidEnvironmentSchema();
    }
    assertOnlyKnownFields(value, ENVIRONMENT_FIELDS);
    if (value.accountId !== undefined && (typeof value.accountId !== "string" || value.accountId !== accountId)) {
      throw invalidEnvironmentSchema();
    }
    validateStoredAccountId(accountId);
    if (value.accountId === undefined) {
      markChanged();
    }
    if (value.environmentType !== undefined && !isEnvironmentType(value.environmentType)) {
      throw invalidEnvironmentSchema();
    }
    if (value.environmentType === undefined) {
      markChanged();
    }
    return {
      accountId,
      environmentType: (value.environmentType as EnvironmentType | undefined) ?? "sandbox",
      profiles: this.completeProfiles(value.profiles, markChanged)
    };
  }

  private completeProfiles(value: unknown, markChanged: () => void): ConnectionProfile[] {
    if (value === undefined || (Array.isArray(value) && value.length === 0)) {
      markChanged();
      return [this.createTemplateProfile()];
    }
    if (!Array.isArray(value)) {
      throw invalidEnvironmentSchema();
    }
    return value.map((profile) => this.completeProfile(profile, markChanged));
  }

  private completeProfile(value: unknown, markChanged: () => void): ConnectionProfile {
    if (!isRecord(value)) {
      throw invalidEnvironmentSchema();
    }
    if ("access" in value) {
      assertOnlyKnownFields(value, V2_PROFILE_FIELDS);
      markChanged();
      const id = readDerivedString(value, "id", randomUUID(), markChanged);
      const status = value.status === undefined || value.status === "" ? (markChanged(), "draft") : isProfileStatus(value.status) ? value.status : failSchema();
      const clientId = readOptionalString(value, "clientId", markChanged);
      const createdAt = readDerivedString(value, "createdAt", new Date().toISOString(), markChanged);
      const verifiedAt = readOptionalTimestamp(value, "verifiedAt");
      return { id, status, clientId, createdAt, ...(verifiedAt ? { verifiedAt } : {}) };
    }
    assertOnlyKnownFields(value, PROFILE_FIELDS);
    const id = readDerivedString(value, "id", randomUUID(), markChanged);
    const status = value.status === undefined || value.status === "" ? (markChanged(), "draft") : isProfileStatus(value.status) ? value.status : failSchema();
    const clientId = readOptionalString(value, "clientId", markChanged);
    const createdAt = readDerivedString(value, "createdAt", new Date().toISOString(), markChanged);
    const verifiedAt = readOptionalTimestamp(value, "verifiedAt");
    return { id, status, clientId, createdAt, ...(verifiedAt ? { verifiedAt } : {}) };
  }

  private async ensureGitIgnore(): Promise<void> {
    const gitIgnorePath = join(this.paths.workspaceRoot, ".gitignore");
    const existing = (await readTextIfExists(gitIgnorePath)) ?? "";
    const retainedLines = existing.split(/\r?\n/).filter((line) => !LEGACY_GITIGNORE_RULES.includes(line.trim()));
    const missing = LOCAL_GITIGNORE_RULES.filter((rule) => !retainedLines.includes(rule) && !(rule === DATA_DIRECTORY_LOGS_GITIGNORE_RULE && retainedLines.includes(DATA_DIRECTORY_GITIGNORE_RULE)));
    if (missing.length > 0 || retainedLines.length !== existing.split(/\r?\n/).length) {
      const retained = retainedLines.join("\n").replace(/\s*$/, "");
      await atomicWriteFile(gitIgnorePath, `${retained}${retained ? "\n" : ""}${missing.join("\n")}\n`);
    }
  }
}

function parseEnvironmentState(content: string): EnvironmentState {
  const raw = parseEnvironmentDocument(content);
  if (!isRecord(raw)) {
    throw invalidEnvironmentSchema();
  }
  const schemaVersion = readLegacySchemaVersion(raw);
  if (schemaVersion === 1) {
    return migrateLegacyState(raw);
  }
  if (schemaVersion === 2) {
    return migrateV2State(raw);
  }
  const current = { ...raw };
  delete current.schemaVersion;
  if (current.toolsMode === undefined) current.toolsMode = "suiteapps";
  if (current.SuiteApps === undefined) current.SuiteApps = [DEFAULT_SUITEAPP_ID];
  if (current.knownSuiteApps === undefined) current.knownSuiteApps = [];
  if (isEnvironmentState(current)) {
    return current;
  }
  if (isPreAllocationEnvironmentState(current)) {
    return { ...current, allocatedPorts: [] } as EnvironmentState;
  }
  throw invalidEnvironmentSchema();
}

function findProfileInState(state: EnvironmentState, profileId: string): { key: string; environment: NetSuiteEnvironment; profile: ConnectionProfile } | undefined {
  for (const [key, environment] of Object.entries(state.environments)) {
    const profile = environment.profiles.find((candidate) => candidate.id === profileId);
    if (profile) return { key, environment, profile };
  }
  return undefined;
}

function planEnvironmentUpdate(state: EnvironmentState, profileId: string, patch: UpdateEnvironmentPatch): { previousKey: string; result: UpdateEnvironmentResult } {
  const found = findProfileInState(state, profileId);
  if (!found) throw new NetSuiteMcpError("profile-not-found", "找不到连接档案。");
  const clientId = patch.clientId === undefined ? undefined : validatePublicClientId(patch.clientId);
  if (patch.accountId !== undefined && isPlaceholderAccountId(patch.accountId)) {
    throw new NetSuiteMcpError("invalid-account-id", "请输入真实的 NetSuite Account ID，不能使用模板占位符。");
  }
  const accountId = patch.accountId === undefined ? found.key : normalizeAccountId(patch.accountId);
  const environmentType = patch.environmentType ?? found.environment.environmentType;
  const nextClientId = clientId ?? found.profile.clientId?.trim() ?? "";
  if (accountId !== found.key && Object.keys(state.environments).some((key) => key !== found.key && !isPlaceholderAccountId(key) && normalizeAccountId(key) === accountId)) {
    throw new NetSuiteMcpError("duplicate-account-id", "该 NetSuite Account ID 已存在，请选择其他账号。");
  }
  if (environmentType === "production" && Object.entries(state.environments).some(([key, environment]) => key !== found.key && !isPlaceholderAccountId(key) && environment.environmentType === "production")) {
    throw new NetSuiteMcpError("production-already-exists", "当前工作区已存在 production 环境配置，请在「管理环境配置」中直接编辑。");
  }
  const accountChanged = accountId !== found.key;
  const normalizedAccountChanged = isPlaceholderAccountId(found.key) || normalizeAccountId(found.key) !== normalizeAccountId(accountId);
  const clientChanged = nextClientId !== (found.profile.clientId?.trim() ?? "");
  const typeChanged = environmentType !== found.environment.environmentType;
  const changedFields: UpdateEnvironmentResult["changedFields"] = [];
  if (accountChanged) changedFields.push("accountId");
  if (typeChanged) changedFields.push("environmentType");
  if (clientChanged) changedFields.push("clientId");
  const credentialsInvalidated = normalizedAccountChanged || clientChanged;
  const profile: ConnectionProfile = {
    ...found.profile,
    clientId: nextClientId,
    status: credentialsInvalidated ? (nextClientId ? "registered" : "draft") : found.profile.status
  };
  if (credentialsInvalidated) delete profile.verifiedAt;
  const environment = {
    ...found.environment,
    accountId,
    environmentType,
    profiles: found.environment.profiles.map((candidate) => candidate.id === profileId ? profile : candidate)
  };
  return {
    previousKey: found.key,
    result: { environment, profile, changed: changedFields.length > 0, credentialsInvalidated, changedFields }
  };
}

function parseEnvironmentDocument(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch (error) {
    throw new NetSuiteMcpError("invalid-environment-json", "environment.json 不是有效 JSON，请修复或恢复备份。", error);
  }
}

/** 仅接受已知 v1 结构，再无损保留 clientId 并删除废弃的证书路径/标识。 */
function migrateLegacyState(raw: Record<string, unknown>): EnvironmentState {
  if (!isLegacyEnvironmentState(raw)) {
    throw invalidEnvironmentSchema();
  }
  return {
    workspaceId: raw.workspaceId as string,
    listener: raw.listener as EnvironmentState["listener"],
    allocatedPorts: [],
    toolsMode: "suiteapps",
    SuiteApps: [DEFAULT_SUITEAPP_ID],
    knownSuiteApps: knownSuiteAppsForMigration(raw),
    environments: Object.fromEntries(Object.entries(raw.environments as Record<string, NetSuiteEnvironment>).map(([accountId, environment]) => [
      accountId,
      {
        accountId: environment.accountId,
        environmentType: environment.environmentType,
        profiles: selectSingleProfile(environment.profiles.map((profile) => ({
          id: profile.id,
          status: profile.status,
          ...(profile.clientId === undefined ? {} : { clientId: profile.clientId }),
          createdAt: profile.createdAt,
          ...(profile.verifiedAt === undefined ? {} : { verifiedAt: profile.verifiedAt })
        })))
      }
    ]))
  };
}

/** 将 v2（含 read/write access 区分）迁移到当前结构：每个 environment 只保留一个 profile，移除 access 字段。 */
function migrateV2State(raw: Record<string, unknown>): EnvironmentState {
  if (!isV2EnvironmentState(raw)) {
    throw invalidEnvironmentSchema();
  }
  const v2State = raw as unknown as {
    schemaVersion: 2;
    workspaceId: string;
    listener: EnvironmentState["listener"];
    allocatedPorts: number[];
    environments: Record<string, NetSuiteEnvironment & { profiles: Array<ConnectionProfile & { access: string }> }>;
  };
  return {
    workspaceId: v2State.workspaceId,
    listener: v2State.listener,
    allocatedPorts: v2State.allocatedPorts,
    toolsMode: "suiteapps",
    SuiteApps: [DEFAULT_SUITEAPP_ID],
    knownSuiteApps: knownSuiteAppsForMigration(raw),
    environments: Object.fromEntries(Object.entries(v2State.environments).map(([accountId, environment]) => [
      accountId,
      {
        accountId: environment.accountId,
        environmentType: environment.environmentType,
        profiles: selectSingleProfile(environment.profiles.map((profile) => ({
          id: profile.id,
          status: profile.status,
          ...(profile.clientId === undefined ? {} : { clientId: profile.clientId }),
          createdAt: profile.createdAt,
          ...(profile.verifiedAt === undefined ? {} : { verifiedAt: profile.verifiedAt })
        })))
      }
    ]))
  };
}

/**
 * 从 v1/v2 的多个 profile（可能含 read + write）中选择保留一个：
 * 1. 优先 verified 的
 * 2. 若都 verified 或都未 verified，优先有 clientId 的
 * 3. 若都无 clientId，取第一个
 */
function selectSingleProfile(profiles: ConnectionProfile[]): ConnectionProfile[] {
  if (profiles.length <= 1) {
    return profiles;
  }
  const verified = profiles.find((p) => p.status === "verified");
  if (verified) {
    return [verified];
  }
  const withClientId = profiles.find((p) => p.clientId?.trim());
  return [withClientId ?? profiles[0]];
}

function invalidEnvironmentSchema(): NetSuiteMcpError {
  return new NetSuiteMcpError("invalid-environment-schema", "environment.json 的结构不受当前扩展支持。请恢复备份或重新配置。");
}

function failSchema(): never {
  throw invalidEnvironmentSchema();
}

function assertOnlyKnownFields(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (!hasOnlyKeys(value, allowed)) {
    throw invalidEnvironmentSchema();
  }
}

function readLegacySchemaVersion(value: Record<string, unknown>): 1 | 2 | 3 | undefined {
  if (value.schemaVersion === undefined) {
    return undefined;
  }
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2 && value.schemaVersion !== 3) {
    throw invalidEnvironmentSchema();
  }
  return value.schemaVersion;
}

function readDerivedString(value: Record<string, unknown>, field: string, fallback: string, markChanged: () => void): string {
  const existing = value[field];
  if (existing === undefined || existing === "") {
    markChanged();
    return fallback;
  }
  if (typeof existing !== "string") {
    throw invalidEnvironmentSchema();
  }
  return existing;
}

function readOptionalString(value: Record<string, unknown>, field: string, markChanged: () => void): string {
  const existing = value[field];
  if (existing === undefined) {
    markChanged();
    return "";
  }
  if (typeof existing !== "string") {
    throw invalidEnvironmentSchema();
  }
  return existing;
}

function readOptionalTimestamp(value: Record<string, unknown>, field: string): string | undefined {
  const existing = value[field];
  if (existing === undefined) {
    return undefined;
  }
  if (typeof existing !== "string") {
    throw invalidEnvironmentSchema();
  }
  return existing;
}

function isEnvironmentState(value: unknown): value is EnvironmentState {
  return isRecord(value) && hasOnlyKeys(value, TOP_LEVEL_FIELDS) &&
    typeof value.workspaceId === "string" &&
    (value.toolsMode === "suiteapps" || value.toolsMode === "all") && isSuiteApps(value.SuiteApps) && isSuiteApps(value.knownSuiteApps) &&
    isListener(value.listener) && isAllocatedPorts(value.allocatedPorts) && isRecord(value.environments) &&
    Object.entries(value.environments).every(([accountId, environment]) => isEnvironment(accountId, environment));
}

type PreAllocationEnvironmentState = Omit<EnvironmentState, "allocatedPorts">;

function isPreAllocationEnvironmentState(value: unknown): value is PreAllocationEnvironmentState {
  return isRecord(value) && hasOnlyKeys(value, PRE_ALLOCATION_TOP_LEVEL_FIELDS) &&
    typeof value.workspaceId === "string" &&
    (value.toolsMode === "suiteapps" || value.toolsMode === "all") && isSuiteApps(value.SuiteApps) && isSuiteApps(value.knownSuiteApps) &&
    isListener(value.listener) && isRecord(value.environments) &&
    Object.entries(value.environments).every(([accountId, environment]) => isEnvironment(accountId, environment));
}

/** v2 结构验证：schemaVersion === 2，profile 含 access 字段。 */
function isV2EnvironmentState(value: Record<string, unknown>): boolean {
  return hasOnlyKeys(value, LEGACY_TOP_LEVEL_FIELDS) && value.schemaVersion === 2 && typeof value.workspaceId === "string" &&
    hasValidOptionalToolsConfig(value) && isListener(value.listener) && isAllocatedPorts(value.allocatedPorts) && isRecord(value.environments) &&
    Object.entries(value.environments).every(([accountId, environment]) => isV2Environment(accountId, environment));
}

function isLegacyEnvironmentState(value: Record<string, unknown>): boolean {
  return hasOnlyKeys(value, LEGACY_TOP_LEVEL_FIELDS) && value.schemaVersion === 1 && typeof value.workspaceId === "string" &&
    hasValidOptionalToolsConfig(value) && isListener(value.listener) && isRecord(value.environments) &&
    Object.entries(value.environments).every(([accountId, environment]) => isLegacyEnvironment(accountId, environment));
}

function isListener(value: unknown): value is EnvironmentState["listener"] {
  return isRecord(value) && hasOnlyKeys(value, LISTENER_FIELDS) && value.host === "127.0.0.1" && isValidListenerPort(value.port);
}

function isEnvironment(accountId: string, value: unknown): value is NetSuiteEnvironment {
  return isEnvironmentRecord(accountId, value) &&
    isEnvironmentType(value.environmentType) && Array.isArray(value.profiles) && value.profiles.every(isProfile);
}

function isV2Environment(accountId: string, value: unknown): boolean {
  return isEnvironmentRecord(accountId, value) &&
    isEnvironmentType(value.environmentType) && Array.isArray(value.profiles) && value.profiles.every(isV2Profile);
}

function isLegacyEnvironment(accountId: string, value: unknown): value is NetSuiteEnvironment {
  return isEnvironmentRecord(accountId, value) &&
    isEnvironmentType(value.environmentType) && Array.isArray(value.profiles) && value.profiles.every(isLegacyProfile);
}

function isEnvironmentRecord(accountId: string, value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !hasOnlyKeys(value, ENVIRONMENT_FIELDS) || value.accountId !== accountId) return false;
  validateStoredAccountId(accountId);
  return true;
}

function validateStoredAccountId(accountId: string): void {
  if (isPlaceholderAccountId(accountId)) return;
  try {
    normalizeAccountId(accountId);
  } catch (error) {
    throw new NetSuiteMcpError("invalid-environment-schema",
      `environment.json 中的 ${ACCOUNT_ID_FORMAT_ERROR} 请同时修正 environments 下的账号键及对应的 accountId 值。`, error);
  }
}

function isProfile(value: unknown): value is ConnectionProfile {
  return isRecord(value) && hasOnlyKeys(value, PROFILE_FIELDS) && typeof value.id === "string" &&
    isProfileStatus(value.status) &&
    (value.clientId === undefined || typeof value.clientId === "string") && typeof value.createdAt === "string" &&
    (value.verifiedAt === undefined || typeof value.verifiedAt === "string");
}

function isV2Profile(value: unknown): value is ConnectionProfile & { access: string } {
  return isRecord(value) && hasOnlyKeys(value, V2_PROFILE_FIELDS) && typeof value.id === "string" &&
    typeof value.access === "string" && isProfileStatus(value.status) &&
    (value.clientId === undefined || typeof value.clientId === "string") && typeof value.createdAt === "string" &&
    (value.verifiedAt === undefined || typeof value.verifiedAt === "string");
}

function isLegacyProfile(value: unknown): value is ConnectionProfile {
  return isRecord(value) && hasOnlyKeys(value, LEGACY_PROFILE_FIELDS) && typeof value.id === "string" &&
    typeof value.access === "string" && isProfileStatus(value.status) &&
    (value.clientId === undefined || typeof value.clientId === "string") &&
    (value.certificateId === undefined || typeof value.certificateId === "string") &&
    typeof value.publicCertificatePath === "string" && typeof value.privateKeyPath === "string" &&
    typeof value.expiresAt === "string" && typeof value.createdAt === "string" &&
    (value.verifiedAt === undefined || typeof value.verifiedAt === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isSuiteApps(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string") &&
    value.every((id) => {
      try {
        return normalizeSuiteAppId(id) === id;
      } catch {
        return false;
      }
    }) && new Set(value).size === value.length;
}

function hasValidOptionalToolsConfig(value: Record<string, unknown>): boolean {
  const hasToolsMode = value.toolsMode !== undefined;
  const hasSuiteApps = value.SuiteApps !== undefined;
  return hasToolsMode === hasSuiteApps &&
    (!hasToolsMode || (value.toolsMode === "suiteapps" || value.toolsMode === "all") && isSuiteApps(value.SuiteApps)) &&
    (value.knownSuiteApps === undefined || isSuiteApps(value.knownSuiteApps));
}

function knownSuiteAppsForMigration(value: Record<string, unknown>): string[] {
  return value.knownSuiteApps === undefined ? [] : [...value.knownSuiteApps as string[]];
}

function mergeKnownSuiteApps(existing: readonly string[], added: readonly string[]): string[] {
  return [...new Set([...existing, ...added].filter((id) => id !== DEFAULT_SUITEAPP_ID))];
}

function nextSandboxAccountId(environments: Record<string, NetSuiteEnvironment>): string {
  const keys = Object.keys(environments);
  const maxNumber = keys.reduce((max, key) => {
    const match = /(?:^|[-_])sb([1-9]\d*)$/i.exec(key);
    return match ? (BigInt(match[1]) > max ? BigInt(match[1]) : max) : max;
  }, 0n);
  const realKeys = keys.filter((key) => !isPlaceholderAccountId(key));
  const firstProduction = realKeys.find((key) => environments[key].environmentType === "production");
  const prefix = stripSandboxSuffix(firstProduction ?? realKeys[0] ?? TEMPLATE_ACCOUNT_ID);
  return `${prefix}-sb${maxNumber + 1n}`;
}

function nextProductionAccountId(environments: Record<string, NetSuiteEnvironment>): string {
  const firstActual = Object.keys(environments).find((key) => !isPlaceholderAccountId(key));
  const candidate = firstActual ? stripSandboxSuffix(firstActual) : TEMPLATE_ACCOUNT_ID;
  if (environments[candidate] === undefined) {
    return candidate;
  }
  if (environments[PRODUCTION_FALLBACK_ACCOUNT_ID] === undefined) {
    return PRODUCTION_FALLBACK_ACCOUNT_ID;
  }
  throw new NetSuiteMcpError("environment-type-mismatch", "无法生成 production 占位账号，请先检查 environment.json 中的占位条目。");
}

function stripSandboxSuffix(accountId: string): string {
  return accountId.replace(/[-_]sb[1-9]\d*$/i, "");
}

function isValidListenerPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535;
}

function isValidAllocatedPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function isAllocatedPorts(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isValidAllocatedPort) && uniquePorts(value).length === value.length;
}

function uniquePorts(ports: readonly number[]): number[] {
  return [...new Set(ports)];
}

function isUnsafeObjectKey(value: string): boolean {
  return value === "__proto__" || value === "constructor" || value === "prototype";
}

function isEnvironmentType(value: unknown): value is EnvironmentType {
  return value === "sandbox" || value === "production";
}

function isProfileStatus(value: unknown): value is ConnectionProfile["status"] {
  return value === "draft" || value === "registered" || value === "verified";
}

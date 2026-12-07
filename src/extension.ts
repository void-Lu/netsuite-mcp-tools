import * as vscode from "vscode";
import { EnvironmentStore } from "./config/environment-store";
import { McpConfigWriter } from "./config/mcp-config-writer";
import { OAuthClient, tokenSecretKey, TokenSecretStore } from "./net/oauth-client";
import { HealthCheckService } from "./services/health-check";
import { VsCodeAllocatedPortRegistry } from "./services/vscode-allocated-port-registry";
import { VsCodeSuiteAppHistoryRegistry } from "./services/vscode-suiteapp-history-registry";
import { PortManager } from "./services/port-manager";
import { ProfileManager } from "./services/profile-manager";
import { RedactedLogger } from "./services/redacted-logger";
import { McpProxy } from "./transport/mcp-proxy";
import { BarState, NeedsFixReason, registerCommands } from "./ui/commands";
import { NetSuiteMcpError } from "./domain/types";
import { ActiveProfileState, ActiveProfileStore } from "./services/active-profile-store";
import { connectedStatusTooltip } from "./ui/profile-state";

let activeManager: ProfileManager | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const workspaceRoot = getSupportedWorkspaceRoot();
  if (!workspaceRoot) {
    return;
  }
  const store = new EnvironmentStore(workspaceRoot);
  const logger = new RedactedLogger(store.paths.logsDirectory);
  const oauthClient = new OAuthClient(fetch, new VsCodeTokenSecretStore(context.secrets, () => store.getWorkspaceId()), logger);
  const healthCheck = new HealthCheckService(oauthClient, fetch, logger);
  const portManager = new PortManager(store, new VsCodeAllocatedPortRegistry());
  const profileManagerRef: { current?: ProfileManager } = {};
  const proxy = new McpProxy(
    oauthClient,
    async (profileId) => profileManagerRef.current?.resolveProxyRoute(profileId),
    logger
  );
  const configWriter = new McpConfigWriter(workspaceRoot);
  const manager = new ProfileManager(store, oauthClient, healthCheck, portManager, proxy, configWriter, new VsCodeSuiteAppHistoryRegistry(), logger, new VsCodeActiveProfileStore(context.workspaceState));
  profileManagerRef.current = manager;
  activeManager = manager;
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = "netsuiteMcp.statusBarClick";
  context.subscriptions.push(statusBar);

  let activationFailure: NeedsFixReason | undefined;

  const computeState = async (): Promise<BarState> => {
    if (activationFailure) {
      return { kind: "needsFix", reason: activationFailure };
    }
    const profiles = await manager.listProfiles();
    const activeProfileId = manager.getActiveProfileId();
    const active = profiles.find(({ profile }) =>
      profile.id === activeProfileId && profile.status === "verified" && manager.isConnected(profile.id));
    if (active) {
      return { kind: "connected", profiles, activeProfileId: active.profile.id };
    }
    const hasValidConfig = profiles.some(({ profile }) => profile.clientId?.trim());
    return { kind: "unconfigured", hasValidConfig, profiles };
  };

  const refreshStatus = async (): Promise<void> => {
    const state = await computeState();
    switch (state.kind) {
      case "needsFix":
        statusBar.text = "$(error) NetSuite MCP：需要修复";
        statusBar.tooltip = state.reason.kind === "environment" ? "environment.json 损坏或格式异常。点击查看修复选项。" : "本地代理未启动。点击重试或查看诊断日志。";
        break;
      case "connected":
        statusBar.text = "$(plug) NetSuite MCP：已连接";
        statusBar.tooltip = connectedStatusTooltip(state.profiles.find(({ profile }) => profile.id === state.activeProfileId)?.environment.accountId ?? "未知");
        break;
      case "unconfigured":
        statusBar.text = "$(plug) NetSuite MCP：未连接";
        statusBar.tooltip = state.hasValidConfig
          ? "点击启动 NetSuite MCP 连接。"
          : "点击配置 NetSuite MCP 连接。";
        break;
    }
    statusBar.show();
  };

  const recoverFromFailure = async (): Promise<void> => {
    activationFailure = undefined;
    try {
      await manager.initialize();
    } catch (error) {
      activationFailure = failureReason(error);
    }
    await refreshStatus();
  };
  registerCommands(context, manager, store, configWriter, refreshStatus, computeState, recoverFromFailure);
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(workspaceRoot, ".netsuite-mcp/environment.json"));
  let syncTimer: NodeJS.Timeout | undefined;
  const syncFromDisk = (): void => {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      void manager.syncWithDiskState().then(async () => {
        if (activationFailure?.kind === "environment") await recoverFromFailure();
        else await refreshStatus();
      }).catch(async (error: unknown) => {
        activationFailure = failureReason(error);
        await refreshStatus();
      });
    }, 300);
  };
  watcher.onDidChange(syncFromDisk);
  watcher.onDidCreate(syncFromDisk);
  watcher.onDidDelete(syncFromDisk);
  context.subscriptions.push(watcher, new vscode.Disposable(() => { if (syncTimer) clearTimeout(syncTimer); }));
  context.subscriptions.push(new vscode.Disposable(() => {
    if (activeManager === manager) {
      activeManager = undefined;
    }
    void manager.stop();
  }));

  try {
    await store.load();
    await manager.initialize();
    await refreshStatus();
    await logger.info("extension_activated");
  } catch (error) {
    activationFailure = failureReason(error);
    await logger.error("extension_activation_failed", { message: error instanceof Error ? error.message : "unknown" });
    await refreshStatus();
  }
}

export async function deactivate(): Promise<void> {
  await activeManager?.stop();
  activeManager = undefined;
}

function getSupportedWorkspaceRoot(): string | undefined {
  if (process.platform !== "win32" || vscode.env.remoteName) {
    return undefined;
  }
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length !== 1 || folders[0].uri.scheme !== "file") {
    return undefined;
  }
  return folders[0].uri.fsPath;
}

class VsCodeTokenSecretStore implements TokenSecretStore {
  public constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly workspaceId: () => string
  ) {}

  public async get(profileId: string): Promise<string | undefined> {
    return this.secrets.get(tokenSecretKey(this.workspaceId(), profileId));
  }

  public async set(profileId: string, value: string): Promise<void> {
    await this.secrets.store(tokenSecretKey(this.workspaceId(), profileId), value);
  }

  public async delete(profileId: string): Promise<void> {
    await this.secrets.delete(tokenSecretKey(this.workspaceId(), profileId));
  }
}

class VsCodeActiveProfileStore implements ActiveProfileStore {
  public constructor(private readonly workspaceState: vscode.Memento) {}

  public async get(): Promise<ActiveProfileState> {
    return this.workspaceState.get<ActiveProfileState>("netsuiteMcp.activeProfile", {});
  }

  public async update(state: ActiveProfileState): Promise<void> {
    await this.workspaceState.update("netsuiteMcp.activeProfile", state);
  }
}

function failureReason(error: unknown): NeedsFixReason {
  if (error instanceof NetSuiteMcpError && (error.code === "invalid-environment-json" || error.code === "invalid-environment-schema")) {
    return { kind: "environment", code: error.code, message: error.message };
  }
  return { kind: "proxy", message: error instanceof Error ? error.message : undefined };
}

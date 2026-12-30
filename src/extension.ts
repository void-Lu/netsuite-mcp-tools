import * as vscode from "vscode";
import { join } from "node:path";
import { EnvironmentStore } from "./config/environment-store";
import { Control, Offline, Status, UiManager } from "./control";
import { VsCodeAllocatedPortRegistry } from "./services/vscode-allocated-port-registry";
import { VsCodeSuiteAppHistoryRegistry } from "./services/vscode-suiteapp-history-registry";
import { BarState, NeedsFixReason, registerCommands } from "./ui/commands";
import { NetSuiteMcpError } from "./domain/types";
import { connectedStatusTooltip } from "./ui/profile-state";

let subscription: vscode.Disposable | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const workspaceRoot = getSupportedWorkspaceRoot();
  if (!workspaceRoot || !vscode.workspace.isTrusted) return;
  const store = new EnvironmentStore(workspaceRoot);
  const control = new Control(workspaceRoot,
    join(process.env.APPDATA!, "npm/node_modules/netsuite-mcp-tools/out/daemon.js"),
    join(process.env.ProgramFiles!, "nodejs/node.exe"));
  let current: Status | undefined;
  let migration: { pid?: number; task: Promise<void> } | undefined;
  let warnedPid: number | undefined;
  function importLegacy(status: Status, retry = false) {
    if (migration && migration.pid === status.pid) return migration.task;
    if (!retry && warnedPid === status.pid) return Promise.resolve();
    const task = Promise.all([new VsCodeAllocatedPortRegistry().getAllocatedPorts(),
      new VsCodeSuiteAppHistoryRegistry().getKnownSuiteApps()])
      .then(([ports, apps]) => control.request<void>("import", ports, apps, context.workspaceState.get("netsuiteMcp.activeProfile")))
      .catch(() => {
        if (migration?.pid !== status.pid) return;
        migration = undefined;
        if (warnedPid !== status.pid) {
          warnedPid = status.pid;
          void vscode.window.showWarningMessage("旧版非机密设置导入失败，将在下次操作时重试。");
        }
      });
    migration = { pid: status.pid, task };
    return task;
  }
  async function attach() {
    await control.ensure();
    const status = await control.status();
    await importLegacy(status, true);
    return status;
  }
  async function call<T>(action: string, ...args: unknown[]): Promise<T> {
    if (action === "backupAndResetCorruptedEnvironment") await control.ensure();
    else await attach();
    return control.request(action, ...args);
  }
  const manager: UiManager = {
    listProfiles: async () => (current = await attach()).profiles,
    getActiveProfileId: () => current?.active,
    isConnected: id => current?.active === id,
    connectOrSwitch: async id => control.request((await attach()).active ? "switch" : "start", id),
    authorizeAndVerify: id => call("authorize", id),
    disconnect: () => control.request<void>("disconnect").catch(error => {
      if (!(error instanceof Offline)) throw error;
    }),
    getToolsConfig: () => call("getToolsConfig"),
    getRedirectUri: () => call("getRedirectUri"),
    createEnvironment: data => call("createEnvironment", data),
    updateEnvironment: (id, patch) => call("updateEnvironment", id, patch),
    previewEnvironmentUpdate: (id, patch) => call("previewEnvironmentUpdate", id, patch),
    deleteEnvironment: id => call("deleteEnvironment", id),
    backupAndResetCorruptedEnvironment: () => call("backupAndResetCorruptedEnvironment"),
    listSuiteAppCandidates: () => call("listSuiteAppCandidates"),
    previewAllTools: id => call("previewAllTools", id),
    switchToAllTools: id => call("switchToAllTools", id),
    addSuiteApps: (id, input) => call("addSuiteApps", id, input),
    removeSuiteApps: (id, ids) => call("removeSuiteApps", id, ids),
    resetToolsConfig: id => call("resetToolsConfig", id)
  };
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = "netsuiteMcp.statusBarClick";
  context.subscriptions.push(statusBar);

  let activationFailure: NeedsFixReason | undefined;

  const computeState = async (): Promise<BarState> => {
    if (current?.state === "authorizing") {
      const id = current.authorizationId;
      return { kind: "authorizing", cancel: async () => {
        if (!id) throw new Error("请升级并重启 NetSuite MCP 后台以支持取消授权。");
        await control.request("cancelAuthorization", id);
      } };
    }
    if (activationFailure) {
      return { kind: "needsFix", reason: activationFailure };
    }
    const profiles = current?.profiles ?? Object.values((await store.reload()).environments)
      .flatMap(environment => environment.profiles.map(profile => ({ environment, profile })));
    const activeProfileId = manager.getActiveProfileId();
    const active = profiles.find(({ profile }) =>
      profile.id === activeProfileId && profile.status === "verified" && manager.isConnected(profile.id));
    if (active) {
      return { kind: "connected", profiles, activeProfileId: active.profile.id };
    }
    const hasValidConfig = profiles.some(({ profile }) => profile.clientId?.trim());
    return { kind: "unconfigured", hasValidConfig, profiles };
  };

  let sequence = 0;
  const render = async (ticket: number): Promise<void> => {
    const state = await computeState().catch((error): BarState => {
      const reason = failureReason(error);
      if (ticket === sequence) activationFailure = reason;
      return { kind: "needsFix", reason };
    });
    if (ticket !== sequence) return;
    switch (state.kind) {
      case "authorizing":
        statusBar.text = "$(sync~spin) NetSuite MCP：授权中";
        statusBar.tooltip = "点击取消本次 NetSuite 授权。";
        break;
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

  function update(status?: Status, error?: unknown) {
    if (status?.warning && status.warning !== current?.warning) void vscode.window.showWarningMessage(status.warning);
    current = status;
    activationFailure = error && !(error instanceof Offline) ? failureReason(error) : undefined;
    const ticket = ++sequence;
    void render(ticket).then(() => {
      if (ticket !== sequence) return;
      if (!current && !activationFailure) statusBar.text = "$(debug-disconnect) NetSuite MCP：后台离线";
      if (current?.state === "login-required") statusBar.text = "$(key) NetSuite MCP：需登录";
      if (current?.state === "error") statusBar.text = "$(error) NetSuite MCP：连接异常";
    });
  }
  async function refreshStatus() {
    const ticket = sequence;
    try {
      const status = await control.status();
      if (ticket === sequence) update(status);
    } catch (error) { if (ticket === sequence) update(undefined, error); }
  }
  async function recoverFromFailure() {
    try { update(await attach()); } catch (error) { update(undefined, error); }
  }
  registerCommands(context, manager, store, {
    install: (targets, id) => call("install", id, targets),
    removeAllManaged: targets => call("clean", null, targets)
  }, refreshStatus, computeState, recoverFromFailure);
  subscription = control.subscribe((status, error) => {
    update(status, error);
    if (status) void importLegacy(status);
  });
  context.subscriptions.push(subscription);
}

export function deactivate(): void {
  subscription?.dispose();
  subscription = undefined;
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

function failureReason(error: unknown): NeedsFixReason {
  if (error instanceof NetSuiteMcpError && (error.code === "invalid-environment-json" || error.code === "invalid-environment-schema")) {
    return { kind: "environment", code: error.code, message: error.message };
  }
  return { kind: "proxy", message: error instanceof Error ? error.message : undefined };
}

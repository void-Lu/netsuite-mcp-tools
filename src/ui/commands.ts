import * as vscode from "vscode";
import { EnvironmentStore } from "../config/environment-store";
interface McpConfigWriter {
  install(targets: AgentTarget[], id: string): Promise<{ name: string }>;
  removeAllManaged(targets: AgentTarget[]): Promise<void>;
}
import { AgentTarget, NetSuiteMcpError } from "../domain/types";
import { isPlaceholderAccountId, parseSuiteAppInput } from "../net/endpoints";
import type { UiManager as ProfileManager } from "../control";
import type { ProfileSummary, SuiteAppCandidate, SuiteAppCandidateSource } from "../services/profile-manager";
import { profileDisplayStatus } from "./profile-state";
import { connectProfile, handleNeedsFixClick, openEnvironmentFile, openEnvironmentManager, promptFillClientIdAndConnect, runCreateEnvironmentWizard, showAndCopyRedirectUri } from "./environment-flows";

export type NeedsFixReason =
  | { kind: "proxy"; message?: string }
  | { kind: "environment"; code: string; message: string };

export type BarState =
  | { kind: "authorizing"; cancel: () => Promise<void> }
  | { kind: "needsFix"; reason: NeedsFixReason }
  | { kind: "unconfigured"; hasValidConfig: boolean; profiles: ProfileSummary[] }
  | { kind: "connected"; profiles: ProfileSummary[]; activeProfileId: string };

interface ProfilePickItem extends vscode.QuickPickItem {
  summary: ProfileSummary;
}

interface ActionItem extends vscode.QuickPickItem {
  action: () => Promise<void>;
}

interface AgentPickItem extends vscode.QuickPickItem {
  target: AgentTarget;
}

interface CustomToolsModePickItem extends vscode.QuickPickItem {
  value: "all" | "candidates" | "manual";
}

export function registerCommands(
  context: vscode.ExtensionContext,
  manager: ProfileManager,
  store: EnvironmentStore,
  configWriter: McpConfigWriter,
  refreshStatus: () => Promise<void>,
  computeState: () => Promise<BarState>,
  recoverFromFailure: () => Promise<void> = async () => undefined
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("netsuiteMcp.statusBarClick", () => runCommand(() => handleStatusBarClick(computeState, manager, store, configWriter, refreshStatus, recoverFromFailure))),
    vscode.commands.registerCommand("netsuiteMcp.configureProfile", () => runCommand(() => openEnvironmentManager(manager, refreshStatus))),
    vscode.commands.registerCommand("netsuiteMcp.startConnection", () => runCommand(() => startConnection(manager, refreshStatus))),
    vscode.commands.registerCommand("netsuiteMcp.generateClientConfig", () => runCommand(() => generateClientConfig(manager, configWriter))),
    vscode.commands.registerCommand("netsuiteMcp.disconnect", () => runCommand(() => disconnect(manager, refreshStatus)))
  );
}

// ---------------------------------------------------------------------------
// 状态栏路由命令
// ---------------------------------------------------------------------------

async function handleStatusBarClick(
  computeState: () => Promise<BarState>,
  manager: ProfileManager,
  store: EnvironmentStore,
  configWriter: McpConfigWriter,
  refreshStatus: () => Promise<void>,
  recoverFromFailure: () => Promise<void>
): Promise<void> {
  const state = await computeState();
  switch (state.kind) {
    case "authorizing":
      if (await vscode.window.showQuickPick(["取消本次授权"], { title: "正在等待 NetSuite 浏览器授权" })) {
        await state.cancel();
        await refreshStatus();
      }
      break;
    case "needsFix":
      await handleNeedsFixClick(state.reason, manager, store, refreshStatus, recoverFromFailure);
      break;
    case "unconfigured":
      await showActionMenu(state, manager, store, configWriter, refreshStatus);
      break;
    case "connected":
      await showActionMenu(state, manager, store, configWriter, refreshStatus);
      break;
  }
}

// ---------------------------------------------------------------------------
// 下拉操作菜单
// ---------------------------------------------------------------------------

async function showActionMenu(
  state: BarState,
  manager: ProfileManager,
  store: EnvironmentStore,
  configWriter: McpConfigWriter,
  refreshStatus: () => Promise<void>
): Promise<void> {
  const items: ActionItem[] = [];

  switch (state.kind) {
    case "unconfigured": {
      const hasRealEnvironment = state.profiles.some(({ environment }) => !isPlaceholderAccountId(environment.accountId));
      const start = { label: "$(plug) 启动连接", action: () => startConnection(manager, refreshStatus) };
      const add = { label: "$(add) 新增环境配置", action: () => runCreateEnvironmentWizard(manager, refreshStatus) };
      items.push(...(hasRealEnvironment ? [start, add] : [add, start]));
      if (hasRealEnvironment) items.push({ label: "管理环境配置", action: () => openEnvironmentManager(manager, refreshStatus) });
      items.push({ label: "查看 / 复制 Redirect URI", action: () => showAndCopyRedirectUri(manager) });
      items.push({ label: "清理 MCP 配置", action: () => cleanMcpConfig(configWriter) });
      items.push({ label: "高级：打开 environment.json", action: () => openEnvironmentFile(store) });
      break;
    }
    case "connected": {
      const toolsConfig = await manager.getToolsConfig();
      items.push({ label: "切换环境", action: () => switchEnvironment(manager, refreshStatus) });
      items.push({ label: "重新授权", action: () => startConnection(manager, refreshStatus, true) });
      items.push({ label: "生成 Agent 配置", action: () => generateClientConfig(manager, configWriter) });
      items.push({ label: "断开连接", action: () => disconnect(manager, refreshStatus) });
      items.push({
        label: "预览当前账号 /all 可用 tools",
        description: "零数据探测当前 Role 可见工具，确认后再决定切换",
        action: () => previewAllTools(manager, state.activeProfileId, refreshStatus)
      });
      items.push({
        label: "添加 custom tools",
        description: toolsConfig.toolsMode === "all" ? "当前：全部 tools" : `当前：${toolsConfig.suiteApps.length} 个 SuiteApp`,
        action: () => addCustomTools(manager, refreshStatus)
      });
      if (toolsConfig.toolsMode !== "all") {
        items.push({
          label: "移除 tools",
          description: toolsConfig.suiteApps.length === 0 ? "（当前列表为空）" : undefined,
          action: () => removeCustomTools(manager, refreshStatus)
        });
      }
      items.push({ label: "初始化 tools 列表", action: () => resetCustomTools(manager, refreshStatus) });
      items.push({ label: "管理环境配置", action: () => openEnvironmentManager(manager, refreshStatus) });
      items.push({ label: "清理 MCP 配置", action: () => cleanMcpConfig(configWriter) });
      items.push({ label: "高级：打开 environment.json", action: () => openEnvironmentFile(store) });
      break;
    }
    case "needsFix":
      return;
  }

  const selected = await vscode.window.showQuickPick(items, { title: "NetSuite MCP" });
  if (selected) {
    await selected.action();
  }
}

async function previewAllTools(manager: ProfileManager, profileId: string, refreshStatus: () => Promise<void>): Promise<void> {
  if (manager.getActiveProfileId() !== profileId || !manager.isConnected(profileId)) {
    void vscode.window.showWarningMessage("当前连接已变化，请重新打开菜单。");
    return;
  }
  const preview = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "正在预览当前账号 /all 可用 tools…" },
    () => manager.previewAllTools(profileId)
  );
  const switchItem = { label: "$(arrow-swap) 切换为全部 tools（/services/mcp/v1/all）", description: "立即启用当前账号全部可见工具", action: "switch" as const };
  const previewItems: Array<vscode.QuickPickItem & ({ action: "copy"; name: string } | { action?: "switch" })> = [];
  if (preview.currentToolsMode !== "all") previewItems.push(switchItem, { label: "", kind: vscode.QuickPickItemKind.Separator });
  if (!preview.customTools.length && !preview.standardTools.length) {
    previewItems.push({ label: "$(info) 当前账号/Role 在 /all 下未返回可用工具", detail: "检查 SuiteApp 安装、<exposetoaiconnector> 与 Role 权限。" });
  }
  if (preview.customTools.length) {
    previewItems.push({ label: `Custom Tools（非 ns_ 前缀，共 ${preview.customTools.length} 项）`, kind: vscode.QuickPickItemKind.Separator });
    previewItems.push(...preview.customTools.map((tool) => ({ label: tool.name, action: "copy" as const, name: tool.name, description: "自定义工具", detail: tool.description })));
  }
  if (preview.standardTools.length) {
    previewItems.push({ label: `标准 MCP Tools（ns_ 前缀，共 ${preview.standardTools.length} 项）`, kind: vscode.QuickPickItemKind.Separator });
    previewItems.push(...preview.standardTools.map((tool) => ({ label: tool.name, action: "copy" as const, name: tool.name, description: "标准工具", detail: tool.description })));
  }
  const picked = await vscode.window.showQuickPick(previewItems, {
    title: `NetSuite /all 可用工具预览（共 ${preview.totalCount} 项：自定义 ${preview.customTools.length} / 标准 ${preview.standardTools.length}）`,
    placeHolder: "点击或按回车复制工具名，Esc 退出"
  });
  if (picked?.action === "switch") {
    await switchToAllToolsAndNotify(manager, profileId, refreshStatus);
  } else if (picked?.action === "copy") {
    try {
      await vscode.env.clipboard.writeText(picked.name);
    } catch {
      void vscode.window.showErrorMessage("复制失败，请重新打开预览后重试");
      return;
    }
    void vscode.window.showInformationMessage(`已复制 ${picked.name}`);
  }
}

async function addCustomTools(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要添加 custom tools 的连接", (summary) => manager.isConnected(summary.profile.id));
  if (!selected) return;
  const candidateList = await manager.listSuiteAppCandidates();
  const { toolsMode, candidates } = candidateList;
  const addableCount = candidates.filter((candidate) => !candidate.inSuiteApps).length;
  const choices: CustomToolsModePickItem[] = [
    {
      label: "从候选列表选择 SuiteApps",
      description: toolsMode === "all"
        ? "从预设与历史选择并切回 SuiteApps 模式"
        : addableCount ? `${addableCount} 个可添加候选（内置预设与历史记录）` : "当前预设与历史候选均已启用，点击将进入手动输入",
      value: "candidates"
    },
    { label: "手动输入 SuiteApp applicationId", description: "输入 com.xxx.yyy，多个以中英文逗号间隔，验证后自动记入候选", value: "manual" },
    { label: "全部 tools", description: "/services/mcp/v1/all", value: "all" }
  ];
  const choice = await vscode.window.showQuickPick(choices, { title: "添加 custom tools" });
  if (!choice) return;
  if (choice.value === "all") {
    await switchToAllToolsAndNotify(manager, selected.profile.id, refreshStatus);
    return;
  }
  let input: string | readonly string[] | undefined;
  if (choice.value === "candidates") {
    const visible = toolsMode === "all" ? candidates : candidates.filter((candidate) => !candidate.inSuiteApps);
    if (!visible.length && toolsMode !== "all") {
      void vscode.window.showInformationMessage("当前预设与历史候选均已启用，接下来输入新的 SuiteApp applicationId。");
      input = await promptSuiteAppInput();
    } else {
      const picked = await vscode.window.showQuickPick(visible.map((candidate) => candidateQuickPickItem(candidate, toolsMode === "all")), {
        title: "选择要添加的 SuiteApps",
        canPickMany: true,
        placeHolder: "可多选预设或历史 SuiteApp；未列出的请使用“手动输入 SuiteApp applicationId”"
      });
      if (!picked?.length) return;
      input = picked.map(({ label }) => label);
    }
  } else {
    input = await promptSuiteAppInput();
  }
  if (input === undefined) return;
  await addSuiteAppsAndNotify(manager, selected.profile.id, input, refreshStatus);
}

function candidateQuickPickItem(candidate: SuiteAppCandidate, allMode: boolean): vscode.QuickPickItem {
  const sourceLabels: Record<SuiteAppCandidateSource, string> = {
    preset: "标准 MCP Tools",
    workspace: "项目共享历史",
    machine: "本机历史"
  };
  return {
    label: candidate.id,
    description: `${candidate.sources.map((source) => sourceLabels[source]).join(" · ")}${allMode && candidate.inSuiteApps ? " · 原 SuiteApps 保留项" : ""}`
  };
}

async function switchToAllToolsAndNotify(manager: ProfileManager, profileId: string, refreshStatus: () => Promise<void>): Promise<void> {
  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "正在检查 NetSuite 全量 tools 端点…" },
    () => manager.switchToAllTools(profileId)
  );
  await refreshStatus();
  void vscode.window.showInformationMessage(`已切换为全部 tools（/services/mcp/v1/all，共 ${outcome.toolCount} 项），本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。`);
}

async function promptSuiteAppInput(): Promise<string | undefined> {
  const raw = await vscode.window.showInputBox({
    title: "手动输入 SuiteApp applicationId",
    prompt: "输入格式为 applicationId（com.xxx.yyy），多个 applicationId 以英文或中文逗号间隔",
    placeHolder: "例如：com.netsuite.mcpstandardtools, com.company.customtools",
    validateInput: (value) => {
      try { parseSuiteAppInput(value); return undefined; }
      catch (error) { return error instanceof Error ? error.message : "applicationId 无效。"; }
    }
  });
  return raw;
}

async function addSuiteAppsAndNotify(
  manager: ProfileManager,
  profileId: string,
  input: string | readonly string[],
  refreshStatus: () => Promise<void>
): Promise<void> {
  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "正在检查 SuiteApp tools 端点…" },
    () => manager.addSuiteApps(profileId, input)
  );
  await refreshStatus();
  const duplicate = outcome.duplicateToolNames.length ? `；重名工具按列表顺序保留首个定义：${outcome.duplicateToolNames.join("、")}` : "";
  void vscode.window.showInformationMessage(`已添加 ${outcome.added.length ? outcome.added.join("、") : "所选 SuiteApp（已存在）"}，检查到 ${outcome.toolCount} 项工具${duplicate}。本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。`);
}

async function removeCustomTools(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要移除 tools 的连接", (summary) => manager.isConnected(summary.profile.id));
  if (!selected) return;
  const config = await manager.getToolsConfig();
  if (config.toolsMode === "all") return;
  if (config.suiteApps.length === 0) {
    void vscode.window.showInformationMessage("当前没有可移除的 SuiteApp tools。");
    return;
  }
  const items: vscode.QuickPickItem[] = config.suiteApps.map((id) => ({ label: id, description: id === "com.netsuite.mcpstandardtools" ? "标准 MCP Tools" : undefined }));
  const picked = await vscode.window.showQuickPick(items, { title: "选择要移除的 tools", canPickMany: true });
  if (!picked?.length) return;
  const outcome = await manager.removeSuiteApps(selected.profile.id, picked.map((item) => item.label));
  await refreshStatus();
  const empty = outcome.config.suiteApps.length === 0 ? "当前 tools 列表已为空，可随时重新添加或初始化。" : "";
  void vscode.window.showInformationMessage(`已移除 ${outcome.removed.join("、")}。${empty}本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。`);
}

async function resetCustomTools(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要初始化 tools 列表的连接", (summary) => manager.isConnected(summary.profile.id));
  if (!selected) return;
  const confirmation = await vscode.window.showWarningMessage(
    "是否初始化为标准 MCP Tools 列表（com.netsuite.mcpstandardtools）？若当前为全部 tools 模式也将切回标准列表。",
    { modal: true },
    "确认初始化"
  );
  if (confirmation !== "确认初始化") return;
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "正在检查标准 MCP Tools 端点…" },
    () => manager.resetToolsConfig(selected.profile.id)
  );
  await refreshStatus();
  void vscode.window.showInformationMessage("已初始化为标准 MCP Tools 列表。本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。");
}

// ---------------------------------------------------------------------------
// 各操作实现
// ---------------------------------------------------------------------------

async function startConnection(manager: ProfileManager, refreshStatus: () => Promise<void>, forceAuthorization = false): Promise<void> {
  const profiles = (await manager.listProfiles()).filter(({ environment }) => !isPlaceholderAccountId(environment.accountId));
  if (profiles.length === 0) {
    await runCreateEnvironmentWizard(manager, refreshStatus);
    return;
  }
  const selected = await pickProfile(manager, "选择要启动的 NetSuite 连接", ({ environment }) => !isPlaceholderAccountId(environment.accountId));
  if (!selected) {
    return;
  }
  if (!selected.profile.clientId?.trim()) {
    await promptFillClientIdAndConnect(manager, selected.profile, refreshStatus);
    return;
  }
  await connectProfile(manager, selected.profile, refreshStatus, forceAuthorization);
}

async function switchEnvironment(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const profiles = (await manager.listProfiles()).filter(({ environment }) =>
    !isPlaceholderAccountId(environment.accountId));
  if (profiles.length <= 1) {
    void vscode.window.showInformationMessage(`${profiles.length === 0 ? "当前没有" : "当前仅有一个"}真实 NetSuite 环境可切换；如需刷新授权，请使用「重新授权」。`);
    return;
  }
  const selected = await pickProfile(manager, "选择要启动的 NetSuite 连接", (summary) => profiles.some(({ profile }) => profile.id === summary.profile.id));
  if (!selected) return;
  if (!selected.profile.clientId?.trim()) {
    await promptFillClientIdAndConnect(manager, selected.profile, refreshStatus);
  } else {
    await connectProfile(manager, selected.profile, refreshStatus);
  }
}

async function generateClientConfig(
  manager: ProfileManager,
  configWriter: McpConfigWriter
): Promise<void> {
  const selected = await pickProfile(manager, "选择要写入 MCP 配置的连接", (summary) => manager.isConnected(summary.profile.id));
  if (!selected) {
    return;
  }
  const targets = await pickAgentTargets("选择需要配置的 Agent");
  if (targets.length === 0) {
    return;
  }
  const server = await configWriter.install(targets, selected.profile.id);
  const configuredNames = [
    ...(targets.some((target) => target !== "cline" && target !== "antigravity") ? [server.name] : []),
    ...(targets.includes("cline") ? ["Cline（netsuite-mcp）"] : []),
    ...(targets.includes("antigravity") ? ["Antigravity（netsuite-mcp）"] : [])
  ];
  void vscode.window.showInformationMessage(`已生成 MCP 配置：${[...new Set(configuredNames)].join("、")}`);
}

async function disconnect(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  await manager.disconnect();
  await refreshStatus();
  void vscode.window.showInformationMessage("已断开 NetSuite MCP 连接。");
}

async function cleanMcpConfig(configWriter: McpConfigWriter): Promise<void> {
  const targets = await pickAgentTargets("选择需要清理的 Agent");
  if (targets.length === 0) {
    return;
  }
  await configWriter.removeAllManaged(targets);
  void vscode.window.showInformationMessage("已清理所选 Agent 的 MCP 配置条目。");
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

async function pickProfile(
  manager: ProfileManager,
  title: string,
  predicate: (summary: ProfileSummary) => boolean
): Promise<ProfileSummary | undefined> {
  const profiles = (await manager.listProfiles()).filter(predicate);
  if (profiles.length === 0) {
    void vscode.window.showInformationMessage("没有符合条件的 NetSuite 连接。请先配置连接。");
    return undefined;
  }
  if (profiles.length === 1) {
    return profiles[0];
  }
  const items: ProfilePickItem[] = profiles.map((summary) => ({
    label: `${summary.environment.accountId}`,
    description: `${summary.environment.environmentType} · ${profileDisplayStatus(summary.profile, manager.isConnected(summary.profile.id))}`,
    detail: summary.profile.clientId?.trim() ? "Public Client ID 已填写" : "尚未填写 Public Client ID",
    summary
  }));
  return (await vscode.window.showQuickPick(items, { title }))?.summary;
}

async function pickAgentTargets(title: string): Promise<AgentTarget[]> {
  const items: AgentPickItem[] = [
    { label: "VS Code Copilot", target: "vscode" },
    { label: "Claude Code", target: "claude-code" },
    { label: "Codex", target: "codex" },
    { label: "Cline（用户级）", target: "cline" },
    { label: "Antigravity", target: "antigravity" }
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title,
    canPickMany: true
  });
  return picked?.map((item) => item.target) ?? [];
}

async function runCommand(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof NetSuiteMcpError && error.code === "authorization-cancelled") return;
    const message = error instanceof NetSuiteMcpError || error instanceof Error ? error.message : "发生未知错误。";
    await vscode.window.showErrorMessage(`NetSuite MCP：${message}`);
  }
}

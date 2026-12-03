import * as vscode from "vscode";
import { EnvironmentStore } from "../config/environment-store";
import { McpConfigWriter } from "../config/mcp-config-writer";
import { AgentTarget, EnvironmentType, NetSuiteMcpError } from "../domain/types";
import { parseSuiteAppInput } from "../net/endpoints";
import { ProfileManager, ProfileSummary, SuiteAppCandidate, SuiteAppCandidateSource } from "../services/profile-manager";

export type BarState =
  | { kind: "needsFix" }
  | { kind: "unconfigured"; hasValidConfig: boolean; profiles: ProfileSummary[] }
  | { kind: "connected"; profiles: ProfileSummary[] };

interface ProfilePickItem extends vscode.QuickPickItem {
  summary: ProfileSummary;
}

interface ActionItem extends vscode.QuickPickItem {
  action: () => Promise<void>;
}

interface AgentPickItem extends vscode.QuickPickItem {
  target: AgentTarget;
}

interface EnvironmentTypePickItem extends vscode.QuickPickItem {
  environmentType: EnvironmentType;
}

interface CustomToolsModePickItem extends vscode.QuickPickItem {
  value: "all" | "candidates" | "manual" | "preview";
}

export function registerCommands(
  context: vscode.ExtensionContext,
  manager: ProfileManager,
  store: EnvironmentStore,
  configWriter: McpConfigWriter,
  refreshStatus: () => Promise<void>,
  computeState: () => Promise<BarState>
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("netsuiteMcp.statusBarClick", () => runCommand(() => handleStatusBarClick(computeState, manager, store, configWriter, refreshStatus))),
    vscode.commands.registerCommand("netsuiteMcp.configureProfile", () => runCommand(() => configureProfile(manager, store))),
    vscode.commands.registerCommand("netsuiteMcp.startConnection", () => runCommand(() => startConnection(manager, refreshStatus))),
    vscode.commands.registerCommand("netsuiteMcp.generateClientConfig", () => runCommand(() => generateClientConfig(manager, store, configWriter))),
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
  refreshStatus: () => Promise<void>
): Promise<void> {
  const state = await computeState();
  switch (state.kind) {
    case "needsFix":
      await vscode.window.showErrorMessage("本地代理启动失败。请重试或查看诊断日志。");
      break;
    case "unconfigured":
      if (!state.hasValidConfig) {
        await configureProfile(manager, store);
      }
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
      const hasTestableProfile = state.profiles.some(({ profile }) => profile.clientId?.trim());
      items.push({ label: "打开连接配置", action: () => configureProfile(manager, store) });
      items.push({ label: "增加环境连接配置", action: () => addEnvironmentConfig(manager, store) });
      if (hasTestableProfile) {
        items.push({ label: "启动连接", action: () => startConnection(manager, refreshStatus) });
      } else {
        items.push({
          label: "启动连接",
          description: "(尚未配置 Client ID)",
          action: async () => {
            await vscode.window.showInformationMessage("尚未配置 Client ID。请先在 environment.json 中填写 Public Client ID 后再次点击。");
          }
        });
      }
      items.push({ label: "清理 MCP 配置", action: () => cleanMcpConfig(configWriter) });
      break;
    }
    case "connected": {
      const toolsConfig = await manager.getToolsConfig();
      items.push({ label: "重新授权", action: () => startConnection(manager, refreshStatus) });
      items.push({ label: "生成 Agent 配置", action: () => generateClientConfig(manager, store, configWriter) });
      items.push({ label: "断开连接", action: () => disconnect(manager, refreshStatus) });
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
      items.push({ label: "打开 environment.json", action: () => openEnvironmentFile(store) });
      items.push({ label: "增加环境连接配置", action: () => addEnvironmentConfig(manager, store) });
      items.push({ label: "清理 MCP 配置", action: () => cleanMcpConfig(configWriter) });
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

async function addCustomTools(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要添加 custom tools 的连接", (summary) => summary.profile.status === "verified" && manager.hasActiveSession(summary.profile.id));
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
    { label: "全部 tools", description: "/services/mcp/v1/all", value: "all" },
    { label: "预览当前账号 /all 可用 tools", description: "零数据探测当前 Role 可见工具，确认后再决定切换", value: "preview" }
  ];
  const choice = await vscode.window.showQuickPick(choices, { title: "添加 custom tools" });
  if (!choice) return;
  if (choice.value === "all") {
    await switchToAllToolsAndNotify(manager, selected.profile.id, refreshStatus);
    return;
  }
  if (choice.value === "preview") {
    const preview = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "正在预览当前账号 /all 可用 tools…" },
      () => manager.previewAllTools(selected.profile.id)
    );
    const switchItem = { label: "$(arrow-swap) 切换为全部 tools（/services/mcp/v1/all）", description: "立即启用当前账号全部可见工具", action: "switch" };
    const previewItems: Array<vscode.QuickPickItem & { action?: string }> = [];
    if (preview.currentToolsMode !== "all") previewItems.push(switchItem, { label: "", kind: vscode.QuickPickItemKind.Separator });
    if (!preview.customTools.length && !preview.standardTools.length) {
      previewItems.push({ label: "$(info) 当前账号/Role 在 /all 下未返回可用工具", detail: "检查 SuiteApp 安装、<exposetoaiconnector> 与 Role 权限。" });
    }
    if (preview.customTools.length) {
      previewItems.push({ label: `Custom Tools（非 ns_ 前缀，共 ${preview.customTools.length} 项）`, kind: vscode.QuickPickItemKind.Separator });
      previewItems.push(...preview.customTools.map((tool) => ({ label: tool.name, description: "自定义工具", detail: tool.description })));
    }
    if (preview.standardTools.length) {
      previewItems.push({ label: `标准 MCP Tools（ns_ 前缀，共 ${preview.standardTools.length} 项）`, kind: vscode.QuickPickItemKind.Separator });
      previewItems.push(...preview.standardTools.map((tool) => ({ label: tool.name, description: "标准工具", detail: tool.description })));
    }
    const picked = await vscode.window.showQuickPick(previewItems, {
      title: `NetSuite /all 可用工具预览（共 ${preview.totalCount} 项：自定义 ${preview.customTools.length} / 标准 ${preview.standardTools.length}）`,
      placeHolder: "展示当前 Role 在 /all 下可见的工具名（含 SuiteApp 与 ACP 工具，不代表 SuiteApp ID）"
    });
    if (picked?.action === "switch") {
      await switchToAllToolsAndNotify(manager, selected.profile.id, refreshStatus);
    }
    return;
  }

  let input: string | readonly string[] | undefined;
  if (choice.value === "candidates") {
    const visible = toolsMode === "all" ? candidates : candidates.filter((candidate) => !candidate.inSuiteApps);
    if (!visible.length && toolsMode !== "all") {
      await vscode.window.showInformationMessage("当前预设与历史候选均已启用，接下来输入新的 SuiteApp applicationId。");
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
  await vscode.window.showInformationMessage(`已切换为全部 tools（/services/mcp/v1/all，共 ${outcome.toolCount} 项），本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。`);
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
  await vscode.window.showInformationMessage(`已添加 ${outcome.added.length ? outcome.added.join("、") : "所选 SuiteApp（已存在）"}，检查到 ${outcome.toolCount} 项工具${duplicate}。本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。`);
}

async function removeCustomTools(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要移除 tools 的连接", (summary) => summary.profile.status === "verified" && manager.hasActiveSession(summary.profile.id));
  if (!selected) return;
  const config = await manager.getToolsConfig();
  if (config.toolsMode === "all") return;
  if (config.suiteApps.length === 0) {
    await vscode.window.showInformationMessage("当前没有可移除的 SuiteApp tools。");
    return;
  }
  const items: vscode.QuickPickItem[] = config.suiteApps.map((id) => ({ label: id, description: id === "com.netsuite.mcpstandardtools" ? "标准 MCP Tools" : undefined }));
  const picked = await vscode.window.showQuickPick(items, { title: "选择要移除的 tools", canPickMany: true });
  if (!picked?.length) return;
  const outcome = await manager.removeSuiteApps(selected.profile.id, picked.map((item) => item.label));
  await refreshStatus();
  const empty = outcome.config.suiteApps.length === 0 ? "当前 tools 列表已为空，可随时重新添加或初始化。" : "";
  await vscode.window.showInformationMessage(`已移除 ${outcome.removed.join("、")}。${empty}本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。`);
}

async function resetCustomTools(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要初始化 tools 列表的连接", (summary) => summary.profile.status === "verified" && manager.hasActiveSession(summary.profile.id));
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
  await vscode.window.showInformationMessage("已初始化为标准 MCP Tools 列表。本地代理已热生效；请在 Agent 客户端刷新或重连 MCP。");
}

// ---------------------------------------------------------------------------
// 各操作实现
// ---------------------------------------------------------------------------

async function configureProfile(manager: ProfileManager, store: EnvironmentStore): Promise<void> {
  const result = await store.ensureConfigurationTemplate();
  const redirectUri = await manager.prepareAuthorizationCallback();
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(store.paths.environmentFile));
  await vscode.window.showTextDocument(document, { preview: false });
  void vscode.window.showInformationMessage(
    result === "initialized"
      ? `已初始化 environment.json。请填写 accountId、环境、access 和 Public Client ID；不要编辑 profile id 或状态。Integration 必须为 Public Client、Authorization Code Grant、AI Connector Service scope，并配置 Redirect URI：${redirectUri}`
      : result === "completed"
        ? `已安全补全或迁移 environment.json，并保留 Client ID。请确认 Integration 使用 Public Client、Authorization Code Grant、AI Connector Service scope 与 Redirect URI：${redirectUri}`
        : `已打开 environment.json。请确认 Public Client ID 与 NetSuite Integration 的 Redirect URI：${redirectUri}`
  );
}

async function openEnvironmentFile(store: EnvironmentStore): Promise<void> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(store.paths.environmentFile));
  await vscode.window.showTextDocument(document, { preview: false });
}

async function addEnvironmentConfig(manager: ProfileManager, store: EnvironmentStore): Promise<void> {
  const items: EnvironmentTypePickItem[] = [
    { label: "沙盒（sandbox）", environmentType: "sandbox" },
    { label: "生产（production）", environmentType: "production" }
  ];
  const selected = await vscode.window.showQuickPick(items, { title: "增加环境连接配置" });
  if (!selected) {
    return;
  }

  const result = await store.addEnvironmentTemplate(selected.environmentType);
  if (result.status === "skipped") {
    await openEnvironmentFile(store);
    await vscode.window.showInformationMessage("已存在 production 环境配置，本次未新增。");
    return;
  }

  const redirectUri = await manager.prepareAuthorizationCallback();
  await openEnvironmentFile(store);
  const productionNote = selected.environmentType === "production" ? "启动连接前仍会再次确认生产环境。" : "";
  await vscode.window.showInformationMessage(
    `已新增 ${selected.environmentType} 环境草稿：${result.accountId}。请同时替换 environments 下的键名与 accountId，并填写 Public Client ID。Redirect URI：${redirectUri}。${productionNote}`
  );
}

async function startConnection(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const selected = await pickProfile(manager, "选择要启动的 NetSuite 连接", (summary) => Boolean(summary.profile.clientId?.trim()));
  if (!selected) {
    return;
  }
  if (selected.environment.environmentType === "production" && !await confirmProduction(selected.environment.accountId, "启动连接")) {
    return;
  }
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "请在浏览器完成 NetSuite 授权；随后执行零数据 MCP 健康检查…" },
    () => manager.authorizeAndVerify(selected.profile.id, async (authorizationUrl) => vscode.env.openExternal(vscode.Uri.parse(authorizationUrl)))
  );
  await refreshStatus();
  const failed = result.health.targetResults?.filter((target) => !target.ok) ?? [];
  if (failed.length > 0) {
    await vscode.window.showWarningMessage(`MCP 连接已建立，但以下 SuiteApp 暂不可用：${failed.map((target) => target.targetId).join("、")}。`);
  } else {
    await vscode.window.showInformationMessage(`MCP 健康检查成功：${result.environment.accountId}。`);
  }
}

async function generateClientConfig(
  manager: ProfileManager,
  store: EnvironmentStore,
  configWriter: McpConfigWriter
): Promise<void> {
  const selected = await pickProfile(manager, "选择要写入 MCP 配置的连接", (summary) => summary.profile.status === "verified");
  if (!selected) {
    return;
  }
  const targets = await pickAgentTargets("选择需要配置的 Agent");
  if (targets.length === 0) {
    return;
  }
  const state = await store.getState();
  const url = await manager.getMcpUrl(selected.profile.id);
  const server = await configWriter.install(targets, state.workspaceId, url);
  const configuredNames = [
    ...(targets.some((target) => target !== "cline" && target !== "antigravity") ? [server.name] : []),
    ...(targets.includes("cline") ? ["Cline（netsuite-mcp）"] : []),
    ...(targets.includes("antigravity") ? ["Antigravity（netsuite-mcp）"] : [])
  ];
  await vscode.window.showInformationMessage(`已生成 MCP 配置：${[...new Set(configuredNames)].join("、")}`);
}

async function disconnect(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  await manager.disconnect();
  await refreshStatus();
  await vscode.window.showInformationMessage("已断开 NetSuite MCP 连接。");
}

async function cleanMcpConfig(configWriter: McpConfigWriter): Promise<void> {
  const targets = await pickAgentTargets("选择需要清理的 Agent");
  if (targets.length === 0) {
    return;
  }
  await configWriter.removeAllManaged(targets);
  await vscode.window.showInformationMessage("已清理所选 Agent 的 MCP 配置条目。");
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
    await vscode.window.showInformationMessage("没有符合条件的 NetSuite 连接。请先配置连接。");
    return undefined;
  }
  if (profiles.length === 1) {
    return profiles[0];
  }
  const items: ProfilePickItem[] = profiles.map((summary) => ({
    label: `${summary.environment.accountId}`,
    description: `${summary.environment.environmentType} · ${summary.profile.status}`,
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

async function confirmProduction(accountId: string, action = "执行操作"): Promise<boolean> {
  const selected = await vscode.window.showWarningMessage(
    `目标为 production：${accountId}。${action}会使用该生产账户对应的 NetSuite 权限。`,
    { modal: true },
    "确认生产环境"
  );
  return selected === "确认生产环境";
}

async function runCommand(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    const message = error instanceof NetSuiteMcpError || error instanceof Error ? error.message : "发生未知错误。";
    await vscode.window.showErrorMessage(`NetSuite MCP：${message}`);
  }
}

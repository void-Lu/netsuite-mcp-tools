import { join } from "node:path";
import * as vscode from "vscode";
import { EnvironmentStore } from "../config/environment-store";
import { ConnectionProfile, EnvironmentType } from "../domain/types";
import { inferEnvironmentType, isPlaceholderAccountId, normalizeAccountId, suggestedAccountIdPrefix, validatePublicClientId } from "../net/endpoints";
import { ProfileManager, ProfileSummary } from "../services/profile-manager";
import { readTextIfExists } from "../util/files";
import { redactIdentifier } from "../util/redaction";
import { profileDisplayStatus } from "./profile-state";
import type { NeedsFixReason } from "./commands";

type EnvironmentManagerItem =
  | (vscode.QuickPickItem & { action: "add" })
  | (vscode.QuickPickItem & { action: "copy" })
  | (vscode.QuickPickItem & { action: "separator" })
  | (vscode.QuickPickItem & { action: "profile"; summary: ProfileSummary });
type ProfileActionItem = vscode.QuickPickItem & { action: "client" | "account" | "connect" | "reauthorize" | "delete" };
type ActionChoice = vscode.QuickPickItem & { action: "open" | "reset" | "retry" | "logs" };
type FollowUpItem = vscode.QuickPickItem & { action: "connect" | "copy" | "later" };
type EnvironmentTypeItem = vscode.QuickPickItem & { value: EnvironmentType };

export async function runCreateEnvironmentWizard(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  const profiles = (await manager.listProfiles()).filter(({ environment }) => !isPlaceholderAccountId(environment.accountId));
  const baseAccountId = profiles.find(({ profile }) => profile.id === manager.getActiveProfileId())?.environment.accountId ?? profiles[0]?.environment.accountId;
  const accountId = await vscode.window.showInputBox({
    title: "新增环境配置（1/3）",
    prompt: "输入 NetSuite Account ID，例如 1234567_SB1",
    value: baseAccountId ? suggestedAccountIdPrefix(baseAccountId) : "",
    validateInput: (value) => {
      try {
        if (isPlaceholderAccountId(value)) return "请输入真实的 NetSuite Account ID。";
        const normalized = normalizeAccountId(value);
        if (profiles.some(({ environment }) => environment.accountId.trim().toLowerCase().replace(/_/g, "-") === normalized)) {
          return "该 NetSuite Account ID 已存在，请在「管理环境配置」中编辑现有环境。";
        }
        return undefined;
      } catch {
        // Keep parser details out of the interactive validation message.
        return "Account ID 格式无效。请使用字母、数字和连字符或下划线。";
      }
    }
  });
  if (accountId === undefined) return;
  const normalized = normalizeAccountId(accountId);
  const recommended = inferEnvironmentType(normalized);
  const existingProduction = profiles.find(({ environment }) => environment.environmentType === "production");
  const choices: EnvironmentTypeItem[] = existingProduction
    ? [{ label: "沙盒（sandbox）", value: "sandbox" }]
    : [
        { label: `${recommended === "sandbox" ? "沙盒（sandbox）" : "生产（production）"} (推荐)`, value: recommended },
        { label: recommended === "sandbox" ? "生产（production）" : "沙盒（sandbox）", value: recommended === "sandbox" ? "production" : "sandbox" }
      ];
  if (existingProduction && recommended === "production") {
    void vscode.window.showInformationMessage(`当前已有 production 环境 ${existingProduction.environment.accountId}。如需调整 production，请先在「管理环境配置」中编辑现有项。`);
  }
  const type = await vscode.window.showQuickPick(choices, {
    title: "新增环境配置（2/3）",
    placeHolder: existingProduction ? "当前工作区已有 production；此处仅可新增 sandbox" : "确认环境类型"
  });
  if (!type) return;

  const redirectUri = await manager.getRedirectUri();
  const clientId = await promptClientId(redirectUri, "新增环境配置（3/3）");
  if (clientId === undefined) return;
  const created = await manager.createEnvironment({ accountId: normalized, environmentType: type.value, clientId });
  await refreshStatus();
  const followUpItems: FollowUpItem[] = [
    ...(clientId ? [{ label: "立即启动连接", action: "connect" as const }] : []),
    { label: "复制 Redirect URI", action: "copy" },
    { label: clientId ? "稍后" : "稍后配置", action: "later" }
  ];
  const followUp = await vscode.window.showQuickPick(followUpItems, { title: "环境配置已保存", placeHolder: `Redirect URI：${created.redirectUri}` });
  if (followUp?.action === "copy") await copyRedirectUri(created.redirectUri);
  if (followUp?.action === "connect") await connectProfile(manager, created.profile, refreshStatus);
}

export async function openEnvironmentManager(manager: ProfileManager, refreshStatus: () => Promise<void>): Promise<void> {
  while (true) {
    const profiles = (await manager.listProfiles()).filter(({ environment }) => !isPlaceholderAccountId(environment.accountId));
    const items: EnvironmentManagerItem[] = [
      { label: "$(add) 新增环境配置", action: "add" },
      { label: "$(copy) 复制 Redirect URI", action: "copy" },
      { label: "", kind: vscode.QuickPickItemKind.Separator, action: "separator" },
      ...profiles.map((summary): EnvironmentManagerItem => ({
        label: `${summary.environment.accountId} · ${summary.environment.environmentType}`,
        description: `${profileDisplayStatus(summary.profile, manager.isConnected(summary.profile.id))} · Client ID ${redactIdentifier(summary.profile.clientId) ?? "未填写"}`,
        summary,
        action: "profile"
      }))
    ];
    const choice = await vscode.window.showQuickPick(items, { title: "管理环境配置", placeHolder: "选择环境查看操作" });
    if (!choice) return;
    if (choice.action === "separator") continue;
    if (choice.action === "add") await runCreateEnvironmentWizard(manager, refreshStatus);
    else if (choice.action === "copy") await showAndCopyRedirectUri(manager);
    else await manageProfile(manager, choice.summary, refreshStatus);
  }
}

export async function promptFillClientIdAndConnect(manager: ProfileManager, profile: ConnectionProfile, refreshStatus: () => Promise<void>): Promise<void> {
  const redirectUri = await manager.getRedirectUri();
  const clientId = await promptClientId(redirectUri, "填写 Public Client ID", "", false);
  if (clientId === undefined) return;
  await manager.updateEnvironment(profile.id, { clientId });
  await refreshStatus();
  await connectProfile(manager, profile, refreshStatus);
}

export async function connectProfile(manager: ProfileManager, profile: ConnectionProfile, refreshStatus: () => Promise<void>, forceAuthorization = false): Promise<void> {
  const summary = (await manager.listProfiles()).find((item) => item.profile.id === profile.id);
  if (!summary) return;
  if (summary.environment.environmentType === "production") {
    const confirmation = await vscode.window.showWarningMessage(
      `目标为 production：${summary.environment.accountId}。连接会使用该生产账户的 NetSuite 权限。`,
      { modal: true },
      "确认生产环境"
    );
    if (confirmation !== "确认生产环境") return;
  }
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: forceAuthorization ? "请在浏览器重新授权 NetSuite；随后执行零数据 MCP 健康检查…" : "正在恢复或切换 NetSuite 会话…" },
    () => forceAuthorization
      ? manager.authorizeAndVerify(profile.id, async (url) => vscode.env.openExternal(vscode.Uri.parse(url)))
      : manager.connectOrSwitch(profile.id, async (url) => vscode.env.openExternal(vscode.Uri.parse(url)))
  );
  await refreshStatus();
  const failed = result.health.targetResults?.filter((target) => !target.ok) ?? [];
  if (failed.length > 0) {
    void vscode.window.showWarningMessage(`MCP 连接已建立，但以下 SuiteApp 暂不可用：${failed.map((target) => target.targetId).join("、")}。`);
  } else {
    void vscode.window.showInformationMessage(`已连接至 ${result.environment.accountId}，MCP 健康检查成功。${forceAuthorization ? "" : "如已配置 Agent MCP，请在客户端刷新或重连。"}`);
  }
}

export async function showAndCopyRedirectUri(manager: ProfileManager): Promise<void> {
  await copyRedirectUri(await manager.getRedirectUri());
}

export async function openEnvironmentFile(store: EnvironmentStore): Promise<void> {
  const path = store.paths.environmentFile;
  if (await readTextIfExists(path) === undefined) {
    void vscode.window.showInformationMessage(`environment.json 尚未创建：${path}`);
    return;
  }
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
  await vscode.window.showTextDocument(document, { preview: false });
}

export async function handleNeedsFixClick(
  reason: NeedsFixReason,
  manager: ProfileManager,
  store: EnvironmentStore,
  refreshStatus: () => Promise<void>,
  recoverFromFailure: () => Promise<void>
): Promise<void> {
  let action: ActionChoice | undefined;
  if (reason.kind === "environment") {
    action = await vscode.window.showQuickPick([
      { label: "打开 environment.json 手动修复", action: "open" },
      { label: "备份原文件并重置为干净配置", action: "reset" }
    ], { title: "environment.json 需要修复", placeHolder: reason.message });
    if (action?.action === "open") await openEnvironmentFile(store);
    if (action?.action === "reset") {
      const confirmed = await vscode.window.showWarningMessage("原文件将备份为 .bak.<时间戳>，并重置为干净配置。", { modal: true }, "备份并重置");
      if (confirmed === "备份并重置") {
        const result = await manager.backupAndResetCorruptedEnvironment();
        await recoverFromFailure();
        void vscode.window.showInformationMessage(result.backupPath ? `配置已重置，原文件备份至 ${result.backupPath}` : "配置已重置。");
      }
    }
    return;
  }
  action = await vscode.window.showQuickPick([
    { label: "重试启动代理", action: "retry" },
    { label: "打开诊断日志", action: "logs" }
  ], { title: "NetSuite MCP 需要修复" });
  if (action?.action === "retry") await recoverFromFailure();
  if (action?.action === "logs") await openDiagnosticLog(store);
  await refreshStatus();
}

async function manageProfile(manager: ProfileManager, summary: ProfileSummary, refreshStatus: () => Promise<void>): Promise<void> {
  const profile = summary.profile;
  const choices: ProfileActionItem[] = [
    { label: "填写 / 修改 Public Client ID", action: "client" },
    { label: "编辑 Account ID / 环境类型", action: "account" },
    ...(profile.clientId?.trim() && !manager.isConnected(profile.id) ? [{ label: "切换为此连接", action: "connect" as const }] : []),
    ...(profile.clientId?.trim() ? [{ label: "重新授权（浏览器）", action: "reauthorize" as const }] : []),
    ...(!profile.clientId?.trim() ? [{ label: "启动连接", action: "connect" as const }] : []),
    { label: "删除此环境配置", action: "delete" }
  ];
  const choice = await vscode.window.showQuickPick(choices, { title: `${summary.environment.accountId} · ${summary.environment.environmentType}` });
  if (!choice) return;
  if (choice.action === "client") {
    const redirectUri = await manager.getRedirectUri();
    const clientId = await promptClientId(redirectUri, "填写 / 修改 Public Client ID", profile.clientId ?? "");
    if (clientId === undefined) return;
    const preview = await manager.previewEnvironmentUpdate(profile.id, { clientId });
    if (preview.willInvalidateCredentials && (preview.wasVerified || preview.isActiveSession) && !await confirmCredentialReset()) return;
    await manager.updateEnvironment(profile.id, { clientId });
  } else if (choice.action === "account") {
    const accountId = await vscode.window.showInputBox({ title: "编辑 Account ID", value: summary.environment.accountId, validateInput: (value) => {
      try { if (isPlaceholderAccountId(value)) return "请输入真实的 Account ID。"; normalizeAccountId(value); return undefined; }
      catch {
        // Keep parser details out of the interactive validation message.
        return "Account ID 格式无效。";
      }
    } });
    if (accountId === undefined) return;
    const currentType = summary.environment.environmentType;
    const types: EnvironmentTypeItem[] = ([
      { label: "沙盒（sandbox）", value: "sandbox" },
      { label: "生产（production）", value: "production" }
    ] as const).map(({ label, value }) => ({
      label: value === currentType ? `${label} (当前)` : label,
      value
    })).sort((left, right) => Number(right.value === currentType) - Number(left.value === currentType));
    const pickedType = await vscode.window.showQuickPick(types, { title: "环境类型" });
    if (!pickedType) return;
    const patch = { accountId, environmentType: pickedType.value };
    const preview = await manager.previewEnvironmentUpdate(profile.id, patch);
    if (preview.willInvalidateCredentials && (preview.wasVerified || preview.isActiveSession) && !await confirmCredentialReset()) return;
    await manager.updateEnvironment(profile.id, patch);
  } else if (choice.action === "connect") {
    if (!profile.clientId?.trim()) await promptFillClientIdAndConnect(manager, profile, refreshStatus);
    else await connectProfile(manager, profile, refreshStatus);
    return;
  } else if (choice.action === "reauthorize") {
    await connectProfile(manager, profile, refreshStatus, true);
    return;
  } else if (choice.action === "delete") {
    const confirmed = await vscode.window.showWarningMessage(`删除 ${summary.environment.accountId} 环境配置并清除其凭据？`, { modal: true }, "删除");
    if (confirmed !== "删除") return;
    await manager.deleteEnvironment(profile.id);
  }
  await refreshStatus();
}

async function promptClientId(redirectUri: string, title: string, value = "", allowEmpty = true): Promise<string | undefined> {
  const input = vscode.window.createInputBox();
  const copyButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("copy"), tooltip: `复制 ${redirectUri}` };
  let settled = false;
  const validate = (candidate: string): string | undefined => {
    try {
      const normalized = validatePublicClientId(candidate);
      return !allowEmpty && !normalized ? "Public Client ID 不能为空。" : undefined;
    } catch (error) {
      return error instanceof Error ? error.message : "Client ID 无效。";
    }
  };
  input.title = title;
  input.prompt = `${allowEmpty ? "Public Client ID（可留空保存草稿）" : "Public Client ID（必填）"}；Redirect URI：${redirectUri}`;
  input.value = value;
  input.buttons = [copyButton];
  input.ignoreFocusOut = true;
  input.validationMessage = validate(value);
  input.onDidChangeValue((candidate) => { input.validationMessage = validate(candidate); });
  input.onDidTriggerButton(async (button) => { if (button === copyButton) await copyRedirectUri(redirectUri); });
  return new Promise((resolve) => {
    input.onDidAccept(() => {
      const result = input.value.trim();
      const validationMessage = validate(result);
      if (validationMessage) {
        input.validationMessage = validationMessage;
        return;
      }
      settled = true;
      resolve(result);
      input.hide();
    });
    input.onDidHide(() => {
      if (!settled) resolve(undefined);
      input.dispose();
    });
    input.show();
  });
}

async function confirmCredentialReset(): Promise<boolean> {
  return await vscode.window.showWarningMessage("修改 Account ID 或 Client ID 会清除现有授权，需要重新连接。", { modal: true }, "继续") === "继续";
}

async function copyRedirectUri(uri: string): Promise<void> {
  await vscode.env.clipboard.writeText(uri);
  void vscode.window.showInformationMessage(`已复制 Redirect URI：${uri}`);
}

async function openDiagnosticLog(store: EnvironmentStore): Promise<void> {
  const path = join(store.paths.logsDirectory, "netsuite-mcp.log");
  if (await readTextIfExists(path) === undefined) {
    void vscode.window.showInformationMessage(`诊断日志尚未生成：${path}`);
    return;
  }
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
  await vscode.window.showTextDocument(document, { preview: false });
}

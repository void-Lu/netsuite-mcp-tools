import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputBox, InputBoxOptions } from "vscode";
import { EnvironmentStore } from "../config/environment-store";
import { OAuthClient } from "../net/oauth-client";
import { NetSuiteMcpError } from "../domain/types";
import { HealthCheckService } from "../services/health-check";
import { PortManager } from "../services/port-manager";
import { ProfileManager } from "../services/profile-manager";
import { RedactedLogger } from "../services/redacted-logger";
import { McpProxy } from "../transport/mcp-proxy";
import { registerCommands } from "../ui/commands";
import { connectProfile, openEnvironmentFile, openEnvironmentManager, runCreateEnvironmentWizard } from "../ui/environment-flows";

const vscodeWindow = vi.hoisted(() => ({
  writeText: vi.fn(),
  showErrorMessage: vi.fn(),
  createInputBox: vi.fn(),
  showInformationMessage: vi.fn(),
  showInputBox: vi.fn(),
  showQuickPick: vi.fn(),
  showWarningMessage: vi.fn(),
  withProgress: vi.fn(),
  registerCommand: vi.fn(),
  registeredCommands: new Map<string, () => Promise<void>>()
}));

vi.mock("vscode", () => ({
  env: { clipboard: { writeText: vscodeWindow.writeText } },
  ThemeIcon: class {},
  ProgressLocation: { Notification: 1 },
  QuickPickItemKind: { Separator: -1 },
  commands: { registerCommand: vscodeWindow.registerCommand },
  window: vscodeWindow
}));

const roots: string[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  vscodeWindow.withProgress.mockImplementation(async (_options: unknown, task: () => Promise<unknown>) => task());
  vscodeWindow.registeredCommands.clear();
  vscodeWindow.registerCommand.mockImplementation((id: string, callback: () => Promise<void>) => {
    vscodeWindow.registeredCommands.set(id, callback);
    return { dispose: vi.fn() };
  });
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("offers cancellation while authorizing and leaves the wait intact on dismissal", async () => {
  const { store, manager } = await workspace();
  const cancel = vi.fn(), refresh = vi.fn();
  registerCommands({ subscriptions: [] } as never, manager, store, undefined as never, refresh,
    async () => ({ kind: "authorizing", cancel }));
  const click = vscodeWindow.registeredCommands.get("netsuiteMcp.statusBarClick")!;
  await click();
  expect(cancel).not.toHaveBeenCalled();
  vscodeWindow.showQuickPick.mockResolvedValueOnce("取消本次授权");
  await click();
  expect(cancel).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
  cancel.mockRejectedValueOnce(new NetSuiteMcpError("authorization-cancelled", "已取消"));
  vscodeWindow.showQuickPick.mockResolvedValueOnce("取消本次授权");
  await click();
  expect(vscodeWindow.showErrorMessage).not.toHaveBeenCalled();
});

describe("environment creation wizard", () => {
  it("prefills the new Account ID from the first real environment", async () => {
    const { store, manager } = await workspace();
    await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox" });
    vscodeWindow.showInputBox.mockResolvedValueOnce(undefined);

    await runCreateEnvironmentWizard(manager, vi.fn());

    expect(vscodeWindow.showInputBox).toHaveBeenCalledWith(expect.objectContaining({
      title: "新增环境配置（1/3）",
      value: "7654321-sb"
    }));
  });

  it("prefers the active environment when prefilling a new Account ID", async () => {
    const { store, manager } = await workspace();
    await store.createEnvironment({ accountId: "1234567", environmentType: "production" });
    const active = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox" });
    vi.spyOn(manager, "getActiveProfileId").mockReturnValue(active.profile.id);
    vscodeWindow.showInputBox.mockResolvedValueOnce(undefined);

    await runCreateEnvironmentWizard(manager, vi.fn());

    expect(vscodeWindow.showInputBox).toHaveBeenCalledWith(expect.objectContaining({ value: "7654321-sb" }));
  });

  it("leaves the suggested Account ID empty when only a placeholder exists", async () => {
    const { store, manager } = await workspace();
    await store.createDraftProfile("YOUR_NETSUITE_ACCOUNT_ID", "sandbox");
    vscodeWindow.showInputBox.mockResolvedValueOnce(undefined);

    await runCreateEnvironmentWizard(manager, vi.fn());

    expect(vscodeWindow.showInputBox).toHaveBeenCalledWith(expect.objectContaining({ value: "" }));
  });

  it("prefills a sandbox prefix and requires a complete Account ID", async () => {
    const { store, manager } = await workspace();
    await store.createEnvironment({ accountId: "7654321", environmentType: "production" });
    vscodeWindow.showInputBox.mockResolvedValueOnce(undefined);

    await runCreateEnvironmentWizard(manager, vi.fn());

    const options = vscodeWindow.showInputBox.mock.calls[0][0] as Required<Pick<InputBoxOptions, "value" | "validateInput">>;
    expect(options.value).toBe("7654321-sb");
    for (const input of [options.value, "7654321-sb0", "7654321-rp", "7654321-foo", "7654321/sb"]) {
      expect(await options.validateInput(input)).toMatch(/1234567.*1234567-sb1/);
    }
    for (const input of ["1234567", "7654321-sb1", "7654321_SB2"]) {
      expect(await options.validateInput(input)).toBeUndefined();
    }
    expect(await options.validateInput("7654321")).toContain("已存在");
    expect(await options.validateInput("YOUR_NETSUITE_ACCOUNT_ID")).toContain("真实");
  });

  it("keeps invalid Client ID input open and saves a valid ID on Enter even when hide fires immediately", async () => {
    const { store, manager } = await workspace();
    const { input, accept } = clientIdInput();
    vscodeWindow.showInputBox.mockResolvedValueOnce("1234567_SB1");
    vscodeWindow.showQuickPick
      .mockResolvedValueOnce({ label: "沙盒（sandbox）", value: "sandbox" })
      .mockResolvedValueOnce(undefined);
    const refreshStatus = vi.fn(async () => {});

    const wizard = runCreateEnvironmentWizard(manager, refreshStatus);
    await vi.waitFor(() => expect(input.show).toHaveBeenCalledOnce());

    // Accept directly so the test exercises validation even without a change event.
    input.value = "Bearer invalid";
    accept();
    expect(input.validationMessage).toBeTruthy();
    expect(input.hide).not.toHaveBeenCalled();
    expect(refreshStatus).not.toHaveBeenCalled();

    input.value = "  test-client-id  ";
    accept();
    await wizard;

    expect((await store.reload()).environments["1234567-sb1"]).toMatchObject({
      environmentType: "sandbox",
      profiles: [{ clientId: "test-client-id", status: "registered" }]
    });
    expect(refreshStatus).toHaveBeenCalledOnce();
    expect(input.hide).toHaveBeenCalledOnce();
    expect(input.dispose).toHaveBeenCalledOnce();
  });

  it("offers only sandbox without waiting for the existing-production notice to close", async () => {
    const { store, manager } = await workspace();
    await store.createEnvironment({ accountId: "1234567", environmentType: "production" });
    vscodeWindow.showInputBox.mockResolvedValueOnce("7654321");
    vscodeWindow.showInformationMessage.mockReturnValueOnce(new Promise<undefined>(() => {}));
    vscodeWindow.showQuickPick.mockResolvedValueOnce(undefined);

    const wizard = runCreateEnvironmentWizard(manager, vi.fn());
    await vi.waitFor(() => expect(vscodeWindow.showQuickPick).toHaveBeenCalledWith(
      [expect.objectContaining({ value: "sandbox" })],
      expect.objectContaining({ placeHolder: expect.stringContaining("仅可新增 sandbox") })
    ));
    await wizard;

    expect(vscodeWindow.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("1234567"));
  });
});

describe("connected tools preview", () => {
  const label = "预览当前账号 /all 可用 tools";
  const custom = "$(arrow-swap) 切换为全部 tools（/services/mcp/v1/all）";

  async function menu(mode: "suiteapps" | "all" = "suiteapps", entry = label, connected = true) {
    const { store, manager } = await workspace();
    const { profile } = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox", clientId: "client" });
    await store.markVerified(profile.id);
    const config = { ...await manager.getToolsConfig(), toolsMode: mode };
    vi.spyOn(manager, "getToolsConfig").mockResolvedValue(config);
    vi.spyOn(manager, "getActiveProfileId").mockReturnValue(profile.id);
    vi.spyOn(manager, "isConnected").mockReturnValue(connected);
    const history = vi.spyOn(manager, "listSuiteAppCandidates");
    const preview = vi.spyOn(manager, "previewAllTools").mockResolvedValue({
      accountId: "7654321-sb1", currentToolsMode: mode, totalCount: 2,
      customTools: [{ name: custom, category: "custom", description: "detail" }],
      standardTools: [{ name: "ns_getRecord", category: "standard" }]
    });
    const switchMode = vi.spyOn(manager, "switchToAllTools").mockResolvedValue({ config, toolCount: 2 });
    const refresh = vi.fn();
    registerCommands({ subscriptions: [] } as never, manager, store, undefined as never, refresh, async () =>
      connected ? { kind: "connected", profiles: [], activeProfileId: profile.id } : { kind: "unconfigured", hasValidConfig: false, profiles: [] });
    vscodeWindow.showQuickPick.mockImplementationOnce((items: { label: string }[]) => items.find(item => item.label === entry));
    return { manager, profile, history, preview, switchMode, refresh, open: vscodeWindow.registeredCommands.get("netsuiteMcp.statusBarClick")! };
  }

  it.each(["suiteapps", "all"] as const)("copies only the raw name and closes in %s", async mode => {
    const { open, history, preview, profile, switchMode, refresh } = await menu(mode);
    const name = mode === "all" ? "ns_getRecord" : custom;
    vscodeWindow.showQuickPick.mockImplementationOnce((rows: { action?: string; label: string }[]) => {
      expect(rows.filter(row => row.action === "switch")).toHaveLength(mode === "all" ? 0 : 1);
      return rows.find(row => row.action === "copy" && row.label === name);
    });
    await open();
    const [main, list] = vscodeWindow.showQuickPick.mock.calls;
    const labels = main[0].map((item: { label: string }) => item.label);
    const index = labels.indexOf("断开连接");
    expect(labels.slice(index, index + 3)).toEqual(["断开连接", label, "添加 custom tools"]);
    expect(labels.lastIndexOf(label)).toBe(index + 1);
    expect(list[1].placeHolder).toBe("点击或按回车复制工具名，Esc 退出");
    expect(preview).toHaveBeenCalledWith(profile.id);
    expect(history).not.toHaveBeenCalled();
    expect(vscodeWindow.writeText).toHaveBeenCalledExactlyOnceWith(name);
    expect(vscodeWindow.showInformationMessage).toHaveBeenCalledWith(`已复制 ${name}`);
    expect(vscodeWindow.showQuickPick).toHaveBeenCalledTimes(2);
    expect(switchMode).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps three add actions", async () => {
    const { open } = await menu("suiteapps", "添加 custom tools");
    await open();
    expect(vscodeWindow.showQuickPick.mock.calls[1][0].map((row: { value: string }) => row.value)).toEqual(["candidates", "manual", "all"]);
  });

  it("hides preview when disconnected", async () => {
    const { open } = await menu("suiteapps", label, false);
    await open();
    expect(vscodeWindow.showQuickPick.mock.calls[0][0]).not.toContainEqual(expect.objectContaining({ label }));
  });

  it("rejects a stale connection", async () => {
    const { open, manager, preview } = await menu();
    vi.mocked(manager.getActiveProfileId).mockReturnValue("other");
    await open();
    expect(preview).not.toHaveBeenCalled();
    expect(vscodeWindow.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("重新打开菜单"));
  });

  it.each(["cancel", "separator", "empty", "failure", "switch"])("handles %s", async action => {
    const { open, preview, switchMode, refresh, profile } = await menu();
    if (action === "empty") preview.mockResolvedValue({ accountId: "7654321-sb1", currentToolsMode: "suiteapps", totalCount: 0, customTools: [], standardTools: [] });
    if (action === "failure") vscodeWindow.writeText.mockRejectedValueOnce(new Error("blocked"));
    vscodeWindow.showQuickPick.mockImplementationOnce((rows: { action?: string; kind?: number }[]) => {
      if (action === "cancel") return undefined;
      if (action === "separator") return rows.find(row => row.kind === -1);
      if (action === "empty") return rows.at(-1);
      if (action === "switch") return rows[0];
      return rows.find(row => row.action === "copy");
    });
    await open();
    expect(vscodeWindow.showQuickPick).toHaveBeenCalledTimes(2);
    expect(vscodeWindow.writeText).toHaveBeenCalledTimes(action === "failure" ? 1 : 0);
    expect(refresh).toHaveBeenCalledTimes(action === "switch" ? 1 : 0);
    if (action === "switch") expect(switchMode).toHaveBeenCalledExactlyOnceWith(profile.id);
    else {
      expect(switchMode).not.toHaveBeenCalled();
      expect(vscodeWindow.showInformationMessage).not.toHaveBeenCalled();
    }
    if (action === "failure") expect(vscodeWindow.showErrorMessage).toHaveBeenCalledWith("复制失败，请重新打开预览后重试");
  });
});

describe("environment management flows", () => {
  it("shows the active connection and offers switch plus browser reauthorization", async () => {
    const { store, manager } = await workspace();
    const active = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox", clientId: "active-client" });
    const other = await store.createEnvironment({ accountId: "7654321-sb2", environmentType: "sandbox", clientId: "other-client" });
    await store.markVerified(active.profile.id);
    await store.markVerified(other.profile.id);
    vi.spyOn(manager, "getActiveProfileId").mockReturnValue(active.profile.id);
    vi.spyOn(manager, "isConnected").mockImplementation((id) => id === active.profile.id);
    const connect = vi.spyOn(manager, "connectOrSwitch").mockResolvedValue({
      environment: other.environment,
      profile: other.profile,
      health: { accountId: other.environment.accountId, profileId: other.profile.id, initialized: true, listedTools: true }
    });
    const calls: Array<unknown[]> = [];
    vscodeWindow.showQuickPick.mockImplementation(async (...args: unknown[]) => {
      calls.push(args);
      const items = args[0] as Array<{ action?: string; summary?: { profile: { id: string } } }>;
      if (calls.length === 1) return items.find((item) => item.action === "profile" && item.summary?.profile.id === other.profile.id);
      if (calls.length === 2) return { label: "切换为此连接", action: "connect" };
      return undefined;
    });

    await openEnvironmentManager(manager, vi.fn());

    const list = calls[0][0] as Array<{ description?: string; summary?: { profile: { id: string } } }>;
    expect(list.find((item) => item.summary?.profile.id === active.profile.id)?.description).toContain("connected");
    expect(list.find((item) => item.summary?.profile.id === other.profile.id)?.description).toContain("verified");
    const actions = calls[1][0] as Array<{ label: string }>;
    expect(actions.map(({ label }) => label)).toContain("切换为此连接");
    expect(actions.map(({ label }) => label)).toContain("重新授权（浏览器）");
    expect(connect).toHaveBeenCalledWith(other.profile.id);
  });

  it("routes the connected menu reauthorization action to browser authorization", async () => {
    const { store, manager } = await workspace();
    const profile = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox", clientId: "client" });
    const result = { environment: profile.environment, profile: profile.profile, health: { accountId: "7654321-sb1", profileId: profile.profile.id, initialized: true, listedTools: true } };
    const authorize = vi.spyOn(manager, "authorizeAndVerify").mockResolvedValue(result);
    vscodeWindow.showQuickPick.mockImplementationOnce(async (items: Array<{ label: string }>) => items.find(({ label }) => label === "重新授权"));
    const context = { subscriptions: [] as { dispose(): void }[] };
    registerCommands(context as never, manager, store, undefined as never, vi.fn(), async () => ({ kind: "connected", profiles: await manager.listProfiles(), activeProfileId: profile.profile.id }));

    await vscodeWindow.registeredCommands.get("netsuiteMcp.statusBarClick")?.();

    expect(authorize).toHaveBeenCalledWith(profile.profile.id);
  });

  it("shows all real environments in the switch picker and labels the active one", async () => {
    const { store, manager } = await workspace();
    const active = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox", clientId: "active-client" });
    await store.createEnvironment({ accountId: "7654321", environmentType: "production", clientId: "other-client" });
    await store.markVerified(active.profile.id);
    vi.spyOn(manager, "getActiveProfileId").mockReturnValue(active.profile.id);
    vi.spyOn(manager, "isConnected").mockImplementation((id) => id === active.profile.id);
    const result = { environment: active.environment, profile: active.profile, health: { accountId: "7654321-sb1", profileId: active.profile.id, initialized: true, listedTools: true } };
    const connect = vi.spyOn(manager, "connectOrSwitch").mockResolvedValue(result);
    const calls: Array<{ items: Array<{ label: string; description?: string; action?: () => Promise<void>; summary?: { profile: { id: string } } }>; options?: { title?: string } }> = [];
    vscodeWindow.showQuickPick.mockImplementation(async (items: typeof calls[number]["items"], options: typeof calls[number]["options"]) => {
      calls.push({ items, options });
      if (calls.length === 1) return items.find(({ label }) => label === "切换环境");
      if (calls.length === 2) return items.find(({ summary }) => summary?.profile.id === active.profile.id);
      return undefined;
    });
    const context = { subscriptions: [] as { dispose(): void }[] };
    registerCommands(context as never, manager, store, undefined as never, vi.fn(), async () => ({ kind: "connected", profiles: await manager.listProfiles(), activeProfileId: active.profile.id }));

    await vscodeWindow.registeredCommands.get("netsuiteMcp.statusBarClick")?.();

    expect(calls[1].options?.title).toBe("选择要启动的 NetSuite 连接");
    expect(calls[1].items).toHaveLength(2);
    expect(calls[1].items.find(({ summary }) => summary?.profile.id === active.profile.id)?.description).toContain("connected");
    expect(connect).toHaveBeenCalledWith(active.profile.id);
  });

  it("shows an informational message instead of switching when only one real environment exists", async () => {
    const { store, manager } = await workspace();
    const active = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox", clientId: "active-client" });
    await store.markVerified(active.profile.id);
    vi.spyOn(manager, "getActiveProfileId").mockReturnValue(active.profile.id);
    vi.spyOn(manager, "isConnected").mockReturnValue(true);
    vscodeWindow.showQuickPick.mockImplementationOnce(async (items: Array<{ label: string }>) => items.find(({ label }) => label === "切换环境"));
    const context = { subscriptions: [] as { dispose(): void }[] };
    registerCommands(context as never, manager, store, undefined as never, vi.fn(), async () => ({ kind: "connected", profiles: await manager.listProfiles(), activeProfileId: active.profile.id }));

    await vscodeWindow.registeredCommands.get("netsuiteMcp.statusBarClick")?.();

    expect(vscodeWindow.showQuickPick).toHaveBeenCalledOnce();
    expect(vscodeWindow.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining("当前仅有一个真实"));
  });

  it("prompts for Client ID when switching to a draft environment", async () => {
    const { store, manager } = await workspace();
    const active = await store.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox", clientId: "active-client" });
    const draft = await store.createDraftProfile("7654321-sb2", "sandbox");
    await store.markVerified(active.profile.id);
    vi.spyOn(manager, "getActiveProfileId").mockReturnValue(active.profile.id);
    vi.spyOn(manager, "isConnected").mockImplementation((id) => id === active.profile.id);
    const connect = vi.spyOn(manager, "connectOrSwitch").mockResolvedValue({
      environment: draft.environment,
      profile: { ...draft.profile, status: "registered", clientId: "draft-client" },
      health: { accountId: "7654321-sb2", profileId: draft.profile.id, initialized: true, listedTools: true }
    });
    vscodeWindow.showQuickPick
      .mockImplementationOnce((items: Array<{ label: string }>) => Promise.resolve(items.find(({ label }) => label === "切换环境")))
      .mockImplementationOnce((items: Array<{ summary?: { profile: { id: string } } }>) => Promise.resolve(items.find(({ summary }) => summary?.profile.id === draft.profile.id)));
    const { input, accept } = clientIdInput();
    const context = { subscriptions: [] as { dispose(): void }[] };
    registerCommands(context as never, manager, store, undefined as never, vi.fn(), async () => ({ kind: "connected", profiles: await manager.listProfiles(), activeProfileId: active.profile.id }));
    const running = vscodeWindow.registeredCommands.get("netsuiteMcp.statusBarClick")?.();
    await vi.waitFor(() => expect(input.show).toHaveBeenCalledOnce());
    input.value = "draft-client";
    accept();
    await running;

    expect(connect).toHaveBeenCalledWith(draft.profile.id);
  });

  it("keeps production connection behind its modal confirmation", async () => {
    const { manager } = await workspace();
    const production = await manager.createEnvironment({ accountId: "7654321", environmentType: "production", clientId: "production-client" });
    const connect = vi.spyOn(manager, "connectOrSwitch");
    vscodeWindow.showWarningMessage.mockResolvedValueOnce(undefined);

    await connectProfile(manager, production.profile, vi.fn());

    expect(vscodeWindow.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("production"), { modal: true }, "确认生产环境");
    expect(connect).not.toHaveBeenCalled();
  });

  it("routes startConnection to environment creation when only a placeholder profile exists", async () => {
    const { store, manager } = await workspace();
    await store.createDraftProfile("YOUR_NETSUITE_ACCOUNT_ID", "sandbox");
    vscodeWindow.showInputBox.mockResolvedValueOnce(undefined);
    const context = { subscriptions: [] as { dispose(): void }[] };
    registerCommands(context as never, manager, store, undefined as never, vi.fn(async () => {}), vi.fn());

    await vscodeWindow.registeredCommands.get("netsuiteMcp.startConnection")?.();

    expect(vscodeWindow.showInputBox).toHaveBeenCalledOnce();
    expect(vscodeWindow.createInputBox).not.toHaveBeenCalled();
  });

  it("shows an informational message when environment.json is missing", async () => {
    const { store } = await workspace();

    await openEnvironmentFile(store);

    expect(vscodeWindow.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining(store.paths.environmentFile));
  });

  it("ignores a separator click in the environment manager", async () => {
    const { manager } = await workspace();
    vscodeWindow.showQuickPick.mockResolvedValueOnce({ action: "separator" }).mockResolvedValueOnce(undefined);

    await openEnvironmentManager(manager, vi.fn(async () => {}));

    expect(vscodeWindow.showQuickPick).toHaveBeenCalledTimes(2);
  });

  it("validates the Account ID in the edit prompt before updating the environment", async () => {
    const { manager } = await workspace();
    await manager.createEnvironment({ accountId: "7654321-sb1", environmentType: "sandbox" });
    const [summary] = await manager.listProfiles();
    vscodeWindow.showQuickPick
      .mockResolvedValueOnce({ action: "profile", summary })
      .mockResolvedValueOnce({ action: "account" })
      .mockResolvedValueOnce(undefined);
    vscodeWindow.showInputBox.mockResolvedValueOnce(undefined);

    await openEnvironmentManager(manager, vi.fn());

    const options = vscodeWindow.showInputBox.mock.calls[0][0] as InputBoxOptions & Required<Pick<InputBoxOptions, "validateInput">>;
    expect(options.title).toBe("编辑 Account ID");
    for (const input of ["7654321", "7654321-sb1", "7654321_SB2"]) {
      expect(await options.validateInput(input)).toBeUndefined();
    }
    for (const input of ["7654321-sb", "7654321-sb0", "7654321-rp", "7654321-foo"]) {
      expect(await options.validateInput(input)).toMatch(/1234567.*1234567-sb1/);
    }
  });

  it("requires confirmation before clearing verified credentials on a Client ID edit", async () => {
    const { store, manager } = await workspace();
    const created = await manager.createEnvironment({ accountId: "1234567", environmentType: "sandbox", clientId: "old-client" });
    await store.markVerified(created.profile.id);
    const summaries = await manager.listProfiles();
    const { input, accept } = clientIdInput();
    vscodeWindow.showQuickPick
      .mockResolvedValueOnce({ action: "profile", summary: summaries[0] })
      .mockResolvedValueOnce({ action: "client" })
      .mockResolvedValueOnce(undefined);
    vscodeWindow.showWarningMessage.mockResolvedValueOnce(undefined);
    const update = vi.spyOn(manager, "updateEnvironment");

    const flow = openEnvironmentManager(manager, vi.fn(async () => {}));
    await vi.waitFor(() => expect(input.show).toHaveBeenCalledOnce());
    input.value = "new-client";
    accept();
    await flow;

    expect(vscodeWindow.showWarningMessage).toHaveBeenCalledWith(expect.any(String), { modal: true }, "继续");
    expect(update).not.toHaveBeenCalled();
    expect((await store.reload()).environments["1234567"].profiles[0]).toMatchObject({
      clientId: "old-client",
      status: "verified"
    });
  });
});

function clientIdInput() {
  const events = new EventEmitter();
  const initial: Pick<InputBox, "value" | "validationMessage"> = { value: "", validationMessage: undefined };
  const input = {
    ...initial,
    onDidAccept: (listener: () => void) => events.on("accept", listener),
    onDidHide: (listener: () => void) => events.on("hide", listener),
    onDidChangeValue: vi.fn(),
    onDidTriggerButton: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(() => { events.emit("hide"); }),
    dispose: vi.fn()
  };
  vscodeWindow.createInputBox.mockReturnValue(input);
  return { input, accept: () => events.emit("accept") };
}

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "netsuite-environment-flows-"));
  roots.push(root);
  const store = new EnvironmentStore(root);
  const oauth = new OAuthClient();
  const ports = new PortManager(store, undefined, () => 54021, async () => true);
  const proxy = new McpProxy(oauth, async () => undefined, new RedactedLogger(root));
  return { store, manager: new ProfileManager(store, oauth, new HealthCheckService(oauth), ports, proxy) };
}

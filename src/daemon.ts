import { watchFile, unwatchFile } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, basename } from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { EnvironmentStore, CreateEnvironmentInput } from "./config/environment-store";
import { McpConfigWriter } from "./config/mcp-config-writer";
import { AgentTarget, NetSuiteMcpError } from "./domain/types";
import { OAuthClient } from "./net/oauth-client";
import { isPlaceholderAccountId } from "./net/endpoints";
import { HealthCheckService } from "./services/health-check";
import { PortManager } from "./services/port-manager";
import { ProfileManager, sessionSnapshot } from "./services/profile-manager";
import { RedactedLogger } from "./services/redacted-logger";
import { McpProxy } from "./transport/mcp-proxy";
import { ActiveProfileState } from "./services/active-profile-store";
import { atomicWriteFile, readTextIfExists } from "./util/files";
import { protocol, Status, workspace } from "./control";
import { History, WindowsSecrets, serve } from "./windows";

function check(valid: unknown, message = "控制参数无效"): asserts valid {
  if (!valid) throw new NetSuiteMcpError("control-invalid", message);
}

function publicMessage(error: NetSuiteMcpError) {
  // These messages include an absolute path or unvalidated user input.
  switch (error.code) {
    case "invalid-suiteapp-id": return "无效的 SuiteApp applicationId，请检查输入。";
    case "mcp-config-symlink": return "Agent 配置是链接，无法安全写入。";
    case "invalid-mcp-config": return "Agent 配置格式无效，请检查 JSONC 或 TOML 结构。";
    case "mcp-config-tracked": return "Agent 配置已被 Git 跟踪，扩展不会改写可能共享的配置。";
    case "git-check-failed": return "无法核实 Agent 配置的 Git 状态，未改动文件。";
    default: return error.message;
  }
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(v => typeof v === "string");
}

function environment(value: unknown): Partial<CreateEnvironmentInput> {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(Object.entries(value).every(([k,v]) =>
    k === "environmentType" ? v === "sandbox" || v === "production" :
    k === "replaceEmptyPlaceholder" ? typeof v === "boolean" :
    ["accountId","clientId"].includes(k) && typeof v === "string"));
  return value;
}

async function browser(url: string) {
  check(new URL(url).protocol === "https:");
  const child = spawn(join(process.env.SystemRoot!, "System32/rundll32.exe"), ["url.dll,FileProtocolHandler", url],
    { windowsHide: true, stdio: "ignore" });
  await once(child, "spawn");
  return true;
}

export function daemon(rootPath: string) {
  const { root, key, name } = workspace(rootPath);
  const base = join(process.env.LOCALAPPDATA!, "NetSuiteMcp");
  const directory = join(base, key);
  const activeFile = join(directory, "active.json");
  const history = new History(join(base, "history"));
  const activeStore = {
    get: async (): Promise<ActiveProfileState> => JSON.parse(await readTextIfExists(activeFile) ?? "{}"),
    update: async (state: ActiveProfileState) => atomicWriteFile(activeFile, JSON.stringify(state))
  };
  const store = new EnvironmentStore(root);
  const logger = new RedactedLogger(store.paths.logsDirectory);
  const bindings = new Map<string,string>();
  const secrets = new WindowsSecrets(join(directory, "secrets"), id => {
    const binding = bindings.get(id);
    check(binding);
    return binding;
  });
  const oauth = new OAuthClient(fetch, secrets, logger);
  const ports = new PortManager(store, history);
  const writer = new McpConfigWriter(root);
  const proxy: McpProxy = new McpProxy(oauth, async id => {
    const route = await manager.resolveProxyRoute(id);
    const state = await store.getState();
    if (!route || proxy.getUrl(id) !== `http://127.0.0.1:${state.listener.port}/${id}/mcp`) return undefined;
    return route;
  }, logger);
  const manager: ProfileManager = new ProfileManager(store, oauth, new HealthCheckService(oauth, fetch, logger),
    ports, proxy, writer, history, logger, activeStore);
  let revision = 0;
  let stopping = false;
  let failure = false;
  let connection: { action: string; profileId: string; id: string; result: Promise<unknown> } | undefined;
  const events = new EventEmitter();
  function notify() {
    revision++;
    events.emit("change");
  }
  let tail = Promise.resolve();
  function serial<T>(task: () => Promise<T>) {
    const result = tail.then(task);
    tail = result.then(notify, notify);
    return result;
  }

  async function sync() {
    try {
      const state = await store.reload();
      if (proxy.isListening() && proxy.getAuthorizationCallbackUrl() !==
          `http://127.0.0.1:${state.listener.port}/oauth/callback`) await manager.disconnect();
      await manager.syncWithDiskState();
      failure = false;
    } catch (error) {
      failure = true;
      await manager.disconnect();
      throw error;
    }
  }

  async function status(): Promise<Status> {
    const profiles = await manager.listProfiles();
    const id = manager.getActiveProfileId();
    const active = id && manager.isConnected(id) && proxy.isListening() ? id : undefined;
    return { revision, profiles, pid: process.pid, listening: proxy.isListening(), active,
      url: active ? proxy.getUrl(active) : undefined,
      authorizationId: oauth.hasPendingAuthorizations() ? connection?.id : undefined,
      state: oauth.hasPendingAuthorizations() ? "authorizing" : active ? "connected" :
        failure ? "error" : id ? "login-required" : "disconnected",
      warning: [active && oauth.unsaved.has(active) && "凭据未能安全保存，重启需登录",
        manager.configWarning && "Agent 配置刷新失败，请修复配置并重连"].filter(Boolean).join(" ") || undefined };
  }

  async function command(action: string, args: unknown[]) {
    const [id, input, legacy] = args;
    if (action === "stop" || action === "disconnect") {
      try {
        await manager.disconnect();
        failure = false;
      } finally {
        if (action === "stop") {
          unwatchFile(store.paths.environmentFile);
          setTimeout(() => process.exit(0), 300);
        }
      }
      return;
    }
    check(!stopping, "后台正在停止");
    if (action === "backupAndResetCorruptedEnvironment") {
      const result = await manager.backupAndResetCorruptedEnvironment();
      failure = false;
      return { backupPath: result.backupPath && basename(result.backupPath) };
    }
    if (action === "import") {
      check(Array.isArray(id) && id.every(v => typeof v === "number") && strings(input));
      const marker = join(directory, "imported");
      if (await readTextIfExists(marker) === undefined) {
        await history.mergeAllocatedPorts(id);
        await history.addSuiteApps(input);
        if (await readTextIfExists(activeFile) === undefined && legacy && typeof legacy === "object") {
          const old = legacy as ActiveProfileState;
          await activeStore.update(old.disconnected ? { disconnected: true } :
            { activeProfileId: typeof old.activeProfileId === "string" ? old.activeProfileId : undefined });
        }
        await atomicWriteFile(marker, "1");
      }
      return;
    }
    await sync();
    const profiles = await manager.listProfiles();
    const state = await store.getState();
    for (const {profile, environment} of profiles) {
      if (isPlaceholderAccountId(environment.accountId)) continue;
      const { accountId, clientId } = sessionSnapshot(environment, profile);
      bindings.set(profile.id, JSON.stringify([state.workspaceId, accountId, clientId]));
    }
    switch (action) {
      case "getToolsConfig": return manager.getToolsConfig();
      case "getRedirectUri": return manager.getRedirectUri();
      case "listSuiteAppCandidates": return manager.listSuiteAppCandidates();
      case "createEnvironment": {
        const data = environment(id);
        check(data.accountId && data.environmentType);
        return manager.createEnvironment({ ...data, accountId: data.accountId, environmentType: data.environmentType });
      }
      case "install":
      case "clean": {
        check(strings(input) && input.every(v => ["vscode","claude-code","cline","codex","antigravity"].includes(v)));
        const targets = input as AgentTarget[];
        if (action === "clean") return writer.removeAllManaged(targets);
        check(typeof id === "string" && manager.isConnected(id), "请先连接目标档案");
        const server = await writer.install(targets, state.workspaceId, await manager.getMcpUrl(id));
        return { name: server.name };
      }
    }
    check(typeof id === "string" && id.length);
    const matches = profiles.filter(p => p.profile.id === id);
    check(matches.length === 1, "档案不存在或不唯一");
    const target = matches[0];
    if (["previewAllTools","switchToAllTools","resetToolsConfig","addSuiteApps","removeSuiteApps"].includes(action)) {
      check(manager.isConnected(id), "当前档案已变化，请刷新后重试");
    }
    switch (action) {
      case "previewEnvironmentUpdate": return manager.previewEnvironmentUpdate(id, environment(input));
      case "updateEnvironment": return manager.updateEnvironment(id, environment(input));
      case "deleteEnvironment": return manager.deleteEnvironment(id);
      case "previewAllTools": return manager.previewAllTools(id);
      case "switchToAllTools": return manager.switchToAllTools(id);
      case "resetToolsConfig": return manager.resetToolsConfig(id);
      case "addSuiteApps":
        check(strings(input) || typeof input === "string");
        return manager.addSuiteApps(id, input);
      case "removeSuiteApps":
        check(strings(input));
        return manager.removeSuiteApps(id, input);
      case "start":
      case "switch":
      case "authorize": {
        check(!isPlaceholderAccountId(target.environment.accountId) && target.profile.clientId?.trim(), "请先配置账号与 Public Client ID");
        const current = manager.getActiveProfileId();
        check(action !== "start" || !current || !manager.isConnected(current) || current === id, "已连接其他环境，请使用 switch");
        check(state.toolsMode === "all" || state.SuiteApps.length, "没有工具目标，请先配置 SuiteApps");
        try {
          await manager.prepareAuthorizationCallback();
          await ports.synchronizeAllocatedPorts();
          const result = action === "authorize" ? await manager.authorizeAndVerify(id, browser) :
            await manager.connectOrSwitch(id, browser);
          await sync();
          check(manager.isConnected(id), "配置已变更，请重试");
          return result;
        } catch (error) {
          await sync();
          failure = !(error instanceof NetSuiteMcpError && error.code === "authorization-cancelled");
          throw error;
        }
      }
      default: throw new NetSuiteMcpError("unknown", "未知控制操作");
    }
  }

  async function dispatch(request: unknown) {
    check(request && typeof request === "object");
    const message = request as Record<string, unknown>;
    check(message.protocol === protocol && message.key === key, "版本或工作区不匹配");
    const { action, args } = message;
    check(typeof action === "string" && Array.isArray(args));
    if (stopping) throw new NetSuiteMcpError("daemon-stopping", "后台正在停止");
    if (action === "hello") return;
    if (action === "watch" && args[0] === revision) {
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); events.off("change", finish); resolve(); };
        const timer = setTimeout(finish, 1000);
        events.once("change", finish);
      });
    }
    if (action === "watch" || action === "status") return status();
    if (action === "profiles") return manager.listProfiles();
    // Cancellation must bypass the queue held by the browser wait.
    if (action === "cancelAuthorization") {
      if (connection && args[0] === connection.id && oauth.hasPendingAuthorizations()) {
        oauth.cancelAuthorization(connection.profileId);
        try { await connection.result; }
        catch (error) {
          if (!(error instanceof NetSuiteMcpError && error.code === "authorization-cancelled")) throw error;
        }
      }
      return;
    }
    if (["start", "switch", "authorize"].includes(action)) {
      const [profileId] = args;
      check(typeof profileId === "string");
      if (connection) {
        if (action === "start" && connection.action === action && connection.profileId === profileId) return connection.result;
        throw new NetSuiteMcpError("connection-busy", "已有连接操作正在进行，请等待完成或取消当前授权。");
      }
      const result = serial(() => command(action, args));
      connection = { action, profileId, id: randomUUID(), result };
      try { return await result; }
      finally { connection = undefined; }
    }
    if (action === "stop") stopping = true;
    if ((action === "stop" || action === "disconnect") && oauth.hasPendingAuthorizations()) await oauth.clear();
    return serial(() => command(action, args));
  }

  const header = { protocol, key };
  serve(name, header, async request => {
    try {
      return { ...header, result: await dispatch(request) };
    } catch (error) {
      const code = error instanceof NetSuiteMcpError ? error.code : "daemon-error";
      const message = error instanceof NetSuiteMcpError ? publicMessage(error) : "后台操作失败，请检查配置和诊断日志";
      return { ...header, code, error: message };
    }
  }, () => watchFile(store.paths.environmentFile, { interval: 300 }, () => {
    if (!stopping) void serial(sync).catch(() => { /* status reports configuration failure */ });
  }));
}

if (require.main === module) daemon(process.argv[2]);

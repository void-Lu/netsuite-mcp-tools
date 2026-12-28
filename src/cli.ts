#!/usr/bin/env node
import { parseArgs } from "node:util";
import { Control, Offline } from "./control";
import { EnvironmentStore } from "./config/environment-store";
import { normalizeAccountId, parseSuiteAppInput, validatePublicClientId } from "./net/endpoints";
import { AgentTarget, NetSuiteMcpError } from "./domain/types";

const clients: Record<string, AgentTarget> = {
  copilot: "vscode", claude: "claude-code", codex: "codex", cline: "cline", antigravity: "antigravity"
};
const commands: Record<string, string[]> = {
  status: [], profiles: [], disconnect: [], stop: [], "redirect-uri": [], candidates: [], tools: [],
  start: ["profile"], switch: ["profile"], authorize: ["profile"], preview: ["profile"],
  all: ["profile"], reset: ["profile"], create: ["account", "type", "client-id"],
  update: ["profile", "account", "type", "client-id", "yes"], delete: ["profile", "yes"],
  "backup-reset": ["yes"], add: ["profile", "apps"], remove: ["profile", "apps"],
  install: ["profile", "client"], clean: ["client"]
};

function usage() {
  console.error("netsuite-mcp " + Object.keys(commands).join("|") + " [--workspace DIR] [--profile ID]");
  console.error("create --account ID --type sandbox|production [--client-id ID]；update 默认预览，追加 --yes 应用；delete / backup-reset 需要 --yes；add / remove --apps ID,...；install / clean --client copilot|claude|codex|cline|antigravity|all");
  process.exitCode = 2;
}

async function main() {
  let parsed, apps, accountId, clientId;
  try {
    parsed = parseArgs({ allowPositionals: true, tokens: true,
      options: { account: { type: "string" }, type: { type: "string" }, "client-id": { type: "string" },
        apps: { type: "string" }, client: { type: "string" }, yes: { type: "boolean" }, workspace: { type: "string" }, profile: { type: "string" } } });
    const { values, tokens } = parsed;
    const options = tokens.filter(token => token.kind === "option");
    if (options.length !== Object.keys(values).length || tokens.some(token => token.kind === "option-terminator") ||
        Object.entries(values).some(([key, value]) => typeof value === "string" &&
          ((!value.trim() && key !== "client-id") || value.startsWith("-")))) return usage();
    if (values.account !== undefined) accountId = normalizeAccountId(values.account);
    if (values.apps !== undefined) apps = parseSuiteAppInput(values.apps);
    if (values["client-id"] !== undefined) clientId = validatePublicClientId(values["client-id"]);
  } catch { return usage(); }
  const { positionals, values } = parsed;
  const [action] = positionals;
  const id = values.profile;
  const { type: environmentType, client, yes } = values;
  if (positionals.length !== 1 || !Object.hasOwn(commands, action)) return usage();
  const allowed = commands[action];
  if (Object.keys(values).some(key => key !== "workspace" && !allowed.includes(key)) ||
      (allowed.includes("profile") && !id) || (allowed.includes("apps") && !apps) ||
      (allowed.includes("client") && (!client || (client !== "all" && !Object.hasOwn(clients, client)))) ||
      (environmentType !== undefined && !["sandbox", "production"].includes(environmentType)) ||
      (action === "create" && (!accountId || !environmentType)) ||
      (action === "update" && !accountId && !environmentType && clientId === undefined) ||
      ((action === "delete" || action === "backup-reset") && !yes)) return usage();
  const control = new Control(values.workspace ?? process.cwd());
  if (action === "profiles" || action === "status") {
    const status = await control.status().catch(async error => {
      if (!(error instanceof Offline)) throw error;
      const state = action === "profiles" ? await new EnvironmentStore(control.location.root).load() : undefined;
      return { state: "offline", listening: false, profiles: Object.values(state?.environments ?? {})
        .flatMap(environment => environment.profiles.map(profile => ({ environment, profile }))) };
    });
    const { profiles, ...summary } = status;
    return action === "status" ? summary : { ...summary, profiles: profiles.map(({ profile, environment }) =>
      ({ id: profile.id, account: environment.accountId, type: environment.environmentType, status: profile.status })) };
  }
  if (action === "disconnect" || action === "stop") {
    await control.request(action);
    return { state: action === "stop" ? "stopped" : "disconnected" };
  }
  await control.ensure();
  const patch = { accountId, environmentType, clientId };
  switch (action) {
    case "create": {
      const { profile, redirectUri } = await control.request<{ profile: { id: string }; redirectUri: string }>("createEnvironment", patch);
      return { id: profile.id, redirectUri };
    }
    case "update": {
      if (!yes) {
        const impact = await control.request<{ willInvalidateCredentials: boolean; isActiveSession: boolean; wasVerified: boolean }>("previewEnvironmentUpdate", id, patch);
        return { applied: false, ...impact, hint: impact.willInvalidateCredentials ?
          "将清除凭据并断开该档案的活动连接，追加 --yes 确认" : "追加 --yes 应用" };
      }
      const { credentialsInvalidated, changedFields } = await control.request<{ credentialsInvalidated: boolean; changedFields: string[] }>("updateEnvironment", id, patch);
      return { applied: true, credentialsInvalidated, changedFields };
    }
    case "delete":
      await control.request("deleteEnvironment", id);
      return { deleted: true };
    case "backup-reset": return control.request("backupAndResetCorruptedEnvironment");
    case "redirect-uri": return { redirectUri: await control.request("getRedirectUri") };
    case "tools": return control.request("getToolsConfig");
    case "candidates": return control.request("listSuiteAppCandidates");
    case "add": return control.request("addSuiteApps", id, apps);
    case "remove": return control.request("removeSuiteApps", id, apps);
    case "install":
    case "clean": {
      const targets = client === "all" ? Object.values(clients) : [clients[client!]];
      await control.request(action, id, targets);
      return { action, client };
    }
  }
  if (action === "start" || action === "switch" || action === "authorize") {
    await control.request(action, id);
    const { active, state, url, warning } = await control.status();
    if (active !== id || !url) throw new NetSuiteMcpError("inactive", "目标连接尚未就绪");
    return { active, state, url, warning };
  }
  return control.request(action === "preview" ? "previewAllTools" : action === "all" ? "switchToAllTools" : "resetToolsConfig", id);
}

main().then(value => { if (value !== undefined) console.log(JSON.stringify(value)); }).catch(error => {
  console.error(error instanceof NetSuiteMcpError || error instanceof Offline ? error.message :
    error instanceof Error && /^(后台|无法启动|仅支持)/.test(error.message) ? error.message : "请检查工作区、参数和后台状态");
  process.exitCode = 1;
});

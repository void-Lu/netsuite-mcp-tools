#!/usr/bin/env node
import { parseArgs } from "node:util";
import { Control, Offline } from "./control";
import { EnvironmentStore } from "./config/environment-store";
import { NetSuiteMcpError } from "./domain/types";

function usage() {
  console.error("netsuite-mcp status|profiles|start|switch|disconnect|stop|preview|all|reset [--workspace DIR] [--profile ID]");
  process.exitCode = 2;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true,
      options: { workspace: { type: "string" }, profile: { type: "string" } } });
  } catch { return usage(); }
  const { positionals, values } = parsed;
  const [action] = positionals;
  const id = values.profile;
  const needsProfile = ["start", "switch", "preview", "all", "reset"].includes(action);
  if (positionals.length !== 1 || (needsProfile ? !id : !["status", "profiles", "disconnect", "stop"].includes(action))) {
    return usage();
  }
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
  if (action === "start" || action === "switch") {
    await control.ensure();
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

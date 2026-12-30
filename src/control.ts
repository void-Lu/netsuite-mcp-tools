import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { NetSuiteMcpError } from "./domain/types";
import type { ProfileManager, ProfileSummary } from "./services/profile-manager";

export const protocol = 1;
export interface Status {
  state: "offline" | "disconnected" | "authorizing" | "connected" | "login-required" | "error";
  listening: boolean;
  active?: string;
  url?: string;
  warning?: string;
  pid?: number;
  revision?: number;
  authorizationId?: string;
  profiles: ProfileSummary[];
}

export function workspace(path: string) {
  const root = realpathSync.native(path);
  if (process.platform !== "win32" || !/^[A-Za-z]:\\/.test(root) || !statSync(root).isDirectory()) {
    throw new Error("仅支持 Windows 本机单文件夹");
  }
  const key = createHash("sha256").update(homedir().toLowerCase() + "\0" + root.toLowerCase()).digest("hex");
  return { root, key, name: "netsuite-" + key };
}

export type UiManager = Pick<ProfileManager,
  "getActiveProfileId" | "isConnected" | "listProfiles" | "getToolsConfig" | "previewAllTools" |
  "switchToAllTools" | "listSuiteAppCandidates" | "addSuiteApps" | "removeSuiteApps" | "resetToolsConfig" |
  "getRedirectUri" | "createEnvironment" | "previewEnvironmentUpdate" | "updateEnvironment" |
  "deleteEnvironment" | "disconnect" | "backupAndResetCorruptedEnvironment"> & {
    connectOrSwitch(id: string): ReturnType<ProfileManager["connectOrSwitch"]>;
    authorizeAndVerify(id: string): ReturnType<ProfileManager["authorizeAndVerify"]>;
  };

export class Offline extends Error {
  constructor() { super("后台未运行，请启动连接"); }
}

export class Control {
  readonly location;
  constructor(root: string, private entry = join(__dirname, "daemon.js"), private node = process.execPath) {
    this.location = workspace(root);
  }

  async request<T>(action: string, ...args: unknown[]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.exchange<T>(action, args); }
      catch (error) {
        if (attempt >= 6 || !(error instanceof Error && "code" in error &&
            (error.code === "EBUSY" || error.code === "daemon-stopping"))) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  }

  private exchange<T>(action: string, args: unknown[]): Promise<T> {
    const { name, key } = this.location;
    return new Promise((resolve, reject) => {
      const socket = createConnection("\\\\.\\pipe\\" + name);
      const fail = () => { socket.destroy(); reject(new Error("后台连接中断，请检查版本及运行状态")); };
      socket.setTimeout(["start", "switch", "authorize"].includes(action) ? 660000 : 30000, fail);
      socket.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT" || e.code === "ECONNREFUSED") reject(new Offline());
        else if (e.code === "EBUSY" && e.syscall === "connect") reject(e);
        else fail();
      });
      socket.on("connect", () => socket.write(JSON.stringify({ protocol, key, action, args }) + "\n"));
      let data = "";
      socket.setEncoding("utf8").on("data", chunk => {
        data += chunk;
        if (data.length > 8_388_608) return fail();
        if (!data.endsWith("\n")) return;
        socket.destroy();
        try {
          const reply = JSON.parse(data);
          if (reply.protocol !== protocol || reply.key !== key) return reject(new Error("后台版本或工作区不匹配，请停止旧后台并配套升级"));
          if (reply.error) return reject(new NetSuiteMcpError(reply.code, reply.error));
          resolve(reply.result);
        } catch { fail(); }
      });
      socket.on("close", () => { if (!data.endsWith("\n")) fail(); });
    });
  }

  async ensure() {
    try { await this.request("hello"); return; }
    catch (error) { if (!(error instanceof Offline)) throw error; }
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const child = spawn(this.node, [this.entry, this.location.root], {
      cwd: homedir(), detached: true, windowsHide: true, stdio: "ignore", env
    });
    let failed = false;
    child.on("error", () => { failed = true; });
    child.unref();
    for (let i = 0; i < 100 && !failed; i++) {
      await delay(100);
      try { await this.request("hello"); return; }
      catch (error) { if (!(error instanceof Offline)) throw error; }
    }
    throw new Error("无法启动后台，请检查 Node、后台安装位置与 Windows PowerShell 权限");
  }

  status() { return this.request<Status>("status"); }

  subscribe(change: (status?: Status, error?: unknown) => void) {
    let disposed = false;
    const run = async () => {
      let last: Status | undefined;
      while (!disposed) {
        try {
          const current: Status = last ? await this.request("watch", last.revision) : await this.status();
          if (!disposed && (!last || JSON.stringify(current) !== JSON.stringify(last))) change(current);
          last = current;
        } catch (error) {
          last = undefined;
          if (!disposed) change(undefined, error);
          await delay(1500);
        }
      }
    };
    void run();
    return { dispose() { disposed = true; } };
  }
}

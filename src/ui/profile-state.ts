import { ConnectionProfile } from "../domain/types";

export function profileDisplayStatus(profile: ConnectionProfile, connected: boolean): string {
  return profile.status === "verified" && connected ? "connected" : profile.status;
}

export function connectedStatusTooltip(accountId: string): string {
  return `MCP 代理已在本机 loopback 地址运行。当前连接：${accountId}`;
}

import { describe, expect, it } from "vitest";
import { ConnectionProfile } from "../domain/types";
import { connectedStatusTooltip, profileDisplayStatus } from "../ui/profile-state";

describe("profile display status", () => {
  const profile = { id: "profile", status: "verified", createdAt: "now" } as ConnectionProfile;

  it("shows connected only for the active verified profile", () => {
    expect(profileDisplayStatus(profile, true)).toBe("connected");
    expect(profileDisplayStatus(profile, false)).toBe("verified");
    expect(profileDisplayStatus({ ...profile, status: "draft" }, true)).toBe("draft");
    expect(profileDisplayStatus({ ...profile, status: "registered" }, true)).toBe("registered");
  });

  it("includes the connected account in the status bar tooltip", () => {
    expect(connectedStatusTooltip("8030199-sb1"))
      .toBe("MCP 代理已在本机 loopback 地址运行。当前连接：8030199-sb1");
  });
});

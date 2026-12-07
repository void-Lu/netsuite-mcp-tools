import { describe, expect, it } from "vitest";
import { buildNetSuiteEndpoints, inferEnvironmentType, isPlaceholderAccountId, normalizeAccountId, normalizeSuiteAppId, parseSuiteAppInput, parseSuiteAppList, suggestedAccountIdPrefix, validatePublicClientId } from "../net/endpoints";

describe("NetSuite endpoint construction", () => {
  it("normalizes sandbox account ids without accepting a custom host", () => {
    expect(normalizeAccountId(" 9832121_SB1 ")).toBe("9832121-sb1");
    expect(buildNetSuiteEndpoints("9832121_SB1")).toEqual({
      accountId: "9832121-sb1",
      host: "9832121-sb1.suitetalk.api.netsuite.com",
      authorizationUrl: "https://9832121-sb1.app.netsuite.com/app/login/oauth2/authorize.nl",
      tokenUrl: "https://9832121-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token",
      mcpUrl: "https://9832121-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools",
      mcpTargets: [{ kind: "suiteapp", id: "com.netsuite.mcpstandardtools", url: "https://9832121-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools" }]
    });
  });

  it("rejects an account id that could inject an arbitrary host", () => {
    expect(() => normalizeAccountId("9832121.example.com")).toThrow("accountId");
    expect(() => normalizeAccountId("https://example.com")).toThrow("accountId");
  });

  it("uses the sandbox suffix only as an environment suggestion", () => {
    expect(inferEnvironmentType("9832121-sb2")).toBe("sandbox");
    expect(inferEnvironmentType("9832121")).toBe("production");
  });

  it("recognizes historical account placeholders but allows real IDs", () => {
    expect(isPlaceholderAccountId("YOUR_NETSUITE_ACCOUNT_ID")).toBe(true);
    expect(isPlaceholderAccountId("YOUR_PRODUCTION_ACCOUNT_ID")).toBe(true);
    expect(isPlaceholderAccountId("YOUR_NETSUITE_ACCOUNT_ID-sb1")).toBe(true);
    expect(isPlaceholderAccountId("1234567_SB1")).toBe(false);
  });

  it.each([
    ["8030199", "8030199-sb"],
    ["8030199-sb1", "8030199-sb"],
    ["8030199_SB2", "8030199-sb"],
    ["8030199-rp", "8030199-sb"],
    ["8030199-rp3", "8030199-sb"],
    ["YOUR_NETSUITE_ACCOUNT_ID", ""],
    ["not an account", ""]
  ])("suggests an account prefix for %s", (accountId, expected) => {
    expect(suggestedAccountIdPrefix(accountId)).toBe(expected);
  });

  it("validates public client IDs without echoing credential-like input", () => {
    expect(validatePublicClientId(" ")).toBe("");
    expect(validatePublicClientId("  abc123  ")).toBe("abc123");
    for (const value of ["with space", "line\nbreak", "control\u0000character", "https://example.test", "-----BEGIN PRIVATE KEY-----", "Bearer secret", "eyJabc.def.ghi", "a".repeat(257)]) {
      try { validatePublicClientId(value); throw new Error("expected invalid client ID"); }
      catch (error) {
        expect(error).toMatchObject({ code: "invalid-client-id" });
        expect((error as Error).message).not.toContain(value);
      }
    }
  });

  it("parses SuiteApp IDs and builds all, multiple, and empty targets", () => {
    expect(parseSuiteAppInput(" COM.Acme.Tools，com.acme.tools, com.other.app ")).toEqual(["com.acme.tools", "com.other.app"]);
    expect(buildNetSuiteEndpoints("9832121", { toolsMode: "all", suiteApps: ["com.keep.app"] }).mcpTargets).toEqual([
      { kind: "all", id: "all", url: "https://9832121.suitetalk.api.netsuite.com/services/mcp/v1/all" }
    ]);
    expect(buildNetSuiteEndpoints("9832121", { toolsMode: "suiteapps", suiteApps: ["com.a.one", "com.b.two"] }).mcpTargets).toHaveLength(2);
    expect(buildNetSuiteEndpoints("9832121", { toolsMode: "suiteapps", suiteApps: [] }).mcpTargets).toEqual([]);
  });

  it("normalizes SuiteApp ID arrays for picker selections", () => {
    expect(parseSuiteAppList([" COM.Acme.Tools ", "com.acme.tools", "com.other.app"])).toEqual(["com.acme.tools", "com.other.app"]);
    expect(() => parseSuiteAppList([])).toThrow("applicationId");
    expect(() => parseSuiteAppList(["com.safe.tools", "../escape"])).toThrow("applicationId");
  });

  it.each(["https://host/path", "com.foo../bar", "../escape", "single", "com.foo?x=1", "com.foo#x"])("rejects unsafe SuiteApp id %s", (id) => {
    expect(() => normalizeSuiteAppId(id)).toThrow("applicationId");
  });
});

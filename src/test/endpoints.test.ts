import { describe, expect, it } from "vitest";
import { buildNetSuiteEndpoints, inferEnvironmentType, isPlaceholderAccountId, normalizeAccountId, normalizeSuiteAppId, parseSuiteAppInput, parseSuiteAppList, suggestedAccountIdPrefix, validatePublicClientId } from "../net/endpoints";

describe("NetSuite endpoint construction", () => {
  it("normalizes sandbox account ids without accepting a custom host", () => {
    expect(normalizeAccountId(" 1234567_SB1 ")).toBe("1234567-sb1");
    expect(buildNetSuiteEndpoints("1234567_SB1")).toEqual({
      accountId: "1234567-sb1",
      host: "1234567-sb1.suitetalk.api.netsuite.com",
      authorizationUrl: "https://1234567-sb1.app.netsuite.com/app/login/oauth2/authorize.nl",
      tokenUrl: "https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token",
      mcpUrl: "https://1234567-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools",
      mcpTargets: [{ kind: "suiteapp", id: "com.netsuite.mcpstandardtools", url: "https://1234567-sb1.suitetalk.api.netsuite.com/services/mcp/v1/suiteapp/com.netsuite.mcpstandardtools" }]
    });
  });

  it.each([
    ["1234567", "1234567", "production"],
    ["1234567-sb1", "1234567-sb1", "sandbox"],
    ["1234567_SB2", "1234567-sb2", "sandbox"]
  ])("normalizes %s and infers its environment type", (input, normalized, environmentType) => {
    expect(normalizeAccountId(input)).toBe(normalized);
    expect(inferEnvironmentType(input)).toBe(environmentType);
  });

  it.each([
    "1234567-sb", "1234567-sb0", "1234567-sb01", "1234567-rp", "1234567-foo",
    "1234567-sb1-sb2", "1234567.example.com", "https://example.com"
  ])("rejects malformed Account ID %s with valid examples", (input) => {
    expect(() => normalizeAccountId(input)).toThrow(/1234567.*1234567-sb1/);
    expect(() => inferEnvironmentType(input)).toThrow(/1234567.*1234567-sb1/);
  });

  it("recognizes historical account placeholders but allows real IDs", () => {
    expect(isPlaceholderAccountId("YOUR_NETSUITE_ACCOUNT_ID")).toBe(true);
    expect(isPlaceholderAccountId("YOUR_PRODUCTION_ACCOUNT_ID")).toBe(true);
    expect(isPlaceholderAccountId("YOUR_NETSUITE_ACCOUNT_ID-sb1")).toBe(true);
    expect(isPlaceholderAccountId("YOUR_NETSUITE_ACCOUNT_ID-sb0")).toBe(false);
    expect(isPlaceholderAccountId("YOUR_NETSUITE_ACCOUNT_ID-sb01")).toBe(false);
    expect(isPlaceholderAccountId("1234567_SB1")).toBe(false);
  });

  it.each([
    ["7654321", "7654321-sb"],
    ["7654321-sb1", "7654321-sb"],
    ["7654321_SB2", "7654321-sb"],
    ["7654321-sb", ""],
    ["7654321-sb0", ""],
    ["7654321-rp", ""],
    ["7654321-foo", ""],
    ["YOUR_NETSUITE_ACCOUNT_ID", ""],
    ["YOUR_PRODUCTION_ACCOUNT_ID", ""],
    ["YOUR_NETSUITE_ACCOUNT_ID-sb1", ""],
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
    expect(buildNetSuiteEndpoints("1234567", { toolsMode: "all", suiteApps: ["com.keep.app"] }).mcpTargets).toEqual([
      { kind: "all", id: "all", url: "https://1234567.suitetalk.api.netsuite.com/services/mcp/v1/all" }
    ]);
    expect(buildNetSuiteEndpoints("1234567", { toolsMode: "suiteapps", suiteApps: ["com.a.one", "com.b.two"] }).mcpTargets).toHaveLength(2);
    expect(buildNetSuiteEndpoints("1234567", { toolsMode: "suiteapps", suiteApps: [] }).mcpTargets).toEqual([]);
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

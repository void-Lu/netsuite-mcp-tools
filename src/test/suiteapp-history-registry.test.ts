import { describe, expect, it } from "vitest";
import { normalizeKnownSuiteApps, parseKnownSuiteApps } from "../services/suiteapp-history-registry";

describe("SuiteApp history registry parsing", () => {
  it("normalizes comma-separated IDs and skips invalid and default entries", () => {
    expect(parseKnownSuiteApps(" COM.Acme.Tools，com.acme.tools,broken,com.netsuite.mcpstandardtools,com.other.app "))
      .toEqual(["com.acme.tools", "com.other.app"]);
    expect(normalizeKnownSuiteApps(["com.valid.one", "https://bad", "com.valid.one"])).toEqual(["com.valid.one"]);
  });
});

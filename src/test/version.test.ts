import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { EXTENSION_VERSION } from "../domain/version";

it("uses the package version at runtime", () => {
  const packageJson: { version: string } = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));
  expect(packageJson.version).toBe("0.4.1");
  expect(EXTENSION_VERSION).toBe(packageJson.version);
});

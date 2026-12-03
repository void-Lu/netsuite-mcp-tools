import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RedactedLogger } from "../services/redacted-logger";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("RedactedLogger", () => {
  it("serializes concurrent writes without losing or corrupting records", async () => {
    const root = await mkdtemp(join(tmpdir(), "netsuite-mcp-logger-"));
    roots.push(root);
    const logger = new RedactedLogger(root);
    await Promise.all(Array.from({ length: 20 }, (_, index) => logger.info("concurrent", { index })));
    const lines = (await readFile(join(root, "netsuite-mcp.log"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(20);
    expect(lines.map((line) => JSON.parse(line).index).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, index) => index));
  });
});

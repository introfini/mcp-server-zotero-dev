/**
 * Importing a tool module must not start the MCP server (#33).
 *
 * index.ts runs main() when it is imported, and main() puts a stdio server on
 * the process's stdin/stdout. A tool module that imports getRdpClient() from
 * there therefore cannot be loaded by a test without that server coming up.
 * The RDP session lives in src/rdp/session.ts, which has no side effects on
 * import; this checks every tool module, each loaded fresh.
 *
 * The modules are read from src/tools rather than listed, so a tool module
 * added later is checked without anyone remembering to add it here.
 *
 * main() writes "MCP Server Zotero Dev starting..." with console.error before
 * its first await, so a spy installed before the import sees it if it runs.
 * No Zotero is needed.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TOOLS_DIR = fileURLToPath(new URL("../src/tools/", import.meta.url));
const TOOL_MODULES = readdirSync(TOOLS_DIR)
  .filter((file) => file.endsWith(".ts"))
  .sort();

describe("importing a tool module does not start the MCP server (#33)", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("finds the tool modules", () => {
    // An empty directory read would turn the cases below into zero tests
    // and this describe into a silent pass.
    expect(TOOL_MODULES).toContain("execute.ts");
    expect(TOOL_MODULES).toContain("ping.ts");
  });

  for (const file of TOOL_MODULES) {
    it(`tools/${file}`, async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      await import(join(TOOLS_DIR, file));
      const started = errors.mock.calls.some((args) => String(args[0]).includes("MCP Server Zotero Dev starting"));
      expect(started).toBe(false);
    });
  }
});

describe("rdp/session", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("reads the configuration from the environment once, on first use", async () => {
    const saved = process.env.ZOTERO_RDP_PORT;
    process.env.ZOTERO_RDP_PORT = "6198";
    try {
      const { getConfig } = await import("../src/rdp/session.js");
      const first = getConfig();
      expect(first.rdp.port).toBe(6198);
      process.env.ZOTERO_RDP_PORT = "6199";
      expect(getConfig()).toBe(first);
    } finally {
      if (saved === undefined) delete process.env.ZOTERO_RDP_PORT;
      else process.env.ZOTERO_RDP_PORT = saved;
    }
  });

  it("disconnectRdpClient() is safe before any connection was made", async () => {
    const { disconnectRdpClient } = await import("../src/rdp/session.js");
    expect(() => disconnectRdpClient()).not.toThrow();
  });
});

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
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRdp, fakeCode } from "./fake-rdp.mjs";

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

  it("bounds zotero_execute_js's wait for the connection by its own timeout (#52)", async () => {
    // Accepts the TCP connection and never greets.
    const silent = createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const { portContext } = await import("../src/utils/targets.js");
    const { disconnectRdpClient } = await import("../src/rdp/session.js");
    const { handleExecuteJs } = await import("../src/tools/execute.js");
    const port = (silent.address() as AddressInfo).port;
    try {
      const t0 = Date.now();
      await expect(portContext.run(port, () => handleExecuteJs({ code: "1", timeout: 1 }))).rejects.toThrow(/Timed out waiting to connect.*within 1 s/);
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      disconnectRdpClient();
      silent.close();
    }
  });

  // Two scripted servers stand in for two Zotero instances. That is
  // sufficient: what is checked is which port a call's client dials.
  it("sends each call to the instance its port names, and keeps one client per port", async () => {
    const saved = process.env.ZOTERO_RDP_PORT;
    const [main, other] = [new FakeRdp(), new FakeRdp()];
    process.env.ZOTERO_RDP_PORT = String(await main.start());
    const otherPort = await other.start();
    const { getRdpClient, disconnectRdpClient } = await import("../src/rdp/session.js");
    const { portContext } = await import("../src/utils/targets.js");
    const evaluated = (fake: FakeRdp) =>
      fake.requests.filter((r) => r.type === "evaluateJSAsync").map((r) => JSON.parse(String(r.text)).value);
    const evaluate = async (value: string, delay: number) => (await getRdpClient()).evaluateJS(fakeCode(value, delay));
    try {
      // In flight at once, the slow one first; then each instance again.
      await Promise.all([
        portContext.run(otherPort, () => evaluate("other 1", 40)),
        evaluate("main 1", 0),
      ]);
      await evaluate("main 2", 0);
      await portContext.run(otherPort, () => evaluate("other 2", 0));

      expect(evaluated(main)).toEqual(["main 1", "main 2"]);
      expect(evaluated(other)).toEqual(["other 1", "other 2"]);
      expect([main.connections, other.connections]).toEqual([1, 1]);

      const clients = [await getRdpClient(), await portContext.run(otherPort, () => getRdpClient())];
      disconnectRdpClient();
      expect(clients.map((c) => c.isConnected())).toEqual([false, false]);
    } finally {
      disconnectRdpClient();
      await Promise.all([main.stop(), other.stop()]);
      if (saved === undefined) delete process.env.ZOTERO_RDP_PORT;
      else process.env.ZOTERO_RDP_PORT = saved;
    }
  });
});

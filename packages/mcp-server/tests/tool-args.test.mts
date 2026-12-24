/**
 * Tool arguments that reach code evaluated in Zotero.
 *
 * Handlers build JavaScript source around their arguments, and the SDK does
 * not check arguments against a tool's inputSchema, so an argument declared
 * as a number can arrive as any JSON value. A string spliced between quotes
 * kept its backslashes live (zotero_set_pref stored "C:\Users\x" as
 * "C:Usersx" and could not parse "C:\users"), and a "number" spliced raw ran
 * whatever text it held.
 *
 * The handlers run here against a stub session whose client records the code
 * it is asked to evaluate. A stub is sufficient: the defects are in the source
 * the handlers build, which is the same whoever evaluates it. Where the result
 * depends on how that source parses, it is run with `new Function` against
 * stand-ins for `Services` and `Zotero`, so the test sees what Zotero would
 * store. No Zotero needed.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ codes: [] as string[], reply: "{}" as unknown }));

vi.mock("../src/rdp/session.js", () => ({
  getRdpClient: async () => ({
    async evaluateJS(code: string) {
      session.codes.push(code);
      return { from: "stub", result: session.reply };
    },
    async gripToValueAsync(grip: unknown) {
      return grip;
    },
  }),
  getConfig: () => ({}),
  disconnectRdpClient: () => undefined,
}));

import { optionalEnum, optionalNumber } from "../src/tools/tool-args.js";
import { handleGetPref, handleSearchPrefs, handleSetPref } from "../src/tools/execute.js";
import { handleReadErrors, handleReadLogs } from "../src/tools/logs.js";
import { handleGetDomTree, handleGetStyles, handleInspectElement } from "../src/tools/inspect.js";
import { handleScreenshot } from "../src/tools/screenshot.js";
import { handleClickElement, handleSendKeys } from "../src/tools/interact.js";
import { handlePluginInstall } from "../src/tools/plugins.js";

const g = globalThis as Record<string, unknown>;
const INJECT = "globalThis.__injected = true";

beforeEach(() => {
  session.codes = [];
  session.reply = "{}";
  delete g.__injected;
});

type Call = [string, string, unknown?];

/** Run evaluated code against stand-ins that record every preference call. */
function runAgainstStubs(code: string): Call[] {
  const calls: Call[] = [];
  const prefs = {
    PREF_STRING: 32,
    PREF_INT: 64,
    PREF_BOOL: 128,
    getPrefType: (k: string) => (calls.push(["getPrefType", k]), 32),
    getStringPref: (k: string) => (calls.push(["getStringPref", k]), "v"),
    getIntPref: (k: string) => (calls.push(["getIntPref", k]), 1),
    getBoolPref: (k: string) => (calls.push(["getBoolPref", k]), true),
    setStringPref: (k: string, v: unknown) => void calls.push(["setStringPref", k, v]),
    setIntPref: (k: string, v: unknown) => void calls.push(["setIntPref", k, v]),
    setBoolPref: (k: string, v: unknown) => void calls.push(["setBoolPref", k, v]),
  };
  const Zotero = {
    Prefs: {
      get: (k: string) => void calls.push(["Zotero.Prefs.get", k]),
      set: (k: string, v: unknown) => void calls.push(["Zotero.Prefs.set", k, v]),
    },
  };
  new Function("Services", "Zotero", `return (${code});`)({ prefs }, Zotero);
  return calls;
}

describe("optionalNumber and optionalEnum", () => {
  it("passes numbers and numeric strings, and absent arguments as undefined", () => {
    expect(optionalNumber({ n: 3 }, "n")).toBe(3);
    expect(optionalNumber({ n: "42" }, "n", { integer: true })).toBe(42);
    expect(optionalNumber({}, "n")).toBeUndefined();
    expect(optionalNumber({ n: null }, "n")).toBeUndefined();
  });

  it("throws on anything else, naming the argument", () => {
    expect(() => optionalNumber({ windowId: `1; ${INJECT}` }, "windowId", { integer: true })).toThrow(
      /^Invalid windowId: expected an integer, got "1; globalThis/
    );
    expect(() => optionalNumber({ n: 1.5 }, "n", { integer: true })).toThrow(/expected an integer/);
    expect(() => optionalNumber({ n: " " }, "n")).toThrow(/expected a number/);
    expect(() => optionalNumber({ n: true }, "n")).toThrow(/expected a number/);
    expect(() => optionalNumber({ n: {} }, "n")).toThrow(/expected a number/);
  });

  it("passes listed values, falls back when absent, and throws otherwise", () => {
    const levels = ["all", "error"] as const;
    expect(optionalEnum({ level: "error" }, "level", levels, "all")).toBe("error");
    expect(optionalEnum({}, "level", levels, "all")).toBe("all");
    expect(optionalEnum({ level: "" }, "level", levels, "all")).toBe("all");
    expect(() => optionalEnum({ level: "x" }, "level", levels, "all")).toThrow(
      /^Invalid level: expected one of all, error, got "x"/
    );
    expect(() => optionalEnum({ level: 3 }, "level", levels, "all")).toThrow(/^Invalid level/);
  });
});

describe("zotero_set_pref stores exactly the value it was given", () => {
  it.each([
    ["a Windows path", "C:\\Users\\Jose\\Zotero"],
    ["a Windows path with \\u", "C:\\users\\jose\\zotero"],
    ["a literal backslash-n", "line1\\nline2"],
    ["quotes of both kinds", `it's "quoted"`],
    ["a backslash before a quote", `x\\"); ${INJECT}; //`],
    ["a line separator", "a\u2028b"],
  ])("%s", async (_label, value) => {
    await handleSetPref({ key: "extensions.test.value", value });
    expect(runAgainstStubs(session.codes[0])).toEqual([["setStringPref", "extensions.test.value", value]]);
    expect(g.__injected).toBeUndefined();
  });

  it("keeps a key holding a quote as the key", async () => {
    const key = `a"); ${INJECT}; ("`;
    await handleSetPref({ key, value: "v" });
    expect(runAgainstStubs(session.codes[0])).toEqual([["setStringPref", key, "v"]]);
    expect(g.__injected).toBeUndefined();
  });

  it("sets extensions.zotero.* through Zotero.Prefs, and numbers and booleans by type", async () => {
    await handleSetPref({ key: "extensions.zotero.dataDir", value: "C:\\Users\\Jose\\Zotero" });
    await handleSetPref({ key: "extensions.test.n", value: 3 });
    await handleSetPref({ key: "extensions.test.b", value: true });
    expect(session.codes.flatMap(runAgainstStubs)).toEqual([
      ["Zotero.Prefs.set", "dataDir", "C:\\Users\\Jose\\Zotero"],
      ["setIntPref", "extensions.test.n", 3],
      ["setBoolPref", "extensions.test.b", true],
    ]);
  });
});

describe("zotero_get_pref reads exactly the key it was given", () => {
  it("for a general preference", async () => {
    const key = `a\\"); ${INJECT}; ("`;
    await handleGetPref({ key });
    expect(runAgainstStubs(session.codes[0])).toEqual([
      ["getPrefType", key],
      ["getStringPref", key],
    ]);
    expect(g.__injected).toBeUndefined();
  });

  it("for extensions.zotero.*", async () => {
    await handleGetPref({ key: 'extensions.zotero.a"b\\c' });
    expect(runAgainstStubs(session.codes[0])).toEqual([["Zotero.Prefs.get", 'a"b\\c']]);
  });

  // Not about arguments: a missing preference reads as null, which RDP sends
  // as the grip {type: "null"}, and the tool printed that object.
  it("prints null for a preference that does not exist", async () => {
    session.reply = { type: "null" };
    const [content] = await handleGetPref({ key: "extensions.test.missing" });
    expect(content.text).toBe("extensions.test.missing = null");
  });
});

describe("numeric and enum arguments are checked before any code is built", () => {
  const bad = `1; ${INJECT}`;
  it.each([
    ["zotero_search_prefs limit", () => handleSearchPrefs({ limit: bad })],
    ["zotero_read_logs lines", () => handleReadLogs({ lines: bad })],
    ["zotero_read_logs level", () => handleReadLogs({ level: `info'] || ${INJECT} || ['` })],
    ["zotero_read_errors lines", () => handleReadErrors({ lines: bad })],
    ["zotero_inspect_element windowId", () => handleInspectElement({ selector: "x", windowId: bad })],
    ["zotero_inspect_element limit", () => handleInspectElement({ selector: "x", limit: bad })],
    ["zotero_get_dom_tree depth", () => handleGetDomTree({ depth: bad })],
    ["zotero_get_dom_tree windowId", () => handleGetDomTree({ windowId: bad })],
    ["zotero_get_styles windowId", () => handleGetStyles({ selector: "x", windowId: bad })],
    ["zotero_screenshot windowId", () => handleScreenshot({ target: "window", windowId: bad })],
    ["zotero_screenshot scale", () => handleScreenshot({ scale: bad })],
    ["zotero_click_element windowId", () => handleClickElement({ selector: "x", windowId: bad })],
    ["zotero_click_element index", () => handleClickElement({ selector: "x", index: bad })],
    ["zotero_send_keys windowId", () => handleSendKeys({ text: "x", windowId: bad })],
  ])("%s", async (_label, call) => {
    await expect(call()).rejects.toThrow(/^Invalid /);
    expect(session.codes).toEqual([]);
  });

  it("still takes a numeric string as its number", async () => {
    await handleSearchPrefs({ limit: "5" }).catch(() => undefined);
    await handleInspectElement({ selector: "x", windowId: "42" }).catch(() => undefined);
    expect(session.codes[0]).toContain("const limit = 5;");
    expect(session.codes[1]).toContain("outerWindowID === 42)");
  });

  it("splices the log level as a string literal", async () => {
    await handleReadLogs({ level: "error" }).catch(() => undefined);
    expect(session.codes.join("\n")).toContain('levelMatch["error"]');
  });
});

describe("a selector that matches nothing is reported as it was given", () => {
  const document = { querySelector: () => null };
  const Zotero = { getMainWindow: () => ({ document }) };

  describe.each([
    ["zotero_get_styles", (selector: string) => handleGetStyles({ selector })],
    ["zotero_screenshot", (selector: string) => handleScreenshot({ target: "element", selector })],
  ])("%s", (_tool, call) => {
    it.each([
      ["an attribute in double quotes", 'input[name="q"]'],
      ["an escaped character", "#a\\:b"],
      ["code after a quote", `#x" + (${INJECT}) + "`],
    ])("%s", async (_label, selector) => {
      // The stub's reply is not a real result, so the handler may throw on it.
      await call(selector).catch(() => undefined);
      const reply = await new Function("Zotero", `return (${session.codes[0].trim()});`)(Zotero);
      expect(JSON.parse(reply)).toEqual({ error: `Element not found: ${selector}` });
      expect(g.__injected).toBeUndefined();
    });
  });
});

describe("zotero_plugin_install hands Zotero a URL that names the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-xpi-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("percent-encodes #, % and spaces in the path", async () => {
    const path = join(dir, "bridge #1 100%41.xpi");
    writeFileSync(path, "not a real xpi");
    await handlePluginInstall({ path }).catch(() => undefined);
    const literal = session.codes.join("\n").match(/const xpiUrl = (".*?");/)?.[1];
    expect(literal, "no xpiUrl in the install code").toBeDefined();
    const url = JSON.parse(literal as string) as string;
    expect(url).toMatch(/^file:\/\/\//);
    expect(url).toContain("bridge%20%231%20100%2541.xpi");
    expect(fileURLToPath(url)).toBe(path);
  });

  // Ignoring it would install into whichever profile is running.
  it.each([["an empty string", ""], ["blanks", "  "], ["a number", 3], ["a list", ["dev"]]])(
    "refuses a profile guard that is %s, before connecting",
    async (_label, profile) => {
      const path = join(dir, "guarded.xpi");
      writeFileSync(path, "not a real xpi");
      await expect(handlePluginInstall({ path, profile })).rejects.toThrow(/^Invalid profile: /);
      expect(session.codes).toEqual([]);
    }
  );

  it("passes a profile guard on, and none when it is absent", async () => {
    const path = join(dir, "guarded.xpi");
    writeFileSync(path, "not a real xpi");
    await handlePluginInstall({ path, profile: " dev " }).catch(() => undefined);
    await handlePluginInstall({ path }).catch(() => undefined);
    await handlePluginInstall({ path, profile: null }).catch(() => undefined);
    expect(session.codes.map((c) => /const guard = (.*);/.exec(c)?.[1])).toEqual(['"dev"', "null", "null"]);
  });

  it("refuses a path that is not a string", async () => {
    await expect(handlePluginInstall({ path: 3 })).rejects.toThrow("Missing required parameter: path");
  });
});

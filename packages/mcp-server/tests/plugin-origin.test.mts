/**
 * Where a plugin was loaded from: zotero_plugin_list says it, and
 * zotero_plugin_reload without an ID picks the development plugin by it.
 *
 * Both used to read `addon.installPath`, which AddonManager's wrappers do not
 * have, so the list never showed a path and the reload never saw a plugin
 * loaded from a folder.
 *
 * The unit cases evaluate the handlers' code right here, against a stand-in
 * for AddonManager. A stand-in with the wrong shape is how the defect stayed
 * hidden, so these copy what a live Zotero 11 returned (no `installPath`,
 * `getResourceURI("")` giving `jar:file:...!/` or `file:.../`), and the live
 * case checks that a real Zotero still answers that way (it skips without one
 * on ZOTERO_RDP_PORT, default 6100). The live case reloads nothing.
 */
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeAddon {
  id: string;
  name: string;
  version: string;
  type: string;
  isActive: boolean;
  temporarilyInstalled: boolean;
  description?: string;
  getResourceURI?: (path: string) => { spec: string };
  reload: () => Promise<void>;
}

const session = vi.hoisted(() => ({
  addons: [] as unknown[],
  reloaded: [] as string[],
  live: null as unknown,
}));

vi.mock("../src/rdp/session.js", () => ({
  getRdpClient: async () =>
    session.live ?? {
      async evaluateJS(code: string) {
        const ChromeUtils = {
          importESModule: () => ({
            AddonManager: {
              getAllAddons: async () => session.addons,
              getAddonByID: async (id: string) =>
                (session.addons as FakeAddon[]).find((a) => a.id === id) ?? null,
            },
          }),
        };
        const result = await new Function("ChromeUtils", `return ${code.trim()}`)(ChromeUtils);
        return { from: "stub", result };
      },
      async gripToValueAsync(grip: unknown) {
        return grip;
      },
    },
  getConfig: () => ({}),
  disconnectRdpClient: () => undefined,
}));

import { handlePluginList, handlePluginReload } from "../src/tools/plugins.js";
import { createClient, type GripValue, type RDPClient } from "../src/rdp/index.js";

const PROFILE = join(tmpdir(), "Application Support", "abcd.default", "extensions");
const FOLDER = join(tmpdir(), "my plugin", "addon");

function addon(id: string, spec: string | null, extra: Partial<FakeAddon> = {}): FakeAddon {
  return {
    id,
    name: `Name of ${id}`,
    version: "1.2.3",
    type: "extension",
    isActive: true,
    temporarilyInstalled: false,
    ...(spec === null ? {} : { getResourceURI: () => ({ spec }) }),
    reload: async () => void session.reloaded.push(id),
    ...extra,
  };
}
const xpi = (id: string, extra?: Partial<FakeAddon>) =>
  addon(id, `jar:${pathToFileURL(join(PROFILE, `${id}.xpi`)).href}!/`, extra);
const folder = (id: string, extra?: Partial<FakeAddon>) =>
  addon(id, `${pathToFileURL(FOLDER).href}/`, extra);

beforeEach(() => {
  session.addons = [];
  session.reloaded = [];
  session.live = null;
});

async function listText(...addons: FakeAddon[]): Promise<string> {
  session.addons = addons;
  return (await handlePluginList())[0].text;
}

describe("zotero_plugin_list: origin", () => {
  it("shows the XPI a plugin runs from, as a path", async () => {
    const text = await listText(xpi("a@b"));
    expect(text).toContain(`  Loaded from: XPI ${join(PROFILE, "a@b.xpi")}\n`);
    expect(text).toContain("• Name of a@b v1.2.3\n");
  });

  it("shows the folder a plugin runs from, as a path, and marks it dev", async () => {
    const text = await listText(folder("a@b"));
    expect(text).toContain(`  Loaded from: folder ${FOLDER}${sep}\n`);
    expect(text).toContain("• Name of a@b v1.2.3 [dev]\n");
  });

  it("marks a temporarily installed XPI dev", async () => {
    expect(await listText(xpi("a@b", { temporarilyInstalled: true }))).toContain("v1.2.3 [dev]");
  });

  it("shows any other address as it is", async () => {
    const text = await listText(addon("a@b", "resource://builtin/a/"));
    expect(text).toContain("  Loaded from: resource://builtin/a/\n");
    expect(text).not.toContain("[dev]");
  });

  it("lists a plugin whose origin cannot be read, and the others", async () => {
    const broken = addon("broken@b", null, {
      getResourceURI: () => {
        throw new Error("no URI");
      },
    });
    const text = await listText(addon("none@b", null), broken, xpi("a@b"));
    expect(text).toContain("Found 3 plugin(s)");
    expect(text.match(/Loaded from:/g)).toHaveLength(1);
  });
});

describe("zotero_plugin_list: description", () => {
  const shown = async (description: string) =>
    (await listText(xpi("a@b", { description }))).split("\n")[4].trim();

  it("leaves a description of up to 100 characters alone", async () => {
    const text = "word ".repeat(19) + "words";
    expect(text).toHaveLength(100);
    expect(await shown(text)).toBe(text);
  });

  it.each([
    [
      "inside a word",
      "Automatically retrieve and validate DOIs for Zotero items using the Crossref API. Compatible with Zotero 7.",
      "Automatically retrieve and validate DOIs for Zotero items using the Crossref API. Compatible with...",
    ],
    [
      "right after a word",
      `${"word ".repeat(19)}words and more`,
      `${"word ".repeat(19)}words...`,
    ],
    [
      "after a sentence, without a fourth dot",
      `${"a".repeat(90)}. Continues here`,
      `${"a".repeat(90)}...`,
    ],
  ])("cuts a longer one at a word: limit %s", async (_where, description, expected) => {
    expect(await shown(description)).toBe(expected);
  });

  it("cuts text without spaces at the limit, never inside a character", async () => {
    expect(await shown(`Zotero ${"文".repeat(200)}`)).toBe(`Zotero ${"文".repeat(93)}...`);
    expect(await shown("😀".repeat(150))).toBe(`${"😀".repeat(100)}...`);
  });
});

describe("zotero_plugin_reload without an ID", () => {
  it("reloads the plugin loaded from a folder", async () => {
    session.addons = [xpi("a@b"), folder("dev@b")];
    expect((await handlePluginReload({}))[0].text).toContain("ID: dev@b");
    expect(session.reloaded).toEqual(["dev@b"]);
  });

  it("reloads a temporarily installed plugin", async () => {
    session.addons = [xpi("a@b"), xpi("tmp@b", { temporarilyInstalled: true })];
    await handlePluginReload({});
    expect(session.reloaded).toEqual(["tmp@b"]);
  });

  it("does not take an installed XPI for a development plugin over its name", async () => {
    session.addons = [xpi("build-dist@b")];
    await expect(handlePluginReload({})).rejects.toThrow(/No development plugins found/);
    expect(session.reloaded).toEqual([]);
  });

  it("asks which one when there are several", async () => {
    session.addons = [folder("one@b"), xpi("two@b", { temporarilyInstalled: true })];
    await expect(handlePluginReload({})).rejects.toThrow(/one@b[\s\S]*two@b/);
    expect(session.reloaded).toEqual([]);
  });
});

async function zoteroReady(): Promise<{ client: RDPClient | null; reason: string }> {
  const port = Number(process.env.ZOTERO_RDP_PORT ?? "6100");
  const client = createClient({ port });
  try {
    await client.connect();
    const r = await client.evaluateJS("typeof Zotero");
    const t = r.exception ? "exception" : await client.gripToValueAsync(r.result as GripValue);
    if (t === "function" || t === "object") return { client, reason: "" };
    client.disconnect();
    return { client: null, reason: `typeof Zotero is ${String(t)} on port ${port}` };
  } catch (e) {
    try { client.disconnect(); } catch { /* not connected */ }
    return { client: null, reason: `no bridge on port ${port}: ${(e as Error).message}` };
  }
}

const ready = await zoteroReady();
if (!ready.client) {
  console.warn(`[plugin-origin.test] skipping live case - ${ready.reason}`);
}

describe.skipIf(!ready.client)("zotero_plugin_list (live Zotero)", () => {
  afterAll(() => {
    ready.client?.disconnect();
  });

  it("shows where the bridge plugin is on disk", async () => {
    session.live = ready.client;
    const [{ text }] = await handlePluginList();
    const bridge = text.split("\n\n").find((entry) => entry.includes("ID: mcp-rdp@zotero.org"));
    const origin = /Loaded from: (?:XPI|folder) (.+)/.exec(bridge ?? "");
    expect(origin, bridge).not.toBeNull();
    expect(existsSync((origin as RegExpExecArray)[1])).toBe(true);
  });
});

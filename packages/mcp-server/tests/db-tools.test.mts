/**
 * Regression tests for the database tools: zotero_db_query, zotero_db_schema
 * and zotero_db_stats.
 *
 * zotero_db_query and zotero_db_schema guard the two defects fixed in #21
 * (reported in #20):
 *   1. Column names: Zotero.DB.queryAsync rows are Proxies with only get/has
 *      traps, so Object.keys() could never recover column names. The fix reads
 *      rows via the onRow callback and parses names from the SELECT list.
 *   2. Serialization: raw nested objects returned from the eval degrade to
 *      placeholder strings ("[Array]") during RDP grip resolution, which
 *      surfaced as `result.columns.join is not a function` on every query.
 *
 * zotero_db_stats guards #23, the same degradation in another handler: it
 * returned its stats object raw, so the nested `libraries` array reached the
 * host as the string "[Array]", the tool reported "Libraries (7)" (the length
 * of that string) and printed one "undefined" line per character.
 *
 * The tests spawn the built server (beforeAll rebuilds dist/index.js) and
 * drive the tools over MCP stdio against a live Zotero, so they run the full
 * RDP round trip that made these defects reachable. A mocked RDP layer would
 * miss them, because the Proxy shape and the grip degradation only exist in a
 * real Zotero.
 *
 * Covered here: real column names from an explicit SELECT list, a FROM-less
 * SELECT, aggregate aliases, the positional colN fallback for SELECT *, the
 * JSON round-trip of single-table schema output, and every library in the
 * stats output, checked against the library IDs Zotero reports directly.
 *
 * Requirements: Zotero running with the MCP Bridge plugin (RDP on
 * ZOTERO_RDP_HOST / ZOTERO_RDP_PORT, default 127.0.0.1:6100). The suite skips
 * with a warning, so `npm test` stays green without one, when no bridge
 * answers or when `Zotero` does not resolve there: a windowless Zotero keeps
 * the port open while every tool fails (#24).
 */
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createClient, type GripValue } from "../src/rdp/index.js";

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER_ENTRY = join(PKG_ROOT, "dist", "index.js");
const RDP_HOST = process.env.ZOTERO_RDP_HOST || "127.0.0.1";
const RDP_PORT = Number(process.env.ZOTERO_RDP_PORT ?? "6100");

/**
 * Zotero's library IDs, read straight over RDP, or the reason to skip. Asking
 * for `Zotero` itself, not just for an open port, is what tells a usable
 * Zotero from a windowless one.
 */
async function zoteroLibraryIds(): Promise<number[] | string> {
  const client = createClient({ host: RDP_HOST, port: RDP_PORT });
  try {
    await client.connect();
    const r = await client.evaluateJS(
      `typeof Zotero === "undefined" ? "" : JSON.stringify(Zotero.Libraries.getAll().map((l) => l.libraryID))`
    );
    if (r.exception) return `probe threw: ${r.exceptionMessage}`;
    const json = await client.gripToValueAsync(r.result as GripValue);
    if (typeof json !== "string" || json === "") return `Zotero does not resolve on ${RDP_HOST}:${RDP_PORT}`;
    return JSON.parse(json) as number[];
  } catch (e) {
    return `no bridge on ${RDP_HOST}:${RDP_PORT}: ${(e as Error).message}`;
  } finally {
    try { client.disconnect(); } catch { /* not connected */ }
  }
}

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function textOf(result: ToolResult): string {
  const first = result.content?.[0];
  expect(
    result.isError,
    `tool call failed: ${first?.text ?? "(no content)"}`
  ).toBeFalsy();
  expect(first?.type).toBe("text");
  return first?.text ?? "";
}

/** Parse the db_query output format: header, columns line, blank, JSON rows. */
function parseQueryOutput(text: string): {
  rowCount: number;
  columns: string[];
  rows: Array<Record<string, unknown>>;
} {
  const match = text.match(/^Query returned (\d+) row\(s\)\nColumns: (.*)\n\n/);
  expect(match, `unexpected db_query output:\n${text}`).toBeTruthy();
  const header = match as RegExpMatchArray;
  return {
    rowCount: Number(header[1]),
    columns: header[2].split(", "),
    rows: JSON.parse(text.slice(header[0].length)) as Array<
      Record<string, unknown>
    >,
  };
}

const probe = await zoteroLibraryIds();
const skipReason = typeof probe === "string" ? probe : "";
if (skipReason) {
  console.warn(
    `[db-tools.test] skipping - ${skipReason}. Start Zotero with the MCP Bridge plugin and a window open to run them.`
  );
}
const libraryIds = typeof probe === "string" ? [] : probe;

describe.skipIf(Boolean(skipReason))("database tools (live Zotero, over MCP stdio)", () => {
  let client: Client;

  beforeAll(async () => {
    // The stdio server runs dist/, so rebuild it first: a stale dist/ would
    // test old code. This writes to dist/ and can race a `npm run dev` watcher.
    // A failed build is rethrown with its output, or vitest would only say
    // "Command failed: npm run build".
    try {
      execSync("npm run build", { cwd: PKG_ROOT, stdio: "pipe" });
    } catch (e) {
      const { stdout, stderr } = e as { stdout?: Buffer; stderr?: Buffer };
      throw new Error(`npm run build failed:\n${stdout ?? ""}${stderr ?? ""}`);
    }

    // The server inherits this process's environment (HOME, TMPDIR, locale
    // and the ZOTERO_* variables) rather than a hand-picked few.
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
    );
    client = new Client({ name: "db-tools-regression", version: "0.0.0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env, stderr: "ignore" })
    );
  }, 120_000);

  afterAll(async () => {
    await client?.close();
  });

  async function dbQuery(query: string): Promise<ToolResult> {
    return (await client.callTool({
      name: "zotero_db_query",
      arguments: { query },
    })) as ToolResult;
  }

  describe("zotero_db_query (#20, #21)", () => {
    // The headline regression: on 1.1.2 every query died with
    // "result.columns.join is not a function" before returning a single row.
    it("returns real column names for an explicit SELECT list", async () => {
      const text = textOf(
        await dbQuery("SELECT itemTypeID, typeName FROM itemTypes LIMIT 3")
      );
      expect(text).not.toContain("columns.join");
      expect(text).not.toContain("[Array]");

      const result = parseQueryOutput(text);
      expect(result.columns).toEqual(["itemTypeID", "typeName"]);
      expect(result.rowCount).toBe(3);
      expect(result.rows).toHaveLength(3);
      expect(typeof result.rows[0].itemTypeID).toBe("number");
      expect(typeof result.rows[0].typeName).toBe("string");
    }, 30_000);

    it("handles a FROM-less SELECT", async () => {
      const result = parseQueryOutput(textOf(await dbQuery("SELECT 1 AS n")));
      expect(result.columns).toEqual(["n"]);
      expect(result.rows).toEqual([{ n: 1 }]);
    }, 30_000);

    it("recovers aliases for aggregate expressions", async () => {
      const result = parseQueryOutput(
        textOf(await dbQuery("SELECT COUNT(*) AS n FROM items"))
      );
      expect(result.columns).toEqual(["n"]);
      expect(result.rows).toHaveLength(1);
      expect(typeof result.rows[0].n).toBe("number");
    }, 30_000);

    it("falls back to positional colN names for SELECT *", async () => {
      const result = parseQueryOutput(
        textOf(await dbQuery("SELECT * FROM itemTypes LIMIT 2"))
      );
      expect(result.columns.length).toBeGreaterThan(0);
      for (const [i, name] of result.columns.entries()) {
        expect(name).toBe(`col${i + 1}`);
      }
      expect(result.rows).toHaveLength(2);
      // itemTypes(itemTypeID INTEGER, typeName TEXT, ...), positions preserved.
      expect(typeof result.rows[0].col1).toBe("number");
      expect(typeof result.rows[0].col2).toBe("string");
    }, 30_000);
  });

  describe("zotero_db_schema (#21)", () => {
    // Shared defect 2 (grip degradation of nested returns).
    it("returns parsed column info for one table", async () => {
      const text = textOf(
        (await client.callTool({
          name: "zotero_db_schema",
          arguments: { table: "items" },
        })) as ToolResult
      );
      expect(text).toContain('Schema for table "items":');
      expect(text).toMatch(/itemID: INTEGER/);
      expect(text).not.toContain("[Array]");
      expect(text).not.toContain("[Object]");
    }, 30_000);
  });

  describe("zotero_db_stats (#23)", () => {
    it("lists every library with its name, type and ID", async () => {
      const result = (await client.callTool({ name: "zotero_db_stats", arguments: {} })) as ToolResult;
      const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
      expect(result.isError, text).toBeFalsy();

      const header = text.match(/^Libraries \((\d+)\):$/m);
      expect(header, `no "Libraries (N):" line in:\n${text}`).toBeTruthy();
      expect(Number(header![1])).toBe(libraryIds.length);

      const lines = text.slice(header!.index! + header![0].length).split("\n").filter((l) => l.trim() !== "");
      expect(lines).toHaveLength(libraryIds.length);
      for (const id of libraryIds) {
        const line = new RegExp(`^  - .+ \\((user|group|feed), ID: ${id}\\)$`);
        expect(lines.some((l) => line.test(l)), `no line for library ${id} in:\n${lines.join("\n")}`).toBe(true);
      }
      expect(text).not.toContain("undefined");
    }, 30_000);
  });
});

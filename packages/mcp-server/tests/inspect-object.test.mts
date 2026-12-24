/**
 * zotero_inspect_object: how a method's signature is written.
 *
 * The name printed has to be the key the method is reached by. It used to be
 * read off the function's source, so `this.clear = function (pref) {}`, the
 * way most of Zotero's own API is written, was listed as `(pref)`, with no
 * name at all.
 *
 * The stub session evaluates the handler's code right here instead of in
 * Zotero. That is sufficient: the defect is in how the text of
 * Function.prototype.toString() is read, and the language specifies that text.
 * The fixture is built with `new Function` so that the test transform cannot
 * rewrite its sources. No Zotero needed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/rdp/session.js", () => ({
  getRdpClient: async () => ({
    async evaluateJS(code: string) {
      return { from: "stub", result: new Function(`return ${code.trim()}`)() };
    },
    async gripToValueAsync(grip: unknown) {
      return grip;
    },
  }),
  getConfig: () => ({}),
  disconnectRdpClient: () => undefined,
}));

import { handleInspectObject } from "../src/tools/execute.js";

const g = globalThis as Record<string, unknown>;

/** The method line printed for `key: <source>`, without its indentation. */
async function signatureOf(key: string, source: string): Promise<string> {
  g.__inspected = new Function(`return { ${source} }`)();
  const [{ text }] = await handleInspectObject({ path: "__inspected", filter: "own", pattern: key });
  const lines = text.split("\n");
  return lines[lines.findIndex((l) => l.startsWith("### Methods (1)")) + 1].trim();
}

describe("zotero_inspect_object method signatures", () => {
  beforeAll(() => { delete g.__inspected; });
  afterAll(() => { delete g.__inspected; });

  it.each([
    ["an anonymous function", "clear", "clear: function (pref, global) {}", "clear(pref, global)"],
    ["an anonymous async function", "load", "load: async function (id) {}", "load(id)"],
    ["a function whose own name differs", "alias", "alias: function internal(a) {}", "alias(a)"],
    ["a function named like its key", "get", "get: function get(pref) {}", "get(pref)"],
    ["a method", "save", "save(options) {}", "save(options)"],
    ["an async method", "saveTx", "async saveTx(options) {}", "saveTx(options)"],
    ["a generator method", "walk", "*walk(root) {}", "walk(root)"],
    ["an arrow function", "add", "add: (a, b) => a + b", "add(a, b)"],
    ["an async arrow function", "wait", "wait: async (ms) => ms", "wait(ms)"],
    ["an arrow function without parentheses", "wrap", "wrap: x => String(x.id)", "wrap(x)"],
    ["a native function", "bound", "bound: (function () {}).bind(null)", "bound()"],
    ["a default and a destructured parameter", "open", "open: function (id, { tab, win } = {}) {}", "open(id, { tab, win } = {})"],
    ["a default that calls a function", "stamp", "stamp: function (at = Date.now(), n) {}", "stamp(at = Date.now(), n)"],
    ["parameters over several lines", "multi", "multi: function (\n  a,\n  b\n) {}", "multi(a, b)"],
    ["a method whose name starts with class", "classify", "classify(item) {}", "classify(item)"],
    ["a class", "Item", "Item: class Base extends Object { constructor(id) { super(); } }", "class Item extends Object"],
    ["an anonymous class", "Row", "Row: (0, class { constructor(id) {} })", "class Row"],
  ])("names %s by its key", async (_what, key, source, expected) => {
    expect(await signatureOf(key, source)).toBe(expected);
  });
});

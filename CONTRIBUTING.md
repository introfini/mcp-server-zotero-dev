# Contributing

Thanks for considering a contribution. This document covers what you need to know before opening a pull request: how to run the project, what to check before you push, and the few conventions that are specific enough to this codebase that you would not guess them.

Start with [ARCHITECTURE.md](ARCHITECTURE.md) if you are touching the RDP layer. It explains the actor hierarchy and the pitfalls that are not obvious from the code.

## Prerequisites

- **Node.js 20+**
- **Zotero 7 or later**, running, with the **MCP Bridge for Zotero** plugin installed. Most of this project cannot be exercised without it: the server talks to a live Zotero over the Firefox Remote Debugging Protocol on port 6100.

Verify the bridge answers before you start debugging anything else. The `zotero_ping` tool is the usual check.

## Setup

```bash
git clone https://github.com/introfini/mcp-server-zotero-dev.git
cd mcp-server-zotero-dev
npm install
npm run build
```

This is an npm workspaces monorepo. Use the package names, not the folder names, when targeting a single package:

```bash
npm run build -w @introfini/mcp-server-zotero-dev
npm run build -w zotero-plugin-mcp-rdp
npm run dev   -w @introfini/mcp-server-zotero-dev   # tsc --watch
```

## Before you open a pull request

**There is no CI.** Nothing runs on push, so these are on you:

```bash
npm run build
npm run typecheck
npm run lint
npm test
```

Please say in the PR description which of these you ran and against which Zotero version. "Verified against Zotero X.Y.Z" is worth more than a green checkmark that does not exist here.

## Tests

Tests live in `packages/mcp-server/tests/`, flat, one file per tool or per part of the RDP client.

```
packages/mcp-server/tests/
├── ping.test.mts           # zotero_ping: reply shapes from a fake client, plus a live round trip
├── plugin-install.test.mts # zotero_plugin_install: the result names the profile, the profile guard refuses; a live refusal installs nothing
├── plugin-origin.test.mts  # zotero_plugin_list: the XPI or folder a plugin runs from, long descriptions; zotero_plugin_reload without an ID; stub session plus a live listing
├── concurrency.test.mts    # RDP client: parallel calls against a live Zotero, handshake against a scripted server
├── rdp-client.test.mts     # RDP client: late replies, the fallback, overlapping reconnects and replaced sockets, against a scripted server
├── rdp-live.test.mts       # RDP client: a timed-out evaluation runs once and the next calls get their own results, against a live Zotero
├── fake-rdp.mts            # not a test: the fake RDP server rdp-client.test.mts uses for timeouts and the console actor
├── listener-health.test.mts # bridge plugin: the health check leaves a live listener alone while Zotero's main thread is busy; opt-in (ZOTERO_STALL_TEST=1), run it alone, it freezes Zotero for about 16 s
├── session.test.mts        # importing any module in src/tools does not start the MCP server, plus rdp/session itself, one client per port; no Zotero needed
├── targets.test.mts        # the opt-in `port` argument: ZOTERO_RDP_PORTS, which ports a call may name, the tool schemas; no Zotero needed
├── instance.test.mts       # zotero_instance_setup and zotero_instance_list: user.js, ports, the bridge XPI, refusals, the returned text; temp directory, no Zotero needed
├── instance-live.test.mts  # zotero_instance_setup: the created instance starts as a Zotero of its own; opt-in (ZOTERO_INSTANCE_TEST_EXE), it starts a Zotero
├── js-wrap.test.mts        # zotero_execute_js: when code is wrapped in an IIFE, the retry, async errors; unit cases plus live ones
├── inspect-object.test.mts # zotero_inspect_object: a method is listed by its key, with its parameters; the evaluated code runs in Node, no Zotero needed
├── tool-args.test.mts      # arguments that reach evaluated code: strings as literals, numbers and enums checked first; stub session, no Zotero needed
└── db-tools.test.mts       # zotero_db_query, zotero_db_schema and zotero_db_stats over MCP stdio against a live Zotero (rebuilds dist/ first)
```

Four things generalise to any new test file:

**Use `.mts`, not `.ts`.** `packages/mcp-server/package.json` has no `"type": "module"` and the build emits CommonJS, so vitest transforms a `.test.ts` as CJS and any top-level `await` fails to compile. The `.mts` extension forces ESM for that file.

**Prefer integration tests where the bug lives in the runtime.** Several defects in this codebase only exist against a real Zotero, and a mocked RDP layer passes happily on broken code. The clearest example is [#20](https://github.com/introfini/mcp-server-zotero-dev/issues/20): Zotero wraps DB rows in a `Proxy` with no `ownKeys` trap, and nested values degrade during RDP grip resolution. Neither is reproducible against a mock. When you mock, say in a comment why the mock is sufficient: `concurrency.test.mts` drives the connection handshake against a scripted RDP server because what it checks is the client's own state, and only a scripted server can hold the intro packet back for a fixed time.

**Skip, do not fail, when Zotero is absent.** Guard the suite with `describe.skipIf` so `npm test` stays green on a machine without Zotero. Probe the `Zotero` global itself, with `evaluateJSAsync("typeof Zotero")`, rather than checking that port 6100 accepts a TCP connection: a Zotero running with no window open keeps the port listening while every tool fails with `Zotero is not defined`.

**Tests are typechecked and linted with the source.** `npm run typecheck` runs `tsc` twice: once on `tsconfig.json` (`src/` only, so nothing under `tests/` lands in the published `dist/`) and once on `tsconfig.test.json`, which extends it for `tests/` with `noEmit`. `npm run lint` covers `src` and `tests`, `.ts` and `.mts`.

## Code conventions

**Never return a raw nested object from `evaluateJS`.** This is the one rule most likely to bite you. `JSON.stringify` the payload inside the evaluated code and `JSON.parse` it host-side:

```js
const code = `
  (async () => {
    try {
      const result = { rows, columns };
      return JSON.stringify(result);   // <- not: return result;
    } catch (error) {
      return JSON.stringify({ error: error.message });
    }
  })()
`;
```

RDP object previews are one level deep. A nested array or object comes back as a bare grip that `gripToValue` cannot resolve, and it falls through to a placeholder string such as `"[Array]"`. Sometimes that throws loudly; sometimes it formats into output that looks fine and is wrong. Strings marshal reliably as `longString` grips, which is why every tool file follows this pattern.

Also check `response.exception` before using `response.result`. An evaluation that threw still returns a result, and using it silently produces `[object Object]` in your output.

**TypeScript.** Strict mode, `async`/`await` throughout, explicit interfaces for RDP messages and responses. Note that a cast on the value returned by `gripToValueAsync` is an unverified assertion about what the RDP actually resolved, so the compiler cannot protect you from the problem above.

**Tool responses** should be actionable, including context and a hint at the next step:

```ts
return {
  content: [
    { type: "text", text: "Found 3 toolbar buttons..." },
    { type: "text", text: "Next: Use zotero_get_styles to inspect their CSS" },
  ],
};
```

**Errors** should say what to check, not just what failed:

```ts
throw new Error(
  "Cannot connect to Zotero RDP. Ensure:\n" +
    "1. Zotero is running\n" +
    "2. MCP Bridge for Zotero plugin is installed\n" +
    "3. Port 6100 is not blocked"
);
```

## Working on the bridge plugin

`packages/zotero-plugin-mcp-rdp/src/bootstrap.js` runs in Zotero's bootstrap context, which is not a normal JavaScript environment:

- `console` does not exist. Use `dump("message\n")` or `Zotero.debug(msg)`.
- `ChromeUtils.import` was removed in Firefox ESR 128+. Use `ChromeUtils.importESModule` for `.sys.mjs` modules.
- `Zotero.Prefs.get(name)` resolves `name` under the `extensions.zotero.` branch. For a literal pref name such as `extensions.mcp-rdp.port` you must pass `true` as the second argument, or the value is silently ignored and the default wins.

**Review the built XPI, not the source.** The build does not ship every file in `src/`, and a fix that exists only in an ignored file will look correct in review and do nothing in practice:

```bash
unzip -p build/zotero-mcp-bridge-X.Y.Z.xpi bootstrap.js | grep yourChange
```

A first-time sideload into `<profile>/extensions/` installs the plugin **disabled**, which is standard Firefox behaviour. Enable it in the Plugins Manager, otherwise none of its code runs and the RDP port never opens.

## Reporting bugs

Include the versions. A table like this makes a report actionable immediately:

| | |
|---|---|
| `@introfini/mcp-server-zotero-dev` | 1.1.3 |
| Zotero | 9.0.6 |
| MCP Bridge for Zotero plugin | 1.0.5 |
| OS / Node | macOS 15 / Node 22 |

Then the smallest call that reproduces it, what you expected, and what you got. If you have traced the cause, quote the line and link it at a commit rather than at `main`, so the link keeps pointing at the code you meant.

## Releases

Publishing to npm, the MCP Registry and the GitHub release feed is handled by the maintainer. You do not need to bump versions or touch `update.json` in a pull request.

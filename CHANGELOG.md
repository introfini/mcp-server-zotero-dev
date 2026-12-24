# Changelog

All notable changes to MCP Server Zotero Dev will be documented in this file.

## [1.4.0] - 2026-12-24

### Added
- **`zotero_instance_setup` and `zotero_instance_list`: a second Zotero in one step** ([#29](https://github.com/introfini/mcp-server-zotero-dev/issues/29), [#47](https://github.com/introfini/mcp-server-zotero-dev/pull/47), thanks to @mjthoraval). Setup creates a profile and an empty data directory with their own bridge and HTTP ports, installs the bridge so that it starts enabled, and returns the launch command and how to reach the instance: the `port` argument of 1.3.0, or a server entry of its own. It refuses ports that are taken or configured elsewhere and directories it did not create, and it never touches an existing profile. Sync and automatic updates are off in the new profile, so an instance made to test one Zotero version stays on it. List shows the installations, instances and profiles that exist, with their ports. Neither starts Zotero.

### Fixed
- **A connection that Zotero accepted but never answered held every call for 30 s, then failed them** ([#52](https://github.com/introfini/mcp-server-zotero-dev/issues/52), [#53](https://github.com/introfini/mcp-server-zotero-dev/pull/53), thanks to @Kerem-Kocak). The wait for Zotero's greeting now has a limit of its own, 15 s, and is tried once more on a fresh connection, so the calls waiting on it succeed instead of failing.
- **`zotero_execute_js`'s `timeout` did not cover the wait for the connection.** A call with a short timeout now gives up on time, says that its code was not sent, and leaves the connection to the calls sharing it.

## [1.3.0] - 2026-12-24

### Added
- **One server can reach several Zotero instances** ([#40](https://github.com/introfini/mcp-server-zotero-dev/pull/40), thanks to @mjthoraval). With `ZOTERO_RDP_PORTS=6100,6101`, every tool that talks to Zotero takes an optional `port`, limited to the listed ports and `ZOTERO_RDP_PORT`, which stays the default. Parallel calls to different instances do not cross. With the variable unset nothing changes, except that a call naming another port is refused instead of having its `port` ignored.

### Fixed
- **`zotero_plugin_list` never said where a plugin was loaded from.** It read `installPath`, which Zotero's add-on objects do not have, so a development build running from a folder looked the same as the released XPI with the same version. Each plugin now has a `Loaded from` line with the path of its XPI or folder, and one that runs from a folder is marked `[dev]`.
- **`zotero_plugin_reload` without an ID did not find a plugin loaded from a folder.** It looked for `build` or `dist` in the same missing field, so only temporarily installed plugins were found. It now picks the plugin that runs from a folder or is temporarily installed, wherever the folder is.
- **`zotero_plugin_list` cut long descriptions in the middle of a word.** They now end at a word, with an ellipsis.
- **`zotero_get_styles` and `zotero_screenshot` failed on a selector with double quotes.** The selector went unescaped into the "Element not found" message inside the evaluated code, so `input[name="q"]` failed with a `SyntaxError` whether or not the element existed, and a selector written for it could run code. It is now passed as a string literal, as the other arguments are since 1.2.1.
- **`zotero_plugin_install` ignored a `profile` guard that was blank or not a string**, and installed into whichever profile was running. It now refuses, before connecting.

## [Plugin 1.0.8] - 2026-12-24

### Changed
- **The XPI itself declares Zotero 11** ([#27](https://github.com/introfini/mcp-server-zotero-dev/issues/27)). 1.0.7 already runs on Zotero 11, but only because the update feed says so: its own manifest still ends at `10.0.*`. Installed on Zotero 11 while the feed on GitHub cannot be reached (offline, or behind a firewall that blocks it), it stayed disabled. The manifest now declares `11.*`, so the install no longer depends on the feed. The plugin's code is the same as in 1.0.7.

## [1.2.1] - 2026-12-24

### Fixed
- **Tool arguments could be altered, or run as code, on their way to Zotero.** The tools build the JavaScript they evaluate in Zotero around their arguments, and some went in unescaped:
  - `zotero_set_pref` escaped only double quotes, so a backslash in a value stayed live: `C:\Users\me` was stored as `C:Usersme`, `C:\users\me` failed to parse, and a value holding `\"` closed the string early and ran the rest as code. `zotero_get_pref` had the same problem with its key. Both now pass keys and values as string literals.
  - Numeric arguments (`windowId`, `limit`, `lines`, `depth`, `index`, `scale`) and the `level` of `zotero_read_logs` were used as they came, whatever they held. They are now checked first, and a value of the wrong kind is refused with an error that names the argument. Numbers sent as strings still work.
  - `zotero_plugin_install` pointed Zotero at the wrong file when the path held a `#` or a `%`.
- **`zotero_get_pref` printed `{"type":"null"}` for a preference that does not exist.** It now prints `null`.
- **`zotero_inspect_object` listed methods without their name.** The signature was read off the function's source, so `this.clear = function (pref, global) {}`, the way most of Zotero's API is written, came out as `(pref, global)`, and an aliased function under its internal name. Methods are now listed by the key they are called by. Parameters with defaults or destructuring are no longer cut at the first `{`.

## [1.2.0] - 2026-12-02

### Added
- **`zotero_ping` and `zotero_plugin_install` say which profile is running** ([#39](https://github.com/introfini/mcp-server-zotero-dev/pull/39), thanks to @mjthoraval). With several Zotero profiles on one machine, the bridge port answers for whichever profile is running, and nothing in the tools said which one that was: an install meant for a development profile once went into the real library's profile. `zotero_ping` now prints the profile directory, and `zotero_plugin_install` names the profile it installed into. Its new optional `profile` argument installs only if the running profile's directory contains that text (case-insensitive) and refuses before anything is installed otherwise. Calls without it behave as before.
- **`zotero_execute_js` takes a `timeout`** in seconds, 30 by default and at most 600 ([#37](https://github.com/introfini/mcp-server-zotero-dev/pull/37), thanks to @mjthoraval), for code that legitimately runs longer than the default.

### Fixed
- **A timed-out evaluation no longer drops the connection** ([#37](https://github.com/introfini/mcp-server-zotero-dev/pull/37), thanks to @mjthoraval). The socket's inactivity timeout was the request timeout, so code running past it tore the connection down: the next call failed with `Not connected to Zotero` while the code kept running in Zotero, and retrying ran it twice. The connection now stays up, and the timeout error says the code is still running and its result will be discarded.
- **Replies no longer reach the wrong request after a timeout** ([#35](https://github.com/introfini/mcp-server-zotero-dev/issues/35), [#36](https://github.com/introfini/mcp-server-zotero-dev/pull/36), [#37](https://github.com/introfini/mcp-server-zotero-dev/pull/37), thanks to @mjthoraval). A request that timed out was forgotten, so the reply its actor still owed answered the next request sent to that actor. The timed-out request now stays behind to take that reply and drop it. The root actor's list-change notifications (`tabListChanged`, `processListChanged` and the like) are handled as events instead of being taken as replies, overlapping reconnects share one attempt, and a late event from a replaced socket can no longer close or answer the new connection.
- **The console actor is kept across calls** ([#37](https://github.com/introfini/mcp-server-zotero-dev/pull/37), thanks to @mjthoraval). Every `frameUpdate` invalidated the cached console actor, so each call could create a new target that lived for the rest of the connection. `Could not find Zotero console actor` is now retried twice before it is reported; nothing has run at that point, so the retry cannot run code twice.
- **`zotero_execute_js` failed on code whose comments held an apostrophe, and hid async errors** ([#38](https://github.com/introfini/mcp-server-zotero-dev/pull/38), thanks to @mjthoraval). An apostrophe in a `//` comment hid a top-level `return` from the wrapping check, so the code went out unwrapped and failed with `await is only valid in async functions`. The check is now a one-pass scanner over comments, strings, template literals and regular expressions; a top-level `await` with no `return` is wrapped too, and both parse errors are retried wrapped. A rejected promise used to print `Result: undefined`; the error's name, message and stack are reported now.

### Changed
- **Tool modules load without starting the server** ([#33](https://github.com/introfini/mcp-server-zotero-dev/issues/33), [#43](https://github.com/introfini/mcp-server-zotero-dev/pull/43), thanks to @mjthoraval). `getRdpClient()` lived in `index.ts`, whose `main()` runs on import, so a test could not load a tool module without an MCP server coming up. The session moved to `src/rdp/session.ts`. No change at runtime.
- **Tests are typechecked and linted** ([#26](https://github.com/introfini/mcp-server-zotero-dev/issues/26), [#42](https://github.com/introfini/mcp-server-zotero-dev/pull/42), thanks to @mjthoraval). `npm run typecheck` also checks `tests/` through `tsconfig.test.json`, and `npm run lint` covers `src` and `tests`.

### Tests
- **Database tools regression suite** ([#22](https://github.com/introfini/mcp-server-zotero-dev/pull/22), thanks to @hainingpan). `tests/db-tools.test.mts` drives `zotero_db_query`, `zotero_db_schema` and `zotero_db_stats` over MCP stdio against a live Zotero and guards the defects fixed in 1.1.3 and 1.1.5, which a mocked RDP layer cannot reproduce. It replaces `tests/db-stats.test.mts`.
- `tests/rdp-client.test.mts` and `tests/rdp-live.test.mts` for the RDP fixes above, against a scripted RDP server and a live Zotero; `tests/js-wrap.test.mts`, `tests/plugin-install.test.mts` and `tests/session.test.mts` for the rest.

## [Plugin 1.0.7] - 2026-12-02

### Changed
- **Works on Zotero 11** (2026-12-24, update feed only, [#27](https://github.com/introfini/mcp-server-zotero-dev/issues/27)). Zotero 11.0 disabled the plugin because its declared maximum was `10.0.*`. `update.json` now declares `11.*`, so Zotero re-enables the installed 1.0.7 at its next daily update check, or right away with "Check for Updates" in the Plugins Manager. There is no new XPI to install. Tested on Zotero 11.0 (Firefox 153) on macOS.

### Fixed
- **The health check no longer closes a live listener while Zotero is busy** ([#32](https://github.com/introfini/mcp-server-zotero-dev/issues/32), [#46](https://github.com/introfini/mcp-server-zotero-dev/pull/46), thanks to @mjthoraval). The bridge probes its own port every 10 s and gave the RDP intro packet 1500 ms of wall-clock time. The intro is written on Zotero's main thread, where the probe's timer also runs, so a main thread busy for longer than that made a live listener look dead. The health check then closed it, dropping every connected MCP client, and the reopen's own verification timed out the same way, so the fresh listener was closed too and the port refused connections until the next check. The lifecycle log showed it as `listener FLAPPING` or `listener DOWN ... does not answer (held by another process?)`.

  The probe now spends its 1500 ms in 100 ms ticks, each costing the time since the previous one clamped to 50 to 200 ms: a dead listener on a free main thread still fails after about 1.5 s, while a blocked main thread only delays the intro. One check runs at a time, since a probe can now outlast the 10 s interval. `tests/listener-health.test.mts` reproduces the stall against a live Zotero; it is opt-in (`ZOTERO_STALL_TEST=1`) because it freezes Zotero for about 16 s.

## [1.1.5] - 2026-11-15

### Fixed
- **Parallel tool calls failed, or received each other's results** ([#34](https://github.com/introfini/mcp-server-zotero-dev/pull/34), thanks to @sachajw). MCP clients, Claude Code among them, often send several tool calls at once as their first action. Each call reached `connect()` while the client was still disconnected and opened its own socket on the same client, so all of them raced the intro packet and failed with `Could not find Zotero console actor`. Separately, `handleMessage` gave every reply to the oldest pending request, but RDP orders replies per actor, not across actors, and `evaluateJSAsync` results complete in any order, so parallel calls could get each other's results.

  Concurrent callers now share one connection attempt, and a socket that closes before the intro rejects that attempt instead of leaving it pending forever. Replies go to the request they answer: an `evaluationResult` by the `resultID` its acknowledgment carried, any other reply to the oldest request sent to the actor it comes from. The client also counts as connected only once the intro arrives, not when TCP connects, which closes a gap where a call landing in between still skipped the shared attempt and received the intro as the reply to its first request (b2d3618).
- **`zotero_db_stats` reported every library as `undefined`** ([#23](https://github.com/introfini/mcp-server-zotero-dev/issues/23)). The handler returned its payload as a raw object, and RDP object previews are one level deep, so the nested libraries array arrived as the string `"[Array]"`: the tool printed `Libraries (7)`, the length of that string, and one `undefined (undefined, ID: undefined)` line per character. It now uses the JSON round trip `zotero_db_query` and `zotero_db_schema` got in 1.1.3.

### Added
- **Tests for both fixes.** `tests/concurrency.test.mts` runs parallel first calls and out-of-order evaluations against a live Zotero, and the connection handshake against a scripted RDP server, so those cases also run without Zotero. `tests/db-stats.test.mts` drives `zotero_db_stats` over MCP stdio against a live Zotero.

## [1.1.4] - 2026-09-20

### Fixed
- **`zotero_ping` printed a success banner when Zotero was unreachable** ([#24](https://github.com/introfini/mcp-server-zotero-dev/issues/24), [#31](https://github.com/introfini/mcp-server-zotero-dev/pull/31), thanks to @mjthoraval). `getTarget` on the parent `ProcessDescriptor` hands back the main window's global only while a Zotero window exists. Running windowless (on macOS the app stays in the Dock after the last window is closed) the target degrades to an empty `about:blank` frame where `typeof Zotero` is `"undefined"` and every tool fails with `Zotero is not defined`. The handler never looked at `.exception` on its four evals, so in exactly that state it reported `✓ Connected to [object Object] [object Object]` and told the user it was ready.

  The tool moved to `src/tools/ping.ts` and now sends one JSON round-tripped probe instead of four raw reads, with three outcomes handled: an exception throws so the existing `✗ Cannot connect` branch prints it, an unreachable Zotero gets a dedicated `✗ Bridge reachable on port N, but Zotero is not` naming the state and how to leave it, and a reachable one builds the same banner as before from parsed JSON rather than from resolved grips. Reachability depends on an open window, not on the Zotero process, so a readiness check that only tests whether the port accepts a TCP connection cannot tell the two apart.

### Added
- **First tests in the tree.** `packages/mcp-server/tests/ping.test.mts` covers the three reply shapes a real Zotero produces, the `{type:"null"}` grip that `gripToValue` hands through as an object, and a live round trip that skips (with a warning) when no Zotero answers. `npm test` exits 0 instead of `No test files found`.

### Docs
- ARCHITECTURE.md: new **A Zotero window must be open** section next to the actor-hierarchy walkthrough, explaining why the RDP handshake succeeding says nothing about `Zotero` resolving.

## [Plugin 1.0.6] - 2026-09-20

### Fixed
- **The bridge no longer claims a port it does not serve** ([#19](https://github.com/introfini/mcp-server-zotero-dev/issues/19), [#30](https://github.com/introfini/mcp-server-zotero-dev/pull/30), thanks to @mjthoraval). `openListener()` returned `true` as soon as `SocketListener.open()` resolved, which proves nothing: Mozilla server sockets bind with `SO_REUSEADDR`, so on Windows a second bind succeeds on a port another process already listens on. The plugin logged `SUCCESS - Server listening`, served nothing, and the health check reopened every 10s forever, each time as false as the first. macOS rejects the second bind with `EADDRINUSE`, so the existing `catch` already reported it there; the verification makes both platforms behave the same and covers every other way a listener can come up without serving.

  `openListener()` now settles its own result with two checks: the same client-side probe the health check uses (something on the port answers with the RDP intro), and `DevToolsServer`'s connection counter advancing across that probe, which proves it was *our* server that accepted it. An intro sent by another Zotero holding the port leaves the counter untouched, and the probe alone cannot tell the two apart. On failure the listener is closed and the reason (`does not answer` / `is served by another process` / `open() failed`) is kept and quoted by the startup log and the health check.
- **A missing DevTools connection counter is now reported instead of silently weakening the check.** `_nextConnID` is DevTools internals; if a future Firefox ESR renames it the verification degrades to the probe alone, which cannot detect a second Zotero on the port. The plugin now says so once, in both logs. One to re-check for Zotero 11 ([#27](https://github.com/introfini/mcp-server-zotero-dev/issues/27)).

### Added
- **Persistent lifecycle breadcrumbs** in `<profile>/mcp-rdp-events.log` ([#18](https://github.com/introfini/mcp-server-zotero-dev/pull/18), thanks to @mjthoraval). `log()` writes to `dump()`, lost unless Zotero was started from a console, and to `Zotero.debug()`, a no-op unless debug output is enabled, so a bridge that failed at boot left no durable trace at all: the MCP client said `Cannot connect to Zotero RDP` and nothing said whether Zotero was down, the plugin disabled, or the port held by someone else.

  One line per lifecycle **transition**: `startup`, `listener OPEN`, `listener DOWN` with the reason, `listener RECOVERED` with the failed-check count and the seconds down, `shutdown`. Nothing is written per health-check tick, and no failure mode grows the file without bound: an outage costs two lines however long it lasts, and a listener that keeps dying and coming straight back costs one `FLAPPING` line and one `STEADY` line for the whole run, with the flaps counted in between. A healthy session writes three lines. A `startup` with no `shutdown` before it means Zotero was killed rather than exiting cleanly.

### Docs
- README: new **Checking what the bridge did** section under *Changing the RDP Port*, with a sample log and what each line means.

## [1.1.3] - 2026-08-17

### Fixed
- **`zotero_db_query` failed on every query returning rows** ([#20](https://github.com/introfini/mcp-server-zotero-dev/issues/20), [#21](https://github.com/introfini/mcp-server-zotero-dev/pull/21), thanks to @hainingpan), with `result.columns.join is not a function` — broken since 1.0.0 on every Zotero version. Two independent defects, either one fatal:
  - Column names were derived with `Object.keys(rows[0])`, but `Zotero.DB.queryAsync` wraps rows in a Proxy with only `get`/`has` traps (no `ownKeys`), so key enumeration returned the underlying `mozIStorageRow`'s XPCOM members instead of column names. Rows are now read via `queryAsync`'s `onRow` callback (raw `mozIStorageRow`, positional `getResultByIndex()`), with column names parsed from the SELECT list host-side and a `col1..colN` fallback when the list isn't statically parseable (e.g. `SELECT *`).
  - The eval returned a raw nested object, which RDP grip resolution flattens to placeholder strings (`columns` arrived as `"[Array]"`). Payloads are now `JSON.stringify`d inside the eval and parsed host-side, matching the convention already used by the other tool files.
- **`zotero_db_schema`** shared the raw-object serialization defect and got the same JSON-encoding fix on both branches (single-table and table listing).

## [Plugin 1.0.5] - 2026-07-31

### Fixed
- **`extensions.mcp-rdp.port` is now actually read** ([#17](https://github.com/introfini/mcp-server-zotero-dev/pull/17), thanks to @mjthoraval). The 1.0.4 fix changed `src/bootstrap.ts` and `src/index.ts`, but `scripts/build.mjs` ships `src/bootstrap.js`, so the released XPI never got it: the preference was read without the global flag, resolved under `extensions.zotero.`, and the documented name did nothing. Both names are read now, documented first, falling back to the legacy `extensions.zotero.`-prefixed one so profiles with a custom port keep it.
- **Invalid port values no longer break the bridge.** Zotero's Config Editor pre-selects **Boolean**, so a preference created without switching to **Number** stored `true`. `SocketListener` treats a non-numeric `portOrPath` as a pipe path and opens successfully, leaving the bridge logging success while serving nothing over TCP and reopening every 10s. The value is now parsed and range-checked: anything invalid keeps port 6100 and is logged.

### Removed
- **Dead `src/bootstrap.ts` and `src/index.ts`.** Nothing ever compiled them — the plugin has no `tsconfig`, the root `typecheck`/`lint` run with `--if-present`, and there is no CI — and they called three DevTools APIs that do not exist (`devtools-server.mjs`, `DevToolsServer.openListener`, `DevToolsServer.closeAllListeners`). Keeping a second, unbuildable copy of the bootstrap is what shipped the broken 1.0.4 fix. `main` now points at `src/bootstrap.js`, the file the build actually ships.

### Docs
- README: new **Changing the RDP Port** section covering the Zotero-side preference, the matching `ZOTERO_RDP_PORT` on the client, the fact that both sides must agree, and the Config Editor type trap. Also documents `extensions.mcp-rdp.enabled`, which had never been mentioned anywhere.

## [1.1.1] - 2026-06-22

### Fixed
- `serverInfo.version` in the MCP handshake now reads from `package.json` instead of a hard-coded `0.1.0`, so clients report the real running version.

### Docs
- README: pin an exact version in the `npx` config, and document the `npx` cache behavior, the `@latest` vs pin tradeoff, and the `-y` flag (without it `npx` hangs). Flag that `install-mcp` may write a config without `-y` or a version.

## [1.1.0] - 2026-06-22

### Added
- **UI interaction tools** (`src/tools/interact.ts`) — the server could *inspect* the Zotero UI (`zotero_screenshot` / `zotero_inspect_element` / `zotero_get_dom_tree`) but not *act* on it. Two tools close that gap:
  - `zotero_click_element` — click an element by CSS selector (`el.click()`, or a synthesized `mousedown`/`mouseup`/`click` sequence via `mouseEvents`). Supports `windowId` and an `index` for selectors that match several elements.
  - `zotero_send_keys` — type text into an input/textarea/contenteditable, firing `input`/`change` so listeners react; optional `clear` and `pressEnter`.
- Both reuse the existing RDP `evaluateJS` channel (no new actor) and **pierce open shadow roots** — Zotero's XUL custom elements (e.g. `search-textbox`) keep their internals in shadow DOM, which a document-level `querySelector` can't reach.

### Known limitation
- These tools cannot dismiss a **blocking** native modal dialog (`Services.prompt.confirmEx`): its nested modal event loop blocks the main thread that `evaluateJS` runs on. Non-modal windows and in-window elements work normally.

## [Plugin 1.0.1] - 2026-04-11

### Fixed
- **Zotero 9 compatibility** — bumped `strict_max_version` from `8.*` to `9.*` in the plugin manifest so the MCP Bridge XPI loads on Zotero 9.0. Without this fix, Zotero 9 refuses to activate the plugin, leaving the RDP port (6100) closed and disconnecting MCP clients (Claude Code, Cursor, Windsurf) from Zotero.

### Technical
- `packages/zotero-plugin-mcp-rdp/package.json` version bumped to 1.0.1 (build script auto-syncs this into the XPI manifest).
- `update.json` regenerated with the v1.0.1 download URL and an explicit `strict_max_version: "9.*"` in the applications block.
- The MCP server half (`@introfini/mcp-server-zotero-dev`) is unchanged — this release only ships a new Zotero plugin XPI.

## [1.0.0] - 2025-01-24

### Initial Release 🎉

An MCP (Model Context Protocol) server that enables AI assistants like Claude, Cursor, and Windsurf to build, test, and debug Zotero 7/8 plugins.

#### UI Inspection (5 tools)
- 📸 **zotero_screenshot** - Capture window, element, or region screenshots
  - Supports main window, preferences, PDF reader, dialogs
  - `highlightSelector` option adds red border to elements before capture
- 🔍 **zotero_inspect_element** - Find elements by CSS selector
- 🌳 **zotero_get_dom_tree** - Get DOM structure of any window/panel
- 🎨 **zotero_get_styles** - Get computed CSS styles for elements
- 🪟 **zotero_list_windows** - List all open Zotero windows

#### JavaScript Execution (6 tools)
- 💻 **zotero_execute_js** - Execute JavaScript in Zotero's privileged context
  - Auto-wraps code with top-level `return` statements in IIFE
- 🔎 **zotero_inspect_object** - Explore Zotero APIs interactively
  - List methods and properties of any object (e.g., `Zotero.Items`)
  - Supports depth control and filtering (own/inherited/all)
- ⚙️ **zotero_open_preferences** - Open Zotero's settings window
  - Navigate directly to built-in panes: 'general', 'sync', 'export', 'cite', 'advanced'
  - Navigate to plugin panes by plugin ID (e.g., 'zotseek@zotero.org')
- 🔧 **zotero_search_prefs** - Search/discover preferences by pattern
- 📖 **zotero_get_pref** - Get a preference value
- ✏️ **zotero_set_pref** - Set a preference value

#### Build & Scaffold (4 tools)
- 🏗️ **zotero_scaffold_build** - Build plugin (dev or production mode)
- 🔄 **zotero_scaffold_serve** - Start dev server with hot reload
- 📝 **zotero_scaffold_lint** - Run ESLint on plugin source
- ✅ **zotero_scaffold_typecheck** - Run TypeScript type checking

#### Logs & Debugging (4 tools)
- 📋 **zotero_read_logs** - Read debug output (Zotero.debug)
- ❌ **zotero_read_errors** - Read error console entries
- 👁️ **zotero_watch_logs** - Stream logs in real-time
- 🧹 **zotero_clear_logs** - Clear log buffer

#### Plugin Management (3 tools)
- 🔁 **zotero_plugin_reload** - Hot reload your dev plugin
- 📦 **zotero_plugin_install** - Install plugin from XPI path
- 📃 **zotero_plugin_list** - List installed plugins with version/status

#### Database Access (3 tools)
- 🗃️ **zotero_db_query** - Execute SELECT query on zotero.sqlite (read-only)
- 📊 **zotero_db_schema** - Get table schema information
- 📈 **zotero_db_stats** - Get database statistics

#### Connection (1 tool)
- 🔌 **zotero_ping** - Test connection to Zotero

#### Prompts (5 total)
- `/zotero-dev:setup-dev` - Initialize plugin development environment
- `/zotero-dev:debug-plugin` - Debug a plugin issue
- `/zotero-dev:inspect-api` - Explore Zotero's JavaScript APIs
- `/zotero-dev:build-feature` - Build a new plugin feature
- `/zotero-dev:fix-ui` - Fix UI/styling issues

### MCP Bridge for Zotero Plugin

Lightweight Zotero plugin that enables the Remote Debugging Protocol:
- Automatically starts DevToolsServer on port 6100 when Zotero launches
- Works on all Zotero 7+ builds (release, beta, dev)
- Zero configuration required after installation

### Technical
- Built with TypeScript and `@modelcontextprotocol/sdk`
- Uses Firefox Remote Debugging Protocol (RDP) for communication
- Monorepo structure with npm workspaces
- Read-only database access via direct SQLite connection
- Integrates with [zotero-plugin-scaffold](https://github.com/windingwind/zotero-plugin-scaffold) for build tooling

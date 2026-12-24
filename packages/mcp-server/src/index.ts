#!/usr/bin/env node

/**
 * MCP Server for Zotero Plugin Development
 *
 * Enables AI assistants to build, test, and debug Zotero plugins by providing:
 * - UI inspection (screenshots, DOM, styles)
 * - JavaScript execution in Zotero context
 * - Build tool integration (scaffold)
 * - Log reading and error tracking
 * - Database access (read-only)
 * - Plugin management
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  type Tool,
  type TextContent,
  type ImageContent,
} from "@modelcontextprotocol/sdk/types.js";
import { getConfig, disconnectRdpClient } from "./rdp/session.js";
import { portContext, portPolicy, resolvePort, withPortArgument, type PortPolicy } from "./utils/targets.js";

// Tool handlers - imported from tools directory
import {
  executeJsTool,
  getPrefTool,
  setPrefTool,
  searchPrefsTool,
  inspectObjectTool,
  openPreferencesTool,
  handleExecuteJs,
  handleGetPref,
  handleSetPref,
  handleSearchPrefs,
  handleInspectObject,
  handleOpenPreferences,
} from "./tools/execute.js";
import { screenshotTool, handleScreenshot } from "./tools/screenshot.js";
import { pingTool, handlePing } from "./tools/ping.js";
import {
  inspectElementTool,
  getDomTreeTool,
  getStylesTool,
  listWindowsTool,
  handleInspectElement,
  handleGetDomTree,
  handleGetStyles,
  handleListWindows,
} from "./tools/inspect.js";
import {
  clickElementTool,
  sendKeysTool,
  handleClickElement,
  handleSendKeys,
} from "./tools/interact.js";
import {
  readLogsTool,
  readErrorsTool,
  clearLogsTool,
  watchLogsTool,
  handleReadLogs,
  handleReadErrors,
  handleClearLogs,
  handleWatchLogs,
} from "./tools/logs.js";
import {
  scaffoldBuildTool,
  scaffoldServeTool,
  scaffoldLintTool,
  scaffoldTypecheckTool,
  handleScaffoldBuild,
  handleScaffoldServe,
  handleScaffoldLint,
  handleScaffoldTypecheck,
} from "./tools/scaffold.js";
import {
  pluginReloadTool,
  pluginListTool,
  pluginInstallTool,
  handlePluginReload,
  handlePluginList,
  handlePluginInstall,
} from "./tools/plugins.js";
import {
  dbQueryTool,
  dbSchemaTool,
  dbStatsTool,
  handleDbQuery,
  handleDbSchema,
  handleDbStats,
} from "./tools/database.js";
import {
  instanceSetupTool,
  instanceListTool,
  handleInstanceSetup,
  handleInstanceList,
  type InstanceToolContext,
} from "./tools/instance.js";
import { currentHostEnv } from "./utils/instance.js";
import { allPrompts, getPromptHandler } from "./prompts/index.js";

// Read the version from package.json so the MCP handshake (serverInfo.version)
// reports the real published version instead of a hard-coded constant.
// dist/index.js is CommonJS, so __dirname points at dist/; package.json sits one
// level up and is always included in the published tarball.
const { version: serverVersion } = JSON.parse(
  readFileSync(join(__dirname, "../package.json"), "utf8")
) as { version: string };

// Server instance
const server = new Server(
  {
    name: "mcp-server-zotero-dev",
    version: serverVersion,
  },
  {
    capabilities: {
      tools: {},
      prompts: {},
    },
  }
);

// Which Zotero instances a call may name with its `port` argument; set in main().
let policy: PortPolicy;

// The RDP session (client + configuration) lives in rdp/session.ts, which
// tool modules can import without starting this server (#33). Re-exported
// so existing imports of these two names from here keep working.
export { getRdpClient, getConfig } from "./rdp/session.js";

/** What zotero_instance_setup / zotero_instance_list need from this server. */
function instanceContext(): InstanceToolContext {
  const config = getConfig();
  return {
    host: currentHostEnv(),
    configuredPort: config.rdp.port,
    allowedPorts: policy.allowed,
    profilePath: config.zotero.profilePath,
    serverVersion,
  };
}

// Ping tool definition
// Collect all tools
const allTools: Tool[] = [
  pingTool,
  executeJsTool,
  getPrefTool,
  setPrefTool,
  searchPrefsTool,
  inspectObjectTool,
  openPreferencesTool,
  screenshotTool,
  inspectElementTool,
  getDomTreeTool,
  getStylesTool,
  listWindowsTool,
  clickElementTool,
  sendKeysTool,
  readLogsTool,
  readErrorsTool,
  clearLogsTool,
  watchLogsTool,
  scaffoldBuildTool,
  scaffoldServeTool,
  scaffoldLintTool,
  scaffoldTypecheckTool,
  pluginReloadTool,
  pluginListTool,
  pluginInstallTool,
  dbQueryTool,
  dbSchemaTool,
  dbStatsTool,
  instanceSetupTool,
  instanceListTool,
];

/** Tools that never talk to Zotero: no `port` argument. */
const LOCAL_TOOLS = new Set([
  "zotero_scaffold_build",
  "zotero_scaffold_serve",
  "zotero_scaffold_lint",
  "zotero_scaffold_typecheck",
  "zotero_instance_setup",
  "zotero_instance_list",
]);

// Register tool listing handler
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: withPortArgument(allTools, policy, LOCAL_TOOLS) };
});

// Register prompt listing handler
server.setRequestHandler(ListPromptsRequestSchema, async () => {
  return { prompts: allPrompts };
});

// Register prompt execution handler
server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  return getPromptHandler(name, args || {});
});

// Register tool execution handler
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    // The Zotero instance this call is for; getRdpClient() reads it back.
    const port = resolvePort((args as Record<string, unknown>).port, policy);
    const content = await portContext.run(port, () => callTool(name, args, port));
    return { content };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text", text: `Error: ${message}` }],
      isError: true,
    };
  }
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
  port: number
): Promise<(TextContent | ImageContent)[]> {
  let content: (TextContent | ImageContent)[];

  switch (name) {
    // Core tools
    case "zotero_ping":
      content = await handlePing(port);
      break;
    case "zotero_execute_js":
      content = await handleExecuteJs(args as Record<string, unknown>);
      break;
    case "zotero_get_pref":
      content = await handleGetPref(args as Record<string, unknown>);
      break;
    case "zotero_set_pref":
      content = await handleSetPref(args as Record<string, unknown>);
      break;
    case "zotero_search_prefs":
      content = await handleSearchPrefs(args as Record<string, unknown>);
      break;
    case "zotero_inspect_object":
      content = await handleInspectObject(args as Record<string, unknown>);
      break;
    case "zotero_open_preferences":
      content = await handleOpenPreferences(args as Record<string, unknown>);
      break;

    // Screenshot
    case "zotero_screenshot":
      content = await handleScreenshot(args as Record<string, unknown>);
      break;

    // Inspection tools
    case "zotero_inspect_element":
      content = await handleInspectElement(args as Record<string, unknown>);
      break;
    case "zotero_get_dom_tree":
      content = await handleGetDomTree(args as Record<string, unknown>);
      break;
    case "zotero_get_styles":
      content = await handleGetStyles(args as Record<string, unknown>);
      break;
    case "zotero_list_windows":
      content = await handleListWindows();
      break;

    // Interaction tools
    case "zotero_click_element":
      content = await handleClickElement(args as Record<string, unknown>);
      break;
    case "zotero_send_keys":
      content = await handleSendKeys(args as Record<string, unknown>);
      break;

    // Logging tools
    case "zotero_read_logs":
      content = await handleReadLogs(args as Record<string, unknown>);
      break;
    case "zotero_read_errors":
      content = await handleReadErrors(args as Record<string, unknown>);
      break;
    case "zotero_clear_logs":
      content = await handleClearLogs();
      break;
    case "zotero_watch_logs":
      content = await handleWatchLogs(args as Record<string, unknown>);
      break;

    // Scaffold tools
    case "zotero_scaffold_build":
      content = await handleScaffoldBuild(args as Record<string, unknown>);
      break;
    case "zotero_scaffold_serve":
      content = await handleScaffoldServe(args as Record<string, unknown>);
      break;
    case "zotero_scaffold_lint":
      content = await handleScaffoldLint(args as Record<string, unknown>);
      break;
    case "zotero_scaffold_typecheck":
      content = await handleScaffoldTypecheck(args as Record<string, unknown>);
      break;

    // Plugin tools
    case "zotero_plugin_reload":
      content = await handlePluginReload(args as Record<string, unknown>);
      break;
    case "zotero_plugin_list":
      content = await handlePluginList();
      break;
    case "zotero_plugin_install":
      content = await handlePluginInstall(args as Record<string, unknown>);
      break;

    // Database tools
    case "zotero_db_query":
      content = await handleDbQuery(args as Record<string, unknown>);
      break;
    case "zotero_db_schema":
      content = await handleDbSchema(args as Record<string, unknown>);
      break;
    case "zotero_db_stats":
      content = await handleDbStats();
      break;

    // Instance tools (no RDP: they write or read profile directories)
    case "zotero_instance_setup":
      content = await handleInstanceSetup(args as Record<string, unknown>, instanceContext());
      break;
    case "zotero_instance_list":
      content = await handleInstanceList(args as Record<string, unknown>, instanceContext());
      break;

    default:
      throw new Error(`Unknown tool: ${name}`);
  }

  return content;
}

// Main entry point
async function main() {
  // Load configuration
  const config = getConfig();

  policy = portPolicy(process.env.ZOTERO_RDP_PORTS, config.rdp.port);

  console.error(`MCP Server Zotero Dev starting...`);
  console.error(`RDP target: ${config.rdp.host}:${config.rdp.port}`);
  if (policy.allowed.length) {
    console.error(`Other instances by "port" argument: ${policy.allowed.join(", ")}`);
  }

  if (config.zotero.dataDir) {
    console.error(`Zotero data: ${config.zotero.dataDir}`);
  }

  // Create transport and connect
  const transport = new StdioServerTransport();
  await server.connect(transport);

  console.error("MCP Server Zotero Dev running");
}

// Handle shutdown
process.on("SIGINT", () => {
  disconnectRdpClient();
  process.exit(0);
});

process.on("SIGTERM", () => {
  disconnectRdpClient();
  process.exit(0);
});

// Run
main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});

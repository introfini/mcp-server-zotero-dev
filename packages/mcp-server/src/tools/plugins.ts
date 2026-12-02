/**
 * Plugin Management Tools
 *
 * Install, reload, and list Zotero plugins
 */

import type { Tool, TextContent } from "@modelcontextprotocol/sdk/types.js";
import { getRdpClient } from "../rdp/session.js";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { installWithClient } from "./plugin-install.js";

// Tool definitions
export const pluginReloadTool: Tool = {
  name: "zotero_plugin_reload",
  description:
    "Reload a Zotero plugin. " +
    "If a plugin ID is provided, reloads that specific plugin. " +
    "Otherwise attempts to reload based on the current project.",
  inputSchema: {
    type: "object",
    properties: {
      pluginId: {
        type: "string",
        description:
          "Plugin ID to reload (e.g., 'my-plugin@example.com'). " +
          "Use zotero_plugin_list to find IDs.",
      },
    },
  },
};

export const pluginListTool: Tool = {
  name: "zotero_plugin_list",
  description:
    "List all installed Zotero plugins/add-ons with their IDs, names, versions, and status.",
  inputSchema: {
    type: "object",
    properties: {},
  },
};

export const pluginInstallTool: Tool = {
  name: "zotero_plugin_install",
  description:
    "Install a Zotero plugin from a local XPI file. " +
    "The plugin will be installed and Zotero may need to be restarted. " +
    "The result names the profile it went into.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to the XPI file to install",
      },
      profile: {
        type: "string",
        description:
          "Install only if the running Zotero's profile directory contains this text " +
          "(e.g. the profile's name); refuse otherwise. Use it whenever several Zotero " +
          "instances or profiles exist: the bridge answers for whichever one is running.",
      },
    },
    required: ["path"],
  },
};

// Tool handlers
export async function handlePluginReload(
  args: Record<string, unknown>
): Promise<TextContent[]> {
  const pluginId = args.pluginId as string | undefined;

  const client = await getRdpClient();

  // Return as JSON string to avoid RDP preview limitations with nested objects
  const code = `
    (async () => {
      try {
        const { AddonManager } = ChromeUtils.importESModule(
          "resource://gre/modules/AddonManager.sys.mjs"
        );

        const pluginId = ${JSON.stringify(pluginId || null)};

        if (pluginId) {
          const addon = await AddonManager.getAddonByID(pluginId);
          if (!addon) {
            return JSON.stringify({ error: \`Plugin not found: \${pluginId}\` });
          }

          await addon.reload();
          return JSON.stringify({
            success: true,
            plugin: {
              id: addon.id,
              name: addon.name,
              version: addon.version
            }
          });
        }

        // No specific plugin - try to find dev plugins
        const addons = await AddonManager.getAllAddons();
        const devAddons = addons.filter(a =>
          a.temporarilyInstalled ||
          a.installPath?.includes('build') ||
          a.installPath?.includes('dist')
        );

        if (devAddons.length === 0) {
          return JSON.stringify({ error: "No development plugins found. Specify a pluginId." });
        }

        if (devAddons.length === 1) {
          await devAddons[0].reload();
          return JSON.stringify({
            success: true,
            plugin: {
              id: devAddons[0].id,
              name: devAddons[0].name,
              version: devAddons[0].version
            }
          });
        }

        // Multiple dev plugins - list them
        return JSON.stringify({
          error: "Multiple development plugins found. Please specify one:",
          plugins: devAddons.map(a => ({ id: a.id, name: a.name }))
        });
      } catch (error) {
        return JSON.stringify({ error: error.message || String(error) });
      }
    })()
  `;

  const response = await client.evaluateJS(code);

  if (response.exception) {
    throw new Error(`Plugin reload failed: ${response.exceptionMessage}`);
  }

  // Use async method to handle longString grips
  const jsonString = await client.gripToValueAsync(response.result);
  if (jsonString === undefined || jsonString === null) {
    throw new Error("Plugin reload failed: received undefined result from Zotero");
  }

  const result = JSON.parse(String(jsonString)) as {
    success?: boolean;
    plugin?: { id: string; name: string; version: string };
    error?: string;
    plugins?: Array<{ id: string; name: string }>;
  };

  if (result.error) {
    if (result.plugins) {
      const list = result.plugins.map((p) => `  - ${p.id} (${p.name})`).join("\n");
      throw new Error(`${result.error}\n${list}`);
    }
    throw new Error(result.error);
  }

  return [
    {
      type: "text",
      text:
        `✓ Plugin reloaded successfully\n\n` +
        `Name: ${result.plugin?.name}\n` +
        `ID: ${result.plugin?.id}\n` +
        `Version: ${result.plugin?.version}`,
    },
  ];
}

export async function handlePluginList(): Promise<TextContent[]> {
  const client = await getRdpClient();

  // Return as JSON string to avoid RDP preview limitations with nested objects
  const code = `
    (async () => {
      try {
        const { AddonManager } = ChromeUtils.importESModule(
          "resource://gre/modules/AddonManager.sys.mjs"
        );

        const addons = await AddonManager.getAllAddons();

        const result = addons.map(addon => ({
          id: addon.id,
          name: addon.name,
          version: addon.version,
          type: addon.type,
          enabled: addon.isActive,
          temporarilyInstalled: addon.temporarilyInstalled,
          installPath: addon.installPath || null,
          description: addon.description?.slice(0, 100) || null
        }));
        return JSON.stringify(result);
      } catch (error) {
        return JSON.stringify({ error: error.message || String(error) });
      }
    })()
  `;

  const response = await client.evaluateJS(code);

  if (response.exception) {
    throw new Error(`Failed to list plugins: ${response.exceptionMessage}`);
  }

  // Use async method to handle longString grips
  const jsonString = await client.gripToValueAsync(response.result);
  if (jsonString === undefined || jsonString === null) {
    throw new Error("Failed to list plugins: received undefined result from Zotero");
  }

  const result = JSON.parse(String(jsonString));

  if (typeof result === "object" && result !== null && "error" in result) {
    throw new Error((result as { error: string }).error);
  }

  const plugins = result as Array<{
    id: string;
    name: string;
    version: string;
    type: string;
    enabled: boolean;
    temporarilyInstalled: boolean;
    installPath?: string;
    description?: string;
  }>;

  if (!plugins || plugins.length === 0) {
    return [{ type: "text", text: "No plugins installed" }];
  }

  const lines: string[] = [`Found ${plugins.length} plugin(s):\n`];

  for (const plugin of plugins) {
    const status = [];
    if (!plugin.enabled) status.push("disabled");
    if (plugin.temporarilyInstalled) status.push("dev");

    const statusStr = status.length ? ` [${status.join(", ")}]` : "";

    lines.push(`• ${plugin.name} v${plugin.version}${statusStr}`);
    lines.push(`  ID: ${plugin.id}`);
    if (plugin.description) {
      lines.push(`  ${plugin.description}`);
    }
    if (plugin.installPath) {
      lines.push(`  Path: ${plugin.installPath}`);
    }
    lines.push("");
  }

  return [{ type: "text", text: lines.join("\n") }];
}

export async function handlePluginInstall(
  args: Record<string, unknown>
): Promise<TextContent[]> {
  const xpiPath = args.path;

  if (typeof xpiPath !== "string" || !xpiPath) {
    throw new Error("Missing required parameter: path");
  }

  if (!existsSync(xpiPath)) {
    throw new Error(`XPI file not found: ${xpiPath}`);
  }

  if (!xpiPath.endsWith(".xpi")) {
    throw new Error("File must have .xpi extension");
  }

  const profileGuard = typeof args.profile === "string" && args.profile.trim() ? args.profile.trim() : undefined;

  const client = await getRdpClient();

  // Zotero installs from a file:// URL. pathToFileURL percent-encodes the
  // path, which "file://" + path did not: a "#" started a fragment and a "%"
  // followed by two hex digits was decoded, so Zotero looked for another file.
  // It also resolves a relative path and writes a Windows drive path as
  // file:///C:/...
  const fileUrl = pathToFileURL(xpiPath).href;

  return installWithClient(client, fileUrl, profileGuard);
}

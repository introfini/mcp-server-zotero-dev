/**
 * Plugin Management Tools
 *
 * Install, reload, and list Zotero plugins
 */

import type { Tool, TextContent } from "@modelcontextprotocol/sdk/types.js";
import { getRdpClient } from "../rdp/session.js";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installWithClient } from "./plugin-install.js";

/**
 * Evaluated in Zotero: the address an add-on runs from, or null. An XPI gives
 * jar:file:///...xpi!/ and a folder (a proxy file, or an unpacked temporary
 * install) gives file:///.../. AddonManager's wrappers have no installPath.
 */
const ORIGIN_OF = `(addon) => {
          try {
            return addon.getResourceURI("").spec;
          } catch (e) {
            return null;
          }
        }`;

/** The "Loaded from" text for an address given by ORIGIN_OF. */
function describeOrigin(uri: string): string {
  const xpi = /^jar:(file:.*)!\/$/.exec(uri);
  const fileUrl = xpi ? xpi[1] : uri;
  if (!fileUrl.startsWith("file:")) return uri;
  try {
    return `${xpi ? "XPI" : "folder"} ${fileURLToPath(fileUrl)}`;
  } catch {
    // Not a path on this system (Zotero running on another one).
    return uri;
  }
}

/**
 * Cut a description to about `max` characters, at the last space when there is
 * one near the limit (Chinese and Japanese text has none).
 */
function shorten(text: string, max = 100): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  // One character more than the limit, to keep a word that ends right at it.
  const head = chars.slice(0, max + 1).join("");
  const atWord = head.replace(/\s+\S{0,20}$/u, "");
  const kept = atWord === head ? chars.slice(0, max).join("") : atWord;
  return kept.replace(/[\s.,;:]+$/, "") + "...";
}

// Tool definitions
export const pluginReloadTool: Tool = {
  name: "zotero_plugin_reload",
  description:
    "Reload a Zotero plugin. " +
    "If a plugin ID is provided, reloads that specific plugin. " +
    "Otherwise reloads the one plugin loaded from a folder or temporarily installed, " +
    "and lists them if there are several.",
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
    "List all installed Zotero plugins/add-ons with their IDs, names, versions, status, " +
    "and the XPI or folder each was loaded from.",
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
        const originOf = ${ORIGIN_OF};
        const addons = await AddonManager.getAllAddons();
        const devAddons = addons.filter(a =>
          a.temporarilyInstalled || originOf(a)?.startsWith("file:")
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

        const originOf = ${ORIGIN_OF};
        const addons = await AddonManager.getAllAddons();

        const result = addons.map(addon => ({
          id: addon.id,
          name: addon.name,
          version: addon.version,
          type: addon.type,
          enabled: addon.isActive,
          temporarilyInstalled: addon.temporarilyInstalled,
          origin: originOf(addon),
          description: addon.description || null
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
    origin: string | null;
    description: string | null;
  }>;

  if (!plugins || plugins.length === 0) {
    return [{ type: "text", text: "No plugins installed" }];
  }

  const lines: string[] = [`Found ${plugins.length} plugin(s):\n`];

  for (const plugin of plugins) {
    const status = [];
    if (!plugin.enabled) status.push("disabled");
    if (plugin.temporarilyInstalled || plugin.origin?.startsWith("file:")) status.push("dev");

    const statusStr = status.length ? ` [${status.join(", ")}]` : "";

    lines.push(`• ${plugin.name} v${plugin.version}${statusStr}`);
    lines.push(`  ID: ${plugin.id}`);
    if (plugin.description) {
      lines.push(`  ${shorten(plugin.description)}`);
    }
    if (plugin.origin) {
      lines.push(`  Loaded from: ${describeOrigin(plugin.origin)}`);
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

  // A guard that cannot be used is refused: ignoring it would install into
  // whichever profile is running.
  const profile = args.profile ?? undefined;
  if (profile !== undefined && (typeof profile !== "string" || !profile.trim())) {
    throw new Error(
      `Invalid profile: expected part of a profile directory's path, got ${JSON.stringify(profile)}. ` +
        "Leave it out to install into the running profile."
    );
  }
  const profileGuard = profile?.trim();

  const client = await getRdpClient();

  // Zotero installs from a file:// URL. pathToFileURL percent-encodes the
  // path, which "file://" + path did not: a "#" started a fragment and a "%"
  // followed by two hex digits was decoded, so Zotero looked for another file.
  // It also resolves a relative path and writes a Windows drive path as
  // file:///C:/...
  const fileUrl = pathToFileURL(xpiPath).href;

  return installWithClient(client, fileUrl, profileGuard);
}

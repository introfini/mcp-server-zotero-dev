/**
 * The server's RDP session: one client per Zotero instance (bridge port),
 * created and connected on first use, and the configuration it connects with.
 *
 * This lives here rather than in index.ts because index.ts starts the MCP
 * server when it is imported. Tool modules import getRdpClient() from this
 * module, which has no side effects on import, so a test can load any of them
 * without a stdio server coming up (#33).
 */

import { createClient, type RDPClient } from "./client.js";
import { loadConfig, type Config } from "../utils/config.js";
import { portContext } from "../utils/targets.js";

const rdpClients = new Map<number, RDPClient>();
let config: Config | null = null;

/**
 * The configuration, read from the environment on first use and kept for the
 * life of the process.
 */
export function getConfig(): Config {
  if (!config) {
    config = loadConfig();
  }
  return config;
}

/**
 * Get or create the RDP client for the Zotero instance of the call in
 * progress, connecting it if it is not connected: the call's `port` argument
 * (see utils/targets.ts), else ZOTERO_RDP_PORT. `timeoutMs` bounds this
 * caller's wait for the connection, not the attempt other calls share.
 */
export async function getRdpClient(opts: { timeoutMs?: number } = {}): Promise<RDPClient> {
  const { rdp } = getConfig();
  const port = portContext.getStore() ?? rdp.port;
  let client = rdpClients.get(port);
  if (!client) {
    client = createClient({
      host: rdp.host,
      port,
    });
    rdpClients.set(port, client);
  }

  if (!client.isConnected()) {
    await client.connect(opts);
  }

  return client;
}

/**
 * Disconnect every RDP client that was created (SIGINT/SIGTERM).
 */
export function disconnectRdpClient(): void {
  for (const client of rdpClients.values()) {
    client.disconnect();
  }
}

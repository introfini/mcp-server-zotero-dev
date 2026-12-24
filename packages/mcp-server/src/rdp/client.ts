/**
 * RDP Client - Connects to Firefox/Zotero DevTools Server
 *
 * Handles:
 * - TCP socket connection
 * - Packet framing (<length>:<json>)
 * - Request/response correlation
 * - Automatic reconnection
 */

import { createConnection, Socket } from "node:net";
import { EventEmitter } from "node:events";
import type {
  RDPResponse,
  RDPErrorResponse,
  ListTabsResponse,
  ListProcessesResponse,
  ProcessDescriptor,
  AttachResponse,
  EvaluateJSResponse,
  GetTargetResponse,
  GetCachedMessagesResponse,
  TabDescriptor,
  GripValue,
  GripObject,
} from "./protocol.js";
import { type ConnectionState, createConnectionState, findMainWindow } from "./actors.js";

export interface RDPClientOptions {
  host: string;
  port: number;
  reconnectDelay?: number;
  maxReconnectAttempts?: number;
  timeout?: number;
  /**
   * How long to wait for the initial RDP greeting after TCP connects (ms).
   * Defaults to `min(timeout, 15000)` so a long request timeout does not hold
   * callers on a stuck socket while still tolerating a busy main thread.
   */
  greetingTimeout?: number;
}

const DEFAULT_GREETING_TIMEOUT_MS = 15000;

const DEFAULT_OPTIONS: Required<RDPClientOptions> = {
  host: "127.0.0.1",
  port: 6100,
  reconnectDelay: 1000,
  maxReconnectAttempts: 3,
  timeout: 30000,
  greetingTimeout: DEFAULT_GREETING_TIMEOUT_MS,
};

class GreetingTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GreetingTimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  // Absorb any later rejection from the shared promise if this caller leaves on timeout first.
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * How long to trust a cached console actor before refreshing (ms)
 * Based on research: actors can become stale after navigation or page changes
 */
const ACTOR_CACHE_TTL_MS = 30000; // 30 seconds

/**
 * How long since last successful operation before we proactively check health
 */
const HEALTH_CHECK_THRESHOLD_MS = 10000; // 10 seconds

/**
 * Keepalive interval - how often to check connection health in background (ms)
 * Set to 0 to disable keepalive
 */
const KEEPALIVE_INTERVAL_MS: number = 30000; // 30 seconds

interface PendingRequest {
  resolve: (value: RDPResponse) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  /** Actor the request was sent to; its reply comes back `from` that actor. */
  to: string;
  /** Request type, e.g. "evaluateJSAsync". */
  type: string;
  /**
   * For evaluateJSAsync: the resultID from the acknowledgment. The result
   * itself arrives later as an "evaluationResult" carrying the same ID.
   */
  resultID?: string;
  /**
   * The request timed out and its caller has been told so; the entry stays
   * as a tombstone until the reply the actor still owes arrives, and that
   * reply is then dropped (see sendMessage()).
   */
  timedOut?: boolean;
}

export class RDPClient extends EventEmitter {
  private options: Required<RDPClientOptions>;
  private socket: Socket | null = null;
  private state: ConnectionState;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private messageIdCounter = 0;
  private buffer = Buffer.alloc(0);
  private reconnectAttempts = 0;

  // Connection health tracking
  private lastSuccessfulOperation = 0;
  private consoleActorCachedAt = 0;
  private consecutiveFailures = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private isKeepaliveEnabled = true;
  // The connection attempt in flight, shared by every caller that arrives
  // before it settles (see connect()).
  private connecting: Promise<void> | null = null;
  // The reconnect in flight, shared the same way (see reconnect()).
  private reconnecting: Promise<void> | null = null;
  // Scheduled automatic reconnect from handleClose(), cancelled on disconnect().
  private reconnectTimer: NodeJS.Timeout | null = null;
  // Incremented on explicit disconnect() so in-flight retries abort cleanly.
  private disconnectGeneration = 0;

  constructor(options: Partial<RDPClientOptions> = {}) {
    super();
    this.options = {
      ...DEFAULT_OPTIONS,
      ...options,
      greetingTimeout:
        options.greetingTimeout ??
        Math.min(options.timeout ?? DEFAULT_OPTIONS.timeout, DEFAULT_GREETING_TIMEOUT_MS),
    };
    this.state = createConnectionState();
  }

  /**
   * Connect to the RDP server
   *
   * The server sends an intro packet immediately after connection
   * containing applicationType and traits. We capture this to initialize
   * the root state.
   *
   * Concurrent callers share one attempt. MCP clients often send several tool
   * calls at once as their first action; each reaches here while
   * isConnected() is still false, and without this guard each opened its own
   * socket on this client and raced the intro packet, so every call failed.
   */
  async connect(opts: { timeoutMs?: number } = {}): Promise<void> {
    if (this.state.connected && this.socket) {
      return;
    }
    if (!this.connecting) {
      const generation = this.disconnectGeneration;
      this.connecting = this.openWithGreetingRetry(generation).finally(() => {
        this.connecting = null;
      });
    }
    return this.waitForAttempt(this.connecting, opts.timeoutMs);
  }

  private waitForAttempt(attempt: Promise<void>, timeoutMs?: number): Promise<void> {
    return this.waitAtMost(
      attempt,
      timeoutMs,
      (seconds) =>
        `Timed out waiting to connect to Zotero RDP at ${this.options.host}:${this.options.port} ` +
        `within ${seconds} s.`
    );
  }

  /** Wait for work other calls may share. A caller that runs out of time leaves; the work goes on. */
  private waitAtMost<T>(work: Promise<T>, timeoutMs: number | undefined, message: (seconds: number) => string): Promise<T> {
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
      return work;
    }
    return withTimeout(work, timeoutMs, () => new Error(message(timeoutMs / 1000)));
  }

  /**
   * Check the connection and replace it if it is dead; resolves to whether it
   * was alive. The check runs on the client's own timeout, never on a
   * caller's: a failed check drops the connection and every evaluation in
   * flight on it, and a caller in a hurry is no evidence that it is dead.
   */
  private async checkHealthOrReconnect(): Promise<boolean> {
    if (await this.checkHealth()) return true;
    await this.reconnect();
    return false;
  }

  /**
   * Retry once on a fresh socket when TCP connects without an RDP greeting:
   * a listener reopened and closed mid-reconnect can leave the accepted socket
   * un-greeted while the next connection succeeds immediately (#52).
   */
  private async openWithGreetingRetry(generation: number): Promise<void> {
    try {
      await this.openConnection();
    } catch (error) {
      if (!(error instanceof GreetingTimeoutError) || this.disconnectGeneration !== generation) {
        throw error;
      }
      await this.openConnection();
    }
  }

  /**
   * Open the socket and wait for the intro packet. Only openWithGreetingRetry() calls this.
   */
  private openConnection(): Promise<void> {
    return new Promise((resolve, reject) => {
      let introReceived = false;

      // A socket still set here is one that isConnected() or a socket error
      // counted as down without destroying it. Destroy it before replacing
      // it, and carry nothing of its connection over (#35): its requests can
      // no longer be answered, its tombstones and actors belong to it, and a
      // partial packet left in the framing buffer would corrupt the new
      // stream.
      if (this.socket) {
        const previous = this.socket;
        this.socket = null;
        previous.destroy();
        this.failPending("Connection closed before a reply arrived");
      }
      this.invalidateActorCache();
      this.buffer = Buffer.alloc(0);

      const socket = createConnection({
        host: this.options.host,
        port: this.options.port,
      });
      this.socket = socket;
      // Every handler below acts only while `socket` is the current one. They
      // used to act on the client whichever socket fired: the close of a
      // replaced socket nulled the new one and failed its requests, and its
      // late data went into the new connection's framing buffer (#35).
      const isCurrent = () => this.socket === socket;

      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      // A port that accepts the TCP connection but never sends the intro (not
      // a DevTools server, or one that is stuck) must fail the attempt. The
      // socket's inactivity timeout did that until it was removed (below).
      const introTimer = setTimeout(() => {
        if (introReceived) return;
        this.removeListener("message", handleIntro);
        if (isCurrent()) this.closeCurrentSocket();
        reject(
          new GreetingTimeoutError(
            `No RDP greeting from ${this.options.host}:${this.options.port} within ` +
              `${this.options.greetingTimeout / 1000} s. Is it the MCP Bridge for Zotero's port?`
          )
        );
      }, this.options.greetingTimeout);

      // Handler for the intro packet that arrives immediately after connection
      const handleIntro = (message: RDPResponse) => {
        if (!introReceived && isCurrent() && "applicationType" in message) {
          introReceived = true;
          clearTimeout(introTimer);
          this.state.root = {
            actorID: "root",
            applicationType: message.applicationType as string,
            traits: (message.traits as Record<string, boolean>) || {},
          };
          // Connected means the handshake is done, not that TCP is up. A call
          // that saw isConnected() between the two skipped the shared attempt
          // and sent to root, and the intro (also from root) answered that
          // request instead of reaching this handler.
          this.state.connected = true;
          this.reconnectAttempts = 0;
          this.consecutiveFailures = 0;
          this.lastSuccessfulOperation = Date.now();
          // Start background health checks
          this.startKeepalive();
          this.emit("connected");
          this.removeListener("message", handleIntro);
          resolve();
        }
      };

      // Listen for the intro packet
      this.on("message", handleIntro);

      // Do NOT call setEncoding('utf8') — the RDP protocol uses byte-length
      // prefixes, so we must work with raw Buffers for correct framing.

      // Enable TCP keepalive to detect dead connections faster
      // This is crucial for detecting when Zotero closes unexpectedly
      socket.setKeepAlive(true, 10000); // 10 second keepalive probe

      socket.on("data", (data: Buffer) => {
        if (isCurrent()) this.handleData(data);
      });
      socket.on("error", (err) => {
        clearTimeout(introTimer);
        this.removeListener("message", handleIntro);
        // A replaced socket's attempt is failed by its close, which follows.
        if (isCurrent()) this.handleError(err, reject);
      });
      socket.on("close", () => {
        clearTimeout(introTimer);
        // A close before the intro packet (bridge restarting, disconnect() or
        // the greeting timeout above) must fail this attempt, or the attempt
        // connect() shares would never settle and every later call would
        // wait on it. That holds for a replaced socket too.
        if (!introReceived) {
          this.removeListener("message", handleIntro);
          reject(
            new Error(
              `Connection to Zotero RDP at ${this.options.host}:${this.options.port} ` +
                "closed before Zotero answered. Ensure the MCP Bridge for Zotero plugin is enabled, then retry."
            )
          );
        }
        if (isCurrent()) this.handleClose();
      });

      // No socket inactivity timeout. It was the request timeout, so an
      // evaluation that ran past it left the socket idle that long and the
      // connection was torn down under it: the next call failed with "Not
      // connected to Zotero" while the code was still running in Zotero. A
      // dead peer is found by TCP keepalive (above) and the health check;
      // each request keeps its own timeout, and the late reply of one that
      // timed out goes to its tombstone (see sendMessage()).
    });
  }

  /**
   * Disconnect from the RDP server
   */
  disconnect(): void {
    this.disconnectGeneration++;
    this.closeCurrentSocket();
  }

  /** Tear down the active socket and pending requests without marking a manual disconnect. */
  private closeCurrentSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Stop keepalive timer
    this.stopKeepalive();

    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.state = createConnectionState();
    this.failPending("Connection closed");
  }

  /**
   * Fail every request still waiting on the current connection and forget its
   * tombstones: nothing more can arrive for them.
   */
  private failPending(reason: string): void {
    this.pendingRequests.forEach((req) => {
      clearTimeout(req.timeout);
      req.reject(new Error(reason));
    });
    this.pendingRequests.clear();
  }

  /**
   * Check if connected
   * Performs multiple checks to detect zombie/half-open connections
   */
  isConnected(): boolean {
    if (!this.state.connected || !this.socket) {
      return false;
    }

    // Check if socket is destroyed
    if (this.socket.destroyed) {
      this.state.connected = false;
      return false;
    }

    // Check if socket is still writable (detects half-open connections)
    if (!this.socket.writable) {
      this.state.connected = false;
      return false;
    }

    return true;
  }

  /**
   * Check if the cached console actor is still considered fresh
   * Based on research: actors can become stale after navigation or extended periods
   */
  private isActorCacheFresh(): boolean {
    if (!this.state.consoleActor) return false;
    const age = Date.now() - this.consoleActorCachedAt;
    return age < ACTOR_CACHE_TTL_MS;
  }

  /**
   * Check if we should proactively verify connection health
   */
  private shouldCheckHealth(): boolean {
    const timeSinceLastSuccess = Date.now() - this.lastSuccessfulOperation;
    return timeSinceLastSuccess > HEALTH_CHECK_THRESHOLD_MS;
  }

  /**
   * Lightweight health check - verifies the connection is alive
   * Uses getRoot() which is a simple, always-available operation
   */
  async checkHealth(): Promise<boolean> {
    if (!this.isConnected()) {
      return false;
    }

    try {
      await this.getRoot();
      this.lastSuccessfulOperation = Date.now();
      this.consecutiveFailures = 0;
      return true;
    } catch {
      this.consecutiveFailures++;
      return false;
    }
  }

  /**
   * Invalidate cached actors - call this when you suspect actors may be stale
   * Based on research: actors become invalid after page navigation, plugin reload, etc.
   */
  invalidateActorCache(): void {
    this.state.consoleActor = undefined;
    this.state.currentTab = undefined;
    this.consoleActorCachedAt = 0;
  }

  /**
   * Start the keepalive timer for background health checks
   * This detects stale/zombie connections before they cause operation failures
   */
  startKeepalive(): void {
    if (this.keepaliveTimer || !this.isKeepaliveEnabled || KEEPALIVE_INTERVAL_MS <= 0) {
      return;
    }

    this.keepaliveTimer = setInterval(async () => {
      if (!this.isConnected()) {
        return;
      }

      // Only check if we haven't had recent activity
      if (!this.shouldCheckHealth()) {
        return;
      }

      const healthy = await this.checkHealth();
      if (!healthy) {
        this.emit("keepaliveFailed");
        // Proactively reconnect to avoid failures on next operation
        try {
          await this.reconnect();
          this.emit("keepaliveReconnected");
        } catch {
          // Reconnect failed - will be retried on next operation
        }
      }
    }, KEEPALIVE_INTERVAL_MS);

    // Don't prevent process exit
    this.keepaliveTimer.unref();
  }

  /**
   * Stop the keepalive timer
   */
  stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  /**
   * Enable or disable keepalive (useful for testing or low-resource environments)
   */
  setKeepaliveEnabled(enabled: boolean): void {
    this.isKeepaliveEnabled = enabled;
    if (!enabled) {
      this.stopKeepalive();
    } else if (this.isConnected()) {
      this.startKeepalive();
    }
  }

  /**
   * Generic retry wrapper for any async operation
   * Handles connection errors, actor errors, and implements exponential backoff
   */
  async withRetry<T>(
    operation: () => Promise<T>,
    options: {
      maxRetries?: number;
      shouldInvalidateActors?: boolean;
      operationName?: string;
    } = {}
  ): Promise<T> {
    const { maxRetries = 2, shouldInvalidateActors = false, operationName = "operation" } = options;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        // Check connection before attempt
        if (!this.isConnected()) {
          if (attempt < maxRetries) {
            await this.reconnect();
          } else {
            throw new Error(
              "Not connected to Zotero. Ensure:\n" +
                "1. Zotero is running\n" +
                "2. MCP Bridge for Zotero plugin is installed\n" +
                `3. Port ${this.options.port} is not blocked`
            );
          }
        }

        const result = await operation();

        // Success - update health tracking
        this.lastSuccessfulOperation = Date.now();
        this.consecutiveFailures = 0;

        return result;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        this.consecutiveFailures++;

        const errorMessage = lastError.message;
        const isActorError = errorMessage.includes("No such actor");
        const isConnectionError =
          errorMessage.includes("Not connected") ||
          errorMessage.includes("Connection closed") ||
          errorMessage.includes("ECONNRESET") ||
          errorMessage.includes("EPIPE") ||
          errorMessage.includes("ETIMEDOUT");

        // Don't retry if we've exhausted attempts
        if (attempt >= maxRetries) {
          break;
        }

        // Actor errors - invalidate cache and retry
        if (isActorError || shouldInvalidateActors) {
          this.invalidateActorCache();
          await this.delay(100 * (attempt + 1));
          continue;
        }

        // Connection errors - full reconnect
        if (isConnectionError) {
          const backoffMs = Math.min(1000 * Math.pow(2, this.consecutiveFailures - 1), 5000);
          await this.delay(backoffMs);
          await this.reconnect();
          continue;
        }

        // Unknown error - don't retry
        break;
      }
    }

    throw lastError || new Error(`${operationName} failed after ${maxRetries + 1} attempts`);
  }

  /**
   * Send a raw RDP message and wait for response, at most `timeoutMs`
   * (default: the client's timeout).
   */
  async sendMessage<T extends RDPResponse>(
    message: Record<string, unknown>,
    timeoutMs: number = this.options.timeout
  ): Promise<T> {
    if (!this.socket || !this.state.connected) {
      throw new Error(
        "Not connected to Zotero. Ensure:\n" +
          "1. Zotero is running\n" +
          "2. MCP Bridge for Zotero plugin is installed\n" +
          `3. Port ${this.options.port} is not blocked`
      );
    }

    return new Promise((resolve, reject) => {
      const messageId = `msg-${++this.messageIdCounter}`;

      // Set up timeout. The entry is not deleted: the actor still owes its
      // reply, and an actor answers its requests in order, so the next reply
      // from it is this request's. Deleting the entry handed that late reply
      // to the next request sent to the same actor (#35); the tombstone takes
      // it instead, and for evaluateJSAsync stays until the evaluationResult
      // carrying the acknowledged resultID arrives.
      const timeout = setTimeout(() => {
        const pending = this.pendingRequests.get(messageId);
        if (pending) pending.timedOut = true;
        reject(new Error(`Request timeout for ${message.type} to ${message.to}`));
      }, timeoutMs);

      this.pendingRequests.set(messageId, {
        resolve: resolve as (value: RDPResponse) => void,
        reject,
        timeout,
        to: String(message.to),
        type: String(message.type),
      });

      // RDP packet format: <length>:<json>
      // The length prefix is the UTF-8 BYTE length, not the JS character
      // count: json.length undercounts any non-ASCII payload (e.g. emoji or
      // accented text inside code strings), which corrupts the stream and
      // wedges the connection. The receive path (processBuffer) already does
      // byte-based framing for the same reason.
      const json = JSON.stringify(message);
      const packet = `${Buffer.byteLength(json, "utf8")}:${json}`;

      this.socket!.write(packet, (err) => {
        if (err) {
          this.pendingRequests.delete(messageId);
          clearTimeout(timeout);
          reject(err);
        }
      });
    });
  }

  /**
   * Get root actor info
   */
  async getRoot(): Promise<void> {
    const response = await this.sendMessage<RDPResponse>({
      to: "root",
      type: "getRoot",
    });

    if ("applicationType" in response) {
      this.state.root = {
        actorID: "root",
        applicationType: response.applicationType as string,
        traits: (response.traits as Record<string, boolean>) || {},
      };
    }
  }

  /**
   * List available tabs/windows
   * Note: Returns empty in Zotero - use listProcesses() instead
   */
  async listTabs(): Promise<TabDescriptor[]> {
    const response = await this.sendMessage<ListTabsResponse>({
      to: "root",
      type: "listTabs",
    });

    return response.tabs || [];
  }

  /**
   * List available processes
   * This is the correct method for Zotero (listTabs returns empty)
   */
  async listProcesses(): Promise<ProcessDescriptor[]> {
    const response = await this.sendMessage<ListProcessesResponse>({
      to: "root",
      type: "listProcesses",
    });

    return response.processes || [];
  }

  /**
   * Attach to a tab to get console actor
   */
  async attachToTab(tabActor: string): Promise<AttachResponse> {
    const response = await this.sendMessage<AttachResponse>({
      to: tabActor,
      type: "attach",
    });

    return response;
  }

  /**
   * Get target info (includes console actor)
   * Works with both tab actors and process descriptors
   */
  async getTarget(actorId: string): Promise<GetTargetResponse> {
    const response = await this.sendMessage<GetTargetResponse>({
      to: actorId,
      type: "getTarget",
    });

    // Handle frame-based response (traditional tabs)
    if (response.frame?.consoleActor) {
      this.state.consoleActor = response.frame.consoleActor;
    }

    // Handle process-based response (Zotero)
    if (response.process?.consoleActor) {
      this.state.consoleActor = response.process.consoleActor;
      // Store additional info about the target
      this.state.currentTab = {
        actorID: response.process.actor,
        title: response.process.title,
        url: response.process.url,
        outerWindowID: response.process.outerWindowID,
      };
    }

    return response;
  }

  /**
   * Execute JavaScript in the Zotero context
   *
   * Implements robust error handling based on Firefox RDP research:
   * - Proactive health checks when connection may be stale
   * - Actor cache invalidation after TTL expires
   * - Automatic reconnection on recoverable errors
   * - Exponential backoff for consecutive failures
   *
   * `opts.timeoutMs` lets one evaluation wait longer (or shorter) than the
   * client's timeout.
   */
  async evaluateJS(
    code: string,
    opts: { timeoutMs?: number } = {},
    retryCount = 0
  ): Promise<EvaluateJSResponse> {
    const maxRetries = 2;
    const timeoutMs = opts.timeoutMs ?? this.options.timeout;

    // Check connection state and reconnect if needed
    if (!this.isConnected()) {
      if (retryCount < maxRetries) {
        await this.reconnect(opts.timeoutMs);
        return this.evaluateJS(code, opts, retryCount + 1);
      }
      throw new Error(
        "Not connected to Zotero. Ensure:\n" +
          "1. Zotero is running\n" +
          "2. MCP Bridge for Zotero plugin is installed\n" +
          `3. Port ${this.options.port} is not blocked`
      );
    }

    // Proactive health check if it's been a while since last success
    // This catches stale connections before they cause errors
    if (this.shouldCheckHealth() && retryCount === 0) {
      const healthy = await this.waitAtMost(
        this.checkHealthOrReconnect(),
        opts.timeoutMs,
        (seconds) =>
          `Zotero did not answer within ${seconds} s, so the code was not sent. Zotero is busy ` +
          "or its connection is stuck; try again, or allow more time."
      );
      if (!healthy) {
        return this.evaluateJS(code, opts, retryCount + 1);
      }
    }

    // Check if cached actor might be stale (based on TTL)
    // Research shows actors can become invalid after navigation/reload
    if (!this.isActorCacheFresh()) {
      this.invalidateActorCache();
    }

    // Ensure we have a console actor
    if (!this.state.consoleActor) {
      await this.acquireConsoleActor(opts.timeoutMs);
      this.consoleActorCachedAt = Date.now();
    }

    if (!this.state.consoleActor) {
      throw new Error("No console actor available. Cannot execute JavaScript.");
    }

    try {
      const response = await this.sendMessage<EvaluateJSResponse>(
        {
          to: this.state.consoleActor,
          type: "evaluateJSAsync",
          text: code,
          mapped: { await: true },
        },
        timeoutMs
      );

      // Success! Update health tracking
      this.lastSuccessfulOperation = Date.now();
      this.consecutiveFailures = 0;

      return response;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.consecutiveFailures++;

      // No answer in time: the code was delivered and is still running in
      // Zotero (an evaluation cannot be cancelled). The connection stays up,
      // and the result, when it comes, goes to the request's tombstone
      // instead of a later call. Re-running blindly would run it twice.
      // Every tool that evaluates code ends up here, but only
      // zotero_execute_js takes a timeout, so the advice names it.
      if (errorMessage.startsWith("Request timeout for evaluateJSAsync")) {
        throw new Error(
          `Zotero did not answer within ${timeoutMs / 1000} s. The code is still running in ` +
            "Zotero (an evaluation cannot be cancelled), and its result will be discarded when " +
            "it arrives. Check its effect before running it again. For a long operation, run " +
            'it with zotero_execute_js and a larger "timeout" (in seconds, up to 600).'
        );
      }

      // Categorize errors based on Firefox RDP research
      const isActorError = errorMessage.includes("No such actor");
      const isConnectionError =
        errorMessage.includes("Not connected") ||
        errorMessage.includes("Connection closed") ||
        errorMessage.includes("ECONNRESET") ||
        errorMessage.includes("EPIPE") ||
        errorMessage.includes("ETIMEDOUT");

      // Actor errors: invalidate cache and retry (actor was destroyed server-side)
      if (isActorError && retryCount < maxRetries) {
        this.invalidateActorCache();
        // Small delay before retry - server may need time to stabilize
        await this.delay(100 * (retryCount + 1));
        return this.evaluateJS(code, opts, retryCount + 1);
      }

      // Connection errors: reconnect so the NEXT call works, but DO NOT
      // resend this code. A connection drop loses the REPLY, not necessarily
      // the request - the eval may have already executed in Zotero, and a
      // blind resend runs its side effects twice (e.g. double plugin
      // installs, duplicated mutations). Surface an honest error and let the
      // caller verify before retrying.
      if (isConnectionError) {
        let reconnected = false;
        try {
          await this.reconnect(opts.timeoutMs);
          reconnected = true;
        } catch {
          // Reconnect failure is secondary; report the original drop.
        }
        throw new Error(
          "Connection lost while waiting for the evaluateJS result; " +
            "the code may or may not have executed in Zotero. " +
            "Verify its effect before re-running " +
            (reconnected
              ? "(the connection has been re-established)."
              : "(reconnection also failed; Zotero may be unreachable).")
        );
      }

      throw error;
    }
  }

  /**
   * Helper for delays (used in retry backoff)
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Reconnect to the RDP server, clearing all cached state
   * Based on research: Firefox requires full disconnect/reconnect, not just reconnect
   *
   * Shared like connect(): a caller that arrives while a reconnect or a
   * connection attempt is in flight waits for it. reconnect() begins with
   * disconnect(), which destroys whatever socket is current, so a second
   * reconnect started during the first one's handshake used to destroy that
   * attempt, and its caller reported a failed reconnection while Zotero was
   * up (#35).
   */
  private reconnect(timeoutMs?: number): Promise<void> {
    return this.waitForAttempt(this.startOrJoinReconnect(), timeoutMs);
  }

  private startOrJoinReconnect(): Promise<void> {
    if (this.reconnecting) return this.reconnecting;
    if (this.connecting) return this.connecting;
    this.reconnecting = this.disconnectAndConnect().finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  /** The reconnect itself. Only startOrJoinReconnect() calls this. */
  private async disconnectAndConnect(): Promise<void> {
    const generation = this.disconnectGeneration;
    // Clear all cached state - actors are definitely invalid after reconnect
    this.invalidateActorCache();
    this.state.root = undefined;
    this.consoleActorCachedAt = 0;

    // Close the active socket cleanly without flagging a manual disconnect
    this.closeCurrentSocket();

    // Small delay before reconnect - gives Zotero time to clean up
    // Based on Bug 1544716: immediate reconnect often fails
    await this.delay(100);
    if (this.disconnectGeneration !== generation) {
      throw new Error("Connection closed");
    }

    // Reconnect
    await this.connect();

    // Reset health tracking on successful reconnect
    this.lastSuccessfulOperation = Date.now();
  }

  /**
   * Get cached console messages
   */
  async getCachedMessages(
    types: string[] = ["ConsoleAPI", "PageError"]
  ): Promise<GetCachedMessagesResponse> {
    if (!this.state.consoleActor) {
      await this.acquireConsoleActor();
    }

    if (!this.state.consoleActor) {
      throw new Error("No console actor available");
    }

    return this.sendMessage<GetCachedMessagesResponse>({
      to: this.state.consoleActor,
      type: "getCachedMessages",
      messageTypes: types,
    });
  }

  /**
   * ensureConsoleActor(), tried twice more before giving up: after 250 ms,
   * then after 1 s on a fresh connection. Nothing has been sent for
   * evaluation at this point, so a retry can never run code twice. "Could
   * not find Zotero console actor" used to end the call outright, typically
   * right after a window opened or closed, while a single retry by hand
   * brought the actor back every time.
   */
  private async acquireConsoleActor(timeoutMs?: number): Promise<void> {
    const delays = [250, 1000];
    for (let attempt = 0; ; attempt++) {
      try {
        await this.ensureConsoleActor();
        return;
      } catch (error) {
        if (attempt >= delays.length) throw error;
        this.invalidateActorCache();
        await this.delay(delays[attempt]);
        if (attempt === delays.length - 1) await this.reconnect(timeoutMs);
      }
    }
  }

  /**
   * Ensure we have a console actor by connecting to the main Zotero process
   *
   * In Zotero, we use listProcesses() instead of listTabs() because
   * Zotero isn't a traditional browser with tabs. The hierarchy is:
   *   root -> listProcesses -> getTarget(processDescriptor) -> consoleActor
   */
  private async ensureConsoleActor(): Promise<void> {
    // Get root if needed
    if (!this.state.root) {
      await this.getRoot();
    }

    // First, try the process-based approach (works for Zotero)
    try {
      const processes = await this.listProcesses();
      const parentProcess = processes.find((p) => p.isParent);

      if (parentProcess) {
        const target = await this.getTarget(parentProcess.actor);

        // Check for console actor in process response
        if (target.process?.consoleActor) {
          this.state.consoleActor = target.process.consoleActor;
          return;
        }

        // Check for console actor in frame response (fallback)
        if (target.frame?.consoleActor) {
          this.state.consoleActor = target.frame.consoleActor;
          return;
        }
      }
    } catch (error) {
      // Process approach failed, try tabs as fallback
    }

    // Fallback: Try tab-based approach (traditional Firefox)
    const tabs = await this.listTabs();
    const mainWindow = findMainWindow(tabs);

    if (mainWindow) {
      // Store current tab
      this.state.currentTab = {
        actorID: mainWindow.actor,
        title: mainWindow.title,
        url: mainWindow.url,
        outerWindowID: mainWindow.outerWindowID,
      };

      // Try getTarget
      try {
        const target = await this.getTarget(mainWindow.actor);
        if (target.frame?.consoleActor || target.process?.consoleActor) {
          return; // Console actor set in getTarget
        }
      } catch {
        // Try attach as last resort
      }

      // Last resort: attach to tab
      try {
        const attached = await this.attachToTab(mainWindow.actor);
        if ("consoleActor" in attached) {
          this.state.consoleActor = attached.consoleActor as string;
          return;
        }
      } catch {
        // Attach failed
      }
    }

    // If we get here, we couldn't find a console actor
    if (!this.state.consoleActor) {
      throw new Error(
        "Could not find Zotero console actor. Ensure:\n" +
          "1. Zotero is running\n" +
          "2. MCP Bridge for Zotero plugin is installed\n" +
          "3. Try restarting Zotero"
      );
    }
  }

  /**
   * Handle incoming data from socket
   *
   * Data arrives as raw Buffers (no setEncoding) because the RDP protocol
   * uses byte-length prefixes. Using setEncoding('utf8') would convert to
   * a JS string where .length counts characters, not bytes — breaking
   * framing for any message containing multi-byte UTF-8 (e.g., emoji).
   */
  private handleData(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    this.processBuffer();
  }

  /**
   * Process buffered data to extract complete messages
   *
   * RDP packet format: <byte_length>:<json_utf8>
   * The length prefix is the byte count of the JSON payload.
   * We work entirely with Buffers to ensure correct byte-based framing.
   */
  private processBuffer(): void {
    while (true) {
      // Find the colon separator for the length prefix
      const colonIndex = this.buffer.indexOf(0x3a); // 0x3a = ':'
      if (colonIndex === -1) {
        break;
      }

      const lengthStr = this.buffer.subarray(0, colonIndex).toString("ascii");
      const length = parseInt(lengthStr, 10);

      if (isNaN(length)) {
        // Invalid packet, skip this byte
        this.buffer = this.buffer.subarray(1);
        continue;
      }

      const messageStart = colonIndex + 1;
      const messageEnd = messageStart + length;

      if (this.buffer.length < messageEnd) {
        // Incomplete message, wait for more data
        break;
      }

      // Decode the JSON payload from UTF-8 bytes to a JS string
      const messageStr = this.buffer.subarray(messageStart, messageEnd).toString("utf8");
      this.buffer = this.buffer.subarray(messageEnd);

      try {
        const message = JSON.parse(messageStr) as RDPResponse;
        this.handleMessage(message);
      } catch (error) {
        this.emit("error", new Error(`Failed to parse RDP message: ${messageStr}`));
      }
    }
  }

  /**
   * Known RDP event types that are unsolicited notifications, not responses
   */
  private static readonly EVENT_TYPES = new Set([
    "frameUpdate",
    "tabNavigated",
    "newSource",
    "tabDetached",
    "workerListChanged",
    "documentEvent",
    "pageError",
    "consoleAPICall",
    "reflowActivity",
    "styleSheetsAdded",
    "styleSheetsRemoved",
    // The root actor's notifications (devtools/server/actors/root.js sends
    // them `from` root) and the descriptors' and watcher's. A reply never
    // carries these types, but a request to the same actor may be pending
    // when one arrives, and matching by actor would take it as the reply.
    "tabListChanged",
    "processListChanged",
    "addonListChanged",
    "serviceWorkerRegistrationListChanged",
    "descriptor-destroyed",
    "target-destroyed-form",
  ]);

  /**
   * Events that indicate actors may have been invalidated
   * Based on geckordp research: navigation and detach events invalidate actors
   */
  private static readonly ACTOR_INVALIDATING_EVENTS = new Set([
    "tabNavigated",
    "tabDetached",
    "frameUpdate",
    "workerListChanged",
  ]);

  /**
   * Whether an event means the cached console actor can no longer be used.
   *
   * Every frameUpdate used to count, but a target announces its own window
   * with a frameUpdate (`{frames: [{id, url}]}`) right after getTarget. So the
   * actor fetched for one call was dropped before the next, every call made
   * a new ParentProcessTarget, and the old ones lived on for the whole
   * connection, each sending its own frameUpdate for every window opened or
   * closed (traced on Zotero 11.0-beta.3: targets 6, 24, 42, 60... one per
   * call; four events for one window closed after four calls). Now only the
   * CURRENT target's report that its own window was destroyed counts
   * (`{frames: [{id, destroy: true}]}` with the target's outerWindowID, or
   * `destroyAll`); with the id unknown, any destroyed frame of the current
   * target does. tabNavigated, tabDetached and workerListChanged still count.
   */
  private invalidatesConsoleActor(message: RDPResponse): boolean {
    const type = message.type as string;
    if (!RDPClient.ACTOR_INVALIDATING_EVENTS.has(type)) return false;
    if (type !== "frameUpdate") return true;
    const target = this.state.currentTab;
    if (!target || message.from !== target.actorID) return false;
    if (message.destroyAll) return true;
    const frames = Array.isArray(message.frames)
      ? (message.frames as Array<{ id?: number; destroy?: boolean }>)
      : [];
    return frames.some(
      (f) => f.destroy === true && (target.outerWindowID === undefined || f.id === target.outerWindowID)
    );
  }

  /**
   * Handle a parsed RDP message
   */
  private handleMessage(message: RDPResponse): void {
    // Check if this is an unsolicited event (not a response to a request)
    // Events have a "type" field with known event names
    const messageType = message.type as string | undefined;
    if (messageType && RDPClient.EVENT_TYPES.has(messageType)) {
      // Check if this event invalidates our cached actors
      // Based on research: navigation/detach events make actors stale
      if (this.invalidatesConsoleActor(message)) {
        this.invalidateActorCache();
        this.emit("actorsInvalidated", messageType);
      }

      // This is an event, not a response - emit and don't consume pending requests
      this.emit("message", message);
      return;
    }

    // Correlate the reply with the request it answers. The protocol orders
    // replies per actor, not across actors, and evaluateJSAsync results can
    // complete in any order. Handing every reply to the oldest pending request
    // (the previous approach) gave parallel calls each other's results.
    const match = this.findPendingFor(message);
    if (!match) {
      // Unsolicited message (event)
      this.emit("message", message);
      return;
    }
    const [messageId, pending] = match;

    // evaluateJSAsync acknowledgment: { from, resultID }. Remember the ID and
    // keep waiting for the "evaluationResult" that carries it. A tombstone
    // records it too, so that result is recognised as late when it comes.
    if (
      pending.type === "evaluateJSAsync" &&
      pending.resultID === undefined &&
      "resultID" in message &&
      !("type" in message) &&
      !("result" in message) &&
      !("error" in message)
    ) {
      pending.resultID = String(message.resultID);
      return;
    }

    clearTimeout(pending.timeout);
    this.pendingRequests.delete(messageId);

    if (pending.timedOut) {
      // The late reply of a request whose caller already got a timeout.
      this.emit("lateReply", message);
      return;
    }

    if ("error" in message) {
      pending.reject(new Error((message as RDPErrorResponse).message || message.error as string));
    } else {
      pending.resolve(message);
    }
  }

  /**
   * Find the pending request a message answers, or undefined for an event.
   *
   * - An "evaluationResult" belongs to the evaluateJSAsync whose
   *   acknowledgment carried the same resultID.
   * - Any other reply belongs to the oldest request sent to the actor it
   *   comes `from` that is still waiting for its direct reply. That may be a
   *   tombstone: a request that timed out still holds its place in its
   *   actor's order.
   * - A packet from an actor with no request pending is an event. Firefox's
   *   DevTools server sends every reply `from` the actor the request was
   *   addressed `to`, noSuchActor errors included, and queues each actor's
   *   replies in request order (DevToolsServerConnection.onPacket and
   *   _queueResponse in devtools-server-connection.js). The fallback this
   *   replaces gave such a packet to the oldest request to any actor, so a
   *   notification whose type is missing from EVENT_TYPES resolved an
   *   unrelated request.
   */
  private findPendingFor(message: RDPResponse): [string, PendingRequest] | undefined {
    if (message.type === "evaluationResult" && "resultID" in message) {
      const resultID = String(message.resultID);
      for (const entry of this.pendingRequests) {
        if (entry[1].resultID === resultID) return entry;
      }
      return undefined;
    }

    for (const entry of this.pendingRequests) {
      if (entry[1].resultID !== undefined) continue; // acknowledged; waits for evaluationResult
      if (entry[1].to === message.from) return entry;
    }
    return undefined;
  }

  /**
   * Handle socket errors
   */
  private handleError(error: Error, initialReject?: (error: Error) => void): void {
    this.state.connected = false;

    if (initialReject) {
      initialReject(
        new Error(
          `Cannot connect to Zotero RDP at ${this.options.host}:${this.options.port}. ` +
            `Ensure Zotero is running with the MCP Bridge for Zotero plugin installed.\n` +
            `Original error: ${error.message}`
        )
      );
    } else {
      this.emit("error", error);
    }
  }

  /**
   * Handle socket close
   */
  private handleClose(): void {
    const wasConnected = this.state.connected;
    this.state.connected = false;
    this.socket = null;

    // Fail pending requests immediately - their replies can never arrive on
    // a closed socket. They previously sat out the full request timeout
    // (30s by default) before erroring.
    this.failPending("Connection closed before a reply arrived");

    if (wasConnected) {
      this.emit("disconnected");

      // Attempt reconnection
      if (this.reconnectAttempts < this.options.maxReconnectAttempts) {
        this.reconnectAttempts++;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.emit("reconnecting", this.reconnectAttempts);
          this.connect().catch(() => {
            // Reconnection failed, will try again if attempts remain
          });
        }, this.options.reconnectDelay);
      }
    }
  }

  /**
   * Get connection state
   */
  getState(): Readonly<ConnectionState> {
    return { ...this.state };
  }

  /**
   * Convert a Grip value to a plain JavaScript value (simplified)
   */
  static gripToValue(grip: GripValue): unknown {
    if (grip === null || grip === undefined) {
      return grip;
    }

    if (typeof grip !== "object") {
      return grip; // Primitive
    }

    // Handle longString type - return initial content for sync access
    // Use gripToValueAsync for full string content
    if ("type" in grip && grip.type === "longString") {
      const longStr = grip as { initial: string; length: number; actor: string };
      // If initial contains all content, return it
      if (longStr.initial && longStr.initial.length >= longStr.length) {
        return longStr.initial;
      }
      // Otherwise return the grip object itself - caller needs to use async method
      return grip;
    }

    if ("type" in grip && grip.type === "object") {
      const gripObj = grip as GripObject;
      if (gripObj.class === "Array" && gripObj.preview?.items) {
        return gripObj.preview.items.map((item) => RDPClient.gripToValue(item));
      }
      if (gripObj.preview && "ownProperties" in gripObj.preview && gripObj.preview.ownProperties) {
        const result: Record<string, unknown> = {};
        for (const [key, prop] of Object.entries(gripObj.preview.ownProperties)) {
          result[key] = RDPClient.gripToValue((prop as { value: GripValue }).value);
        }
        return result;
      }
      // Return a placeholder for complex objects
      return `[${gripObj.class}]`;
    }

    if ("type" in grip && grip.type === "symbol") {
      return Symbol.for((grip as { name: string }).name);
    }

    return grip;
  }

  /**
   * Check if a value is a longString grip that needs async fetching
   */
  static isLongString(value: unknown): value is { type: "longString"; actor: string; length: number; initial: string } {
    return (
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      (value as { type: string }).type === "longString" &&
      "actor" in value
    );
  }

  /**
   * Fetch the full content of a long string from its actor
   */
  async fetchLongString(actor: string, length: number): Promise<string> {
    const response = await this.sendMessage({
      to: actor,
      type: "substring",
      start: 0,
      end: length,
    });
    return (response as unknown as { substring: string }).substring;
  }

  /**
   * Convert a Grip value to a plain JavaScript value, fetching long strings asynchronously
   */
  async gripToValueAsync(grip: GripValue): Promise<unknown> {
    const syncValue = RDPClient.gripToValue(grip);

    // If it's a longString grip, fetch the full content
    if (RDPClient.isLongString(syncValue)) {
      return this.fetchLongString(syncValue.actor, syncValue.length);
    }

    return syncValue;
  }
}

// Export a singleton instance with default options from environment
export function createClient(options?: Partial<RDPClientOptions>): RDPClient {
  return new RDPClient({
    host: process.env.ZOTERO_RDP_HOST || options?.host || DEFAULT_OPTIONS.host,
    port: parseInt(process.env.ZOTERO_RDP_PORT || "", 10) || options?.port || DEFAULT_OPTIONS.port,
    ...options,
  });
}

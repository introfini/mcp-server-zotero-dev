/**
 * RDPClient bookkeeping: which packet answers which request, and which socket
 * an event belongs to (#35).
 *
 * These run against a scripted RDP server, not a live Zotero. What they check
 * is the client's own state: the requests it is waiting on, the socket it
 * counts as current, the reconnect in flight. Only a scripted server can hold
 * a reply past its request's timeout, delay an intro by a fixed time, or keep
 * a replaced socket open long enough for its late events to arrive, and what
 * Zotero would evaluate plays no part in any of it.
 */
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { RDPClient, type RDPClientOptions } from "../src/rdp/index.js";
import { FakeRdp, fakeCode, type FakeOptions } from "./fake-rdp.mjs";

type Packet = Record<string, unknown>;

interface Conn {
  /** 0 for the first connection the server accepted, 1 for the next, ... */
  index: number;
  sock: net.Socket;
  send(packet: Packet): void;
}

interface ScriptedServer {
  port: number;
  conns: Conn[];
  close(): Promise<void>;
}

const INTRO: Packet = { from: "root", applicationType: "browser", traits: {} };

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let servers: ScriptedServer[] = [];
let fakes: FakeRdp[] = [];
let clients: RDPClient[] = [];

afterEach(async () => {
  for (const c of clients) c.disconnect();
  clients = [];
  await Promise.all([...servers.map((s) => s.close()), ...fakes.map((f) => f.stop())]);
  servers = [];
  fakes = [];
});

/** A connected client on a FakeRdp (tests/fake-rdp.mts), which answers the whole evaluateJS flow. */
async function onFake(options: FakeOptions = {}, timeout?: number): Promise<{ fake: FakeRdp; client: RDPClient }> {
  const fake = new FakeRdp(options);
  fakes.push(fake);
  const client = clientFor(await fake.start(), timeout);
  await client.connect();
  return { fake, client };
}

/**
 * A scripted RDP server. Like Firefox's DevTools server it sends the intro
 * packet on accept (after `introDelayMs(index)` for that connection), then
 * hands every request to `onRequest`.
 */
async function rdpServer(
  onRequest: (conn: Conn, msg: Packet) => void,
  opts: { introDelayMs?: (index: number) => number; allowHalfOpen?: boolean } = {}
): Promise<ScriptedServer> {
  const conns: Conn[] = [];
  const server = net.createServer({ allowHalfOpen: opts.allowHalfOpen ?? false }, (sock) => {
    sock.on("error", () => { /* the client may drop the socket at any time */ });
    const conn: Conn = {
      index: conns.length,
      sock,
      send(packet) {
        if (sock.destroyed || !sock.writable) return;
        const json = JSON.stringify(packet);
        sock.write(`${Buffer.byteLength(json)}:${json}`);
      },
    };
    conns.push(conn);
    setTimeout(() => conn.send(INTRO), opts.introDelayMs?.(conn.index) ?? 0);
    let buf = Buffer.alloc(0);
    sock.on("data", (data: Buffer) => {
      buf = Buffer.concat([buf, data]);
      for (;;) {
        const colon = buf.indexOf(0x3a);
        if (colon < 0) break;
        const len = Number(buf.subarray(0, colon).toString("ascii"));
        if (buf.length < colon + 1 + len) break;
        const msg = JSON.parse(buf.subarray(colon + 1, colon + 1 + len).toString("utf8")) as Packet;
        buf = buf.subarray(colon + 1 + len);
        onRequest(conn, msg);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const scripted: ScriptedServer = {
    port: (server.address() as net.AddressInfo).port,
    conns,
    close() {
      for (const c of conns) c.sock.destroy();
      return new Promise((r) => server.close(() => r()));
    },
  };
  servers.push(scripted);
  return scripted;
}

/**
 * A busy Zotero main thread: replies wait until release(), in the order their
 * requests arrived; after release() they go out at once.
 */
function mainThread(): { reply(send: () => void): void; release(): void } {
  let held: Array<() => void> | null = [];
  return {
    reply(send) {
      if (held) held.push(send);
      else send();
    },
    release() {
      const queued = held ?? [];
      held = null;
      queued.forEach((send) => send());
    },
  };
}

let evaluations = 0;

/**
 * Answers what evaluateJS() sends, in the shapes Zotero uses (actor names
 * shortened): getRoot, listProcesses, getTarget, and evaluateJSAsync answered
 * twice, an acknowledgment then an evaluationResult. The result is the code.
 */
function zoteroLike(conn: Conn, msg: Packet): void {
  if (msg.type === "getRoot") {
    conn.send(INTRO);
  } else if (msg.type === "listProcesses") {
    conn.send({ from: "root", processes: [{ actor: "process1", isParent: true }] });
  } else if (msg.type === "getTarget") {
    conn.send({ from: msg.to, process: { actor: "target1", consoleActor: "console1" } });
  } else if (msg.type === "evaluateJSAsync") {
    const resultID = `e${++evaluations}`;
    conn.send({ from: msg.to, resultID });
    conn.send({ from: msg.to, type: "evaluationResult", resultID, result: msg.text });
  }
}

function clientFor(port: number, timeoutOrOpts: number | Partial<RDPClientOptions> = 2000): RDPClient {
  const opts = typeof timeoutOrOpts === "number" ? { timeout: timeoutOrOpts } : timeoutOrOpts;
  const client = new RDPClient({ host: "127.0.0.1", port, ...opts });
  client.setKeepaliveEnabled(false);
  clients.push(client);
  return client;
}

/** As if nothing had succeeded for a while: the next evaluation checks the connection first. */
function healthCheckDue(client: RDPClient): void {
  (client as unknown as { lastSuccessfulOperation: number }).lastSuccessfulOperation = 0;
}

describe("a reply that arrives after its request timed out (#35 item 1)", () => {
  it("does not hand an evaluation's late acknowledgment and result to the next evaluation", async () => {
    // The repro from #35. A synchronous eval holds Zotero's main thread past
    // the request timeout: every reply waits until `release()`. Eval A times
    // out before its acknowledgment, eval B goes to the same console actor,
    // then the main thread frees up and A's acknowledgment and result arrive
    // first. Before the fix, A's acknowledgment gave B A's resultID and B
    // resolved with "A-result".
    const zotero = mainThread();
    const server = await rdpServer((conn, msg) => {
      if (msg.to === "root") {
        zotero.reply(() => conn.send(INTRO));
        return;
      }
      const resultID = `r${String(msg.text)}`;
      zotero.reply(() => {
        conn.send({ from: "console1", resultID });
        conn.send({ from: "console1", type: "evaluationResult", resultID, result: `${String(msg.text)}-result` });
      });
    });
    const client = clientFor(server.port, 500);
    await client.connect();

    const a = client.sendMessage({ to: "console1", type: "evaluateJSAsync", text: "A" });
    // Keepalive-style traffic (its reply is held too). It keeps the socket's
    // idle timer, which equals the request timeout, from closing the
    // connection before B is sent.
    await delay(250);
    const root = client.sendMessage({ to: "root", type: "getRoot" });
    await expect(a).rejects.toThrow(/Request timeout for evaluateJSAsync to console1/);

    const b = client.sendMessage({ to: "console1", type: "evaluateJSAsync", text: "B" });
    zotero.release();
    expect((await b).result).toBe("B-result");
    await expect(root).resolves.toMatchObject({ from: "root" });
  });

  it("does not hand a plain request's late reply to the next request to that actor", async () => {
    // The same for a request answered once: root answers its requests in
    // order, so the first reply that comes from root after a timeout is the
    // timed-out request's own.
    const zotero = mainThread();
    let listed = 0;
    const server = await rdpServer((conn, msg) => {
      if (msg.type === "listProcesses") {
        const reply = { from: "root", processes: [{ actor: `process${++listed}`, isParent: true }] };
        zotero.reply(() => conn.send(reply));
      } else if (msg.type === "evaluateJSAsync") {
        conn.send({ from: msg.to, resultID: "k" });
        conn.send({ from: msg.to, type: "evaluationResult", resultID: "k", result: "kept alive" });
      }
    });
    const client = clientFor(server.port, 300);
    await client.connect();

    const first = client.sendMessage({ to: "root", type: "listProcesses" });
    // Traffic on another actor keeps the socket's idle timer from firing.
    await delay(200);
    await client.sendMessage({ to: "console1", type: "evaluateJSAsync", text: "keepalive" });
    await expect(first).rejects.toThrow(/Request timeout for listProcesses to root/);

    const second = client.sendMessage({ to: "root", type: "listProcesses" });
    zotero.release();
    expect((await second).processes).toEqual([{ actor: "process2", isParent: true }]);
  });
});

describe("a packet from an actor with no request pending", () => {
  it("is emitted as an event, not taken as the reply to a request sent to another actor", async () => {
    // A notification of a type missing from EVENT_TYPES used to fall back to
    // the oldest pending request. Arriving while listProcesses waited, it
    // resolved listProcesses with no `processes`, so no parent process was
    // found and the console-actor lookup could end in "Could not find Zotero
    // console actor".
    const notification = { from: "server1.conn0.watcher2", type: "someUnlistedNotification", items: [] };
    const server = await rdpServer((conn, msg) => {
      if (msg.type === "listProcesses") {
        conn.send(notification);
        conn.send({ from: "root", processes: [{ actor: "process1", isParent: true }] });
      }
    });
    const client = clientFor(server.port);
    await client.connect();
    const events: Packet[] = [];
    client.on("message", (m: Packet) => events.push(m));

    const reply = await client.sendMessage({ to: "root", type: "listProcesses" });
    expect(reply.processes).toEqual([{ actor: "process1", isParent: true }]);
    expect(events).toEqual([notification]);
  });

  it("does not take the root actor's own notification as the reply to a request to root", async () => {
    // The root actor sends processListChanged, tabListChanged, ... `from`
    // root, so matching by actor alone gives one to a pending listProcesses.
    const server = await rdpServer((conn, msg) => {
      if (msg.type === "listProcesses") {
        conn.send({ from: "root", type: "processListChanged" });
        conn.send({ from: "root", processes: [{ actor: "process1", isParent: true }] });
      }
    });
    const client = clientFor(server.port);
    await client.connect();
    const reply = await client.sendMessage({ to: "root", type: "listProcesses" });
    expect(reply.processes).toEqual([{ actor: "process1", isParent: true }]);
  });
});

describe("overlapping reconnects (#35 item 2)", () => {
  it("share one attempt instead of tearing down each other's", async () => {
    // Every connection after the first waits 300 ms for its intro (a busy
    // Zotero). Two evaluations find the connection down 150 ms apart, so the
    // second arrives after reconnect()'s 100 ms pause, while the first one's
    // attempt is still waiting for the intro. Before the fix the second
    // reconnect() began with disconnect(), which destroyed that attempt: the
    // first evaluation failed with "closed before Zotero answered" while
    // Zotero was up.
    const server = await rdpServer(zoteroLike, { introDelayMs: (i) => (i === 0 ? 0 : 300) });
    const client = clientFor(server.port);
    await client.connect();
    client.disconnect();

    const first = client.evaluateJS("first");
    await delay(150);
    const second = client.evaluateJS("second");
    const [a, b] = await Promise.all([first, second]);
    expect(a.result).toBe("first");
    expect(b.result).toBe("second");
    expect(server.conns).toHaveLength(2); // the first connection and one reconnect
  });
});

describe("events from a socket that has been replaced (#35 item 3)", () => {
  /**
   * The state the issue describes: isConnected() finds the socket no longer
   * writable and counts the connection as down without destroying it, and
   * the next connect() opens a new socket. end() on the client's socket
   * stands in for whatever stopped it being writable. listProcesses is held
   * until release() and names the connection it came in on.
   *
   * connect() destroys the old socket before it opens the new one, so the
   * network can no longer reach the client through it, and its close has
   * already fired by the time connect() returns. The tests therefore emit
   * on the old Socket object itself: the isCurrent() guards are what keeps
   * its handlers off the new connection, and an event the network can no
   * longer produce would leave them untested.
   */
  async function withReplacedSocket() {
    const zotero = mainThread();
    const server = await rdpServer(
      (conn, msg) => {
        if (msg.type !== "listProcesses") return;
        zotero.reply(() => conn.send({ from: "root", processes: [{ actor: `process-on-conn${conn.index}`, isParent: true }] }));
      },
      { allowHalfOpen: true }
    );
    const client = clientFor(server.port);
    await client.connect();
    const oldSocket = (client as unknown as { socket: net.Socket }).socket;
    oldSocket.end();
    // What getRdpClient() does for every tool call:
    if (!client.isConnected()) await client.connect();
    expect(server.conns).toHaveLength(2);
    expect((client as unknown as { socket: net.Socket }).socket).not.toBe(oldSocket);
    return { client, oldSocket, zotero };
  }

  /** An RDP packet framed as it arrives on the wire. */
  function frame(packet: Packet): Buffer {
    const json = JSON.stringify(packet);
    return Buffer.from(`${Buffer.byteLength(json)}:${json}`);
  }

  it("does not let the old socket's close fail the new connection's requests or drop it", async () => {
    const { client, oldSocket, zotero } = await withReplacedSocket();
    const reply = client.sendMessage({ to: "root", type: "listProcesses" });
    reply.catch(() => { /* asserted below; avoids an unhandled rejection while waiting */ });
    oldSocket.emit("close", false); // the old socket's close, while the request waits on the new one
    await delay(50);
    zotero.release();
    expect((await reply).processes).toEqual([{ actor: "process-on-conn1", isParent: true }]);
    expect(client.isConnected()).toBe(true);
  });

  it("does not take a late packet on the old socket as a reply on the new connection", async () => {
    const { client, oldSocket, zotero } = await withReplacedSocket();
    const reply = client.sendMessage({ to: "root", type: "listProcesses" });
    reply.catch(() => { /* asserted below; avoids an unhandled rejection while waiting */ });
    oldSocket.emit("data", frame({ from: "root", processes: [{ actor: "stale", isParent: true }] }));
    await delay(50);
    zotero.release();
    expect((await reply).processes).toEqual([{ actor: "process-on-conn1", isParent: true }]);
  });
});

describe("timeouts", () => {
  it("keep the connection when an evaluation outlives its timeout, and drop its late result", async () => {
    // The socket's inactivity timeout was the request timeout, so an
    // evaluation that ran past it left the socket idle that long and the
    // connection was torn down under it: the next call failed with "Not
    // connected to Zotero" while the code was still running in Zotero.
    const { fake, client } = await onFake({}, 200);
    const late: unknown[] = [];
    client.on("lateReply", (m: Packet) => late.push(m.result));
    const error = await client.evaluateJS(fakeCode("late", 600)).then(() => null, (e: Error) => e);
    await delay(150); // past the old inactivity timeout
    expect(client.isConnected()).toBe(true);
    expect(error?.message).toMatch(/^Zotero did not answer within 0\.2 s\. The code is still running in Zotero/);
    expect((await client.evaluateJS(fakeCode("next"))).result).toBe("next");
    await delay(400); // the late result has arrived
    expect(late).toEqual(["late"]);
    expect((await client.evaluateJS(fakeCode("after"))).result).toBe("after");
    expect(fake.connections).toBe(1);
  });

  it("let one call wait longer than the default", async () => {
    const { client } = await onFake({}, 100);
    const r = await client.evaluateJS(fakeCode("slow but allowed", 250), { timeoutMs: 1000 });
    expect(r.result).toBe("slow but allowed");
  });

  it("fail connect(), instead of hanging, on a port that accepts but never sends the RDP greeting", async () => {
    const silent = net.createServer(() => { /* accept and say nothing */ });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", () => r()));
    try {
      const client = clientFor((silent.address() as net.AddressInfo).port, 200);
      await expect(client.connect()).rejects.toThrow(/No RDP greeting/);
    } finally {
      await new Promise<void>((r) => silent.close(() => r()));
    }
  });

  it("uses greetingTimeout rather than a long request timeout and retries only once on a silent port (#52)", async () => {
    const server = await rdpServer(zoteroLike, { introDelayMs: () => 60_000 });
    const client = clientFor(server.port, { timeout: 10_000, greetingTimeout: 100 });
    const t0 = Date.now();
    await expect(client.connect()).rejects.toThrow(/No RDP greeting.*within 0\.1 s/);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(server.conns).toHaveLength(2);
  });

  it("retries once on a fresh socket when the first connection accepts TCP but never sends the greeting (#52)", async () => {
    // Connection 0 accepts TCP and stays silent; connection 1 greets and works.
    const server = await rdpServer(zoteroLike, {
      introDelayMs: (i) => (i === 0 ? 60_000 : 0),
    });
    const client = clientFor(server.port, { timeout: 5000, greetingTimeout: 120 });
    await client.connect();
    expect(server.conns).toHaveLength(2);
    expect((await client.evaluateJS("ok")).result).toBe("ok");
  });

  it("recovers when an automatic reconnect lands on an un-greeted socket while a call is waiting (#52)", async () => {
    // Connection 0 greets and drops; connection 1 (auto-reconnect) accepts TCP
    // without greeting; connection 2 (the retry) greets normally.
    const server = await rdpServer(zoteroLike, {
      introDelayMs: (i) => (i === 1 ? 60_000 : 0),
    });
    const client = clientFor(server.port, {
      timeout: 5000,
      greetingTimeout: 120,
      reconnectDelay: 30,
    });
    await client.connect();
    expect((await client.evaluateJS("before")).result).toBe("before");

    // Simulate the listener closing the first connection while reopening.
    const reconnecting = new Promise<void>((resolve) => {
      client.once("reconnecting", () => resolve());
    });
    server.conns[0].sock.destroy();
    await reconnecting;
    // Wait until the auto-reconnect socket (conn 1) has been accepted and is stuck.
    while (server.conns.length < 2) await delay(10);

    const res = await client.evaluateJS("after-drop", { timeoutMs: 2000 });
    expect(res.result).toBe("after-drop");
    expect(server.conns).toHaveLength(3);
  });

  it("bounds a call's wait on a shared connection attempt by its own timeoutMs (#52)", async () => {
    const server = await rdpServer(zoteroLike, {
      introDelayMs: () => 400,
    });
    const client = clientFor(server.port, { timeout: 5000, greetingTimeout: 2000 });
    const shared = client.connect();
    while (server.conns.length < 1) await delay(10);

    const t0 = Date.now();
    await expect(client.evaluateJS("impatient", { timeoutMs: 120 })).rejects.toThrow(/timed out|within 0\.12 s/i);
    expect(Date.now() - t0).toBeLessThan(350);

    // The impatient caller's timeout must not tear down the shared attempt.
    await expect(shared).resolves.toBeUndefined();
    expect((await client.evaluateJS("patient")).result).toBe("patient");
  });

  // The health check decides whether the connection is dead, for every call on
  // it. A caller's timeoutMs says how long that caller waits, nothing more.
  it("does not drop a busy connection, and the evaluation running on it, for a call with a short timeoutMs", async () => {
    let busy = false;
    const zotero = mainThread();
    const server = await rdpServer((conn, msg) => {
      if (busy) zotero.reply(() => zoteroLike(conn, msg));
      else if (msg.text === "long") zotero.reply(() => zoteroLike(conn, msg));
      else zoteroLike(conn, msg);
    });
    const client = clientFor(server.port, 5000);
    await client.connect();
    await client.evaluateJS("warm up");
    const long = client.evaluateJS("long");
    busy = true;
    healthCheckDue(client);

    const t0 = Date.now();
    await expect(client.evaluateJS("impatient", { timeoutMs: 120 })).rejects.toThrow(/did not answer within 0\.12 s.*was not sent/s);
    expect(Date.now() - t0).toBeLessThan(1000);

    zotero.release();
    expect((await long).result).toBe("long");
    expect((await client.evaluateJS("next")).result).toBe("next");
    expect(server.conns).toHaveLength(1);
  });

  it("finds a dead connection in the client's timeout, however long the call's timeoutMs is", async () => {
    let dead = false;
    const server = await rdpServer((conn, msg) => {
      if (!(dead && conn.index === 0)) zoteroLike(conn, msg);
    });
    const client = clientFor(server.port, 300);
    await client.connect();
    await client.evaluateJS("warm up");
    dead = true;
    healthCheckDue(client);

    const t0 = Date.now();
    expect((await client.evaluateJS("patient", { timeoutMs: 5000 })).result).toBe("patient");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(server.conns).toHaveLength(2);
  });

  it("replaces a dead connection even when the call that found it gave up first", async () => {
    let dead = false;
    const server = await rdpServer((conn, msg) => {
      if (!(dead && conn.index === 0)) zoteroLike(conn, msg);
    });
    const client = clientFor(server.port, 400);
    await client.connect();
    await client.evaluateJS("warm up");
    dead = true;
    healthCheckDue(client);

    await expect(client.evaluateJS("impatient", { timeoutMs: 80 })).rejects.toThrow(/was not sent/);
    while (server.conns.length < 2) await delay(20);
    expect((await client.evaluateJS("next", { timeoutMs: 80 })).result).toBe("next");
  });

  it("does not open a retry socket if disconnect() is called while waiting for the greeting", async () => {
    const server = await rdpServer(zoteroLike, {
      introDelayMs: () => 60_000,
    });
    const client = clientFor(server.port, { timeout: 5000, greetingTimeout: 120 });
    const pending = client.connect();
    while (server.conns.length < 1) await delay(10);

    client.disconnect();
    await expect(pending).rejects.toThrow(/closed before Zotero answered/);
    await delay(250);
    expect(server.conns).toHaveLength(1);
  });
});

describe("the console actor", () => {
  /** What Zotero sends right after getTarget: the target announcing its window. */
  const announce = (target: string) => [
    { from: target, type: "frameUpdate", frames: [{ id: 3, url: "chrome://zotero/content/zoteroPane.xhtml" }] },
  ];
  const destroyed = (from: string, id: number) => ({ from, type: "frameUpdate", frames: [{ id, destroy: true, url: "" }] });

  it("stays across calls: the target announcing its own window is not a reason to drop it", async () => {
    // Each call used to make a new ParentProcessTarget (traced on 11.0-beta.3).
    const { fake, client } = await onFake({ afterGetTarget: announce });
    for (let i = 0; i < 10; i++) expect((await client.evaluateJS(fakeCode(i))).result).toBe(i);
    expect(fake.getTargets).toBe(1);
  });

  it("is dropped when the target's own window is destroyed, and only then", async () => {
    const { fake, client } = await onFake({ afterGetTarget: announce });
    await client.evaluateJS(fakeCode(1));
    fake.broadcast(destroyed("parentProcessTarget1", 42)); // another window closed
    fake.broadcast(destroyed("parentProcessTarget99", 3)); // an older target's report
    await delay(30);
    await client.evaluateJS(fakeCode(2));
    expect(fake.getTargets).toBe(1);
    fake.broadcast(destroyed("parentProcessTarget1", 3)); // the target's own window
    await delay(30);
    expect((await client.evaluateJS(fakeCode(3))).result).toBe(3);
    expect(fake.getTargets).toBe(2);
  });

  it("is looked for again when it cannot be found at first", async () => {
    const { client } = await onFake({ failGetTarget: 1 });
    expect((await client.evaluateJS(fakeCode("found"))).result).toBe("found");
  });
});

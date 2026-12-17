// The connection to the relay when something is wrong: each case names its real cause (a limit, a proxy, a
// login that never ends, a lost account, a wrong clock), and nothing waits for ever. Fake servers, no relay.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { CLOSE } from "@peerlink/protocol";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { loadOrCreateIdentity, type Identity } from "../src/identity.ts";
import { REFUSED_WAIT, RelayCallError, RelayConnection, RelayHttp, httpProblem, limitEnd } from "../src/relay-client.ts";

let tmp = "";
let identity: Identity;
const closers: Array<() => void> = [];

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-rc-"));
  process.env.PEERLINK_HOME = tmp;
  await sodiumReady();
  identity = (await loadOrCreateIdentity({ relay: "http://127.0.0.1:1" })).identity;
});
afterAll(async () => {
  for (const c of closers) c();
  delete process.env.PEERLINK_HOME;
  await fs.rm(tmp, { recursive: true, force: true });
});

const portOf = (s: { address(): unknown }) => (s.address() as { port: number }).port;

/** A WebSocket server that refuses the upgrade with a normal HTTP status, or runs `onSocket`. */
async function wsServer(o: { status?: number; onSocket?: (ws: WebSocket, n: number) => void }): Promise<number> {
  let n = 0;
  const wss = new WebSocketServer({ port: 0, ...(o.status ? { verifyClient: (_i: unknown, cb: (ok: boolean, code?: number) => void) => cb(false, o.status) } : {}) });
  wss.on("connection", (ws) => o.onSocket?.(ws, ++n));
  await new Promise<void>((r) => (wss.address() ? r() : wss.once("listening", () => r())));
  closers.push(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
  });
  return portOf(wss);
}

const challenge = (ws: WebSocket, ts = Date.now()) => ws.send(JSON.stringify({ t: "challenge", nonce: "n", ts }));

/** Connect, and wait until the connection says it is offline `times` times; returns the reasons. */
async function offline(port: number, opts: ConstructorParameters<typeof RelayConnection>[6] = {}, times = 1): Promise<{ reasons: string[]; conn: RelayConnection }> {
  const conn = new RelayConnection(`http://127.0.0.1:${port}`, identity, "s", "abcdef", { machine: "", folder: "" }, () => 0, opts);
  const reasons: string[] = [];
  conn.on("state", (s, d) => void (s === "offline" && reasons.push(d ?? "")));
  conn.start();
  for (const end = Date.now() + 15_000; reasons.length < times && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  return { reasons, conn };
}

describe("a helper that the server refuses does not ask for ever", () => {
  it("waits longer after each no: at most 30 minutes for a wrong login, 5 for too many sessions", () => {
    expect([1, 2, 3, 4, 5, 9, 10, 99].map((n) => REFUSED_WAIT.login(n) / 1000)).toEqual([1, 2, 30, 60, 120, 1800, 1800, 1800]);
    expect([1, 2, 4, 5, 99].map((n) => REFUSED_WAIT.sessions(n) / 1000)).toEqual([30, 60, 240, 300, 300]);
    // A whole day of a wrong login: under 60 tries (before: about 2,900, each with a new sign-up).
    let [t, n] = [0, 0];
    while (t < 86_400_000) t += REFUSED_WAIT.login(++n);
    expect(n).toBeLessThan(60);
  });

  it("a login that works and drops at once, again and again: the waits grow", async () => {
    const at: number[] = [];
    const port = await wsServer({
      onSocket: (ws) => {
        at.push(Date.now());
        challenge(ws);
        ws.on("message", () => {
          ws.send(JSON.stringify({ t: "ready", online: [], requests: 0 }));
          setTimeout(() => ws.close(1011, "broken"), 20);
        });
      },
    });
    const { conn } = await offline(port, {}, 3);
    for (const end = Date.now() + 12_000; at.length < 4 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    await conn.stop();
    // (Each wait is random, from a half to one and a half: 1 s, 2 s, 4 s.)
    expect(at[3]! - at[2]!).toBeGreaterThan(1900);
  }, 30_000);

  it("the day in the server's words: only a real one, not over a month away", () => {
    const now = Date.parse("2026-12-17T10:00:00Z");
    expect(limitEnd("server limit; again on 2026-12-25", now)).toBe(Date.parse("2026-12-25"));
    for (const x of ["again on 2030-01-01", "again on 2026-12-01", "again on 2026-99-99", "run this: again on soon", ""]) expect(limitEnd(x, now)).toBeNull();
  });
});

describe("the WebSocket connection names the real cause", () => {
  it("a limit (429), a proxy (403) and a server error (503)", async () => {
    for (const [status, want] of [
      [429, /too many requests from this network, or it reached its limit for today/],
      [403, /a proxy, a firewall or a login page of this network answered instead of the peerlink server/],
      [503, /has a problem right now \(HTTP 503\)/],
    ] as const) {
      const { reasons, conn } = await offline(await wsServer({ status }));
      await conn.stop();
      expect(reasons[0], String(status)).toMatch(want);
      expect(reasons[0]).toContain("peerlink keeps trying");
    }
  });

  it("404 (the relay does not know this code any more): signs up again by itself", async () => {
    let signUps = 0;
    const { reasons, conn } = await offline(await wsServer({ status: 404 }), { onAuthFailed: async () => void signUps++ });
    await conn.stop();
    expect(reasons[0]).toBe("the peerlink server does not know this computer, so peerlink is signing up again.");
    expect(signUps).toBe(1);
  });

  it("an account with changed keys that the server lost: says that it cannot sign up again, and what to do", async () => {
    const { conn } = await offline(await wsServer({ status: 404 }), {
      onAuthFailed: async () => {
        throw new RelayCallError(409, "conflict", "this relay does not know the rotated keys of this code");
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(conn.lastError).toContain("cannot sign up again");
    expect(conn.lastError).toContain("peerlink uninstall");
    await conn.stop();
  });

  it("a network that opens the socket and passes nothing on: the login has a time limit", async () => {
    const { reasons, conn } = await offline(await wsServer({}), { loginMs: 200 });
    await conn.stop();
    expect(reasons[0]).toContain("did not finish the login. A proxy or a firewall on this network may block WebSocket connections");
  });

  it("a slow login that the server ended is no refused login; a login refused again and again names the host name", async () => {
    let signUps = 0;
    const slow = await offline(await wsServer({ onSocket: (ws) => ws.close(CLOSE.AUTH_FAILED, "login timeout") }), { onAuthFailed: async () => void signUps++ });
    await slow.conn.stop();
    expect(slow.reasons[0]).toContain("dropped (4001 login timeout)");
    expect(signUps).toBe(0);
    const refused = await offline(await wsServer({ onSocket: (ws) => ws.close(CLOSE.AUTH_FAILED, "auth failed") }), { onAuthFailed: async () => void signUps++ }, 3);
    await refused.conn.stop();
    expect(refused.reasons[0]).toBe("the peerlink server did not accept this device's login, so peerlink is signing up again.");
    expect(refused.reasons[2]).toContain("use the address (host name) that the server itself sees");
    expect(signUps).toBeGreaterThan(0);
  }, 20_000);

  it("the clock of this computer against the server's; a request with no answer ends with 'did not answer'", async () => {
    const port = await wsServer({
      onSocket: (ws) => {
        ws.on("message", (d) => {
          if ((JSON.parse(d.toString()) as { t: string }).t === "auth") ws.send(JSON.stringify({ t: "ready", online: [], requests: 0 }));
        });
        challenge(ws, Date.now() - 10 * 60_000);
      },
    });
    const conn = new RelayConnection(`http://127.0.0.1:${port}`, identity, "s", "abcdef", { machine: "", folder: "" }, () => 0);
    conn.start();
    await conn.waitOnline(5000);
    expect(Math.round(conn.clockOffMs / 60_000)).toBe(10);
    await expect(conn.request("send", {}, 100)).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("did not answer in time") });
    await conn.stop();
  });
});

describe("HTTP requests", () => {
  it("a page that is not from a peerlink server, a 5xx page, and no connection are named as that", async () => {
    let status = 200;
    const server = http.createServer((_q, res) => {
      res.statusCode = status;
      res.end("<html>Please log in to the hotel Wi-Fi</html>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => server.close());
    const r = new RelayHttp(`http://127.0.0.1:${portOf(server)}`, identity);
    await expect(r.op("send", {})).rejects.toMatchObject({ code: "http_error", message: expect.stringContaining("a login page of this network answered instead") });
    status = 502;
    await expect(r.op("send", {})).rejects.toThrow(/has a problem right now \(HTTP 502\)/);
    await expect(new RelayHttp("http://127.0.0.1:9", identity).op("send", {})).rejects.toMatchObject({ code: "offline", message: expect.stringContaining("cannot be reached") });
  });

  it("every sentence fits in the 240 characters that are kept of an error", () => {
    for (const s of [429, 403, 503]) expect(new RelayCallError(s, "http_error", httpProblem("relay.peerlink-cli.com", s)).message).toBe(httpProblem("relay.peerlink-cli.com", s));
  });
});

// Protocol-level ping frames; no pong within the deadline -> drop and reconnect with backoff.
import { afterAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelayConnection, reconnectWait } from "../src/relay-client.ts";
import { loadOrCreateIdentity } from "../src/identity.ts";

let wss: WebSocketServer | null = null;
let tmp = "";

afterAll(async () => {
  wss?.close();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

describe("after a lost connection", () => {
  it("the wait is random over the whole time, so many sessions never come back at one moment", () => {
    expect([reconnectWait(1000, 0), reconnectWait(1000, 1), reconnectWait(30_000, 0), reconnectWait(30_000, 1)]).toEqual([500, 1500, 15_000, 45_000]);
    const waits = Array.from({ length: 1000 }, () => reconnectWait(30_000));
    const busiest = Math.max(...Array.from({ length: 45 }, (_, s) => waits.filter((w) => Math.floor(w / 1000) === s).length));
    expect(busiest).toBeLessThan(80);
  });
});

describe("keepalive", () => {
  it("sends protocol pings (not text frames) and reconnects when no pong comes back", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pl-ka-"));
    process.env.PEERLINK_HOME = tmp;
    const { identity } = await loadOrCreateIdentity();
    // A server that never answers pings (autoPong off) but completes the login.
    wss = new WebSocketServer({ port: 0, autoPong: false });
    let pings = 0;
    let textFrames = 0;
    let connections = 0;
    wss.on("connection", (ws) => {
      connections++;
      ws.on("ping", () => pings++);
      ws.on("message", (d) => {
        const f = JSON.parse(d.toString());
        if (f.t === "auth") ws.send(JSON.stringify({ t: "ready", online: [], requests: 0 }));
        else textFrames++;
      });
      ws.send(JSON.stringify({ t: "challenge", nonce: "n" }));
    });
    const port = (wss.address() as { port: number }).port;
    const conn = new RelayConnection(`http://127.0.0.1:${port}`, identity, "s", "abcdef", { machine: "m", folder: "f" }, () => 0, { pingMs: 150, deadMs: 200 });
    const states: string[] = [];
    conn.on("state", (s) => states.push(s));
    conn.start();
    const end = Date.now() + 6000;
    while (connections < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    await conn.stop();
    delete process.env.PEERLINK_HOME;
    expect(pings).toBeGreaterThan(0);
    expect(textFrames).toBe(0); // keepalive is never an application message
    expect(connections).toBeGreaterThanOrEqual(2); // dropped and reconnected
    expect(states).toContain("offline");
  });
});

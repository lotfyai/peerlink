// No polling. While idle, the helper makes no HTTP requests at all; delivery comes over the one WebSocket.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/count-fetch.mjs");
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

beforeAll(async () => {
  relay = await startRelay();
});
afterAll(async () => {
  for (const p of peers) await p.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("no polling", () => {
  it("an idle helper sends no HTTP requests; a message still arrives at once", async () => {
    const ha = await newHome("np-a");
    const hb = await newHome("np-b");
    homes.push(ha, hb);
    initIdentity(ha, relay.url, "A");
    initIdentity(hb, relay.url, "B");
    const logB = path.join(hb, "fetch.log");
    const a = await startPeer(ha, "a");
    const b = await startPeer(hb, "b", { NODE_OPTIONS: `--import=${PRELOAD}`, PEERLINK_FETCH_LOG: logB });
    peers.push(a, b);
    const inv = await a.call("create_invite", { name: "B" });
    await b.call("accept_invite", { link: inv.data.link });
    await a.waitEvent((e) => e.meta.event === "invite_accepted");
    const before = existsSync(logB) ? readFileSync(logB, "utf8").split("\n").filter(Boolean).length : 0;
    await new Promise((r) => setTimeout(r, 8000)); // idle
    const t0 = Date.now();
    await a.send("B", "pushed, not polled");
    const e = await b.waitEvent((x) => x.content === "pushed, not polled");
    expect(e).toBeTruthy();
    expect(Date.now() - t0).toBeLessThan(1000);
    const after = existsSync(logB) ? readFileSync(logB, "utf8").split("\n").filter(Boolean).length : 0;
    expect(before).toBeGreaterThan(0); // the preload works (registration, invite)
    expect(after - before).toBe(0); // nothing while idle, nothing to receive
  });
});

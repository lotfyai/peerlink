// Connection problems name the real cause and one fix: too many open sessions for one person (never
// "server offline" or "session name in use"), and a peerlink server that cannot be reached.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
let home: string;
const peers: Peer[] = [];

beforeAll(async () => {
  relay = await startRelay({ limits: { maxSessions: 2 } });
  home = await newHome("limit");
  initIdentity(home, relay.url, "Mo");
});

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  await fs.rm(home, { recursive: true, force: true });
});

describe("connection limit", () => {
  it("the third session of one person says: you already have 2 sessions open; close one", async () => {
    for (const s of ["one", "two"]) {
      const p = await startPeer(home, s);
      peers.push(p);
      await p.waitOnline();
    }
    const third = await startPeer(home, "three", {}, { waitOnline: false });
    peers.push(third);
    let say = "";
    for (let i = 0; i < 40 && !say.includes("sessions open"); i++) {
      say = String((await third.call("command", { args: "status" })).data.say);
      if (!say.includes("sessions open")) await new Promise((r) => setTimeout(r, 250));
    }
    expect(say).toContain(
      "This session: not connected. you already have 2 peerlink sessions open, the most for one person. Close a peerlink session you do not use; this one tries again in 30 seconds.",
    );
    expect(say).not.toMatch(/offline|name .* in use/i);
  }, 60_000);

  it("a server that cannot be reached: the session says so and that peerlink keeps trying", async () => {
    const h2 = await newHome("unreachable");
    try {
      initIdentity(h2, relay.url, "Nour");
      const file = path.join(h2, "identity.json");
      const id = JSON.parse(await fs.readFile(file, "utf8"));
      id.relay = "http://127.0.0.1:9";
      await fs.writeFile(file, JSON.stringify(id));
      const p = await startPeer(h2, "far", {}, { waitOnline: false });
      peers.push(p);
      let say = "";
      for (let i = 0; i < 40 && !say.includes("cannot be reached"); i++) {
        say = String((await p.call("command", { args: "status" })).data.say);
        if (!say.includes("cannot be reached")) await new Promise((r) => setTimeout(r, 250));
      }
      expect(say).toContain("not connected. the peerlink server cannot be reached (127.0.0.1:9). Check the internet connection; peerlink keeps trying.");
    } finally {
      await fs.rm(h2, { recursive: true, force: true });
    }
  }, 60_000);
});

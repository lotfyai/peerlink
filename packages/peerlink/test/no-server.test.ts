// The server does not answer, or its month is used up: sessions of one person on one computer still work, from their start on.
// Everything else says one clear sentence, and no helper asks the server again and again.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { CLOSE } from "@peerlink/protocol";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
const peers: Peer[] = [];
const homes: string[] = [];
beforeAll(async () => void (relay = await startRelay()), 60_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 });
});

/** A person who signed up before, and whose server is at `url` now. */
async function homeWith(url: string): Promise<string> {
  const h = await newHome("alone");
  homes.push(h);
  initIdentity(h, relay.url, "Lotfy");
  const file = path.join(h, "identity.json");
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, "utf8")), relay: url }));
  return h;
}
async function session(h: string, project: string): Promise<Peer> {
  const dir = path.join(h, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(h, "", { PEERLINK_NAME: "", CLAUDE_PROJECT_DIR: dir, PEERLINK_AGENT: "claude-code" }, { waitOnline: false });
  peers.push(p);
  await p.signal({ event: "SessionStart", source: "startup", session_id: `c-${project}` });
  await p.userSays();
  await p.signal({ event: "Stop" });
  return p;
}
const cmd = (p: Peer, args: string) => p.call("command", { args });
const say = async (p: Peer) => String((await cmd(p, "status")).data.say);

async function ownSessionsTalk(h: string): Promise<[Peer, Peer]> {
  const shop = await session(h, "shop");
  const blog = await session(h, "blog");
  const t0 = Date.now();
  const there = await cmd(shop, "message blog: is the build green?");
  expect(there.data.status, there.text).toBe("delivered");
  expect(Date.now() - t0).toBeLessThan(3000);
  const e = await blog.waitEvent((x) => x.content === "is the build green?");
  await blog.reply(e.meta.msg_id, "yes, it is green");
  await shop.waitEvent((x) => x.content === "yes, it is green");
  expect(await say(shop)).toContain("Your other sessions: blog");
  return [shop, blog];
}

describe("the server cannot be reached", () => {
  it("two sessions of one person start, know each other's name, send and answer", async () => {
    const h = await homeWith("http://127.0.0.1:9");
    const [shop] = await ownSessionsTalk(h);
    expect(await say(shop)).toMatch(/not connected\..*cannot be reached/);
  }, 90_000);
});

describe("the month of the server is used up", () => {
  it("own sessions go on; the person reads the day; a helper asks again after hours, not after seconds", async () => {
    const day = new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10);
    const srv = http.createServer((_q, r) => void r.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: "server_limit", message: `this peerlink server reached its limit for this month, so it takes no new messages. It works again on ${day} at 00:00 UTC` })));
    let tries = 0;
    const wss = new WebSocketServer({ server: srv });
    wss.on("connection", (ws) => void (tries++, ws.close(CLOSE.RATE_LIMITED, `server limit of this month reached; no connections today; again on ${day}`)));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const h = await homeWith(`http://127.0.0.1:${(srv.address() as { port: number }).port}`);
      const [shop] = await ownSessionsTalk(h);
      await new Promise((r) => setTimeout(r, 5000));
      const s = await say(shop);
      expect(s).toContain("The peerlink server reached its limit. It works again on ");
      expect(s).toContain("Your own sessions on this computer still reach each other.");
      // One try for each of the two sessions.
      expect(tries).toBe(2);
    } finally {
      for (const c of wss.clients) c.terminate();
      srv.close();
    }
  }, 90_000);
});

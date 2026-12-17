// The first typed command of a session comes while its connection to the server is just starting (a helper that a command
// woke): it waits for the connection, and never says "not connected". A server that is gone does not make it wait for long.
import { afterAll, beforeAll, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import net from "node:net";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

let relay: LocalRelay;
let slow: net.Server;
let delay = 0;
const homes: string[] = [];
const peers: Peer[] = [];

beforeAll(async () => {
  relay = await startRelay();
  const port = Number(new URL(relay.url).port);
  // Each new connection to the server takes `delay` ms, as over a slow line.
  slow = net.createServer((a) => {
    a.on("error", () => {});
    a.pause();
    setTimeout(() => {
      const b = net.connect(port, "127.0.0.1", () => a.pipe(b).pipe(a));
      b.on("error", () => a.destroy());
      a.on("close", () => b.destroy());
    }, delay);
  });
  await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
}, 60_000);
afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  slow.close();
  await relay.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

async function person(name: string, url: string): Promise<string> {
  const h = await newHome(name);
  homes.push(h);
  // (init runs in a blocking child process, so the slow line of this process cannot serve it: the address changes after it.)
  initIdentity(h, relay.url, "Nora");
  const file = `${h}/identity.json`;
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replaceAll(relay.url, url));
  return h;
}

it("a slow connection: the first command waits for it", async () => {
  const home = await person("first-slow", `http://127.0.0.1:${(slow.address() as net.AddressInfo).port}`);
  delay = 1200;
  const p = await startPeer(home, "shop", {}, { waitOnline: false });
  peers.push(p);
  const r = await p.call("command", { args: "status" });
  expect(String(r.data.say)).toContain("● online");
}, 40_000);

it("no server at all: the answer comes soon, and says what is wrong", async () => {
  const home = await person("first-gone", "http://127.0.0.1:9");
  const p = await startPeer(home, "shop", {}, { waitOnline: false });
  peers.push(p);
  const t = Date.now();
  const r = await p.call("command", { args: "status" });
  expect(String(r.data.say)).toContain("not connected");
  expect(Date.now() - t).toBeLessThan(6_000);
}, 40_000);

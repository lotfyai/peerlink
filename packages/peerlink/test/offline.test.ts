// The internet goes away in the middle of the work: real helpers, a real relay, and a line between them that is cut.
import { afterAll, beforeAll, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import net from "node:net";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { CLI, newHome, nextBarNotice, startPeer, type Peer } from "./fixtures/peer.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

let relay: LocalRelay;
let line: net.Server;
let up = true;
const sockets = new Set<net.Socket>();
const homes: string[] = [];
const peers: Peer[] = [];

beforeAll(async () => {
  relay = await startRelay();
  const port = Number(new URL(relay.url).port);
  line = net.createServer((c) => {
    if (!up) return c.destroy();
    const s = net.connect(port, "127.0.0.1");
    for (const x of [c, s]) {
      sockets.add(x);
      x.on("error", () => {}).on("close", () => (sockets.delete(x), c.destroy(), s.destroy()));
    }
    c.pipe(s).pipe(c);
  });
  await new Promise<void>((r) => line.listen(0, "127.0.0.1", r));
}, 60_000);

afterAll(async () => {
  for (const p of peers) await p.close();
  line?.close();
  for (const s of sockets) s.destroy();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

it("a message typed while the connection is down waits, and arrives one time when the line is back", async () => {
  const url = `http://127.0.0.1:${(line.address() as net.AddressInfo).port}`;
  const [a, b] = await Promise.all(
    ["ann", "ben"].map(async (n) => {
      const home = await newHome(`off-${n}`);
      homes.push(home);
      // (Not with execFileSync: the line runs in this process.)
      await promisify(execFile)(process.execPath, [CLI, "init", "--relay", url, "--name", n], { env: { ...process.env, PEERLINK_HOME: home } });
      const p = await startPeer(home, n);
      peers.push(p);
      return p;
    }),
  );
  const inv = await a!.call("create_invite", { name: "ben" });
  await b!.call("accept_invite", { link: inv.data.link });
  await nextBarNotice(a!.home);

  up = false;
  for (const s of sockets) s.destroy();
  const r = await a!.call("command", { args: "message ben: typed in the train" });
  expect(String(r.data.say ?? r.text)).toContain("waits on this computer\n\n  It goes out by itself when the connection is back. Do not send it again.");
  expect(b!.events.filter((e) => e.content.includes("typed in the train"))).toHaveLength(0);
  up = true;
  await b!.waitEvent((e) => e.content.includes("typed in the train"), 60_000);
  await new Promise((x) => setTimeout(x, 3000));
  expect(b!.events.filter((e) => e.content.includes("typed in the train")).length).toBeLessThanOrEqual(1);
}, 120_000);

it("every connection breaks for a few seconds (the server restarts): a send in that moment tries again by itself and arrives, one time", async () => {
  const url = `http://127.0.0.1:${(line.address() as net.AddressInfo).port}`;
  const [a, b] = await Promise.all(
    [["cid", url], ["dan", url]].map(async ([n, r]) => {
      const home = await newHome(`gap-${n}`);
      homes.push(home);
      await promisify(execFile)(process.execPath, [CLI, "init", "--relay", r!, "--name", n!], { env: { ...process.env, PEERLINK_HOME: home } });
      const p = await startPeer(home, n!);
      peers.push(p);
      return p;
    }),
  );
  const inv = await a!.call("create_invite", { name: "dan" });
  await b!.call("accept_invite", { link: inv.data.link });
  await nextBarNotice(a!.home);
  const first = await a!.call("command", { args: "message dan/dan: before the gap" });
  expect(first.data.status, first.text).toBe("delivered");
  await b!.waitEvent((e) => e.content === "before the gap", 20_000);
  // Every line breaks with no goodbye, and the server is back after 3 s.
  up = false;
  for (const s of sockets) s.destroy();
  setTimeout(() => (up = true), 2000);
  const t0 = Date.now();
  const r = await a!.call("command", { args: "message dan/dan: in the gap" });
  expect(r.data.status, r.text).toBe("delivered");
  expect(Date.now() - t0).toBeLessThan(15_000);
  await b!.waitEvent((e) => e.content === "in the gap", 20_000);
  await new Promise((x) => setTimeout(x, 1500));
  expect(b!.events.filter((e) => e.content === "in the gap")).toHaveLength(0);
}, 120_000);

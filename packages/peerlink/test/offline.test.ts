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
  expect(String(r.data.say ?? r.text)).toContain("waits on this computer\n\n  There is no connection now. When it is back, it goes out by itself.");
  expect(b!.events.filter((e) => e.content.includes("typed in the train"))).toHaveLength(0);
  up = true;
  await b!.waitEvent((e) => e.content.includes("typed in the train"), 60_000);
  await new Promise((x) => setTimeout(x, 3000));
  expect(b!.events.filter((e) => e.content.includes("typed in the train")).length).toBeLessThanOrEqual(1);
}, 120_000);

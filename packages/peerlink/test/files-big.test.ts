// 60 files of 10 MB in one day, in two messages (50 and 10): all arrive, with the same bytes (no count of files in a day:
// d0d8708b). Runs only with PEERLINK_BIG_TEST=1 (it moves 600 MB through the local relay).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer, shareBoth } from "./fixtures/peer.ts";

const big = process.env.PEERLINK_BIG_TEST === "1";
let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function setup(label: string, display: string, project: string): Promise<{ home: string; dir: string; peer: Peer }> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relay.url, display);
  const dir = path.join(`${home}-projects`, project);
  await fs.mkdir(dir, { recursive: true });
  const peer = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(peer);
  return { home, dir, peer };
}

describe.skipIf(!big)("the daily maximum", () => {
  let ali: Awaited<ReturnType<typeof setup>>, sara: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    relay = await startRelay(); // 10 MB a file, 50 files a message, no count of files in a day
    ali = await setup("bali", "Ali", "ali-app");
    sara = await setup("bsara", "Sara", "payments");
    const inv = await ali.peer.call("command", { args: "invite" });
    await sara.peer.call("command", { args: `accept ${String(inv.data.link)}` });
    await shareBoth(ali.peer, "sara", sara.peer, "ali");
    for (let i = 0; i < 60 && !String((await ali.peer.call("command", { args: "status" })).data.say).includes("sara/payments"); i++) await new Promise((r) => setTimeout(r, 250));
    const line = "All payment tests are green on main. ".repeat(4).slice(0, 99) + "\n";
    const body = line.repeat(Math.floor(10_000_000 / line.length)).padEnd(10_000_000, "x");
    for (let i = 1; i <= 60; i++) await fs.writeFile(path.join(ali.dir, `part-${String(i).padStart(2, "0")}.txt`), body);
  }, 300_000);
  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
    for (const h of homes) {
      await fs.rm(h, { recursive: true, force: true });
      await fs.rm(`${h}-projects`, { recursive: true, force: true });
    }
  });

  it("60 files of 10 MB in two messages in one day: all arrive whole", async () => {
    const { createHash } = await import("node:crypto");
    const names = Array.from({ length: 60 }, (_, i) => `part-${String(i + 1).padStart(2, "0")}.txt`);
    const t0 = Date.now();
    for (const part of [names.slice(0, 50), names.slice(50)]) {
      const sent = await ali.peer.call("command", { args: `message sara: the parts @${part.join(" @")}` });
      expect(sent.isError, sent.text).toBeFalsy();
    }
    const want = createHash("sha256").update(await fs.readFile(path.join(ali.dir, "part-01.txt"))).digest("hex");
    const ins = async () => ((JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as { files_in?: Array<{ name: string; state: string; path?: string }> }).files_in ?? []).filter((f) => /^part-\d\d\.txt$/.test(f.name) && f.state === "downloaded");
    for (let i = 0; i < 1200 && (await ins()).length < 60; i++) await new Promise((r) => setTimeout(r, 500));
    const got = await ins();
    expect(new Set(got.map((f) => f.name))).toEqual(new Set(names));
    for (const f of got) expect(createHash("sha256").update(await fs.readFile(f.path!)).digest("hex"), f.name).toBe(want);
    console.log(`60 x 10 MB went in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }, 900_000);
});

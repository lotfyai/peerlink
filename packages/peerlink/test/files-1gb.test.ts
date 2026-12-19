// A file between people goes end to end, up to 250 MB for now (87b98919, 2ff30d75: 1 GB once the pieces go to the
// disk): 200 MB arrives with the same bytes, and the receiving helper's peak memory is printed; a file over the limit is
// refused before any piece goes. Runs only with PEERLINK_BIG_TEST=1
// (it moves 200 MB through the local relay).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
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

const sha = (file: string) =>
  new Promise<string>((ok, no) => {
    const h = createHash("sha256");
    createReadStream(file).on("data", (b) => h.update(b)).on("end", () => ok(h.digest("hex"))).on("error", no);
  });

/** The largest resident memory (MB) of the processes under `root` (the keeper and its helper), sampled now. */
function treeRssMb(root: number): number {
  const rows = execFileSync("ps", ["-eo", "pid=,ppid=,rss="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite));
  const kids = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of rows) if (kids.has(ppid!) && !kids.has(pid!)) (kids.add(pid!), (grew = true));
  }
  return Math.max(0, ...rows.filter(([pid]) => kids.has(pid!)).map(([, , rss]) => rss! / 1024));
}

describe.skipIf(!big)("a file between people, end to end, up to 250 MB", () => {
  let ali: Awaited<ReturnType<typeof setup>>, sara: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    relay = await startRelay();
    ali = await setup("gali", "Ali", "ali-app");
    sara = await setup("gsara", "Sara", "payments");
    const inv = await ali.peer.call("command", { args: "invite" });
    await sara.peer.call("command", { args: `accept ${String(inv.data.link)}` });
    await shareBoth(ali.peer, "sara", sara.peer, "ali");
    for (let i = 0; i < 60 && !String((await ali.peer.call("command", { args: "status" })).data.say).includes("sara/payments"); i++) await new Promise((r) => setTimeout(r, 250));
    // 200 MB of text that does not repeat in each piece (a counter in every line).
    const out = await fs.open(path.join(ali.dir, "big.log"), "w");
    const chunk: string[] = [];
    let n = 0;
    for (let written = 0; written < 200_000_000; ) {
      chunk.length = 0;
      for (let i = 0; i < 20_000; i++) chunk.push(`line ${String(n++).padStart(9, "0")} of the build log: all payment tests are green\n`);
      const s = chunk.join("");
      await out.write(s);
      written += s.length;
    }
    await out.close();
    await fs.truncate(path.join(ali.dir, "big.log"), 200_000_000);
    // One byte over the limit: a sparse file (no disk space), as large as it says.
    const over = await fs.open(path.join(ali.dir, "huge.bin"), "w");
    await over.truncate(250_000_001);
    await over.close();
  }, 600_000);
  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
    for (const h of homes) {
      await fs.rm(h, { recursive: true, force: true });
      await fs.rm(`${h}-projects`, { recursive: true, force: true });
    }
  });

  it("200 MB arrives with the same sha256; the receiving helper's peak memory is printed", async () => {
    const want = await sha(path.join(ali.dir, "big.log"));
    const t0 = Date.now();
    const sent = await ali.peer.call("command", { args: "message sara: the whole build log @big.log" });
    expect(sent.isError, sent.text).toBeFalsy();
    const ins = async () => ((JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as { files_in?: Array<{ name: string; state: string; path?: string }> }).files_in ?? []).filter((f) => f.name === "big.log");
    let peak = 0;
    for (let i = 0; i < 2400 && !(await ins()).some((f) => f.path); i++) {
      peak = Math.max(peak, treeRssMb(sara.peer.pid!));
      await new Promise((r) => setTimeout(r, 250));
    }
    const got = (await ins()).find((f) => f.path);
    expect(got, JSON.stringify(await ins())).toBeTruthy();
    expect((await fs.stat(got!.path!)).size).toBe(200_000_000);
    expect(await sha(got!.path!)).toBe(want);
    console.log(`200 MB went in ${((Date.now() - t0) / 1000).toFixed(1)} s; the receiving helper's peak memory: ${Math.round(peak)} MB`);
  }, 900_000);

  it("a file one byte over 250 MB is refused before any piece goes, with peerlink's own sentence", async () => {
    const r = await ali.peer.call("command", { args: "message sara: the disk image @huge.bin" });
    const say = String(r.data?.say ?? r.text);
    expect(say).toMatch(/^✗ Not sent/);
    // (One byte over reads the same when rounded: so the answer says "over".)
    expect(say).toBe("✗ Not sent\n\n  huge.bin is over 250 MB, the most for a file.");
    // Nothing of it went: no file offer at the relay reached Sara, and no part of it waits on Ali's side.
    await new Promise((r) => setTimeout(r, 2000));
    const sState = JSON.parse(await fs.readFile(path.join(sara.home, "state.json"), "utf8")) as { files_in?: Array<{ name: string }> };
    expect((sState.files_in ?? []).filter((f) => f.name === "huge.bin")).toEqual([]);
    const aState = await fs.readFile(path.join(ali.home, "state.json"), "utf8");
    expect(aState).not.toContain("huge.bin");
    console.log(`over the limit: ${JSON.stringify(say)}`);
  }, 120_000);
});

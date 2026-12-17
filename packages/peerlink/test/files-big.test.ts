// 50 files of 10 MB in one day (the daily maximum, 500 MB), with progress; the 51st is refused with the
// reset time. Runs only with PEERLINK_BIG_TEST=1 (it moves 500 MB through the local relay).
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
    relay = await startRelay(); // the default limits: 10 MB a file, 50 files a day, 500 MB waiting per session
    ali = await setup("bali", "Ali", "ali-app");
    sara = await setup("bsara", "Sara", "payments");
    const inv = await ali.peer.call("command", { args: "add sara" });
    await sara.peer.call("command", { args: `accept ${String(inv.data.link)}` });
    await shareBoth(ali.peer, "sara", sara.peer, "ali");
    for (let i = 0; i < 60 && !String((await ali.peer.call("command", { args: "status" })).data.say).includes("sara/payments"); i++) await new Promise((r) => setTimeout(r, 250));
    const line = "All payment tests are green on main. ".repeat(4).slice(0, 99) + "\n";
    const body = line.repeat(Math.floor(10_000_000 / line.length)).padEnd(10_000_000, "x");
    for (let i = 1; i <= 51; i++) await fs.writeFile(path.join(ali.dir, `part-${String(i).padStart(2, "0")}.txt`), body);
  }, 300_000);
  afterAll(async () => {
    for (const p of peers) await p.close().catch(() => {});
    await relay?.dispose();
    for (const h of homes) {
      await fs.rm(h, { recursive: true, force: true });
      await fs.rm(`${h}-projects`, { recursive: true, force: true });
    }
  });

  it("50 files of 10 MB pass, with progress at least every second; the 51st is refused with the reset time", async () => {
    const names = Array.from({ length: 50 }, (_, i) => `part-${String(i + 1).padStart(2, "0")}.txt`);
    const t0 = Date.now();
    const ask = await ali.peer.call("command", { args: `file sara: ${names.join(", ")}` });
    expect(ask.data.status).toBe("needs_confirmation");
    await ali.peer.userSays();
    const sent = await ali.peer.call("confirm_send", { confirm_id: ask.data.confirm_id });
    const secs = (Date.now() - t0) / 1000;
    expect(sent.data.say, sent.text).toContain("Uploaded 50 files for Sara (500 MB)");
    const progress = ali.peer.stderr.split("\n").filter((l) => l.startsWith("progress: Uploading"));
    for (let i = 1; i <= 50; i++) expect(progress.some((l) => l.includes(`Uploading ${i} of 50:`))).toBe(true);
    // At least one progress line per second of upload.
    expect(progress.length).toBeGreaterThanOrEqual(Math.floor(secs) - 1);
    console.log(`50 x 10 MB uploaded in ${secs.toFixed(1)} s, ${progress.length} progress lines`);
    const r = await ali.peer.call("command", { args: "file sara: part-51.txt" });
    expect(r.text).toMatch(/part-51\.txt was not sent: you already sent 50 files today, the most for one day; the limit resets at \d{4}-\d\d-\d\dT00:00:00\.000Z/);
    // Sara got one line per file and can download one; the relay deletes it.
    for (let i = 0; i < 40 && !sara.peer.events.some((e) => e.content.includes("Ali sent part-50.txt")); i++) await new Promise((res) => setTimeout(res, 250));
    const lines = sara.peer.events.flatMap((e) => e.content.split("\n")).filter((l) => l.startsWith("Ali sent part-"));
    expect(lines).toHaveLength(50);
    const g = await sara.peer.call("command", { args: "get part-07.txt" });
    await sara.peer.userSays();
    const got = await sara.peer.call("confirm_send", { confirm_id: g.data.confirm_id });
    expect(got.data.say, got.text).toContain("Saved part-07.txt (10 MB)");
    expect(sara.peer.stderr).toMatch(/progress: Downloading part-07\.txt/);
  }, 900_000);
});

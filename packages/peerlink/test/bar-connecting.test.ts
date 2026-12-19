// The bar of a new window before its first connection says "connecting" (green); "reconnecting" (amber) comes only after
// the connection was online (d268af40). The helpers write run/state-<session>.json; the bar reads it.
import { afterAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";

const homes: string[] = [];
const peers: Peer[] = [];
let relay: LocalRelay | null = null;

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose().catch(() => {});
  for (const h of homes) for (const d of [h, `${h}-projects`]) await fs.rm(d, { recursive: true, force: true });
});

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The states that a home's helpers wrote for the bar. */
async function barStates(home: string): Promise<string[]> {
  const dir = path.join(home, "run");
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => /^state-.+\.json$/.test(f));
  return Promise.all(names.map(async (f) => String((JSON.parse(await fs.readFile(path.join(dir, f), "utf8")) as { state?: string }).state)));
}

async function window(label: string, relayUrl: string): Promise<{ home: string; peer: Peer }> {
  const home = await newHome(label);
  homes.push(home);
  initIdentity(home, relayUrl, label);
  const dir = path.join(`${home}-projects`, "app");
  await fs.mkdir(dir, { recursive: true });
  const peer = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(peer);
  return { home, peer };
}

describe("the bar before the first connection, and after a lost one", () => {
  it("a new window whose server does not answer: never \"reconnecting\" (it was never online)", async () => {
    // (The identity is made while its server runs; then the server stops before the window opens.)
    const gone = await startRelay();
    const home = await newHome("bc-new");
    homes.push(home);
    initIdentity(home, gone.url, "bc-new");
    await gone.dispose();
    const dir = path.join(`${home}-projects`, "app");
    await fs.mkdir(dir, { recursive: true });
    const peer = await startPeer(home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { waitOnline: false });
    peers.push(peer);
    await peer.signal({ event: "SessionStart", source: "startup", session_id: peer.conv }).catch(() => null);
    // Never the amber "reconnecting" (lost) before it was online: "connecting", or "not connected" once the cause is known
    // (here: no server answers).
    const states = await until(() => barStates(home), (x) => x.length > 0);
    expect(states[0]).toMatch(/^(?:connecting|failed)$/);
    await new Promise((r) => setTimeout(r, 3000));
    expect((await barStates(home))[0]).toMatch(/^(?:connecting|failed)$/);
  }, 60_000);

  it("a window that was online and lost its server: \"lost\" (the amber \"reconnecting\")", async () => {
    relay = await startRelay();
    const { home } = await window("bc-lost", relay.url);
    expect(await until(() => barStates(home), (x) => x.includes("online"))).toEqual(["online"]);
    await relay.dispose();
    relay = null;
    expect(await until(() => barStates(home), (x) => x.includes("lost"), 30_000)).toEqual(["lost"]);
  }, 90_000);
});

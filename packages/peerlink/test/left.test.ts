// A person deletes their account (peerlink uninstall): it stays deleted, also for a copy of the same keys (a backup), and
// their contacts read "left peerlink", not "shares no session with you yet" (failures audit F-13, F-14; NODATA-092).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, shareBoth, startPeer, type Peer } from "./fixtures/peer.ts";
import { loadIdentity } from "../src/identity.ts";
import { RelayHttp } from "../src/relay-client.ts";

let relay: LocalRelay;
let nina: Peer;
let omar: Peer;
const homes: string[] = [];
beforeAll(async () => {
  await sodiumReady();
  relay = await startRelay();
  for (const n of ["lnina", "lomar"]) homes.push(await newHome(n));
  initIdentity(homes[0]!, relay.url, "Nina");
  initIdentity(homes[1]!, relay.url, "Omar");
  nina = await session(homes[0]!, "web");
  omar = await session(homes[1]!, "api");
  await omar.call("accept_invite", { link: (await nina.call("create_invite", { name: "Omar" })).data.link });
  await nina.waitEvent((e) => /accepted/.test(e.content)).catch(() => {});
  await shareBoth(nina, "Omar", omar, "Nina");
}, 60_000);
afterAll(async () => {
  for (const p of [nina, omar]) await p?.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 });
});

async function session(h: string, project: string, wait = true): Promise<Peer> {
  const dir = path.join(h, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  return startPeer(h, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir }, { waitOnline: wait });
}
const until = async <T>(f: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = await f();
    if (v) return v;
  }
  throw new Error(`did not happen in ${ms} ms`);
};

describe("a person deletes their account", () => {
  it("their contact reads 'left peerlink'; their own copy of the keys (a backup) never comes back online", async () => {
    expect((await omar.send("Nina", "before she leaves")).data.status).toBe("delivered");
    // Nina's account is deleted at the server (the server part of peerlink uninstall); her files stay, as in a backup.
    const before = process.env.PEERLINK_HOME;
    process.env.PEERLINK_HOME = homes[0]!;
    const id = (await loadIdentity())!;
    process.env.PEERLINK_HOME = before;
    await new RelayHttp(relay.url, id).op("unregister", {});
    // F-14: Omar's next message says that she left, and what he can do.
    const left = await until(async () => {
      const r = await omar.send("Nina", "are you there?");
      return r.data.status === "left" ? r : null;
    });
    expect(left.data.say).toContain("Nina left peerlink: their account was deleted.");
    expect(left.data.say).toContain("peerlink remove nina");
    // F-13: a helper with the same keys (her open window, or a restored backup) stops and says why; it never signs up again.
    const again = await session(homes[0]!, "web2", false);
    try {
      const say = await until(async () => {
        const s = String((await again.call("command", { args: "status" })).data?.say ?? "");
        return /A deleted account never comes back/.test(s) ? s : null;
      }, 30_000);
      expect(say).toContain("peerlink uninstall --yes --local, then: npx -y https://peerlink-cli.com/latest setup");
      expect(await new RelayHttp(relay.url, id).hasLeft(id.code)).toBe(true);
      expect(await new RelayHttp(relay.url, id).getKeys(id.code)).toBeNull();
    } finally {
      await again.close().catch(() => {});
    }
  }, 120_000);
});

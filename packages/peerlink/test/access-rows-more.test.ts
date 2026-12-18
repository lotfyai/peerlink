// More cases of the three rows (see access-rows.test.ts): a contact whose name is a row's word, several people in one
// line, the yes to an access request, many waiting messages and the end of a share, one message to several people.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
const peers: Peer[] = [];

async function person(label: string, display: string): Promise<{ home: string; code: string }> {
  const home = await newHome(label);
  homes.push(home);
  return { home, code: initIdentity(home, relay.url, display) };
}
async function session(who: { home: string }, project: string): Promise<Peer> {
  const dir = path.join(who.home, "projects", project);
  await fs.mkdir(dir, { recursive: true });
  const p = await startPeer(who.home, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(p);
  p.userTurns = false;
  return p;
}
const tool = (p: Peer, args: string) => p.call("command", { args });
/** A line that the person types: the hook takes it, no model. */
const types = async (p: Peer, args: string): Promise<string> => {
  const r = await p.signal({ event: "RunCommand", args, prefixed: true });
  if (r?.handled !== true) throw new Error(`not taken by the fast path: ${args} -> ${JSON.stringify(r)}`);
  return String(r.say);
};
const stop = (p: Peer) => p.signal({ event: "Stop" });
const endpoint = async (who: { home: string }, name: string): Promise<{ id: string; shares: string[]; rows?: Record<string, { row: string }> }> => {
  const f = JSON.parse(await fs.readFile(path.join(who.home, "endpoints.json"), "utf8")) as { byDir: Record<string, { id: string; name: string; shares: string[] }> };
  return Object.values(f.byDir).find((e) => e.name === name)!;
};
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met in ${ms} ms: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

let omar: { home: string; code: string }, sara: { home: string; code: string }, eve: { home: string; code: string }, always: { home: string; code: string };
let shop: Peer, saraApp: Peer, eveApp: Peer, alwaysApp: Peer;

beforeAll(async () => {
  relay = await startRelay();
  omar = await person("m-omar", "Omar");
  sara = await person("m-sara", "Sara");
  eve = await person("m-eve", "Eve");
  always = await person("m-always", "Always");
  shop = await session(omar, "shop");
  saraApp = await session(sara, "payments");
  eveApp = await session(eve, "eve-app");
  alwaysApp = await session(always, "notes");
  for (const other of [saraApp, eveApp, alwaysApp]) {
    other.userTurns = true;
    shop.userTurns = true;
    const link = String((await tool(shop, "invite")).data.link);
    expect((await tool(other, `accept ${link}`)).data.say).toContain("Connected with Omar");
    other.userTurns = false;
  }
  shop.userTurns = false;
  await until(() => tool(shop, "status all"), (r) => ["Sara", "Eve", "Always"].every((n) => String(r.data.say).includes(n)));
  for (const p of [shop, saraApp, eveApp, alwaysApp]) await stop(p);
}, 120_000);

beforeEach(async () => {
  for (const p of [shop, saraApp, eveApp, alwaysApp]) await stop(p).catch(() => null);
});

afterAll(async () => {
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

describe("more cases of the three rows", () => {
  it("ACCESSKIND-008: a contact whose name is a word of a row: the whole name is the contact, and the question for the row comes", async () => {
    expect(await types(shop, "share with always")).toMatch(/^How can Always use "shop"\?\n\n +1 {2}Not now\n +2 {2}Ask first: /);
    expect((await endpoint(omar, "shop")).shares).toEqual([]);
    expect(await types(shop, "share with always always allow")).toMatch(/^✓ Always is always allowed in this session\n/);
    expect((await endpoint(omar, "shop")).rows![always.code]).toMatchObject({ row: "always" });
    expect(await types(shop, "share with always ask first")).toMatch(/^✓ Always can write to this session\n\n {2}Ask first: /);
    expect((await endpoint(omar, "shop")).rows ?? {}).toEqual({});
    expect(await types(shop, "unshare always")).toMatch(/^✓ Always cannot write to this session any more/);
  });

  it("ACCESSKIND-011: several people in one line: one answer names both, and each gets the row", async () => {
    expect(await types(shop, "share with sara and eve always allow")).toMatch(/^✓ Sara and Eve are always allowed in this session\n/);
    const ep = await endpoint(omar, "shop");
    expect(ep.shares.sort()).toEqual([sara.code, eve.code].sort());
    expect(ep.rows![sara.code]).toMatchObject({ row: "always" });
    expect(ep.rows![eve.code]).toMatchObject({ row: "always" });
    // Without a row: one question for both.
    expect(await types(shop, "unshare sara")).toMatch(/^✓ Sara cannot write/);
    expect(await types(shop, "unshare eve")).toMatch(/^✓ Eve cannot write/);
    expect(await types(shop, "share with sara and eve")).toMatch(/^How can Sara and Eve use "shop"\?/);
    expect((await endpoint(omar, "shop")).shares).toEqual([]);
  });

  it("ACCESSKIND-014: the yes to an access request is a share: `allow sara` asks for the row, and the row can be in the line", async () => {
    expect(await types(saraApp, "ask omar for access")).toMatch(/^✓ Omar is asked for access/);
    await until(() => types(shop, "requests"), (s) => s.includes("Sara"));
    expect(await types(shop, "allow sara")).toMatch(/^How can Sara use "shop"\?\n\n +1 {2}Not now\n +2 {2}Ask first: /);
    expect((await endpoint(omar, "shop")).shares).toEqual([]);
    expect(await types(shop, "3")).toMatch(/^✓ Sara is always allowed in this session\n/);
    expect((await endpoint(omar, "shop")).rows![sara.code]).toMatchObject({ row: "always" });
    expect(await types(shop, "requests")).not.toContain("Sara, who asks");
    // The row in the line.
    expect(await types(eveApp, "ask omar for access")).toMatch(/^✓ Omar is asked for access/);
    await until(() => types(shop, "requests"), (s) => s.includes("Eve"));
    expect(await types(shop, "allow eve ask first")).toMatch(/^✓ Eve can write to this session\n\n {2}Ask first: /);
    expect((await endpoint(omar, "shop")).rows?.[eve.code]).toBeUndefined();
  });

  it("ACCESSKIND-033: many messages of a sender who is asked first: one screen at a time, the rest is counted, at most 20 wait; unshare ends all of them, and the sender hears a no", async () => {
    shop.events.length = 0;
    for (const n of ["one", "two", "three"]) await until(() => types(eveApp, `message omar: flood ${n}`), (s) => /^✓ /.test(s));
    await until(() => types(shop, "inbox"), (s) => /2 more messages wait/.test(s));
    const screen = await types(shop, "inbox");
    expect(screen).toContain("│ flood one\n");
    expect(screen).not.toContain("flood two");
    expect(shop.events.filter((e) => e.meta.kind === "peer" && e.content.includes("flood"))).toEqual([]);
    // At most 20 messages of one sender wait (their texts are in memory): one more is refused, and its sender reads why.
    for (let n = 4; n <= 20; n++) expect(await types(eveApp, `message omar: flood number ${n}`), String(n)).toMatch(/^✓ Sent to omar\/shop\n\n {2}Omar is asked first\./);
    expect(await types(eveApp, "message omar: flood number 21")).toBe("✗ Not delivered\n\n  Too many messages wait in that session of Omar.\n  Send it again later.");
    await until(() => types(shop, "inbox"), (s) => /19 more messages wait/.test(s), 15_000);
    await until(() => tool(eveApp, "status all").then((r) => String(r.data.say)), (s) => /too many unread messages waited there/.test(s), 15_000);
    expect(await types(shop, "inbox")).toMatch(/19 more messages wait/);
    expect(await types(shop, "unshare eve")).toMatch(/^✓ Eve cannot write to this session any more/);
    expect(await types(shop, "inbox")).toBe("Nothing waits for you");
    expect(await types(shop, "yes")).not.toContain("flood");
    // (Not "said no": Omar took the access away, and Eve reads exactly that: MAJOR-1.)
    await until(() => tool(eveApp, "status all").then((r) => String(r.data.say)), (s) => /Omar took the access away/.test(s));
  }, 60_000);

  it("ACCESSKIND-072: one message to several people: each receiver handles it by its own row", async () => {
    expect(await types(saraApp, "share with omar always allow")).toMatch(/^✓ Omar is always allowed in this session/);
    expect(await types(eveApp, "share with omar ask first")).toMatch(/^✓ Omar can write to this session/);
    await until(() => tool(shop, "sessions").then((r) => String(r.data.say)), (s) => s.includes("sara/payments") && s.includes("eve/eve-app"));
    saraApp.events.length = 0;
    eveApp.events.length = 0;
    shop.userTurns = true;
    const r = await shop.call("send_message", { contact_ids: [sara.code, eve.code], user_words: "sara and eve", text: "the build is green now" });
    shop.userTurns = false;
    expect(r.isError, r.text).toBe(false);
    const a = await saraApp.waitEvent((e) => e.meta.kind === "peer");
    expect(a.meta.access).toBe("allowed");
    expect(a.content).toBe("the build is green now");
    const b = await eveApp.waitEvent((e) => e.meta.kind === "peer");
    expect(b.meta.access).toBe("wait");
    expect(b.content).not.toContain("the build is green now");
    expect(await types(eveApp, "inbox")).toContain("│ the build is green now\n");
  }, 60_000);
});

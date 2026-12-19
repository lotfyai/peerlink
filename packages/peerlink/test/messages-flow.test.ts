// Messages with real helpers and a real local relay: order, a session that was closed for long, the receive
// limit of a day as both sides see it, and the relay's daily limit for one person.
import { afterAll, beforeAll, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { nextBarNotice, initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";

let relay: LocalRelay;
const homes: string[] = [];
let alice: Peer;
let bob: Peer;
let bobHome: string;
const BUDGET = { PEERLINK_BUDGET_DAY: "4" };

beforeAll(async () => {
  relay = await startRelay({ limits: { peerPerDayPair: 6 } });
  const aliceHome = await newHome("mf-alice");
  bobHome = await newHome("mf-bob");
  homes.push(aliceHome, bobHome);
  initIdentity(aliceHome, relay.url, "Alice");
  initIdentity(bobHome, relay.url, "Bob");
  alice = await startPeer(aliceHome, "main");
  bob = await startPeer(bobHome, "worker", BUDGET);
  const inv = await alice.call("create_invite", { name: "Bob" });
  await bob.call("accept_invite", { link: inv.data.link });
  await nextBarNotice(alice.home);
}, 120_000);

afterAll(async () => {
  await alice?.close();
  await bob?.close();
  await relay?.dispose();
  for (const h of homes) await fs.rm(h, { recursive: true, force: true });
});

const peerTexts = () => bob.events.filter((e) => e.meta.kind === "peer").map((e) => e.content);
const states = async (id: string) => ((await alice.call("message_status", { message_id: id })).data.messages[0].timeline as Array<{ state: string }>).map((t) => t.state);
async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`condition not met: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

it("messages arrive in the order they were sent; a closed session gets none, and they go when it is open again", async () => {
  for (const t of ["one", "two"]) expect((await alice.send("Bob", t)).data.status).toBe("delivered");
  expect(await until(peerTexts, (t) => t.length === 2)).toEqual(["one", "two"]);
  await bob.close();
  await new Promise((r) => setTimeout(r, 300));
  // (Not sent, so they do not count for a limit either.)
  for (const t of ["three", "four"]) expect((await alice.send("Bob", t, { session: "worker" })).data.status).toBe("closed");
  bob = await startPeer(bobHome, "worker", BUDGET);
  await new Promise((r) => setTimeout(r, 1000));
  expect(peerTexts()).toEqual([]);
  for (const t of ["three", "four"]) expect((await alice.send("Bob", t, { session: "worker" })).data.status).toBe("delivered");
  expect(await until(peerTexts, (t) => t.length === 2)).toEqual(["three", "four"]);
}, 60_000);

it("over the receive limit of a day (a sender under Ask first: a strong row is never counted, 16773bbe): kept with one notice; the sender sees queued, then started when the user says yes", async () => {
  // (Bob's row for Alice was "Always allow": none of her messages counted. Now his session asks first, and a day takes none.)
  await bob.close();
  bob = await startPeer(bobHome, "worker", { PEERLINK_BUDGET_DAY: "0", PEERLINK_TEST_OPEN_ACCESS: "ask" });
  const s = await alice.send("Bob", "five", { session: "worker" });
  expect(s.data.status).toBe("delivered");
  const notice = await bob.waitEvent((e) => e.meta.event === "over_budget");
  expect(notice.content).toContain("0 a day");
  // (acc0ad09: it waits for the yes, and the notice says where.)
  expect(notice.content).toMatch(/\. Their messages wait for your yes: peerlink inbox\.$/);
  expect(JSON.stringify(bob.events)).not.toContain("five");
  await until(() => states(s.data.msg_id), (x) => x.includes("queued"));
  // The owner reads it and says yes: the agent gets it, and its sender sees that it started, then that it is done.
  const typed = async (args: string) => String(((await bob.signal({ event: "RunCommand", args, prefixed: true })) as { say?: string }).say);
  expect(await typed("inbox")).toContain("│ five");
  expect(await typed("yes")).toMatch(/^✓ You said yes to Alice/);
  const e = await bob.waitEvent((x) => x.meta.access === "yes");
  expect(e.content).toBe("five");
  await bob.signal({ event: "UserPromptSubmit", user_typed: false, tainted: true, from: "Alice", monitor: true, exact: true, msg_ids: [e.meta.msg_id], sources: [{ kind: "peer", code: e.meta.from_code }] });
  await until(() => states(s.data.msg_id), (x) => x.includes("started"));
  await bob.signal({ event: "Stop" });
  const all = await until(() => states(s.data.msg_id), (x) => x.includes("done"));
  expect(all.slice(0, 3)).toEqual(["sent", "delivered", "queued"]);
  expect(all.slice(-2)).toEqual(["started", "done"]);
}, 60_000);

it("the relay's daily limit for one person: a plain sentence, and status says why", async () => {
  expect((await alice.send("Bob", "six")).data.status).toBe("delivered");
  const r = await alice.send("Bob", "seven");
  expect(r.isError).toBe(true);
  expect(r.text).toContain("Not sent: the limit of today for Bob\n\n  It ends at midnight UTC.");
  expect(String((await alice.call("command", { args: "status" })).data.say)).toContain("refused: the daily limit of messages to one person");
  expect((await alice.call("message_status", { message_id: "01ABCDEFGHJKMNPQRSTVWXYZ00" })).text).toContain("Only the newest messages");
}, 30_000);

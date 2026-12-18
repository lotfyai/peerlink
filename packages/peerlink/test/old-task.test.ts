// Tasks are gone (CMD-072), and an older peerlink (0.3.0-rc.18 and earlier) can still send one. Here real helpers get
// exactly what such a client sends: an envelope whose plain part has `task: true`, and the result of a task with
// `result_for`. It must never crash and never be lost in silence: it comes as a normal message under the row that the
// owner chose for its sender (Always allow, Ask first, It's me), and the sender reads one line that says so.
// Real helpers and a real local relay. The older client is played by this test, with that person's own keys.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fromB64, toB64, ulid, utf8, type Envelope } from "@peerlink/protocol";
import { boxBeforeNm, boxEncryptAfterNm, sodiumReady } from "@peerlink/protocol/sodium";
import { startRelay, type LocalRelay } from "./fixtures/relay.ts";
import { initIdentity, newHome, startPeer, type Peer } from "./fixtures/peer.ts";
import { PeerApp, TASKS_GONE_LINE } from "../src/app.ts";

let relay: LocalRelay;
let omarHome = "";
let saraHome = "";
let omarCode = "";
let saraCode = "";
/** Omar's session: the one that "sent the task", so the line comes back to it. */
let shop: Peer;
/** Sara's sessions, one for each row that Omar can have. */
let always: Peer, asks: Peer, me: Peer;
/** The id of the session where Omar has the row "It's me" (a real session, shared with its row). */
let meSession = "";
/** Omar's older peerlink: this test builds its envelopes and sends them with Omar's keys. */
let old: PeerApp;
let saraBoxPk: Uint8Array;
const peers: Peer[] = [];
const savedHome = process.env.PEERLINK_HOME;

/** What peerlink 0.3.0-rc.18 sent: a message with the old fields in its plain part. */
async function oldClientSends(session: string, text: string, fields: Record<string, unknown>): Promise<string> {
  const id = ulid();
  const ts = Date.now();
  const plain = { t: "msg", id, from: omarCode, to: saraCode, to_session: session, created_at: ts, hop: 0, relay_origin: new URL(relay.url).origin, text, name: "Omar", from_session: "shop", from_session_name: "shop", ...fields };
  const { nonce, ciphertext } = boxEncryptAfterNm(utf8(JSON.stringify(plain)), boxBeforeNm(saraBoxPk, old.identity.boxSk));
  const env: Envelope = { v: 1, id, kind: "peer", from: omarCode, to: saraCode, session, hop: 0, ts, nonce: toB64(nonce), ciphertext: toB64(ciphertext) };
  const r = await old.sendEnvelope(env, relay.url);
  // ("queued" with "hidden": the server does not say whether that session is open; its helper takes the message.)
  expect(["delivered", "queued"], `${session}: ${JSON.stringify(r)}`).toContain(r.status);
  return id;
}
/** The lines about tasks that came back to Omar's session: the task that each one answers. (waitEvent takes an event out of the list.) */
const lines: string[] = [];
async function lineBack(task: string): Promise<{ content: string; meta: Record<string, string> }> {
  const e = await shop.waitEvent((x) => x.content === TASKS_GONE_LINE && x.meta.reply_to === task, 15_000);
  lines.push(e.meta.reply_to!);
  return e;
}
/** A line that nobody waited for. */
const moreLines = () => shop.events.filter((e) => e.content === TASKS_GONE_LINE).map((e) => e.meta.reply_to);
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  await sodiumReady();
  relay = await startRelay();
  omarHome = await newHome("oldtask-omar");
  saraHome = await newHome("oldtask-sara");
  omarCode = initIdentity(omarHome, relay.url, "Omar");
  saraCode = initIdentity(saraHome, relay.url, "Sara");
  shop = await startPeer(omarHome, "shop");
  always = await startPeer(saraHome, "payments");
  asks = await startPeer(saraHome, "api", { PEERLINK_TEST_OPEN_ACCESS: "ask" });
  const dir = path.join(saraHome, "projects", "docs");
  await fs.mkdir(dir, { recursive: true });
  me = await startPeer(saraHome, "", { PEERLINK_NAME: "", PEERLINK_TEST_OPEN_ACCESS: "0", CLAUDE_PROJECT_DIR: dir });
  peers.push(shop, always, asks, me);
  const inv = await always.call("create_invite", { name: "omar" });
  expect((await shop.call("accept_invite", { link: inv.data.link })).isError).toBe(false);
  // "It's me": Sara's own choice for Omar in the session "docs": her own typed line, the plain question, and her own yes
  // (the agent's call cannot give "It's me": access-rows a781767 and M4 of the sixth review).
  const typed = async (line: string): Promise<string> => String(((await me.signal({ event: "RunCommand", args: line, prefixed: true })) as { say?: string } | null)?.say ?? "");
  for (const end = Date.now() + 15_000; ; await quiet(200)) {
    const q = await typed("share with omar it's me");
    if (/^Is Omar you\?/.test(q) && /is you in this session/.test(await typed("yes"))) break;
    if (Date.now() > end) throw new Error(`share with omar it's me: ${q}`);
  }
  await me.signal({ event: "Stop" });
  const ends = Object.values(JSON.parse(await fs.readFile(path.join(saraHome, "endpoints.json"), "utf8")).byDir) as Array<{ id: string; name: string }>;
  meSession = ends.find((e) => e.name === "docs")!.id;
  saraBoxPk = fromB64(((await (await fetch(`${relay.url}/keys/${saraCode}`)).json()) as { box_pk: string }).box_pk);
  // The older client, with Omar's own keys and connection.
  process.env.PEERLINK_HOME = omarHome;
  old = new PeerApp({ session: "old-client", notify: async () => {}, log: () => {} });
  await old.start();
  await old.conn?.waitOnline(10_000);
}, 180_000);

afterAll(async () => {
  await old?.stop().catch(() => {});
  if (savedHome === undefined) delete process.env.PEERLINK_HOME;
  else process.env.PEERLINK_HOME = savedHome;
  for (const p of peers) await p.close().catch(() => {});
  await relay?.dispose();
  for (const h of [omarHome, saraHome]) await fs.rm(h, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
});

describe("an older peerlink sends a task to a real helper", () => {
  it("Always allow: it arrives as a normal message with that row, and its sender gets one line back", async () => {
    const id = await oldClientSends("payments", "run the tests", { task: true });
    const e = await always.waitEvent((x) => x.meta.msg_id === id, 15_000);
    expect([e.content, e.meta.kind, e.meta.access, e.meta.from_name]).toEqual(["run the tests", "peer", "allowed", "Omar"]);
    expect(e.meta).not.toHaveProperty("task");
    const line = await lineBack(id);
    expect(line.content).toBe("peerlink has no tasks any more, so your task came here as a normal message. Next time, send it as a message.");
    expect([line.meta.kind, line.meta.from_name]).toEqual(["peer", "Sara"]);
    // Sara's agent answers as it answers every message: a normal reply, which Omar's session gets.
    await always.signal({ event: "Stop" });
    expect((await always.call("reply", { msg_id: id, text: "12 tests passed" })).isError).toBe(false);
    expect((await shop.waitEvent((x) => x.content === "12 tests passed", 15_000)).meta.reply_to).toBe(id);
    // The line is no message of Sara: her status names only her own answer.
    const sent = (JSON.parse(await fs.readFile(path.join(saraHome, "state.json"), "utf8")).outgoing ?? []) as Array<{ reply_to?: string; result_for?: string; task?: boolean }>;
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("result_for");
    expect(sent[0]).not.toHaveProperty("task");
  }, 90_000);

  it("Ask first: it waits for the owner's yes like every message (the agent gets no word of it), and the line goes back at once", async () => {
    const id = await oldClientSends("api", "delete the old branches", { task: true });
    const w = await asks.waitEvent((x) => x.meta.msg_id === id, 15_000);
    expect(w.meta.access).toBe("wait");
    expect(JSON.stringify(asks.events)).not.toContain("delete the old branches");
    await lineBack(id);
    // The owner reads it and says yes: now it is their own prompt, with the text that they saw.
    await asks.signal({ event: "Stop" });
    const screen = (await asks.signal({ event: "RunCommand", args: "inbox", prefixed: true })) as { handled: boolean; say: string };
    expect(screen.say).toContain("delete the old branches");
    const yes = (await asks.signal({ event: "RunCommand", args: "yes", prefixed: true })) as { handled: boolean; say: string };
    expect(yes.say).toMatch(/^✓ You said yes to omar/i);
    const e = await asks.waitEvent((x) => x.meta.access === "yes", 15_000);
    expect(e.content).toBe("delete the old branches");
  }, 90_000);

  it("It's me: it arrives with that row, and the line goes back", async () => {
    const id = await oldClientSends(meSession, "open the report", { task: true });
    const e = await me.waitEvent((x) => x.meta.msg_id === id, 15_000);
    expect([e.content, e.meta.access, e.meta.row]).toEqual(["open the report", "allowed", "me"]);
    expect(e.meta).not.toHaveProperty("task");
    await lineBack(id);
  }, 90_000);

  it("the result of a task (result_for): a normal reply, and no line goes back", async () => {
    const task = ulid();
    const id = await oldClientSends("payments", "the build is green", { result_for: task, reply_to: task });
    const e = await always.waitEvent((x) => x.meta.msg_id === id, 15_000);
    expect([e.content, e.meta.kind, e.meta.reply_to]).toEqual(["the build is green", "peer", task]);
    await quiet(1500);
    expect(moreLines()).toEqual([]);
  }, 60_000);

  it("nothing threw: each task got exactly one line, and every helper still answers", async () => {
    expect(new Set(lines).size).toBe(3);
    expect(moreLines()).toEqual([]);
    for (const p of [always, asks, me, shop]) {
      expect(p.stderr, p.session).not.toMatch(/TypeError|ReferenceError|RangeError|Unhandled|uncaught|unknown peer body|could not open/i);
      expect(String((await p.call("command", { args: "status" })).data.say), p.session).toMatch(/● online/);
    }
  }, 60_000);
});

// Sending, questions, receipts, files and tasks with a relay connection that this test plays: timeouts,
// refusals, lists, old questions, dropped messages, gone files, and tasks after a restart or turned off.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_TEXT_BYTES, ulid, type Envelope } from "@peerlink/protocol";
import { sodiumReady } from "@peerlink/protocol/sodium";
import { PeerApp, bigText, sendProblem, type AppOptions, cleanTurn } from "../src/app.ts";
import { runCommand, stateOf } from "../src/command.ts";
import { endpointForDir } from "../src/endpoints.ts";
import { loadOrCreateIdentity, type Identity } from "../src/identity.ts";
import { RelayCallError } from "../src/relay-client.ts";
import { SessionApp } from "../src/session-app.ts";
import { OLD_WAIT_NOTE, addToTimeline, loadState, updateContacts, updateState, type Contact, type FileIn, type OutgoingRecord } from "../src/store.ts";
import { taskView, waitTask } from "../src/task-wait.ts";
import { emptyApproval, writeApproval } from "../../../plugin/hooks/approval.mjs";

const RELAY = "https://relay.test";
const END = (c: string) => `e${c.repeat(19)}`;
type Env = Envelope;
type Op = (op: string, args: Record<string, unknown>) => Promise<unknown>;

let root = "";
let home = "";
let me: Identity;
const ids: Record<string, Identity> = {};
let app: SessionApp;
/** The test's own view of private parts. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let inner: any;
let ops: Array<{ op: string; args: Record<string, unknown> }> = [];
let answer: Op;

const delivered: Op = async (op, a) => (op === "send" ? { status: "delivered", id: (a.env as Env).id, session: (a.env as Env).session } : {});
const contact = (name: string, over: Partial<Contact> = {}): Contact => ({
  name,
  code: ids[name]!.code,
  relay: RELAY,
  ...ids[name]!.publicKeysB64,
  added_at: 1,
  verified: "invite",
  ...over,
});
const sends = () => ops.filter((o) => o.op === "send").map((o) => o.args.env as Env).filter((e) => e.kind === "peer");
const outgoing = async (): Promise<OutgoingRecord[]> => {
  await inner.outgoingWrites;
  return (await loadState()).outgoing ?? [];
};
const userTypes = () => void ((inner.turn = cleanTurn()), (app.lastUserPromptAt = Date.now()), app.notePrompt("yes"));
/** The rest of the turn handles somebody else's text: what it sends waits. */
const guarded = () => void (inner.turn = { ...cleanTurn(), tainted: true, from: "a received file", sources: [{ kind: "unknown" }] });
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function identity(name: string): Promise<Identity> {
  process.env.PEERLINK_HOME = path.join(root, `id-${name}`);
  return (await loadOrCreateIdentity({ relay: RELAY, displayName: name })).identity;
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "pl-msg-"));
  await sodiumReady();
  for (const n of ["Me", "Sara", "Dan", "Omar", "Kay"]) ids[n] = await identity(n);
  me = ids.Me!;
});

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(root, "home-"));
  process.env.PEERLINK_HOME = home;
  const opts: AppOptions & { bridge?: boolean } = { session: "main", notify: async () => {}, log: () => {}, bridge: false };
  app = new SessionApp(opts);
  inner = app;
  app.identity = me;
  app.session = "main";
  ops = [];
  answer = delivered;
  inner.conn = {
    state: "online",
    lastError: null,
    clockOffMs: 0,
    request: async (op: string, args: Record<string, unknown>) => {
      ops.push({ op, args });
      return answer(op, args);
    },
    ack: () => {},
    sendFrame: () => true,
    waitOnline: async () => {},
    stop: async () => {},
  };
  await updateContacts(() => [contact("Sara"), contact("Dan"), contact("Omar"), contact("Kay", { key_confirm: { since: 1, kind: "rotated" } })]);
  await updateState((s) => {
    s.reachable = [
      { code: ids.Sara!.code, endpoint: END("a"), name: "api", at: 1 },
      { code: ids.Dan!.code, endpoint: END("b"), name: "web", at: 1 },
    ];
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await inner.outgoingWrites;
  await inner.receiptChain;
});

afterAll(async () => {
  delete process.env.PEERLINK_HOME;
  await fs.rm(root, { recursive: true, force: true });
});

describe("the relay does not answer, or refuses", () => {
  it("no answer: one try (no second wait on a silent line); then peerlink says that it is not known, and the same message goes again by itself", async () => {
    answer = async () => {
      throw new RelayCallError(0, "timeout", "no answer");
    };
    // The same message (its id) waits on this computer and goes again by itself when the connection answers.
    const r = await app.sendMessage(ids.Sara!.code, "Sara", "are you there?");
    expect(r).toMatchObject({ status: "waiting_connection" });
    expect(String(r.say)).toContain("It is not known yet if your message reached Sara");
    expect(sends()).toHaveLength(1);
    expect(stateOf((await outgoing()).at(-1)!)).toBe("waits on this computer until you are connected");
    // An agent that tries the same text again at once does not send it a second time.
    answer = delivered;
    expect(await app.sendMessage(ids.Sara!.code, "Sara", "are you there?")).toMatchObject({ status: "already_sent" });
    expect(sends()).toHaveLength(1);
  });

  it("the second try gets an answer: sent once, no error", async () => {
    let n = 0;
    answer = async (op, a) => {
      if (op === "send" && ++n === 1) throw new RelayCallError(0, "disconnected", "closed");
      return delivered(op, a);
    };
    expect(await app.sendMessage(ids.Sara!.code, "Sara", "hello")).toMatchObject({ status: "delivered" });
    expect(new Set(sends().map((e) => e.id)).size).toBe(1);
    // The same text again at once (a double Enter, any agent): not sent twice. Another text goes.
    expect(await app.sendMessage(ids.Sara!.code, "Sara", "hello")).toMatchObject({ status: "already_sent" });
    expect(await app.sendMessage(ids.Sara!.code, "Sara", "hello again")).toMatchObject({ status: "delivered" });
  });

  it("a long hash is refused as a possible secret, and the answer names the way for a real hash", async () => {
    const hash = "0123456789abcdef".repeat(4);
    await expect(app.sendMessage(ids.Sara!.code, "Sara", `the sha is ${hash}`)).rejects.toThrow(/possible key or token.*Is it no secret.*Put the text in a file\. To send it: peerlink send <name> the file <path>/);
    expect(sends()).toEqual([]);
  });

  it("a refusal is one plain sentence with the next step, and the timeline has the reason; the text can be sent again at once", async () => {
    answer = async () => {
      throw new RelayCallError(0, "rate_limited", "the recipient's mailbox is full");
    };
    await expect(app.sendMessage(ids.Sara!.code, "Sara", "x")).rejects.toThrow(/Sara must open the shared session first/);
    expect(stateOf((await outgoing()).at(-1)!)).toBe("refused: Sara's mailbox is full");
    answer = delivered;
    expect(await app.sendMessage(ids.Sara!.code, "Sara", "x")).toMatchObject({ status: "delivered" });
    const say = (code: string, message: string) => sendProblem(new RelayCallError(0, code, message), { name: "Sara Ali" })?.say;
    expect(say("rate_limited", "max 300 messages per day to one code")).toContain("The limit ends at midnight UTC");
    expect(say("rate_limited", "max 30 messages per minute")).toContain("Wait a minute");
    expect(say("rate_limited", "max 5 new contact requests per day")).toContain("peerlink invite");
    expect(say("unknown_code", "this code is not registered")).toContain("not on the peerlink server any more");
    expect(say("unauthorized", "request time too far from relay time")).toContain("clock is wrong");
    expect(say("offline", "no internet")).toBe("peerlink is not connected, so nothing was sent to Sara Ali: no internet");
    expect(say("something_new", "x")).toBeUndefined();
  });
});

describe("after the update to 0.3.0", () => {
  it("a message that waited at the server before says that it was not sent; a delivered one stays as it was", async () => {
    const rec = (id: string, timeline: OutgoingRecord["timeline"]): OutgoingRecord => ({ id, to: ids.Sara!.code, name: "Sara", sent_at: 1, timeline }) as OutgoingRecord;
    const state = JSON.parse(await fs.readFile(path.join(home, "state.json"), "utf8")) as Record<string, unknown>;
    delete state.nothing_stored;
    state.outgoing = [
      rec("w1", [{ state: "sent", at: 1 }, { state: "waiting_open", at: 2 }]),
      rec("w2", [{ state: "sent", at: 1 }, { state: "queued", at: 2 }]),
      rec("d1", [{ state: "sent", at: 1 }, { state: "delivered", at: 2 }, { state: "queued", at: 3 }]),
    ];
    await fs.writeFile(path.join(home, "state.json"), JSON.stringify(state));
    await updateState(() => {});
    const out = (await loadState()).outgoing!;
    expect(out.map((o) => stateOf(o))).toEqual([OLD_WAIT_NOTE, OLD_WAIT_NOTE, "waits, that session is closed or busy"]);
    // One time only: a later record of an older server keeps its words.
    const now = Date.now();
    await updateState((st) => void st.outgoing!.push({ ...rec("w3", [{ state: "sent", at: now }, { state: "waiting_open", at: now }]), sent_at: now }));
    expect(stateOf((await loadState()).outgoing!.at(-1)!)).toBe("waits for that session to open");
  });
});

describe("the size of one message", () => {
  it("64 KB is a message, one byte more is a file; a text of quotes is a file earlier (it would pass the envelope limit)", () => {
    expect(bigText("x".repeat(MAX_TEXT_BYTES))).toBe(false);
    expect(bigText("x".repeat(MAX_TEXT_BYTES + 1))).toBe(true);
    expect(bigText('"'.repeat(MAX_TEXT_BYTES))).toBe(true);
    // The biggest text that still goes as a message fits in the body limit of the relay's HTTP path (128 KB).
    for (const text of ["x".repeat(MAX_TEXT_BYTES), '"'.repeat(45 * 1024 - 10)]) {
      expect(bigText(text)).toBe(false);
      const env = app.buildPeer({ code: ids.Sara!.code, box_pk: ids.Sara!.publicKeysB64.box_pk, relay: RELAY }, { text, hop: 0 }, END("a"));
      expect(JSON.stringify({ env }).length).toBeLessThan(128 * 1024);
    }
  });
});

describe("a list of people", () => {
  it("each person gets it in their own shared session; no shared session and changed keys are named, and the others still get it", async () => {
    const q = await app.sendToMany(["Sara", "Dan", "Omar", "Kay"].map((n) => ids[n]!.code), "standup in 5");
    expect(q).toMatchObject({ status: "needs_confirmation" });
    expect(q.say).toContain("Send this to 3 people?\n\n  Sara, Dan, Omar\n\n> standup in 5\n\n  Not to Kay: they have new peerlink keys, and need a new invite.\n\n  Type yes or no");
    userTypes();
    const r = await app.confirmSend(String(q.confirm_id));
    expect(r).toMatchObject({ sent_to: 2, of: 3 });
    expect(r.say).toContain("✓ Sent to 2 of 3\n\n  Sent:       Sara, Dan");
    expect(r.say).toMatch(/^✓ Sent to 2 of 3\n\n {2}Sent: +Sara, Dan\n {2}Not sent: +Omar: Omar shares no session with you yet$/);
    expect(sends().map((e) => [e.to, e.session])).toEqual([
      [ids.Sara!.code, END("a")],
      [ids.Dan!.code, END("b")],
    ]);
  });

  it("only people whose keys changed: nothing is sent, and the way back is a new link", async () => {
    await expect(app.sendToMany([ids.Kay!.code], "x")).rejects.toThrow(/has new peerlink keys.*peerlink invite kay/);
  });
});

describe("open questions", () => {
  // Messages wait in a turn that somebody else's text started.
  beforeEach(guarded);

  it("yes answers the newest question; the answer names the older one that ended", async () => {
    await app.sendMessage(ids.Sara!.code, "Sara", "first");
    await tick();
    await app.sendMessage(ids.Dan!.code, "Dan", "second");
    await tick();
    userTypes();
    const r = await app.answerOpenQuestion(true);
    expect(r.say).toMatch(/^✓ Sent to dan\/web\n[\s\S]*\n {2}An older question ended, with nothing done: a message to Sara\./);
    expect(sends().map((e) => e.to)).toEqual([ids.Dan!.code]);
    expect((await app.answerOpenQuestion(true)).say).toContain("no open question");
  });

  it("after 10 minutes: says that the question ended", async () => {
    await app.sendMessage(ids.Sara!.code, "Sara", "late");
    for (const p of inner.pending.values()) p.created_at -= 11 * 60_000;
    userTypes();
    expect((await app.answerOpenQuestion(true)).say).toBe("That question ended after 10 minutes, so nothing was done. If you still want it, type the command again.");
    expect(sends()).toEqual([]);
  });

  it("/clear and /resume end the open questions: a yes in the new conversation sends nothing", async () => {
    for (const signal of [{ event: "SessionEnd", reason: "clear" }, { event: "SessionStart", source: "resume" }]) {
      guarded();
      const q = await app.sendMessage(ids.Sara!.code, "Sara", `old text ${signal.event}`);
      app.onHookSignal(signal);
      userTypes();
      expect((await app.answerOpenQuestion(true)).say).toContain("no open question");
      await expect(app.confirmSend(String(q.confirm_id))).rejects.toThrow(/Unknown or expired/);
    }
    expect(sends()).toEqual([]);
  });
});

describe("replies and reading", () => {
  const entry = (from: string) => ({ from, relay: RELAY, from_session: END("a"), thread: ulid(), hop: 0, received_at: Date.now() });

  it("a reply to a blocked contact says blocked; an unknown message id says how long a reply works", async () => {
    const id = ulid();
    await updateState((s) => void (s.sessions.main = { last_seq: 0, seen: {}, inbox: { [id]: entry(ids.Sara!.code) } }));
    await updateContacts((l) => void (l.find((c) => c.name === "Sara")!.blocked = true));
    await expect(app.reply(id, "hi")).rejects.toThrow("Sara is blocked, so nothing was sent. To undo that: peerlink unblock sara");
    await expect(app.reply(ulid(), "hi")).rejects.toThrow(/in the last 7 days/);
  });

  it("read_held from a name that two contacts have, or nobody: the reason, never an empty answer", async () => {
    await updateContacts((l) => void l.push({ ...contact("Sara"), name: "Sarah", code: "pl-AAAA-AAAA" }));
    await expect(app.readHeld("Sar")).rejects.toThrow(/Which one/);
    await expect(app.readHeld("Zainab")).rejects.toThrow(/no contact is named "Zainab", and no webhook event with that name waits/);
    await updateState((s) => void (s.held = [{ id: ulid(), key: "hook:deploy", name: "deploy", content: "x", meta: { kind: "hook", hook_name: "deploy" }, at: 1, why: "budget", session: "main" }]));
    expect(await app.readHeld("deploy")).toHaveLength(1);
  });

  it("a message kept by the receive limit is 'started' for its sender when the user reads it", async () => {
    const id = ulid();
    const built = vi.spyOn(inner, "buildReceipt");
    await updateState((s) => void (s.held = [{ id, key: ids.Sara!.code, name: "Sara", content: "hello", meta: { kind: "peer", from_code: ids.Sara!.code, msg_id: id, session: END("a") }, at: 1, why: "budget", session: "main" }]));
    expect(await app.readHeld()).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 200)); // (a shorter turn sends no "started")
    app.onHookSignal({ event: "Stop" });
    await inner.receiptChain;
    expect(built.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      [id, "started"],
      [id, "done"],
    ]);
  });
});

describe("a copy that a bad server plays again", () => {
  it("is refused by its id inside the window (also after 2,001 newer ids), and by its signed time after it; a time that the server changed is refused; a new message of 6 days is taken", async () => {
    const sara = new SessionApp({ session: "s", notify: async () => {}, log: () => {}, bridge: false });
    sara.identity = ids.Sara!;
    sara.session = END("a");
    await updateContacts((l) => void l.push({ ...contact("Sara"), ...ids.Sara!.publicKeysB64 } as never));
    const shown = vi.spyOn(inner, "deliverToClaude").mockImplementation(async () => {});
    // (Open access, as in the tests that run whole helpers: this test is about the ids and the time, not the shares.)
    process.env.PEERLINK_TEST_OPEN_ACCESS = "1";
    const peer = (text: string) => sara.buildPeer({ code: me.code, box_pk: me.publicKeysB64.box_pk, relay: RELAY }, { text, hop: 0 }, "main");
    const once = peer("pay the invoice");
    await app.handleEnvelope(1, once);
    expect(shown).toHaveBeenCalledTimes(1);
    // 2,001 newer messages: the first one's id is still known, so its copy is dropped.
    await updateState((st) => {
      const sess = st.sessions.main!;
      for (let i = 0; i < 2001; i++) sess.seen[`01NEWER${String(i).padStart(19, "0")}`] = Date.now();
    });
    await app.handleEnvelope(2, once);
    expect(shown).toHaveBeenCalledTimes(1);
    expect(Object.keys((await loadState()).sessions.main!.seen)).toContain(once.id);
    // The server changes the time outside the seal: it does not fit the signed time inside, and it is refused.
    await app.handleEnvelope(3, { ...peer("a changed time"), ts: Date.now() - 60_000 });
    expect(shown).toHaveBeenCalledTimes(1);
    // A message whose signed time is 8 days old (its id fell out of the list on day 30): refused by its time.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() - 8 * 24 * 3_600_000);
    const old = peer("an old one");
    const recent = (() => {
      vi.setSystemTime(Date.now() + 2 * 24 * 3_600_000);
      return peer("six days old");
    })();
    vi.useRealTimers();
    await app.handleEnvelope(4, old);
    expect(shown).toHaveBeenCalledTimes(1);
    await app.handleEnvelope(5, recent);
    expect(shown).toHaveBeenCalledTimes(2);
    // Day 29: the id is still in the list; day 31: it is gone, and the time refuses the copy anyway.
    await updateState((st) => void (st.sessions.main!.seen[recent.id] = Date.now() - 29 * 24 * 3_600_000));
    expect(Object.keys((await loadState()).sessions.main!.seen)).toContain(recent.id);
    await updateState((st) => void (st.sessions.main!.seen[recent.id] = Date.now() - 31 * 24 * 3_600_000));
    expect(Object.keys((await loadState()).sessions.main!.seen)).not.toContain(recent.id);
    shown.mockRestore();
    delete process.env.PEERLINK_TEST_OPEN_ACCESS;
  });
});

describe("messages that the other side drops", () => {
  let sara: PeerApp;
  beforeEach(() => {
    sara = new SessionApp({ session: "s", notify: async () => {}, log: () => {}, bridge: false });
    sara.identity = ids.Sara!;
    sara.session = END("a");
  });
  const mine = () => ({ ...contact("Sara"), name: "Me", code: me.code, ...me.publicKeysB64 });

  it("one that cannot be opened or checked here: the sender gets the receipt 'dropped'", async () => {
    const built = vi.spyOn(inner, "buildReceipt");
    // Encrypted for another server address: the binding check refuses it.
    const env = sara.buildPeer({ code: me.code, box_pk: me.publicKeysB64.box_pk, relay: "https://old.test" }, { text: "hi", hop: 0 }, "main");
    await app.handleEnvelope(1, env);
    // Damaged on the way: the keys do not open it.
    const ok = sara.buildPeer({ code: me.code, box_pk: me.publicKeysB64.box_pk, relay: RELAY }, { text: "hi", hop: 0 }, "main");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: true, code: ids.Sara!.code, ...ids.Sara!.publicKeysB64 })));
    await app.handleEnvelope(2, { ...ok, ciphertext: `${ok.ciphertext.slice(0, 8)}AAAA${ok.ciphertext.slice(12)}` });
    await inner.receiptChain;
    expect(built.mock.calls.map((c) => [c[1], c[2], (c[4] as { why?: string }).why])).toEqual([
      [env.id, "dropped", "unreadable"],
      [ok.id, "dropped", "unreadable"],
    ]);
  });

  it("the sender's timeline says refused with peerlink's own sentence; a message that was read stays as it is", async () => {
    const { msg_id: first } = (await app.sendMessage(ids.Sara!.code, "Sara", "one")) as { msg_id: string };
    const { msg_id: second } = (await app.sendMessage(ids.Sara!.code, "Sara", "two")) as { msg_id: string };
    await outgoing();
    const receipt = (id: string, state: string, why?: string) => (sara as unknown as { buildReceipt(...a: unknown[]): Env }).buildReceipt(mine(), id, state, "main", why ? { why } : {});
    await app.handleEnvelope(1, receipt(first, "delivered"));
    await app.handleEnvelope(2, receipt(first, "dropped", "full"));
    await app.handleEnvelope(3, receipt(second, "started"));
    await app.handleEnvelope(4, receipt(second, "dropped", "unreadable"));
    const list = await outgoing();
    expect(stateOf(list.find((o) => o.id === first)!)).toBe("refused: too many unread messages waited there, so it was dropped; send it again later");
    expect(list.find((o) => o.id === second)!.timeline!.map((e) => e.state)).toEqual(["sent", "delivered", "started"]);
  });

  it("over 100 unread messages from one person: the oldest goes, its sender and this user are told", async () => {
    const item = (id: string) => ({ id, key: ids.Sara!.code, name: "Sara", content: "x", meta: { kind: "peer", session: END("a") }, at: 1, why: "not_pushed" as const, session: "main" });
    const all = Array.from({ length: 100 }, () => item(ulid()));
    await updateState((s) => void (s.held = all));
    const built = vi.spyOn(inner, "buildReceipt");
    await inner.keep(ulid(), ids.Sara!.code, "Sara", { content: "new", meta: { kind: "peer" } });
    await inner.receiptChain;
    expect(built.mock.calls.map((c) => [c[1], c[2]])).toEqual([[all[0]!.id, "dropped"]]);
    expect(app.takeHint()).toContain("1 unread message was dropped, because at most 100 wait for each person");
    expect(app.takeHint()).toBeNull();
  });
});

describe("the saved timeline", () => {
  const rec = (over: Partial<OutgoingRecord> = {}): OutgoingRecord => ({ id: ulid(), to: "pl-AAAA-AAAA", name: "Sara", relay: RELAY, session: null, sent_at: 1000, timeline: [{ state: "sent", at: 1000 }], ...over });

  it("receipts that come late, twice or in another order: sorted by time, each state once, 'delivered' filled in", () => {
    const o = rec();
    addToTimeline(o, "done", 4000);
    addToTimeline(o, "started", 3000);
    expect(addToTimeline(o, "started", 3500)).toBe(false);
    expect(o.timeline!.map((e) => [e.state, e.at])).toEqual([["sent", 1000], ["delivered", 3000], ["started", 3000], ["done", 4000]]);
  });

  it("'started' that comes after the answer, also from a computer whose clock is ahead: the answer stays the newest state", () => {
    const o = rec();
    addToTimeline(o, "delivered", 2000);
    addToTimeline(o, "replied", 3000);
    addToTimeline(o, "started", 9_000_000);
    expect(o.timeline!.map((e) => e.state)).toEqual(["sent", "delivered", "started", "replied"]);
  });

  it("a message that never arrived expires after 7 days without the relay; the list keeps the last 200 and all of the last day", async () => {
    const now = Date.now();
    const day = 24 * 3_600_000;
    const old = rec({ sent_at: now - 8 * day, timeline: [{ state: "waiting_open", at: now - 8 * day }] });
    await updateState((s) => void (s.outgoing = [old]));
    expect((await loadState()).outgoing![0]!.timeline!.at(-1)!.state).toBe("expired");
    const list = [...Array.from({ length: 50 }, () => rec({ sent_at: now - 3 * day })), ...Array.from({ length: 300 }, () => rec({ sent_at: now - 1000 }))];
    await updateState((s) => void (s.outgoing = list));
    expect((await loadState()).outgoing).toHaveLength(300);
  });
});

describe("files", () => {
  let dir = "";
  beforeEach(async () => {
    dir = path.join(home, "..", `proj-${ulid()}`);
    await fs.mkdir(dir);
    for (const f of ["a.md", "b.md"]) await fs.writeFile(path.join(dir, f), `# ${f}\n`);
  });
  const start = (id: string) => ({ id, upload: "/f/pl-AAAA-AAAA/tokentokentokentoken1", part_bytes: 5 * 1024 * 1024, expires: Date.now() + 60_000 });
  const sendAB = () => app.sendFiles(contact("Sara"), null, ["a.md", "b.md"], "", dir);

  it("a contact on another server, and a server without file storage: refused with the reason", async () => {
    await expect(app.sendFiles(contact("Sara", { relay: "https://other.test" }), null, ["a.md"], "", dir)).rejects.toThrow(/files work only between people on the same server/);
    answer = async () => {
      throw new RelayCallError(501, "files_off", "this peerlink server does not store files");
    };
    await expect(app.sendFiles(contact("Sara"), null, ["a.md"], "", dir)).rejects.toThrow("a.md was not sent: this peerlink server does not store files.");
  });

  it("no question for a file after the first one", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    answer = async (op, a) => (op === "file_put_start" ? start(ulid()) : delivered(op, a));
    expect((await sendAB()).say).toContain("✓ a.md, b.md sent to Sara");
    expect(sends()).toHaveLength(1);
  });

  it("the second file fails, or the message cannot go: nothing is sent, and the uploads are given up at the server", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    const [one, two] = [ulid(), ulid()];
    let n = 0;
    answer = async (op, a) => {
      if (op === "file_put_start" && ++n === 2) throw new RelayCallError(0, "files_limit", "you already sent 50 files today");
      return op === "file_put_start" ? start(one) : delivered(op, a);
    };
    await expect(sendAB()).rejects.toThrow("b.md was not sent: you already sent 50 files today. The file before it was not sent either.");
    expect(ops.filter((o) => o.op === "file_put_abort").map((o) => o.args.id)).toEqual([one]);
    ops = [];
    answer = async (op) => {
      if (op === "send") throw new RelayCallError(0, "rate_limited", "max 30 messages per minute");
      return op === "file_put_start" ? start(two) : {};
    };
    await expect(app.sendFiles(contact("Sara"), null, ["a.md"], "", dir)).rejects.toThrow(/too many messages in one minute/);
    expect(ops.filter((o) => o.op === "file_put_abort").map((o) => o.args.id)).toEqual([two]);
    expect((await loadState()).files_sent).toEqual([]);
  });

  it("an upload link that ended, and a proxy that removes Content-Length: said in plain words, with no more tries", async () => {
    answer = async (op, a) => (op === "file_put_start" ? start(ulid()) : delivered(op, a));
    for (const [status, want] of [
      [403, /the upload took too long \(an upload link works for 1 hour\)/],
      [411, /a proxy on this network changes the upload/],
    ] as const) {
      let tries = 0;
      vi.stubGlobal("fetch", async () => (tries++, new Response("no", { status })));
      await expect(app.sendFiles(contact("Sara"), null, ["a.md"], "", dir)).rejects.toThrow(want);
      expect(tries).toBe(1);
    }
  });

  it("the server misses a part at the end: the missing part goes again, once, and the message is sent", async () => {
    let puts = 0;
    vi.stubGlobal("fetch", async () => (puts++, new Response("{}")));
    let done = 0;
    answer = async (op, a) => {
      if (op === "file_put_start") return start(ulid());
      if (op === "file_put_status") return { parts: [] };
      if (op === "file_put_done" && ++done === 1) throw new RelayCallError(0, "incomplete", "part 1 of 1 is missing; upload it again");
      return delivered(op, a);
    };
    await app.sendFiles(contact("Sara"), null, ["a.md"], "", dir);
    expect([puts, done, sends().length]).toEqual([2, 2, 1]);
  });

  const file = (name: string, over: Partial<FileIn> = {}): FileIn =>
    ({ id: ulid(), msg_id: ulid(), from: ids.Sara!.code, from_name: "Sara", session: "main", name, size: 3, type: "text/markdown", manifest: {}, received_at: 1, state: "waiting", ...over }) as FileIn;

  it("get: a part of a name must mean one file; #id names an older file with the same name; another session is named", async () => {
    const older = file("report.md");
    await updateState((s) => void (s.files_in = [older, file("report.md"), file("report-2.md"), file("plan.md", { session: "other" })]));
    await expect(app.getFile("rep")).rejects.toThrow('"rep" is in the name of 2 files: report-2.md, report.md. Nothing was done. Type the full name.');
    const got: string[] = [];
    const download = vi.spyOn(inner, "downloadOne").mockImplementation(async (f: unknown) => (got.push((f as FileIn).name, (f as FileIn).id), { say: "saved" }));
    await app.getFile("report-2"); // at once: the person asked for it
    expect((await app.listFiles()).say).toContain(`from Sara, get #${older.id.slice(-8)}`);
    await app.getFile(`#${older.id.slice(-8)}`);
    expect([got[0], got[3]]).toEqual(["report-2.md", older.id]);
    download.mockRestore();
    await expect(app.getFile("plan.md")).rejects.toThrow('No file named "plan.md" was sent to this session. To see the files: peerlink files');
    const ep = await endpointForDir(path.join(root, "payments"), null);
    await updateState((s) => void (s.files_in = [file("plan.md", { session: ep.id })]));
    await expect(app.getFile("plan.md")).rejects.toThrow(`It was sent to your session "${ep.name}": type the same command there.`);
  });

  it("a saved file that the 24-hour cleaning deleted: said so for get and read, never 'already saved'", async () => {
    for (const run of [() => app.getFile("gone.md"), () => app.readFile("gone.md")]) {
      await updateState((s) => void (s.files_in = [file("gone.md", { state: "downloaded", path: path.join(home, "inbox", "x", "gone.md") })]));
      expect((await run()).say).toBe("gone.md is not on this computer any more. Received files are deleted after 24 hours, or earlier when the folder is full. Ask Sara to send it again.");
      expect((await loadState()).files_in![0]).toMatchObject({ state: "expired" });
    }
  });

  it("the server lost the stored bytes (410): no more tries, the file is expired, and the sender is told", async () => {
    vi.stubGlobal("fetch", async () => new Response("gone", { status: 410 }));
    answer = async (op) => (op === "file_get" ? { download: "/f/pl-AAAA-AAAA/tokentokentokentoken1" } : {});
    await updateState((s) => void (s.files_in = [file("lost.md", { manifest: { id: "x", name: "lost.md", csize: 10 } as FileIn["manifest"] })]));
    await expect(app.getFile("lost.md")).rejects.toThrow(/lost\.md was not saved: this file is no longer on the peerlink server; ask the sender to send it again/);
    expect(ops.map((o) => o.op)).toEqual(["file_get", "file_reject"]);
    expect((await loadState()).files_in![0]!.state).toBe("expired");
    expect(PeerApp.refusalWords(ops[1]!.args.reason)).toBe("the peerlink server did not have it any more; send it again");
  });
});

describe("command words", () => {
  it("send ... the file: a message that has the word file is not a file send; unclear names and forms ask", async () => {
    const file = vi.spyOn(app, "sendFiles").mockResolvedValue({ say: "file" });
    expect((await runCommand(app, "send sara the file a.png")).say).toBe("file");
    expect((await runCommand(app, "send sara the file: a.png")).say).toBe("file");
    expect((await runCommand(app, "send the files a.png, b.md to sara")).say).toBe("file");
    expect((await runCommand(app, "send sara the file C:\\docs\\a.png")).say).toBe("file");
    expect(file.mock.calls.map((c) => [c[0].name, c[2]])).toEqual([
      ["Sara", ["a.png"]],
      ["Sara", ["a.png"]],
      ["Sara", ["a.png", "b.md"]],
      ["Sara", ["C:\\docs\\a.png"]],
    ]);
    expect((await runCommand(app, "send sara the file notes: hi")).ask).toContain("Is this a message or a file?");
    expect((await runCommand(app, "message her: hi")).ask).toBe('Who is "her"? Type the person\'s name.');
    expect((await runCommand(app, "tell sara the build is fixed")).ask).toBe('Send "the build is fixed" to sara?');
    // The old short form is a question too: it can be a sentence to the agent.
    expect((await runCommand(app, "sara the build broke")).ask).toBe('Send "the build broke" to sara?');
    expect(sends()).toEqual([]);
  });

  it("help lists the forms; an order to the agent after the colon goes to the model", async () => {
    expect((await app.runFromHook("peerlink help")).say).toContain("message sara: <text>");
    expect((await app.runFromHook("message sara: tell her the plan we discussed")).handled).toBe(false);
    expect((await app.runFromHook("message sara: the plan is ready")).say).toMatch(/^✓ Sent to /);
    expect((await app.runFromHook("message sara: the plan is ready")).say).toContain("To do it again, wait 30 seconds");
  });

  it("a wrong clock is named once in a tool result and always in status", async () => {
    inner.conn.clockOffMs = -12 * 60_000;
    expect(app.takeHint()).toContain("This computer's clock is about 12 minutes behind");
    expect(app.takeHint()).toBeNull();
    expect((await runCommand(app, "status")).say).toContain("clock is about 12 minutes behind");
  });
});

describe("tasks: turned off, a restart, a watcher that ends", () => {
  const tasks = (on: boolean) => {
    const a = emptyApproval();
    if (on) a.tasks.contacts[ids.Sara!.code] = { on: true, allow: [] };
    writeApproval(a);
  };
  const heldTask = (id: string) => ({ id, key: ids.Sara!.code, name: "Sara", content: "run the tests", meta: { kind: "peer", task: "true", from_code: ids.Sara!.code, from_name: "Sara", session: END("a"), msg_id: id }, at: 1, why: "not_pushed" as const, session: "main" });
  const marker = (id: string) => path.join(home, "run", `task-${process.pid}-${id}.json`);
  async function until(ok: () => Promise<boolean> | boolean): Promise<void> {
    for (const end = Date.now() + 5000; !(await ok()); await tick(20)) if (Date.now() > end) throw new Error("condition not met");
  }

  it("a task that waited while the session was closed is on the board again after the start; an earlier helper's marker goes", async () => {
    tasks(true);
    const id = ulid();
    await updateState((s) => void (s.held = [heldTask(id)]));
    await fs.mkdir(path.join(home, "run"), { recursive: true });
    await fs.writeFile(marker("01OLDOLDOLD"), "{}");
    app.onHookSignal({ event: "SessionStart", source: "startup", claude_pid: process.pid } as never);
    await until(() => existsSync(marker(id)));
    expect(existsSync(marker("01OLDOLDOLD"))).toBe(false);
    // Tasks off: the waiting task becomes a normal message that says why; the marker goes.
    const off = await app.setTasks(contact("Sara"), false);
    expect(off.say).toMatch(/^✓ Tasks from Sara are off\n/);
    await until(async () => (await loadState()).held![0]!.meta.task === undefined);
    expect((await loadState()).held![0]!.content).toBe("Tasks are off for Sara now, so this task came as a message.\nrun the tests");
    expect(existsSync(marker(id))).toBe(false);
  });

  it("tasks were turned off while the session was closed: the task comes as a message", async () => {
    tasks(false);
    const id = ulid();
    await updateState((s) => void (s.held = [heldTask(id)]));
    app.onHookSignal({ event: "SessionStart", source: "startup", claude_pid: process.pid } as never);
    await until(async () => (await loadState()).held![0]!.meta.task === undefined);
    expect(existsSync(marker(id))).toBe(false);
  });

  it("a task that ran too long: its sender gets 'done' and the reason", async () => {
    tasks(true);
    const id = ulid();
    await updateState((s) => void (s.held = [heldTask(id)]));
    app.onHookSignal({ event: "SessionStart", source: "startup", claude_pid: process.pid } as never);
    await until(() => existsSync(marker(id)));
    app.onHookSignal({ event: "TaskTurn", agent_id: "agent1", agent_type: "peerlink:peer-task", tool: "mcp__plugin_peerlink_peerlink__read_held", tool_input: { id } });
    inner.board.get(id).deadline = Date.now() - 2 * 60_000;
    await inner.receiptChain; // "started" went out
    const built = vi.spyOn(inner, "buildReceipt");
    await inner.expireTasks();
    await inner.receiptChain;
    expect(built.mock.calls.map((c) => [c[2], (c[4] as { why?: string }).why])).toEqual([
      ["done", undefined],
      ["dropped", "time_limit"],
    ]);
  });

  const sent = (state: string, minutes: number, over: Partial<OutgoingRecord> = {}): OutgoingRecord =>
    ({ id: ulid(), to: ids.Sara!.code, name: "Sara", relay: RELAY, session: null, sent_at: Date.now() - minutes * 60_000, task: true, timeline: [{ state, at: Date.now() - minutes * 60_000 }], ...over }) as OutgoingRecord;

  it("the watcher ends when nothing changes for long, and then the result comes as a normal line", async () => {
    const [quiet, fresh, refused] = [sent("done", 11), sent("started", 11), sent("refused", 1)];
    refused.timeline![0]!.note = "the task ran longer than the time limit there, so it was stopped";
    await updateState((s) => void (s.outgoing = [quiet, fresh, refused]));
    expect(await taskView(quiet.id)).toMatchObject({ done: true, quiet: true });
    expect(await taskView(fresh.id)).toMatchObject({ done: false });
    expect((await waitTask(quiet.id, "anything", 60_000))!.quiet).toBe(true);
    expect((await app.waitTaskTool(quiet.id)).say).toContain("this watch ends. A result that comes later is shown in this session");
    expect(inner.isWatched(quiet.id)).toBe(false);
    await app.waitTaskTool(fresh.id);
    expect(inner.isWatched(fresh.id)).toBe(true);
    expect(await app.waitTaskTool(refused.id)).toMatchObject({ done: true, say: "Sara's session: refused: the task ran longer than the time limit there, so it was stopped" });
  });

  it("a long result: the watcher gets all of it (up to 4,000 characters), then it no longer waits as unread", async () => {
    const msg = ulid();
    const text = "all green. ".repeat(100).trim();
    const o = sent("replied", 1, { result: { msg_id: msg, at: Date.now(), preview: text.slice(0, 200) } });
    const held = (content: string) => ({ ...heldTask(msg), content, meta: { kind: "peer" } });
    await updateState((s) => void ((s.outgoing = [o]), (s.held = [held(text)])));
    expect((await app.waitTaskTool(`#${o.id.slice(-8)}`)).result).toBe(text);
    expect((await loadState()).held).toEqual([]);
    await updateState((s) => void (s.held = [held("y".repeat(5000))]));
    expect((await app.waitTaskTool(o.id)).result).toMatch(new RegExp(`^y{4000}… \\(cut; all of it: read_held with the id #${msg.slice(-8)}\\)$`));
    expect((await loadState()).held).toHaveLength(1);
  });

  it("their session closes while the task runs: the sender is told to send it again, not that it waits in a mailbox", async () => {
    const o = sent("started", 1, { session_name: "api" });
    await updateState((s) => void (s.outgoing = [o]));
    const r = (await inner.onSystemEvent({ t: "system", id: ulid(), to: me.code, ts: Date.now(), event: "peer_closed", text: "", data: { code: ids.Sara!.code, session: END("a"), ids: o.id } })) as { text: string };
    expect(r.text).toBe("Your task to Sara was not finished: Sara closed session api while it ran. If no result comes, send the task again.");
  });
});

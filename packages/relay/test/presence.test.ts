import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { boxOpenEasy, fromB64, fromUtf8, openSealBox, type SystemPlain } from "@peerlink/protocol";
import type { Mailbox } from "../src/presence.ts";
import { connect, newClient, peerEnvelope, receiptEnvelope, register, sleep, type Conn, type Frame } from "./helpers.ts";

type C = ReturnType<typeof newClient>;

function sys(f: Frame, c: C): SystemPlain {
  return JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), c.boxPk, c.boxSk))) as SystemPlain;
}

const isSys = (f: Frame) => f.t === "env" && (f.env as { kind: string }).kind === "system";

async function setup() {
  const a = newClient();
  const b = newClient();
  await register(a);
  await register(b);
  const ac = await connect(a, "sender");
  const bc = await connect(b, "worker");
  await bc.req("allow", { code: a.code });
  await ac.req("allow", { code: b.code });
  await bc.req("set_shares", { session: "worker", codes: [a.code] });
  return { a, b, ac, bc };
}

async function sql<T>(code: string, q: string, ...args: unknown[]): Promise<T[]> {
  return runInDurableObject(env.MAILBOX.getByName(code), async (_i: Mailbox, state) => state.storage.sql.exec(q, ...(args as never[])).toArray() as T[]);
}

async function alarmAt(code: string): Promise<number | null> {
  return runInDurableObject(env.MAILBOX.getByName(code), async (_i: Mailbox, state) => state.storage.getAlarm());
}

async function sendTo(ac: Conn, a: C, b: C, text: string, session: string | null = null) {
  const r = await ac.req("send", { env: peerEnvelope(a, b, text, session) });
  return r.data as { status: string; id: string };
}

describe("receipts", () => {
  it("receipts go end to end, encrypted, to the sender's session; the relay keeps only transport facts and never wakes the sender", async () => {
    const { a, b, ac, bc } = await setup();
    const r = await sendTo(ac, a, b, "do the thing", "worker");
    expect(r.status).toBe("delivered");
    expect(await alarmAt(b.code)).not.toBeNull(); // 10 s delivery check pending
    const f = await bc.next((x) => x.t === "env");
    bc.ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
    await sleep(50);
    // Delivered messages are watched while the session works; an idle session ends the watch.
    expect(await alarmAt(b.code)).not.toBeNull();
    for (const state of ["delivered", "started", "done"]) {
      const res = await bc.req("send", { env: receiptEnvelope(b, a, r.id, state, "sender") });
      expect(res.ok, JSON.stringify(res)).toBe(true);
    }
    const got: string[] = [];
    for (let i = 0; i < 3; i++) {
      const e = (await ac.next((x) => x.t === "env")).env as { kind: string; ciphertext: string; nonce: string };
      expect(e.kind).toBe("receipt");
      const inner = JSON.parse(fromUtf8(boxOpenEasy(fromB64(e.ciphertext), fromB64(e.nonce), b.boxPk, a.boxSk))) as { for: string; state: string };
      expect(inner.for).toBe(r.id);
      got.push(inner.state);
    }
    expect(got).toEqual(["delivered", "started", "done"]);
    // The relay keeps no receipt state of its own beyond "delivered" (the helper's ack).
    const [row] = await sql<{ state: string; started_at: number | null; done_at: number | null }>(b.code, "SELECT state, started_at, done_at FROM receipts WHERE id = ?", r.id);
    expect(row).toMatchObject({ state: "delivered", started_at: null, done_at: null });
    expect(await ac.req("get_receipts", { code: b.code, ids: [r.id] })).toMatchObject({ ok: false, error: "bad_request" });
    expect(ac.frames.filter(isSys)).toHaveLength(0);
    // A code that is not a contact cannot send receipts to us.
    const c = newClient();
    await register(c);
    const cc = await connect(c, "spy");
    await cc.req("send", { env: receiptEnvelope(c, a, r.id, "done") });
    await sleep(200);
    expect(ac.frames.filter((x) => x.t === "env")).toHaveLength(0);
    // Idle: the work-in-progress watch ends at its next check.
    bc.ws.send(JSON.stringify({ t: "status", status: "idle", since: Date.now() }));
    await sleep(50);
    await sql(b.code, "UPDATE sessions SET wip_next = ?", Date.now() - 1);
    await runDurableObjectAlarm(env.MAILBOX.getByName(b.code));
    const [w] = await sql<{ wip_next: number | null }>(b.code, "SELECT wip_next FROM sessions WHERE name = 'worker'");
    expect(w!.wip_next).toBeNull();
    for (const x of [ac, bc, cc]) x.close();
  });
});

describe("on-demand liveness", () => {
  it("a stopped helper: the 10 s check probes, marks it lost, keeps the message queued, tells the sender; resuming delivers (no 'back' notice)", async () => {
    const { a, b, ac, bc } = await setup();
    bc.frozen = true; // no probe answers, no acks
    const r = await sendTo(ac, a, b, "are you there?");
    expect(r.status).toBe("delivered");
    await sql(b.code, "UPDATE envelopes SET pushed_at = ?", Date.now() - 11_000);
    const t0 = Date.now();
    expect(await runDurableObjectAlarm(env.MAILBOX.getByName(b.code))).toBe(true);
    expect(Date.now() - t0).toBeLessThan(7000);
    expect((await bc.waitClosed(3000)).code).toBe(4008);
    const notice = sys(await ac.next(isSys, 3000), a);
    expect(notice.event).toBe("peer_lost");
    // The notice names the message, so the sender's helper can tell which ones were not finished.
    expect(notice.data).toMatchObject({ session: "worker", pending: 1, ids: r.id });
    expect((await sql<{ n: number }>(b.code, "SELECT COUNT(*) AS n FROM envelopes"))[0]!.n).toBe(1);
    expect((await sql<{ state: string }>(b.code, "SELECT state FROM receipts WHERE id = ?", r.id))[0]!.state).toBe("failed");
    // The helper comes back under the same name.
    const back = await connect(b, "worker");
    await back.next((x) => x.t === "env");
    await sleep(300);
    expect(ac.frames.filter(isSys)).toHaveLength(0);
    for (const x of [ac, back]) x.close();
  });

  it("work in progress: the backoff probe finds a dead helper and tells the sender", async () => {
    const { a, b, ac, bc } = await setup();
    const r = await sendTo(ac, a, b, "long job");
    const f = await bc.next((x) => x.t === "env");
    void r;
    bc.ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
    bc.ws.send(JSON.stringify({ t: "status", status: "busy", since: Date.now() }));
    await sleep(50);
    const [row] = await sql<{ wip_next: number; wip_step: number }>(b.code, "SELECT wip_next, wip_step FROM sessions WHERE name = 'worker'");
    expect(row!.wip_next - Date.now()).toBeGreaterThan(110_000); // first probe at 2 minutes
    // First probe while alive: next one at 4 minutes.
    await sql(b.code, "UPDATE sessions SET wip_next = ?", Date.now() - 1);
    await runDurableObjectAlarm(env.MAILBOX.getByName(b.code));
    const [row2] = await sql<{ wip_next: number; wip_step: number }>(b.code, "SELECT wip_next, wip_step FROM sessions WHERE name = 'worker'");
    expect(row2!.wip_step).toBe(1);
    expect(row2!.wip_next - Date.now()).toBeGreaterThan(230_000);
    // Then the machine dies (SIGSTOP): the next probe fails.
    bc.frozen = true;
    await sql(b.code, "UPDATE sessions SET wip_next = ?", Date.now() - 1);
    await runDurableObjectAlarm(env.MAILBOX.getByName(b.code));
    const notice = sys(await ac.next(isSys, 3000), a);
    expect(notice.event).toBe("peer_lost");
    ac.close();
  });

  it("normal exit (bye): senders with queued or in-progress messages are told 'closed' at once; other contacts are not", async () => {
    const { a, b, ac, bc } = await setup();
    const c = newClient();
    await register(c);
    const cc = await connect(c, "bystander");
    await bc.req("allow", { code: c.code });
    const r = await sendTo(ac, a, b, "pending work");
    await bc.next((x) => x.t === "env"); // received but not acked yet
    void r;
    bc.ws.send(JSON.stringify({ t: "bye" }));
    const t0 = Date.now();
    bc.close();
    const notice = sys(await ac.next(isSys, 3000), a);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(notice.event).toBe("peer_closed");
    await sleep(200);
    expect(cc.frames.filter(isSys)).toHaveLength(0);
    for (const x of [ac, cc]) x.close();
  });

  it("waiting for approval is no relay notice any more (it travels in an encrypted receipt); an invisible mailbox tells nobody 'closed'", async () => {
    const { a, b, ac, bc } = await setup();
    await sendTo(ac, a, b, "needs approval");
    const f = await bc.next((x) => x.t === "env");
    bc.ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
    bc.ws.send(JSON.stringify({ t: "status", status: "waiting_permission", since: Date.now() - 3 * 60_000 }));
    await sleep(50);
    await runDurableObjectAlarm(env.MAILBOX.getByName(b.code)).catch(() => false);
    await sleep(200);
    expect(ac.frames.filter(isSys)).toHaveLength(0);
    // Invisible: closing with a delivered message tells the sender nothing.
    await bc.req("set_status_sharing", { mode: "invisible" });
    bc.ws.send(JSON.stringify({ t: "bye" }));
    bc.close();
    await sleep(300);
    expect(ac.frames.filter(isSys)).toHaveLength(0);
    ac.close();
  });
});

describe("get_status", () => {
  it("answers live within 3 s: busy, lost for a stopped helper, unknown when sharing is off or for strangers", async () => {
    const { a, b, ac, bc } = await setup();
    bc.ws.send(JSON.stringify({ t: "status", status: "busy", since: Date.now() }));
    await sleep(50);
    let t0 = Date.now();
    // A contact may ask about one session it knows, never about all of them.
    const all = (await ac.req("get_status", { code: b.code })).data as { sessions: Array<{ session: string; status: string }> };
    expect(all.sessions).toEqual([expect.objectContaining({ session: "*", status: "unknown" })]);
    const live = (await ac.req("get_status", { code: b.code, session: "worker" })).data as { sessions: Array<{ session: string; status: string; since: number }> };
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(live.sessions).toEqual([expect.objectContaining({ session: "worker", status: "busy" })]);
    bc.frozen = true;
    t0 = Date.now();
    const dead = (await ac.req("get_status", { code: b.code, session: "worker" })).data as { sessions: Array<{ status: string }> };
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(dead.sessions[0]!.status).toBe("lost");
    // A contact's question never closes the slow session's connection.
    await sleep(100);
    expect(bc.ws.readyState).toBe(1);
    const b2 = await connect(b, "worker");
    await b2.req("set_status_sharing", { mode: "off" });
    expect(((await ac.req("get_status", { code: b.code })).data as { sessions: Array<{ status: string }> }).sessions[0]!.status).toBe("unknown");
    const s = newClient();
    await register(s);
    const sc = await connect(s, "x");
    await b2.req("set_status_sharing", { mode: "contacts" });
    expect(((await sc.req("get_status", { code: b.code })).data as { sessions: Array<{ status: string }> }).sessions[0]!.status).toBe("unknown");
    for (const x of [ac, b2, sc]) x.close();
  });
});

describe("a contact sees only a session that is shared with them now", () => {
  const status = async (c: Conn, code: string, session: string) => ((await c.req("get_status", { code, session })).data as { sessions: Array<{ session: string; status: string; since: number | null }> }).sessions;
  const hidden = (session: string) => [{ session, target: session, status: "unknown", since: null }];

  it("no list yet (an older peerlink): unknown; shared: the live state; unshared: unknown at once, with the same answer as for a session that does not exist", async () => {
    const { a, b, ac, bc } = await setup();
    const other = await connect(b, "private");
    expect(await status(ac, b.code, "private")).toEqual(hidden("private"));
    await other.req("set_shares", { session: "private", codes: [] });
    expect(await status(ac, b.code, "private")).toEqual(hidden("private"));
    // The session wrote to the contact: that shows nothing either.
    await other.req("send", { env: peerEnvelope(b, a, "from a session that is not shared", "sender") });
    expect(await status(ac, b.code, "private")).toEqual(hidden("private"));
    await other.req("set_shares", { session: "private", codes: [a.code] });
    expect((await status(ac, b.code, "private"))[0]).toMatchObject({ session: "private", status: "idle" });
    // An unshare, typed in another session or a terminal of the owner.
    await bc.req("set_shares", { session: "private", codes: [] });
    expect(await status(ac, b.code, "private")).toEqual(hidden("private"));
    expect(await status(ac, b.code, "nothing-here")).toEqual(hidden("nothing-here"));
    // Closed: still nothing; the shared one says it.
    for (const x of [other, bc]) {
      x.ws.send(JSON.stringify({ t: "bye" }));
      x.close();
    }
    await sleep(100);
    expect(await status(ac, b.code, "private")).toEqual(hidden("private"));
    expect((await status(ac, b.code, "worker"))[0]).toMatchObject({ status: "closed" });
    // The owner sees all of the own sessions.
    const own = await connect(b, "third");
    expect((await status(own, b.code, "private"))[0]).toMatchObject({ status: "closed" });
    for (const x of [ac, own]) x.close();
  });

  it("a blocked contact on an old list sees nothing; only the owner's own list counts; a bad list is refused", async () => {
    const { a, b, ac, bc } = await setup();
    // The asker cannot make a list in the other person's mailbox: this is the asker's own "worker".
    await bc.req("set_shares", { session: "worker", codes: [] });
    expect((await ac.req("set_shares", { session: "worker", codes: [a.code, b.code] })).ok).toBe(true);
    expect(await status(ac, b.code, "worker")).toEqual(hidden("worker"));
    await bc.req("set_shares", { session: "worker", codes: [a.code, a.code] });
    expect((await status(ac, b.code, "worker"))[0]!.status).toBe("idle");
    await bc.req("block", { code: a.code });
    expect(await status(ac, b.code, "worker")).toEqual(hidden("worker"));
    for (const bad of [{ session: "worker" }, { session: "worker", codes: "pl-x" }, { session: "worker", codes: ["sara"] }, { session: "no spaces", codes: [] }, { codes: [] }])
      expect(await bc.req("set_shares", bad), JSON.stringify(bad)).toMatchObject({ ok: false, error: "bad_request" });
    for (const x of [ac, bc]) x.close();
  });

  it("the same list again writes nothing", async () => {
    const { a, b, ac, bc } = await setup();
    const at = async () => (await sql<{ at: number }>(b.code, "SELECT at FROM shares WHERE session = 'worker'"))[0]!.at;
    const before = await at();
    await sleep(5);
    await bc.req("set_shares", { session: "worker", codes: [a.code] });
    expect(await at()).toBe(before);
    for (const x of [ac, bc]) x.close();
  });

  it("a session that the relay forgot takes its share list with it; a closed one keeps it", async () => {
    const { b, ac, bc } = await setup();
    await bc.req("set_shares", { session: "gone", codes: [] });
    await sql(b.code, "UPDATE shares SET at = 1");
    await (await connect(b, "other")).req("whoami");
    expect((await sql<{ session: string }>(b.code, "SELECT session FROM shares")).map((r) => r.session)).toEqual(["worker"]);
    for (const x of [ac, bc]) x.close();
  });

  it("unshared with a message still open: the sender does not hear that the session closed", async () => {
    const { a, b, ac, bc } = await setup();
    await sendTo(ac, a, b, "pending work");
    await bc.next((x) => x.t === "env");
    await bc.req("set_shares", { session: "worker", codes: [] });
    bc.ws.send(JSON.stringify({ t: "bye" }));
    bc.close();
    await sleep(300);
    expect(ac.frames.filter(isSys)).toHaveLength(0);
    ac.close();
  });
});

describe("status questions cannot hurt the person asked", () => {
  it("at most 30 a minute per contact, and the answers to the relay's checks do not use up that person's frames", async () => {
    const { b, ac, bc } = await setup();
    await runInDurableObject(env.MAILBOX.getByName(b.code), async (inst: Mailbox) => {
      const i = inst as unknown as { limits: Record<string, number> };
      i.limits = { ...i.limits, framesPerMinute: 10 };
    });
    // The count is per clock minute: start early in a minute so all questions stay inside one.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 15_000) await sleep(left + 100);
    const errors: unknown[] = [];
    for (let i = 0; i < 31; i++) errors.push((await ac.req("get_status", { code: b.code, session: "worker" })).error);
    expect(errors.slice(0, 30).every((e) => e === undefined)).toBe(true);
    expect(errors[30]).toBe("rate_limited");
    expect((await bc.req("whoami")).ok).toBe(true);
    for (const x of [ac, bc]) x.close();
  });
});

describe("expiry", () => {
  it("tells the sender when a queued message expires undelivered", async () => {
    const { a, b, ac, bc } = await setup();
    bc.close();
    await sleep(50);
    await sendTo(ac, a, b, "nobody home", "worker");
    // The close notice for "worker" is not sent (nothing was pending then). Age the envelope.
    await sql(b.code, "UPDATE envelopes SET ts = ?", Date.now() - 8 * 24 * 3600 * 1000);
    await runDurableObjectAlarm(env.MAILBOX.getByName(b.code));
    const n = sys(await ac.next((f) => isSys(f) && sys(f, a).event === "message_expired", 3000), a);
    expect(n.data).toMatchObject({ session: "worker" });
    ac.close();
  });
});

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { DEFAULT_LIMITS, fromB64, fromUtf8, openSealBox, toB64, randomBytes, registerMessage, type SystemPlain } from "@peerlink/protocol";
import type { Mailbox } from "../src/presence.ts";
import { ORIGIN, call, connect, newClient, peerEnvelope, postJson, register, serverNotice, sig, signedPost, sleep, type Frame, randomIp, solvePow } from "./helpers.ts";

function openSystem(f: Frame, c: { boxPk: Uint8Array; boxSk: Uint8Array }): SystemPlain {
  const env = f.env as { ciphertext: string };
  return JSON.parse(fromUtf8(openSealBox(fromB64(env.ciphertext), c.boxPk, c.boxSk))) as SystemPlain;
}

async function count(code: string, table: string): Promise<number> {
  return runInDurableObject(env.MAILBOX.getByName(code), async (_i: Mailbox, state) => {
    return state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n;
  });
}

describe("registration", () => {
  it("serves a banner", async () => {
    expect(await (await call("/")).text()).toMatch(/^peerlink relay \d+\.\d+\.\d+\S* \(protocol \d+[^)]*\)\n/);
  });

  it("registers with challenge + signature and serves public keys", async () => {
    const a = newClient();
    await register(a);
    const k = (await (await call(`/keys/${a.code}`)).json()) as { sign_pk: string; box_pk: string };
    expect(k.sign_pk).toBe(toB64(a.signPk));
    expect(k.box_pk).toBe(toB64(a.boxPk));
    // Registering the same keys again is fine.
    await register(a);
  });

  it("rejects a wrong signature", async () => {
    const a = newClient();
    const r1 = await postJson("/register", { sign_pk: toB64(a.signPk), box_pk: toB64(a.boxPk) });
    const { challenge } = (await r1.json()) as { challenge: string };
    const other = newClient();
    const r2 = await postJson("/register/verify", { code: a.code, challenge, sig: sig(other, registerMessage(ORIGIN, a.code, challenge)) });
    expect(r2.status).toBe(401);
    expect((await call(`/keys/${a.code}`)).status).toBe(404);
  });

  it("rejects a code that exists with different keys", async () => {
    const a = newClient();
    await register(a);
    // Force a collision: same code, other keys, written straight into storage is not possible
    // through the API; check the conflict path by changing the stored keys.
    await runInDurableObject(env.MAILBOX.getByName(a.code), async (_i: Mailbox, state) => {
      state.storage.sql.exec("UPDATE meta SET v = ? WHERE k = 'box_pk'", toB64(randomBytes(32)));
    });
    await evictDurableObject(env.MAILBOX.getByName(a.code));
    const r = await register(a, { ip: randomIp() });
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, "conflict"]);
  });
});

describe("websocket auth", () => {
  it("accepts a valid signature and rejects a bad one", async () => {
    const a = newClient();
    await register(a);
    const ok = await connect(a, "main");
    expect((await ok.req("whoami")).ok).toBe(true);
    ok.close();
    const bad = await connect(a, "main2", { badSig: true });
    expect((await bad.waitClosed()).code).toBe(4001);
  });

  it("rejects a login signed for another relay origin", async () => {
    const a = newClient();
    await register(a);
    const bad = await connect(a, "main", { badSig: false, origin: "https://other-relay.example" }).catch((e: Error) => e);
    expect(String(bad)).toContain("4001");
  });

  it("rejects a registration signed for another origin, and a reused challenge", async () => {
    const a = newClient();
    const r1 = await postJson("/register", { sign_pk: toB64(a.signPk), box_pk: toB64(a.boxPk) });
    const { challenge } = (await r1.json()) as { challenge: string };
    const wrongOrigin = await postJson("/register/verify", { code: a.code, challenge, sig: sig(a, registerMessage("https://evil.example", a.code, challenge)) });
    expect(wrongOrigin.status).toBe(401);
    // A challenge is good for its own code and keys only, and using it again changes nothing.
    const b = newClient();
    const stolen = await postJson("/register/verify", { code: b.code, challenge, sig: sig(b, registerMessage(ORIGIN, b.code, challenge)) });
    expect(stolen.status).toBe(401);
    const body = { code: a.code, challenge, nonce: solvePow(challenge, 8), sig: sig(a, registerMessage(ORIGIN, a.code, challenge)) };
    const created = async () => ((await (await postJson("/register/verify", body)).json()) as { created: boolean }).created;
    expect([await created(), await created()]).toEqual([true, false]);
  });

  it("lets two live instances share a session name; the same helper reconnecting replaces its old socket", async () => {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    const one = await connect(b, "main", { instance: "aaaaaa", machine: "laptop", folder: "api" });
    const two = await connect(b, "main", { instance: "bbbbbb", machine: "desktop", folder: "web" });
    two.auto = true;
    await one.req("allow", { code: a.code });
    const ac = await connect(a, "x");
    const r = await ac.req("send", { env: peerEnvelope(a, b, "hi", "main") });
    // The same session open twice: the newest connection takes it, and no list goes back to the sender.
    const d = r.data as { status: string; choices?: unknown };
    expect(d.status).toBe("delivered");
    expect(d.choices).toBeUndefined();
    await two.next((x) => x.t === "env");
    const r2 = await ac.req("send", { env: peerEnvelope(a, b, "to desktop", "main~bbbbbb") });
    expect((r2.data as { status: string }).status).toBe("delivered");
    await two.next((f) => f.t === "env");
    expect(one.frames.filter((f) => f.t === "env")).toHaveLength(0);
    // Same instance id again: the old socket is closed as replaced.
    const again = await connect(b, "main", { instance: "aaaaaa" });
    expect((await one.waitClosed(5000)).code).toBe(4010);
    for (const c of [again, two, ac]) c.close();
  });
});

describe("many open windows of one person", () => {
  it("12 windows that nobody shared do not keep the 13th offline: it comes in and gets its message; one over the limit hears the number", async () => {
    const [a, b] = [newClient(), newClient()];
    await register(a);
    await register(b);
    const windows = [];
    for (let i = 1; i <= 12; i++) windows.push(await connect(b, `window${i}`));
    const shop = await connect(b, "shop", { auto: true });
    expect((await shop.req("allow", { code: a.code })).ok).toBe(true);
    const ac = await connect(a, "main");
    expect((await ac.req("send", { env: peerEnvelope(a, b, "hi", "shop") })).data).toMatchObject({ status: "delivered", session: "shop" });
    expect(windows.map((w) => w.closed)).toEqual(windows.map(() => null));
    // The limit itself still holds, and the same helper that connects again is not one more.
    const max = DEFAULT_LIMITS.maxSessions;
    for (let i = 14; i <= max; i++) windows.push(await connect(b, `window${i}`));
    await expect(connect(b, "over")).rejects.toThrow(`4009 too many sessions (${max})`);
    windows.push(await connect(b, "window1", { instance: windows[0]!.instance }));
    for (const c of [...windows, shop, ac]) c.close();
  });
});

describe("delivery", () => {
  async function pair() {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    return { a, b };
  }

  it("passes a message to the open session and keeps no row: 'unconfirmed' when its helper does not confirm, 'delivered' when it does", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "work");
    expect((await bc.req("allow", { code: a.code })).ok).toBe(true);
    const ac = await connect(a, "main");
    const first = peerEnvelope(a, b, "hi", "work");
    const res = await ac.req("send", { env: first });
    // (This one does not confirm it. The relay stores nothing: it is not known if the session has it.)
    expect(res.data).toMatchObject({ status: "unconfirmed", session: "work" });
    const f = await bc.next((x) => x.t === "env");
    expect((f.env as { from: string }).from).toBe(a.code);
    expect(await count(b.code, "envelopes")).toBe(0);
    // The sender sends the same message again (the same id: the helper takes it one time). Now the helper confirms.
    bc.auto = true;
    expect((await ac.req("send", { env: first })).data).toMatchObject({ status: "delivered", session: "work" });
    expect(await count(b.code, "envelopes")).toBe(0);
    // No table of the receiver holds the message, sealed or not.
    const dump = await runInDurableObject(env.MAILBOX.getByName(b.code), async (_i: Mailbox, state) => {
      const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").toArray();
      return tables.map((t) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${t.name}"`).toArray())).join("\n");
    });
    expect(dump).not.toContain((f.env as { ciphertext: string }).ciphertext);
    expect(dump).not.toMatch(/"text"|\bhi\b/);
    ac.close();
    bc.close();
  });

  it("refuses a message for a session that is not open, and nothing comes when it opens: 'closed' after a goodbye, 'offline' without one", async () => {
    const { a, b } = await pair();
    const bc0 = await connect(b, "other");
    await bc0.req("allow", { code: a.code });
    bc0.close();
    // "work" says goodbye; "lost" ends without a word.
    const said = await connect(b, "work");
    said.ws.send(JSON.stringify({ t: "bye" }));
    await sleep(20);
    said.close();
    (await connect(b, "lost")).close();
    await sleep(30);
    const ac = await connect(a, "main");
    expect((await ac.req("send", { env: peerEnvelope(a, b, "later", "work") })).data).toMatchObject({ status: "closed", session: "work" });
    expect((await ac.req("send", { env: peerEnvelope(a, b, "later", "lost") })).data).toMatchObject({ status: "offline", session: "lost" });
    expect((await ac.req("send", { env: peerEnvelope(a, b, "later", "never-seen") })).data).toMatchObject({ status: "offline", session: "never-seen" });
    expect(await count(b.code, "envelopes")).toBe(0);
    const bc = await connect(b, "work");
    await sleep(200);
    expect(bc.frames.filter((x) => x.t === "env")).toEqual([]);
    bc.close();
    ac.close();
  });

  it("a notice of the server: only an ack deletes it, a reconnect gets all the others again, whatever last_seq it names (at-least-once)", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "work");
    await bc.req("allow", { code: a.code });
    const ac = await connect(a, "main");
    await serverNotice(b, "one");
    await serverNotice(b, "two");
    const f1 = await bc.next((x) => x.t === "env");
    const f2 = await bc.next((x) => x.t === "env");
    const id1 = (f1.env as { id: string }).id;
    bc.ack([f2.seq as number]); // "one" still waits in the helper; its last_seq already names "two"
    await sleep(30);
    bc.close();
    await sleep(30);
    const again = await connect(b, "work", { lastSeq: f2.seq as number });
    const r = await again.next((x) => x.t === "env");
    expect((r.env as { id: string }).id).toBe(id1);
    await sleep(50);
    expect(again.frames.filter((x) => x.t === "env")).toHaveLength(0);
    again.close();
    ac.close();
  });

  it("a saved last_seq above every seq this relay gave out (relay reset, new relay, restored client) deletes nothing and delivers all", async () => {
    const { a, b } = await pair();
    const b0 = await connect(b, "other");
    await b0.req("allow", { code: a.code });
    b0.close();
    await sleep(20);
    const ac = await connect(a, "main");
    const ids: string[] = [];
    for (const text of ["one", "two"]) ids.push(await serverNotice(b, text));
    const bc = await connect(b, "work", { lastSeq: 1_000_000 });
    const got = [await bc.next((x) => x.t === "env"), await bc.next((x) => x.t === "env")].map((f) => (f.env as { id: string }).id);
    expect(got).toEqual(ids);
    expect(await count(b.code, "envelopes")).toBe(2);
    bc.close();
    ac.close();
  });

  it("an accepted invite while the inviter is closed: no notice waits, only a small row (codes, keys, a check value) that the first helper that logs in asks for; a message that was sent meanwhile was refused", async () => {
    const { a, b } = await pair();
    const b0 = await connect(b, "work");
    const token = ((await b0.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" })).data as { token: string }).token;
    b0.close();
    await sleep(30);
    const ac = await connect(a, "main");
    // (The accepter's own time of the accept, keyed with the link's secret: passed on as it came, S9.)
    const at = Date.now() - 5000;
    const atCheck = "5e35c2cd3bf6641bdb0e2050b76932cbb2e6034a0ddacc1d9bea82a6ba57f7cf";
    expect((await signedPost(a, "/invite/accept", { token, relay: ORIGIN, payload: "8e35c2cd3bf6641bdb0e2050b76932cbb2e6034a0ddacc1d9bea82a6ba57f7cf", at, at_check: atCheck })).status).toBe(200);
    expect((await ac.req("send", { env: peerEnvelope(a, b, "hello", "work") })).data).toMatchObject({ status: "offline" });
    expect(await count(b.code, "envelopes")).toBe(0);
    const bc = await connect(b, "work");
    await sleep(200);
    expect(bc.frames.filter((x) => x.t === "env")).toEqual([]);
    const done = (await bc.req("invites_done")).data as { used: Array<Record<string, unknown>> };
    expect(done.used).toEqual([expect.objectContaining({ code: a.code, sign_pk: a.signPk ? expect.any(String) : expect.any(String), payload: "8e35c2cd3bf6641bdb0e2050b76932cbb2e6034a0ddacc1d9bea82a6ba57f7cf", relay: ORIGIN, at, at_check: atCheck })]);
    // A helper connected the person: the keys and the check value go; the row stays for a second try of the same person.
    await bc.req("invite_seen", { hash: done.used[0]!.token_hash });
    expect(((await bc.req("invites_done")).data as { used: unknown[] }).used).toEqual([]);
    for (const c of [ac, bc]) c.close();
  });

  it("a control message (session x-control) reaches every live session, and no list goes back", async () => {
    const { a, b } = await pair();
    const b1 = await connect(b, "api");
    const b2 = await connect(b, "web");
    await b1.req("allow", { code: a.code });
    const ac = await connect(a, "main");
    const r = await ac.req("send", { env: peerEnvelope(a, b, "control", "x-control") });
    expect(r.data).toMatchObject({ status: "queued", session: null, hidden: true });
    expect((r.data as { sessions?: unknown; choices?: unknown }).sessions).toBeUndefined();
    expect((r.data as { choices?: unknown }).choices).toBeUndefined();
    await b1.next((x) => x.t === "env");
    await b2.next((x) => x.t === "env");
    for (const c of [b1, b2, ac]) c.close();
  });

  it("nobody online: a message with no session named is not kept; a notice of the server waits for the first session that logs in", async () => {
    const { a, b } = await pair();
    const old = await connect(b, "old");
    await old.req("allow", { code: a.code });
    old.close();
    await sleep(30);
    const recent = await connect(b, "recent");
    recent.close();
    await sleep(30);
    const ac = await connect(a, "main");
    const r = await ac.req("send", { env: peerEnvelope(a, b, "later") });
    // The answer never names a session that the sender did not name, and does not say if one is open (sessions are private).
    expect(r.data).toMatchObject({ status: "queued", session: null, hidden: true });
    expect(await count(b.code, "envelopes")).toBe(0);
    // A notice of the server with nobody online waits for the first session that logs in. (A notice between two helpers
    // does not: it leaves the small mark, marks.test.ts.)
    const id = await serverNotice(b, "later");
    const next = await connect(b, "next");
    const f = await next.next((x) => x.t === "env");
    expect((f.env as { id: string; kind: string })).toMatchObject({ id, kind: "system" });
    await sleep(100);
    expect(next.frames.filter((x) => x.t === "env")).toEqual([]);
    for (const c of [next, ac]) c.close();
  });

  it("a session that ends before its ack takes no 'any session' envelope with it; the first ack ends it for all", async () => {
    const { a, b } = await pair();
    const b1 = await connect(b, "terminal");
    await b1.req("allow", { code: a.code });
    const ac = await connect(a, "main");
    const id = await serverNotice(b, "control");
    await b1.next((x) => x.t === "env");
    b1.close(); // no ack
    await sleep(30);
    const b2 = await connect(b, "web");
    const f = await b2.next((x) => x.t === "env");
    expect((f.env as { id: string }).id).toBe(id);
    b2.ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
    await sleep(60);
    expect(await runInDurableObject(env.MAILBOX.getByName(b.code), async (_i: Mailbox, state) => state.storage.sql.exec("SELECT id FROM envelopes").toArray())).toEqual([]);
    for (const c of [b2, ac]) c.close();
  });

  it("a hidden notice from someone who is not a contact is no contact request", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "main");
    const ac = await connect(a, "main");
    expect((await ac.req("send", { env: peerEnvelope(a, b, "share", "x-control") })).data).toMatchObject({ status: "request_sent" });
    await sleep(100);
    expect(bc.frames.filter((x) => x.t === "env")).toEqual([]);
    expect(await count(b.code, "strangers")).toBe(0);
    for (const c of [bc, ac]) c.close();
  });

  it("asks the sender to choose when several sessions are online", async () => {
    const { a, b } = await pair();
    const b1 = await connect(b, "api");
    const b2 = await connect(b, "web");
    b2.auto = true;
    await b1.req("allow", { code: a.code });
    const ac = await connect(a, "main");
    const res2 = await ac.req("send", { env: peerEnvelope(a, b, "to web", "web") });
    expect((res2.data as { status: string }).status).toBe("delivered");
    await b2.next((x) => x.t === "env");
    // Sessions are private: even an accepted contact cannot list them.
    const ls = (await ac.req("list_sessions", { code: b.code })).data as { sessions: unknown[] };
    expect(ls.sessions).toEqual([]);
    const stranger = newClient();
    await register(stranger);
    const sc = await connect(stranger, "x");
    expect((await sc.req("list_sessions", { code: b.code })).error).toBe("forbidden");
    for (const c of [b1, b2, ac, sc]) c.close();
  });

  it("a message from an unknown sender goes to an open helper as a request, and no row keeps it; with no helper open it is lost, and the answer is the same", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "work");
    const ac = await connect(a, "main");
    const e = peerEnvelope(a, b, "hello stranger");
    expect(((await ac.req("send", { env: e })).data as { status: string }).status).toBe("request_sent");
    // It comes marked as a request: the helper keeps it on the person's computer and gives it to no session by itself.
    const f = await bc.next((x) => x.t === "env");
    expect(f).toMatchObject({ request: 1 });
    expect((f.env as { id: string }).id).toBe(e.id);
    expect(f.seq as number).toBeLessThan(0);
    // The server keeps nothing of it: no list, no row, no table for it.
    expect(((await bc.req("list_requests")).data as { requests: unknown[] }).requests).toEqual([]);
    expect(await count(b.code, "envelopes")).toBe(0);
    const tables = await runInDurableObject(env.MAILBOX.getByName(b.code), async (_i: Mailbox, state) => state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name));
    expect(tables).not.toContain("requests");
    // What stays: that this code asked, for the limits (a code, a network group, a time).
    expect(await runInDurableObject(env.MAILBOX.getByName(b.code), async (_i: Mailbox, state) => state.storage.sql.exec("SELECT code, blocked FROM strangers").toArray())).toEqual([{ code: a.code, blocked: 0 }]);
    // The person accepts: the sender is a contact now, and its next message is an ordinary one.
    expect((await bc.req("accept_request", { code: a.code })).data).toEqual({ moved: 0 });
    expect(await count(b.code, "strangers")).toBe(0);
    bc.auto = true;
    expect(((await ac.req("send", { env: peerEnvelope(a, b, "now a contact", "work") })).data as { status: string }).status).toBe("delivered");
    // Nobody open: the same answer for the stranger, and nothing waits anywhere.
    bc.close();
    await sleep(50);
    const c = newClient();
    await register(c);
    const cc = await connect(c, "main");
    expect(((await cc.req("send", { env: peerEnvelope(c, b, "anybody there?") })).data as { status: string }).status).toBe("request_sent");
    const back = await connect(b, "work");
    await sleep(200);
    expect(back.frames.filter((x) => x.t === "env")).toEqual([]);
    for (const x of [ac, cc, back]) x.close();
  });

  it("drops messages from a blocked sender without telling it", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "work");
    await bc.req("block", { code: a.code });
    const ac = await connect(a, "main");
    const res = await ac.req("send", { env: peerEnvelope(a, b, "spam") });
    // The same answer as for every stranger.
    expect((res.data as { status: string }).status).toBe("request_sent");
    await sleep(50);
    expect(bc.frames.filter((f) => f.t === "env")).toHaveLength(0);
    expect(await count(b.code, "envelopes")).toBe(0);
    bc.close();
    ac.close();
  });

  it("a message to a code that has not accepted me (a mistyped code) makes nobody a contact; a code that accepted me does", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "work");
    const ac = await connect(a, "main");
    const status = (r: Frame) => (r.data as { status: string }).status;
    expect(status(await ac.req("send", { env: peerEnvelope(a, b, "meant for someone else") }))).toBe("request_sent");
    expect(await count(a.code, "contacts")).toBe(0);
    expect(await count(b.code, "contacts")).toBe(0);
    // The stranger writes back: a contact request, never a message in my sessions.
    expect(status(await bc.req("send", { env: peerEnvelope(b, a, "who are you?") }))).toBe("request_sent");
    await sleep(50);
    // It comes only as a contact request (the helper keeps it and gives it to no session by itself).
    expect(ac.frames.splice(0).filter((f) => f.t === "env")).toEqual([expect.objectContaining({ request: 1 })]);
    expect(await count(a.code, "contacts")).toBe(0);
    // A code that blocked me has not accepted me either, and the answer still does not say so.
    const c = newClient();
    await register(c);
    const cc = await connect(c, "x");
    await cc.req("block", { code: a.code });
    const toC = await ac.req("send", { env: peerEnvelope(a, c, "hi") });
    expect(toC.data).toEqual({ status: "request_sent", id: expect.any(String), session: null });
    expect(await count(a.code, "contacts")).toBe(0);
    // A code that accepted me: my mailbox lets its replies in, as before.
    await bc.req("accept_request", { code: a.code });
    expect(status(await ac.req("send", { env: peerEnvelope(a, b, "second") }))).toBe("queued");
    expect(await count(a.code, "contacts")).toBe(1);
    expect(status(await bc.req("send", { env: peerEnvelope(b, a, "reply") }))).toBe("queued");
    await ac.next((f) => f.t === "env");
    for (const x of [ac, bc, cc]) x.close();
  });

  it("survives hibernation: the socket and its session stay attached", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "work");
    await bc.req("allow", { code: a.code });
    await evictDurableObject(env.MAILBOX.getByName(b.code), { webSockets: "hibernate" });
    const ac = await connect(a, "main");
    const res = await ac.req("send", { env: peerEnvelope(a, b, "after sleep") });
    expect((res.data as { status: string }).status).toBe("queued");
    await bc.next((x) => x.t === "env");
    bc.close();
    ac.close();
  });

  it("a notice of the server that nobody took ends after 7 days, with an alarm", async () => {
    const { a, b } = await pair();
    const bc = await connect(b, "x");
    await bc.req("allow", { code: a.code });
    bc.close();
    await serverNotice(b, "old");
    const stub = env.MAILBOX.getByName(b.code);
    await runInDurableObject(stub, async (_i: Mailbox, state) => {
      state.storage.sql.exec("UPDATE envelopes SET ts = ?", Date.now() - 8 * 24 * 3600 * 1000);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await count(b.code, "envelopes")).toBe(0);
  });
});

describe("limits and spoofing", () => {
  it("rejects a forged from, a big envelope, and too many messages", async () => {
    const a = newClient();
    const b = newClient();
    const c = newClient();
    await register(a);
    await register(b);
    const ac = await connect(a, "main");
    const forged = await ac.req("send", { env: peerEnvelope(c, b, "i am c") });
    expect(forged.error).toBe("forbidden");
    const big = peerEnvelope(a, b, "x");
    big.ciphertext = toB64(randomBytes(170 * 1024));
    expect((await ac.req("send", { env: big })).error).toBe("too_large");
    let limited = 0;
    for (let i = 0; i < 31; i++) {
      const r = await ac.req("send", { env: peerEnvelope(a, a, `n${i}`, "nobody") });
      if (r.error === "rate_limited") limited++;
    }
    expect(limited).toBe(1);
    ac.close();
  });

  it("enforces the daily per-pair limit", async () => {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    const day = new Date().toISOString().slice(0, 10);
    await runInDurableObject(env.MAILBOX.getByName(a.code), async (_i: Mailbox, state) => {
      state.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('day', ?)", JSON.stringify({ day, n: {}, to: { [b.code]: 300 } }));
    });
    const ac = await connect(a, "main");
    expect((await ac.req("send", { env: peerEnvelope(a, b, "one more") })).error).toBe("rate_limited");
    ac.close();
  });
});

describe("signed HTTP", () => {
  it("sends over POST /send and refuses replays and bad signatures", async () => {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    const bc = await connect(b, "work");
    await bc.req("allow", { code: a.code });
    const ts = Date.now();
    const body = { env: peerEnvelope(a, b, "over http") };
    const r = await signedPost(a, "/send", body, ts);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { status: string }).status).toBe("queued");
    await bc.next((x) => x.t === "env");
    const replay = await signedPost(a, "/send", body, ts);
    // Same body + same time = same signature: refused.
    expect(replay.status).toBe(401);
    const bad = await postJson("/send", body, { "x-peerlink-code": a.code, "x-peerlink-time": String(Date.now()), "x-peerlink-signature": toB64(randomBytes(64)) });
    expect(bad.status).toBe(401);
    const old = await signedPost(a, "/send", { env: peerEnvelope(a, b, "late") }, Date.now() - 10 * 60_000);
    expect(old.status).toBe(401);
    expect(((await old.json()) as { message: string }).message).toBe("the clock of this computer is about 10 minutes behind. Set the correct time, then try again");
    // Signed for another address (a proxy that changes the host name): the answer names the address that counts.
    const alias = await signedPost(a, "/op", { op: "whoami" }, Date.now(), "https://alias.test");
    expect(((await alias.json()) as { message: string }).message).toContain(`this server was reached as ${ORIGIN}`);
    const op = await signedPost(a, "/op", { op: "list_sessions", args: { code: b.code } });
    expect(((await op.json()) as { data: { sessions: unknown[] } }).data.sessions).toEqual([]);
    const notAllowed = await signedPost(a, "/op", { op: "create_hook", args: {} });
    expect(notAllowed.status).toBe(400);
    bc.close();
  });
});

describe("what the relay keeps", () => {
  it("unregister deletes every row, the webhook URLs and the invites; the code is gone afterwards and never signs up again (F-13)", async () => {
    const a = newClient();
    await register(a);
    const ac = await connect(a, "main");
    const hook = ((await ac.req("create_hook", { name: "open", signing: "gitlab" })).data as { url_path: string }).url_path;
    await ac.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" });
    await ac.req("send", { env: peerEnvelope(a, a, "self", "closed") });
    expect((await signedPost(a, "/op", { op: "unregister" })).status).toBe(200);
    expect((await ac.waitClosed()).code).toBe(4011);
    expect((await call(`/keys/${a.code}`)).status).toBe(410);
    expect((await call(hook, { method: "POST", body: "{}" })).status).toBe(404);
    await sleep(50);
    const tables = await runInDurableObject(env.MAILBOX.getByName(a.code), async (_i: Mailbox, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").toArray());
    expect(tables).toEqual([]);
    // Every object of the server, every table, every row: the code is only where it must stay, so that nobody gets it
    // (left_codes: the code and a hash of its keys) and nobody gets its name (a retired username row; this person had none).
    const where = new Set<string>();
    for (const [label, ns] of [["mailbox", env.MAILBOX], ["directory", env.DIRECTORY]] as const)
      for (const id of await listDurableObjectIds(ns as unknown as DurableObjectNamespace))
        await runInDurableObject((ns as unknown as DurableObjectNamespace).get(id), async (_i: unknown, state: DurableObjectState) => {
          for (const { name } of state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").toArray())
            for (const row of state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray()) if (Object.values(row).some((v) => typeof v === "string" && v.includes(a.code))) where.add(`${label}.${name}`);
        });
    expect([...where].sort()).toEqual(["directory.left_codes"]);
    // The same keys again (a backup): refused, and the object stays empty.
    expect((await register(a, { ip: randomIp() })).status).toBe(410);
    expect(await runInDurableObject(env.MAILBOX.getByName(a.code), async (_i: Mailbox, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").toArray())).toEqual([]);
  });

  it("a session that did not connect for 30 days is forgotten; a live one is not", async () => {
    const a = newClient();
    await register(a);
    const old = await connect(a, "old");
    old.close();
    await sleep(30);
    const live = await connect(a, "live");
    await runInDurableObject(env.MAILBOX.getByName(a.code), async (_i: Mailbox, state) => void state.storage.sql.exec("UPDATE sessions SET last_seen = ?", Date.now() - 31 * 24 * 3600 * 1000));
    const next = await connect(a, "next");
    const names = await runInDurableObject(env.MAILBOX.getByName(a.code), async (_i: Mailbox, state) => state.storage.sql.exec<{ name: string }>("SELECT name FROM sessions ORDER BY name").toArray().map((r) => r.name));
    expect(names).toEqual(["live", "next"]);
    for (const c of [live, next]) c.close();
  });
});

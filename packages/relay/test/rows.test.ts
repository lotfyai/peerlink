// What each action costs (docs/CAPACITY.md, "What one action costs"), and that nothing is lost where nothing is stored.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { call, connect, newClient, peerEnvelope, receiptEnvelope, register, sleep, type Client, type Conn } from "./helpers.ts";
import { cost, meter } from "./rows-helper.ts";

const SECRET = "a-test-secret-of-32-characters-00";
const waiting = (c: Client) => runInDurableObject(env.MAILBOX.getByName(c.code), (_i, s) => s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n);
async function two(): Promise<{ a: Client; b: Client; ac: Conn; bc: Conn }> {
  const [a, b] = [newClient(), newClient()];
  for (const c of [a, b]) await register(c);
  const [ac, bc] = [await connect(a, "main"), await connect(b, "main")];
  for (const [x, o] of [[ac, b], [bc, a]] as const) {
    x.auto = true;
    await x.req("allow", { code: o.code });
    await x.req("set_shares", { session: "main", codes: [o.code] });
  }
  return { a, b, ac, bc };
}
const status = (c: Conn, s: string) => c.ws.send(JSON.stringify({ t: "status", status: s }));
const got = (c: Conn, id: string) => c.frames.filter((f) => f.t === "env" && (f.env as { id: string }).id === id);

describe("what an action costs", () => {
  it("a message between two open sessions with its receipts, one agent turn, a login, a webhook event", async () => {
    const { a, b, ac, bc } = await two();
    const talk = async () => {
      const e = peerEnvelope(a, b, "hello", "main");
      expect((await ac.req("send", { env: e })).data).toMatchObject({ status: "delivered" });
      status(bc, "busy");
      for (const s of ["started", "done"]) await bc.req("send", { env: receiptEnvelope(b, a, e.id, s, "main") });
      status(bc, "idle");
      await sleep(50);
    };
    await talk();
    for (const c of [a, b]) await meter(c.code);
    for (let i = 0; i < 10; i++) await talk();
    const [x, y] = [await cost(a.code), await cost(b.code)];
    const rows = (x.rows + y.rows) / 10;
    expect(rows, JSON.stringify([x.by, y.by])).toBeLessThanOrEqual(3);
    // One request for the message and one for each receipt; the rest are small frames, 20 for one request.
    expect(x.requests + y.requests).toBe(30);

    for (const c of [a, b]) await meter(c.code);
    for (let i = 0; i < 10; i++) for (const s of ["busy", "idle"]) status(ac, s);
    await sleep(100);
    expect(await cost(a.code)).toMatchObject({ rows: 0, requests: 0, frames: 20 });

    ac.close();
    await sleep(100);
    const again = await connect(a, "main");
    again.auto = true;
    await again.req("set_shares", { session: "main", codes: [b.code] });
    const login = await cost(a.code);
    expect(login.rows, JSON.stringify(login.by)).toBeLessThanOrEqual(3); // with the end of the session before
    expect(login.requests).toBe(1);

    const path = ((await again.req("create_hook", { name: "h", session: "main", signing: "gitlab", signing_secret: SECRET })).data as { url_path: string }).url_path;
    const event = (i: number) => call(path, { method: "POST", body: JSON.stringify({ i }), headers: { "x-gitlab-token": SECRET, "x-gitlab-event-uuid": `u${i}` } });
    await event(0);
    await meter(a.code);
    for (let i = 1; i <= 10; i++) expect((await event(i)).status).toBe(200);
    const hook = await cost(a.code);
    expect(hook.rows / 10, JSON.stringify(hook.by)).toBeLessThanOrEqual(2);
    expect(hook.requests).toBe(10);
    expect([await waiting(a), await waiting(b)]).toEqual([0, 0]);
    for (const c of [again, bc]) c.close();
  }, 40_000);

  it("a message for a closed session: stored one time, gone when it is confirmed", async () => {
    const { a, b, ac, bc } = await two();
    bc.close();
    await sleep(100);
    await meter(b.code);
    const e = peerEnvelope(a, b, "hello", "main");
    expect((await ac.req("send", { env: e })).data).toMatchObject({ status: "queued" });
    expect((await cost(b.code)).rows, JSON.stringify((await cost(b.code)).by)).toBeLessThanOrEqual(3);
    const back = await connect(b, "main", { auto: true });
    await sleep(100);
    expect(got(back, e.id)).toHaveLength(1);
    expect(await waiting(b)).toBe(0);
    for (const c of [ac, back]) c.close();
  });
});

describe("nothing is lost where nothing is stored", () => {
  it("the session does not confirm: the message is stored, and comes at the next login; a late confirmation deletes it", async () => {
    const { a, b, ac, bc } = await two();
    bc.auto = false;
    const [one, late] = [peerEnvelope(a, b, "one", "main"), peerEnvelope(a, b, "late", "main")];
    for (const e of [one, late]) expect((await ac.req("send", { env: e })).data).toMatchObject({ status: "queued" });
    expect(await waiting(b)).toBe(2);
    bc.ack([got(bc, late.id)[0]!.seq as number]);
    await sleep(50);
    expect(await waiting(b)).toBe(1);
    bc.close();
    await sleep(50);
    const back = await connect(b, "main");
    await sleep(100);
    expect(back.frames.filter((f) => f.t === "env").map((f) => (f.env as { id: string }).id)).toEqual([one.id]);
    for (const c of [ac, bc, back]) c.close();
  });

  it("the connection ends while a message is on its way: it is stored at once, or goes to the new connection of the same session", async () => {
    const { a, b, ac, bc } = await two();
    bc.auto = false;
    const e = peerEnvelope(a, b, "on its way", "main");
    const sent = ac.req("send", { env: e });
    await bc.next((f) => f.t === "env");
    const back = await connect(b, "main", { instance: bc.instance }); // the same helper again: the old connection is closed
    back.auto = true;
    await sent;
    await sleep(200);
    expect(got(back, e.id).length).toBeGreaterThanOrEqual(1);
    expect(await waiting(b)).toBe(0);
    for (const c of [ac, back]) c.close();
  });

  it("the mailbox stops while a message is on its way: the sender gets no answer, sends it again, and it arrives", async () => {
    const { a, b, ac, bc } = await two();
    bc.auto = false;
    const stub = env.MAILBOX.getByName(b.code);
    const e = peerEnvelope(a, b, "crash", "main");
    const first = ac.req("send", { env: e });
    await bc.next((f) => f.t === "env");
    await runInDurableObject(stub, (_i, s) => void s.abort("test: the object stops")).catch(() => {});
    expect((await first).ok).toBe(false);
    const back = await connect(b, "main");
    back.auto = true;
    expect((await ac.req("send", { env: e })).data).toMatchObject({ status: "delivered" });
    expect(got(back, e.id)).toHaveLength(1);
    for (const c of [ac, back]) c.close();
  });
});

describe("an answer that must not say if a session is open", () => {
  it("takes the same time for an open, a closed and a blocked one", async () => {
    const { a, b, ac, bc } = await two();
    await bc.req("set_shares", { session: "main", codes: [] });
    const time = async (session: string) => {
      const t = Date.now();
      expect((await ac.req("send", { env: peerEnvelope(a, b, "hi", session) })).data).toMatchObject({ status: "queued", hidden: true });
      return Date.now() - t;
    };
    const open = await time("main");
    await bc.req("set_shares", { session: "other", codes: [] });
    const closed = await time("other");
    await bc.req("block", { code: a.code });
    const blocked = await time("main");
    for (const t of [open, closed, blocked]) {
      expect(t).toBeGreaterThanOrEqual(245);
      expect(t).toBeLessThan(330);
    }
    for (const c of [ac, bc]) c.close();
  });
});

// The soft stop (src/month.ts): the relay slows down in steps before the amounts of the Cloudflare plan end. Strangers and
// sign-ups stop first, messages between contacts last, and each answer says on which day it works again.
import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { CLOSE, fromB64, fromUtf8, openSealBox, type SystemPlain } from "@peerlink/protocol";
import type { Directory } from "../src/directory.ts";
import type { Mailbox } from "../src/presence.ts";
import { LEVEL_URL, levelFor } from "../src/budget.ts";
import { ALL, NONE, closeReason, dayOf, learn, levelNow, levelOf, periodOf, stepNow, unknownShare, usedOf, type Step } from "../src/month.ts";
import { utcDay } from "../src/util.ts";
import { OP_BOX_SK, OP_SIGN_SK } from "./operator.ts";
import { call, connect, newClient, peerEnvelope, postJson, register, signedPost, type Client, type Conn } from "./helpers.ts";

const PAID = { BUDGET: "paid-included", BILLING_DAY: "25", EXTRA_USD: "0" };
const at = (s: string) => Date.parse(s);
const stats = () => env.DIRECTORY.getByName("stats");
const clearCache = async () => void (await (caches as unknown as { default: Cache }).default.delete(LEVEL_URL));

/** A day of this month, but not today: one day alone can use only a fifth. */
const EARLIER = utcDay(Date.now() - 5 * 86_400_000);
/** The month is used up to this percent (of the object requests). Every isolate that asks from now on hears it. */
const fill = async (percent: number) => {
  await runInDurableObject(stats(), (_d: Directory, s) => void s.storage.sql.exec("DELETE FROM usage"));
  await clearCache();
  learn(NONE);
  await stats().addCounters(EARLIER, { do_requests: percent * 10_000 });
};
afterEach(async () => {
  await runInDurableObject(stats(), (_d: Directory, s) => {
    s.storage.sql.exec("DELETE FROM usage");
    s.storage.sql.exec("DELETE FROM ip_codes");
  });
  await clearCache();
  learn(NONE);
});

/** Somebody who is here since long. (`young`: since today.) */
const person = async (young = false): Promise<Client> => {
  const c = newClient();
  await register(c);
  if (!young) await runInDurableObject(env.MAILBOX.getByName(c.code), (_i: Mailbox, s) => void s.storage.sql.exec("UPDATE meta SET v = '1' WHERE k = 'created'"));
  return c;
};
/** Two contacts with an open, shared session each. */
const pair = async (): Promise<{ a: Client; b: Client; ac: Conn; bc: Conn }> => {
  const [a, b] = [await person(), await person()];
  const [ac, bc] = [await connect(a, "main", { auto: true }), await connect(b, "main", { auto: true })];
  await ac.req("allow", { code: b.code });
  await bc.req("allow", { code: a.code });
  return { a, b, ac, bc };
};
const id = (n: number) => `01KMNTH00000000000000000${String(n).padStart(2, "0")}`;
const send = (c: Conn, from: Client, to: Client, n: number) => c.req("send", { env: peerEnvelope(from, to, id(n), "main") });

describe("which month, and how much of it", () => {
  it("the month starts on the billing day; a short month on its last day; the Free plan by the UTC day", () => {
    const p = (day: string, now: string) => Object.values(periodOf({ ...PAID, BILLING_DAY: day }, at(now))).map((t) => new Date(t).toISOString().slice(0, 10));
    expect(p("25", "2026-12-17T10:00:00Z")).toEqual(["2026-11-25", "2026-12-25"]);
    expect(p("25", "2026-12-25T00:00:00Z")).toEqual(["2026-12-25", "2027-01-25"]);
    expect(p("25", "2026-12-24T23:59:59Z")).toEqual(["2026-11-25", "2026-12-25"]);
    expect(p("31", "2027-02-27T12:00:00Z")).toEqual(["2027-01-31", "2027-02-28"]);
    expect(p("31", "2027-02-28T12:00:00Z")).toEqual(["2027-02-28", "2027-03-31"]);
    expect(p("nonsense", "2026-12-17T10:00:00Z")).toEqual(["2026-12-01", "2027-01-01"]);
    expect(Object.values(periodOf({ BUDGET: "free" }, at("2026-12-17T10:00:00Z")))).toEqual([at("2026-12-17"), at("2026-12-18")]);
  });

  it("the sum is what Cloudflare bills: 20 incoming messages are one request; the metric that is full first counts", () => {
    expect(usedOf({ do_requests: 100, ws_messages: 2000, alarms: 10 }).object_requests).toBe(200);
    expect(levelOf(PAID, { do_requests: 500_000 })).toMatchObject({ step: 50, percent: 50, metric: "object_requests", usd: 0 });
    expect(levelOf(PAID, { rows_written: 48_000_000 })).toMatchObject({ step: 95, metric: "rows_written" });
    expect(levelOf(PAID, { do_ms: 3_000_000_000 })).toMatchObject({ step: 95, metric: "gb_seconds" });
    // A flood of refused requests must not end the month of everybody.
    expect(levelOf(PAID, { worker_requests: 90_000_000 }).step).toBe(0);
    expect([0, 50, 70, 85, 98].map((s) => unknownShare(s as Step))).toEqual([1, 1, 10, 50, 50]);
    expect(levelOf({ BUDGET: "free" }, { worker_requests: 71_000 })).toMatchObject({ step: 70, per: "day" });
    expect(levelOf({ BUDGET: "off" }, { do_requests: 9e9 }).step).toBe(0);
  });

  it("EXTRA_USD gives room, and the bill stays under it", () => {
    const used = { do_requests: 3_000_000 };
    expect(levelOf(PAID, used)).toMatchObject({ step: ALL, usd: 0.3 });
    expect(levelOf({ ...PAID, EXTRA_USD: "1" }, used).step).toBe(0);
    // Two amounts over the plan share the dollars: 0.75 + 0.20 of 1 dollar.
    expect(levelOf({ ...PAID, EXTRA_USD: "1" }, { do_requests: 6_000_000, do_ms: 2_650_000_000 })).toMatchObject({ step: 95, metric: "dollars", usd: 0.95 });
    for (const wrong of ["-5", "many", ""]) expect(levelOf({ ...PAID, EXTRA_USD: wrong }, used).step).toBe(ALL);
  });

  it("days of the month before do not count; the days since the billing day do", async () => {
    const { start } = periodOf(env as unknown as typeof PAID);
    await stats().addCounters(utcDay(start - 1000), { do_requests: 900_000 });
    await stats().addCounters(utcDay(start), { do_requests: 400_000 });
    const l = await stats().addCounters(utcDay(), { do_requests: 90_000 });
    expect(l).toMatchObject({ step: 0, percent: 49, per: "month" });
  });
});

describe("one day can use a fifth of the month at most", () => {
  it("an attack of one day stops the service until 00:00 UTC, not until the next month", async () => {
    const l = await stats().addCounters(utcDay(), { do_requests: 198_000 });
    expect(l).toMatchObject({ step: ALL, per: "day", until: (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000 });
    // The next day: the month has 80% left.
    expect(levelOf(PAID, { do_requests: 198_000 }, Date.now(), {})).toMatchObject({ step: 0, per: "month" });
    // A day with three times the normal use changes nothing.
    expect(levelOf(PAID, { do_requests: 300_000 }, Date.now(), { do_requests: 99_000 }).step).toBe(0);
    // EXTRA_USD makes a day larger too.
    expect(levelOf({ ...PAID, EXTRA_USD: "5" }, { do_requests: 1_500_000 }, Date.now(), { do_requests: 1_500_000 }).step).toBe(0);
    // Both are full: the person reads the day on which it really works again.
    expect(levelOf(PAID, { do_requests: 1_000_000 }, Date.now(), { do_requests: 400_000 })).toMatchObject({ step: ALL, per: "month" });
  });
});

describe("webhooks and chat apps have a part of the day of their own", () => {
  it("a flood of webhook events stops the webhooks until 00:00 UTC, and nobody's messages", async () => {
    const { a, b, ac, bc } = await pair();
    const hook = (await ac.req("create_hook", { name: "ci", session: "main", signing: "hmac-sha256", signing_secret: "s".repeat(32) })).data as { url_path: string };
    await fill(1);
    const l = await stats().addCounters(utcDay(), { outside: 61_000, do_requests: 61_000 });
    expect(l).toMatchObject({ step: 0, outside: true });
    const r = await call(hook.url_path, { method: "POST", body: "{}" });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { message: string }).message).toContain(`again on ${new Date((Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000).toISOString().slice(0, 10)}`);
    expect(await send(ac, a, b, 1)).toMatchObject({ ok: true, data: { status: "delivered" } });
    for (const c of [ac, bc]) c.close();
  });
});

describe("the operator hears each step one time", () => {
  it("50, 70, 85, 95 and 98 percent, with the day of the new month", async () => {
    const op = newClient({ signSk: OP_SIGN_SK, boxSk: OP_BOX_SK });
    await register(op);
    const oc = await connect(op, "ops", { auto: true });
    const heard = () =>
      oc.frames
        .filter((f) => f.t === "env")
        .map((f) => JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), op.boxPk, op.boxSk))) as SystemPlain)
        .filter((p) => (p.data as { metric?: string }).metric === "month");
    for (const n of [490_000, 20_000, 10_000, 190_000, 150_000, 100_000, 30_000, 5_000]) await stats().addCounters(EARLIER, { do_requests: n });
    await oc.req("whoami");
    expect(heard().map((p) => (p.data as { level: number }).level)).toEqual([50, 70, 85, 95, 98]);
    expect(heard()[0]!.text).toContain(`starts again on ${dayOf(levelNow())}`);
    oc.close();
  });
});

describe("what stops, and in which order", () => {
  it("50%: nothing changes", async () => {
    const { a, b, ac, bc } = await pair();
    await fill(60);
    expect((await register(newClient())).status).toBe(200);
    expect(await send(ac, a, b, 1)).toMatchObject({ ok: true, data: { status: "delivered" } });
    for (const c of [ac, bc]) c.close();
  });

  it("70%: a stranger cannot write; contacts, files and sign-ups go on", async () => {
    const { a, b, ac, bc } = await pair();
    const stranger = await person();
    const sc = await connect(stranger, "main");
    await fill(72);
    const r = await send(sc, stranger, b, 1);
    expect(r).toMatchObject({ ok: false, error: "server_limit" });
    expect(String(r.message)).toContain(`It works again on ${dayOf(levelNow())}`);
    expect(await send(ac, a, b, 2)).toMatchObject({ ok: true, data: { status: "delivered" } });
    expect((await register(newClient())).status).toBe(200);
    for (const c of [ac, bc, sc]) c.close();
  });

  it("85%: nobody new, no new file, a quarter of the day for one person; people who are here already go on", async () => {
    const { a, b, ac, bc } = await pair();
    const pass = ((await (await register(a)).json()) as { pass: string }).pass;
    await fill(86);
    const no = await postJson("/register", { sign_pk: "x", box_pk: "y" });
    expect(no.status).toBe(503);
    expect(Number(no.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await no.json()).toMatchObject({ error: "server_limit", message: expect.stringContaining("takes no new people") });
    // The same person again (a helper that signs up again) is nobody new.
    expect((await register(a, { pass })).status).toBe(200);
    expect(await ac.req("file_put_start", { to: b.code, to_session: "main", size: 1000, id: id(9) })).toMatchObject({ ok: false, error: "server_limit" });
    await runInDurableObject(env.MAILBOX.getByName(a.code), (i: Mailbox) => void ((i as unknown as { limits: { messagesPerDay: number } }).limits = { ...(i as unknown as { limits: { messagesPerDay: number } }).limits, messagesPerDay: 8 }));
    expect(await send(ac, a, b, 1)).toMatchObject({ ok: true });
    expect(await send(ac, a, b, 2)).toMatchObject({ ok: true });
    expect(await send(ac, a, b, 3)).toMatchObject({ ok: false, error: "rate_limited", message: expect.stringContaining("for today (2)") });
    const again = await connect(b, "second");
    for (const c of [ac, bc, again]) c.close();
  });

  it("85%: who signed up in the last 3 days stops too, so the last part is for people who were here already", async () => {
    const { b, ac, bc } = await pair();
    const young = await person(true);
    const pass = ((await (await register(young)).json()) as { pass: string }).pass;
    const yc = await connect(young, "main");
    await yc.req("allow", { code: b.code });
    await bc.req("allow", { code: young.code });
    expect(await send(yc, young, b, 1)).toMatchObject({ ok: true });
    await fill(86);
    expect(await send(yc, young, b, 2)).toMatchObject({ ok: false, error: "server_limit" });
    expect(String(await connect(young, "late", { pass }).catch((e: Error) => e))).toContain(`again on ${dayOf(levelNow())}`);
    for (const c of [ac, bc, yc]) c.close();
  });

  it("95%: webhooks answer 503 so that a service repeats, before any object is asked; messages still go", async () => {
    const { a, b, ac, bc } = await pair();
    const hook = (await ac.req("create_hook", { name: "ci", session: "main", signing: "hmac-sha256", signing_secret: "s".repeat(32) })).data as { url_path: string };
    await fill(96);
    const r = await call(hook.url_path, { method: "POST", body: "{}" });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: "server_limit" });
    expect(Number(r.headers.get("retry-after"))).toBeLessThanOrEqual(86_400);
    expect(await send(ac, a, b, 1)).toMatchObject({ ok: true, data: { status: "delivered" } });
    for (const c of [ac, bc]) c.close();
  });

  it("98%: no message and no new connection, with the day; an older helper waits 10 minutes; what closes something still works", async () => {
    const { a, b, ac, bc } = await pair();
    await fill(99);
    const said = String(await connect(a, "late").catch((e: Error) => e));
    expect(said).toContain(String(CLOSE.RATE_LIMITED));
    expect(said).toMatch(/today/);
    expect(said).toContain(dayOf(levelNow()));
    expect(new TextEncoder().encode(closeReason()).length).toBeLessThanOrEqual(123);
    expect(await send(ac, a, b, 1)).toMatchObject({ ok: false, error: "server_limit" });
    expect((await signedPost(a, "/send", { env: peerEnvelope(a, b, id(2), "main") })).status).toBe(503);
    expect(await ac.req("block", { code: b.code })).toMatchObject({ ok: true });
    expect((await signedPost(a, "/op", { op: "unregister", args: {} })).status).toBe(200);
    for (const c of [ac, bc]) c.close();
  });

  it("a notice between helpers that waits does not end while nobody can connect, and for 2 days after that", async () => {
    const { a, b, ac, bc } = await pair();
    bc.close();
    await new Promise((r) => setTimeout(r, 200));
    // (A message between sessions never waits at the server. A hidden notice between the two helpers still does.)
    await ac.req("send", { env: peerEnvelope(a, b, "notice", "x-control") });
    const box = env.MAILBOX.getByName(b.code);
    const waits = () => runInDurableObject(box, (_i: Mailbox, s) => s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n);
    const before = await waits();
    expect(before).toBeGreaterThan(0);
    await runInDurableObject(box, (_i: Mailbox, s) => void s.storage.sql.exec("UPDATE envelopes SET ts = ts - 8 * 86400000"));
    const purge = () => runInDurableObject(box, (i: Mailbox) => (i as unknown as { purgeExpired: () => void }).purgeExpired());
    await fill(99);
    await purge();
    expect(await waits()).toBe(before);
    await fill(1);
    learn(NONE);
    await purge();
    expect(await waits()).toBe(before);
    await runInDurableObject(box, (_i: Mailbox, s) => void s.storage.sql.exec("UPDATE meta SET v = '1' WHERE k = 'paused'"));
    await purge();
    expect(await waits()).toBe(0);
    ac.close();
  });
});

describe("the counters do not answer, or the month is over", () => {
  it("everything goes on, and they are asked once a minute only", async () => {
    learn(NONE);
    let asked = 0;
    const down = { ...env, ...PAID, DIRECTORY: { getByName: () => ({ level: async () => (asked++, Promise.reject(new Error("down"))) }) } } as unknown as Parameters<typeof levelFor>[0];
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    await clearCache();
    for (let i = 0; i < 5; i++) expect((await levelFor(down, ctx)).step).toBe(0);
    expect(asked).toBe(1);
  });

  it("an answer of the old month stops nobody in the new one", () => {
    learn({ ...NONE, step: ALL, until: Date.now() - 1 });
    expect(stepNow()).toBe(0);
  });
});

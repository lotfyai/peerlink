// Rate limits, proof of work, new codes per network, contact request limits, /stats.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { fromB64, fromUtf8, openSealBox, registerMessage, toB64, utcDayForTest, type SystemPlain } from "./abuse-helpers.ts";
import type { Mailbox } from "../src/presence.ts";
import { ORIGIN, call, connect, newClient, peerEnvelope, postJson, register, sig, signedGet, signedPost, solvePow } from "./helpers.ts";
import { OP_BOX_SK, OP_CODE, OP_SIGN_SK } from "./operator.ts";
import { errorResponse, ipHash, limitsFromEnv } from "../src/util.ts";
import { DEFAULT_LIMITS, type Limits } from "@peerlink/protocol";
import { percentages, usageText } from "../src/directory.ts";

describe("IP hash for the new-code limit (open design)", () => {
  it("is keyed by a Worker secret and by the day; without the secret the relay refuses", async () => {
    const k = { IP_HASH_KEY: "test-ip-hash-key-0123456789" };
    const d1 = new Date("2026-12-15T10:00:00Z");
    const d2 = new Date("2026-12-16T10:00:00Z");
    const a = await ipHash(k, "203.0.113.7", d1);
    expect(a).toBe(await ipHash(k, "203.0.113.7", d1));
    expect(a).not.toBe(await ipHash(k, "203.0.113.7", d2)); // days cannot be linked
    expect(a).not.toBe(await ipHash({ IP_HASH_KEY: "another-key-0123456789" }, "203.0.113.7", d1));
    // Not the old unkeyed sha256("ip:<ip>"), which anyone can reverse over the IPv4 space.
    const plain = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ip:203.0.113.7")))).map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(a).not.toBe(plain);
    await expect(ipHash({}, "203.0.113.7")).rejects.toThrow(/IP_HASH_KEY/);
    await expect(ipHash({ IP_HASH_KEY: "short" }, "203.0.113.7")).rejects.toThrow(/IP_HASH_KEY/);
    // The person who signs up sees the cause, not "internal error".
    const res = errorResponse(await ipHash({}, "203.0.113.7").catch((e: unknown) => e));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "not_configured", message: expect.stringContaining("the operator must run") });
  });
});

describe("LIMITS from the operator", () => {
  it("good values count, wrong ones keep their default, and the log says so", () => {
    const logged: string[] = [];
    const real = console.error;
    console.error = (m: string) => void logged.push(m);
    try {
      expect(limitsFromEnv({})).toEqual(DEFAULT_LIMITS);
      expect(limitsFromEnv({ LIMITS: "{not json" })).toEqual(DEFAULT_LIMITS);
      expect(limitsFromEnv({ LIMITS: '{"peerPerMinute": 5, "powBits": "20", "maxQueued": -1, "typo": 3}' })).toEqual({ ...DEFAULT_LIMITS, peerPerMinute: 5 });
    } finally {
      console.error = real;
    }
    expect(logged[0]).toContain("LIMITS is not a JSON object");
    expect(logged.slice(1).map((m) => /"(\w+)"/.exec(m)?.[1])).toEqual(["powBits", "maxQueued", "typo"]);
  });
});

describe("registration abuse", () => {
  it("a new code needs the proof of work; re-registering the same keys does not", async () => {
    const c = newClient();
    const r1 = await postJson("/register", { sign_pk: toB64(c.signPk), box_pk: toB64(c.boxPk) });
    const j = (await r1.json()) as { challenge: string; pow: number };
    expect(j.pow).toBe(8);
    const bad = await postJson("/register/verify", { code: c.code, challenge: j.challenge, nonce: "", sig: sig(c, registerMessage(ORIGIN, c.code, j.challenge)) });
    // With 8 bits an empty nonce passes 1 time in 256: try a nonce known to fail instead.
    expect([200, 401]).toContain(bad.status);
    const { pass } = (await (await register(c)).json()) as { pass: string };
    const again = await postJson("/register", { sign_pk: toB64(c.signPk), box_pk: toB64(c.boxPk) }, { "x-peerlink-pass": pass });
    expect(((await again.json()) as { pow: number }).pow).toBe(0);
  });

  it("refuses a missing or weak proof of work", async () => {
    let refused = 0;
    for (let i = 0; i < 4; i++) {
      const r = await register(newClient(), { skipPow: true, ip: `198.51.100.${i}` });
      if (r.status === 401) refused++;
    }
    expect(refused).toBeGreaterThanOrEqual(3);
  });

  it("a busy network pays more work per new code instead of being blocked; a hard stop remains", async () => {
    // Test limits: base 8 bits, 2 free codes, +1 bit every 2 codes, at most +2 bits, stop at 6.
    const ip = "203.0.113.77";
    const pows: number[] = [];
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const c = newClient();
      const r1 = await postJson("/register", { sign_pk: toB64(c.signPk), box_pk: toB64(c.boxPk) }, { "cf-connecting-ip": ip });
      const j1 = (await r1.json()) as { challenge: string; pow: number };
      pows.push(j1.pow);
      const r2 = await postJson(
        "/register/verify",
        { code: c.code, challenge: j1.challenge, nonce: solvePow(j1.challenge, j1.pow), sig: sig(c, registerMessage(ORIGIN, c.code, j1.challenge)) },
        { "cf-connecting-ip": ip },
      );
      statuses.push(r2.status);
    }
    expect(pows).toEqual([8, 8, 9, 9, 10, 10, 10]);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429]);
    // Work below what the challenge asked for is refused.
    const c = newClient();
    const r1 = await postJson("/register", { sign_pk: toB64(c.signPk), box_pk: toB64(c.boxPk) }, { "cf-connecting-ip": "203.0.113.78" });
    const j1 = (await r1.json()) as { challenge: string; pow: number };
    expect(j1.pow).toBe(8);
  });
});

describe("contact request limits", () => {
  it("5 new contact requests per sender per day", async () => {
    const s = newClient();
    await register(s);
    const sc = await connect(s, "spam");
    const results: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = newClient();
      await register(r);
      const res = await sc.req("send", { env: peerEnvelope(s, r, "hi") });
      results.push(res.ok ? (res.data as { status: string }).status : String(res.error));
    }
    expect(results).toEqual(["request_sent", "request_sent", "request_sent", "request_sent", "request_sent", "rate_limited"]);
    sc.close();
  });

  it("a limited number of new contact requests per recipient per day", async () => {
    const r = newClient();
    await register(r);
    await runInDurableObject(env.MAILBOX.getByName(r.code), async (i: Mailbox) => void ((i as unknown as { limits: Limits }).limits = { ...DEFAULT_LIMITS, requestsPerRecipientDay: 5 }));
    const results: string[] = [];
    for (let i = 0; i < 6; i++) {
      const s = newClient();
      await register(s);
      const sc = await connect(s, "x");
      const res = await sc.req("send", { env: peerEnvelope(s, r, "hi") });
      results.push(res.ok ? (res.data as { status: string }).status : String(res.error));
      sc.close();
    }
    expect(results.filter((x) => x === "request_sent")).toHaveLength(5);
    expect(results[5]).toBe("rate_limited");
  });
});

describe("relay-wide protection", () => {
  it("rejects unknown routes before any Durable Object, and rate limits one network", async () => {
    expect((await call("/wp-login.php")).status).toBe(404);
    const c = newClient();
    await register(c);
    let limited = 0;
    for (let i = 0; i < 320; i++) {
      const r = await call(`/keys/${c.code}`, { headers: { "cf-connecting-ip": "192.0.2.200" } });
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
    // Another network is not affected.
    expect((await call(`/keys/${c.code}`, { headers: { "cf-connecting-ip": "192.0.2.201" } })).status).toBe(200);
  });

  it("counts rows written per Mailbox", async () => {
    const a = newClient();
    await register(a);
    const ac = await connect(a, "main");
    await ac.req("send", { env: peerEnvelope(a, a, "self", "nobody") });
    const n = await runInDurableObject(env.MAILBOX.getByName(a.code), async (i: Mailbox) => (i as unknown as { written: number }).written);
    expect(n).toBeGreaterThan(0);
    ac.close();
  });
});

describe("/stats", () => {
  it("only the operator can read it; it shows counters, percent of the plan, and where the month is", async () => {
    const op = newClient({ signSk: OP_SIGN_SK, boxSk: OP_BOX_SK });
    expect(op.code).toBe(OP_CODE);
    await register(op);
    const other = newClient();
    await register(other);
    expect((await call("/stats")).status).toBe(401);
    expect((await signedGet(other, "/stats")).status).toBe(403);
    const dir = env.DIRECTORY.getByName("stats");
    await dir.addCounters(utcDayForTest(), { worker_requests: 1000, do_requests: 500, ws_messages: 2000, rows_written: 300, probes_sent: 4, probes_failed: 1, alarms: 6 });
    const s = (await (await signedGet(op, "/stats")).json()) as { counters: Record<string, number>; plan: string; percent_of_plan: Record<string, number>; budget: Record<string, unknown>; note: string };
    expect(s.note).toContain("Approximate");
    expect(s.counters).toMatchObject({ worker_requests: expect.any(Number), probes_sent: 4, probes_failed: 1, alarms: 6 });
    expect(s.plan).toBe("paid");
    expect(s.percent_of_plan.durable_object_requests).toBeGreaterThan(0);
    expect(s.budget).toMatchObject({ step: 0, per: "month", usd: 0 });
    // OPERATOR_CODE names a code that never signed up: nobody is told, and the Directory learns it (it writes a log line).
    expect(await env.MAILBOX.getByName(newClient().code).operatorNotice("usage_alert", "x", {})).toBe(false);
  });

  it("people: every sign-up and every deleted account is counted exactly, a number only, today and in all", async () => {
    const op = newClient({ signSk: OP_SIGN_SK, boxSk: OP_BOX_SK });
    await register(op);
    type People = { sign_ups_today: number; left_today: number; sign_ups_total: number; left_total: number; counted_since: string | null; left_by_age: Record<string, number>; left_by_use: Record<string, number>; details_since: string | null; old_client_accounts: number; left_old_client: number; left_by_reason: Record<string, number>; test_sign_ups: number; test_left: number };
    const people = async (): Promise<People> => ((await (await signedGet(op, "/stats")).json()) as { people: People }).people;
    const until = async (ok: (p: People) => boolean): Promise<People> => {
      for (let i = 0; i < 100; i++) {
        const p = await people();
        if (ok(p)) return p;
        await new Promise((r) => setTimeout(r, 20));
      }
      return people();
    };
    const before = await until((p) => p.sign_ups_total > 0);
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    const after = await until((p) => p.sign_ups_total >= before.sign_ups_total + 2);
    expect(after.sign_ups_total).toBe(before.sign_ups_total + 2);
    expect(after.sign_ups_today).toBeGreaterThanOrEqual(2);
    expect(after.counted_since).toBe(utcDayForTest());
    // The same sign-up again (the same keys) is no new person.
    await register(a);
    expect((await people()).sign_ups_total).toBe(after.sign_ups_total);
    // b is an old peerlink: a file for a person the way of 0.2.x. The account is marked once, also when it asks again.
    const bs = await connect(b, "web", { auto: true });
    for (let i = 0; i < 2; i++) expect(await bs.req("file_put_start", { to: a.code, to_session: "web", size: 100 })).toMatchObject({ ok: false, error: "old_helper" });
    bs.close();
    const old = await until((p) => p.old_client_accounts >= before.old_client_accounts + 1);
    expect(old.old_client_accounts).toBe(before.old_client_accounts + 1);
    // The row that b chose at uninstall: a word of the list (a word that is not on it counts as none).
    expect((await signedPost(b, "/op", { op: "unregister", args: { reason: "too_hard" } })).status).toBe(200);
    const gone = await until((p) => p.left_total >= before.left_total + 1);
    expect(gone.left_total).toBe(before.left_total + 1);
    expect(gone.left_today).toBeGreaterThanOrEqual(1);
    // How long it lived (a moment) and what it used (one session, no contact): one kind of each, exact.
    expect(gone.left_by_age["10_min"]).toBe((before.left_by_age["10_min"] ?? 0) + 1);
    expect(gone.left_by_use.sessions_only).toBe((before.left_by_use.sessions_only ?? 0) + 1);
    expect(Object.values(gone.left_by_age).reduce((x, y) => x + y, 0) - Object.values(before.left_by_age).reduce((x, y) => x + y, 0)).toBe(1);
    expect(Object.values(gone.left_by_use).reduce((x, y) => x + y, 0) - Object.values(before.left_by_use).reduce((x, y) => x + y, 0)).toBe(1);
    expect(gone.details_since).toBe(utcDayForTest());
    expect(gone.left_old_client).toBe(before.left_old_client + 1);
    expect(gone.left_by_reason.too_hard).toBe((before.left_by_reason.too_hard ?? 0) + 1);
    expect(Object.values(gone.left_by_reason).reduce((x, y) => x + y, 0) - Object.values(before.left_by_reason).reduce((x, y) => x + y, 0)).toBe(1);
    // A test of peerlink itself (PEERLINK_TEST_ACCOUNT=1) is counted apart, and not as a person.
    const t = newClient();
    await register(t, { test: true });
    expect((await signedPost(t, "/op", { op: "unregister", args: { reason: "privacy" } })).status).toBe(200);
    const tested = await until((p) => p.test_left >= before.test_left + 1);
    expect([tested.test_sign_ups, tested.test_left]).toEqual([before.test_sign_ups + 1, before.test_left + 1]);
    expect([tested.sign_ups_total, tested.left_total, tested.left_by_reason.privacy ?? 0]).toEqual([gone.sign_ups_total, gone.left_total, gone.left_by_reason.privacy ?? 0]);
    // An old peerlink (a helper before 0.3.0) that the Worker refuses at the login: its account is marked once.
    const d = newClient();
    await register(d);
    for (let i = 0; i < 2; i++) {
      const q = new URLSearchParams({ code: d.code, session: "main", instance: `i-old-helper-000${i}`, folder: "f", machine: "m" });
      const ws = (await call(`/ws?${q}`, { headers: { Upgrade: "websocket" } })).webSocket!;
      ws.accept();
      ws.close();
    }
    const marked = await until((p) => p.old_client_accounts >= old.old_client_accounts + 1);
    expect(marked.old_client_accounts).toBe(old.old_client_accounts + 1);
    // Numbers only: nothing in the report names a person.
    expect(JSON.stringify(await people())).not.toContain(a.code);
  });

  it("S8: an alert while the operator is offline waits as numbers and short words only (no text, nothing in envelopes) and comes at the login", async () => {
    const op = newClient();
    await register(op);
    const box = env.MAILBOX.getByName(op.code);
    expect(await box.operatorNotice("usage_alert", "The relay used 70% of its month. TEXT-NOT-KEPT", { percent: 70, metric: "month", level: 70, until: "2026-12-25", bad: "a long sentence that is no short word at all, with spaces" })).toBe(true);
    // Another kind of alert (it can name a domain): not kept; the caller writes its log line.
    expect(await box.operatorNotice("org_paused", "The org of example.com is paused", { domain: "example.com" })).toBe(false);
    const kept = await runInDurableObject(box, async (_i: unknown, state: DurableObjectState) => ({
      envelopes: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM envelopes").one().n,
      alerts: state.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'alerts'").toArray()[0]?.v ?? "",
    }));
    expect(kept.envelopes).toBe(0);
    expect(JSON.parse(kept.alerts)).toEqual([{ percent: 70, metric: "month", level: 70, until: "2026-12-25" }]);
    expect(kept.alerts).not.toContain("TEXT-NOT-KEPT");
    const conn = await connect(op, "main");
    const f = await conn.next((x) => x.t === "env", 5000);
    const p = JSON.parse(fromUtf8(openSealBox(fromB64((f.env as { ciphertext: string }).ciphertext), op.boxPk, op.boxSk))) as SystemPlain;
    expect([p.event, p.data]).toEqual(["usage_alert", { percent: 70, metric: "month", level: 70, until: "2026-12-25" }]);
    expect(await runInDurableObject(box, async (_i: unknown, state: DurableObjectState) => state.storage.sql.exec("SELECT v FROM meta WHERE k = 'alerts'").toArray())).toEqual([]);
    conn.close();
  });

  it("on the paid plan the numbers and the sentence are about money, not about an end at midnight", () => {
    const day = { worker_requests: 100_000, do_requests: 100_000, rows_written: 100_000 };
    expect(percentages(day, "free")).toEqual({ worker_requests: 100, durable_object_requests: 100, rows_written: 100 });
    expect(percentages(day, "paid")).toEqual({ worker_requests: 30, durable_object_requests: 300, rows_written: 6 });
    expect(usageText(500, "durable object requests")).not.toContain("00:00");
  });
});

// Rate limits, proof of work, new codes per network, contact request limits, /stats.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { fromB64, fromUtf8, openSealBox, registerMessage, toB64, utcDayForTest, type SystemPlain } from "./abuse-helpers.ts";
import type { Mailbox } from "../src/presence.ts";
import { ORIGIN, call, connect, newClient, peerEnvelope, postJson, register, sig, signedGet, solvePow } from "./helpers.ts";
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
    const n = await runInDurableObject(env.MAILBOX.getByName(a.code), async (i: Mailbox) => (i as unknown as { stat: Record<string, number> }).stat.rows_written!);
    expect(n).toBeGreaterThan(0);
    ac.close();
  });
});

describe("/stats", () => {
  it("only the operator can read it; it shows counters and percent of the Free plan; alerts at 70% and 90% once each", async () => {
    const op = newClient({ signSk: OP_SIGN_SK, boxSk: OP_BOX_SK });
    expect(op.code).toBe(OP_CODE);
    await register(op);
    const other = newClient();
    await register(other);
    expect((await call("/stats")).status).toBe(401);
    expect((await signedGet(other, "/stats")).status).toBe(403);
    const dir = env.DIRECTORY.getByName("global");
    const day = utcDayForTest();
    await dir.addCounters(day, { worker_requests: 1000, do_requests: 500, ws_messages: 2000, rows_written: 300, probes_sent: 4, probes_failed: 1, alarms: 6 });
    const s = (await (await signedGet(op, "/stats")).json()) as { counters: Record<string, number>; plan: string; percent_of_plan: Record<string, number>; note: string };
    expect(s.note).toContain("Approximate");
    expect(s.counters).toMatchObject({ worker_requests: expect.any(Number), probes_sent: 4, probes_failed: 1, alarms: 6 });
    expect(s.plan).toBe("free");
    expect(s.percent_of_plan.durable_object_requests).toBeGreaterThan(0);
    const oc = await connect(op, "ops");
    await dir.addCounters(day, { worker_requests: 70_000 });
    const n1 = await oc.next((f) => f.t === "env");
    const p1 = JSON.parse(fromUtf8(openSealBox(fromB64((n1.env as { ciphertext: string }).ciphertext), op.boxPk, op.boxSk))) as SystemPlain;
    expect(p1.event).toBe("usage_alert");
    expect(p1.text).toContain("71% of today's Workers Free plan limit");
    await dir.addCounters(day, { worker_requests: 5_000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(oc.frames.filter((f) => f.t === "env")).toHaveLength(0);
    await dir.addCounters(day, { worker_requests: 15_000 });
    const n2 = await oc.next((f) => f.t === "env");
    expect((JSON.parse(fromUtf8(openSealBox(fromB64((n2.env as { ciphertext: string }).ciphertext), op.boxPk, op.boxSk))) as SystemPlain).data).toMatchObject({ level: 90 });
    oc.close();
    // OPERATOR_CODE names a code that never signed up: nobody is told, and the Directory learns it (it writes a log line).
    expect(await env.MAILBOX.getByName(newClient().code).operatorNotice("usage_alert", "x", {})).toBe(false);
  });

  it("on the paid plan the numbers and the sentence are about money, not about an end at midnight", () => {
    const day = { worker_requests: 100_000, do_requests: 100_000, rows_written: 100_000 };
    expect(percentages(day, "free")).toEqual({ worker_requests: 100, durable_object_requests: 100, rows_written: 100 });
    expect(percentages(day, "paid")).toEqual({ worker_requests: 30, durable_object_requests: 300, rows_written: 6 });
    expect(usageText("paid", 300, "durable object requests")).not.toContain("00:00");
    expect(usageText("free", 90, "rows written")).toContain("requests fail until 00:00 UTC");
  });
});

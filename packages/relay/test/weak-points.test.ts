// The weak points H1 to H10 of the abuse review: each test is the attack. All of them worked before 0.3.0-rc.9.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { CLOSE, DEFAULT_LIMITS, HDR_CODE, HDR_SIG, HDR_TIME, PAID_PLAN, leadingZeroBits, powInput, registerMessage, requestMessage, toB64, toHex, utf8, type Limits } from "@peerlink/protocol";
import type { Mailbox } from "../src/presence.ts";
import { codeShard } from "../src/shards.ts";
import { ORIGIN, call, connect, newClient, newInstance, peerEnvelope, postJson, randomIp, receiptEnvelope, register, sig, signedPost, sleep, solvePow, type Client, type Conn, type Frame } from "./helpers.ts";

type Inner = { limits: Limits; written: number; nextDay?: () => void };
const inside = <T>(code: string, f: (i: Inner, sql: SqlStorage) => T | Promise<T>): Promise<T> => runInDurableObject(env.MAILBOX.getByName(code), async (i: Mailbox, state) => f(i as unknown as Inner, state.storage.sql));
const setLimit = (code: string, patch: Partial<Limits>): Promise<void> => inside(code, (i) => void (i.limits = { ...i.limits, ...patch }));
/** Tables in the database of a code: none means that nothing was stored for it. */
const tables = (code: string): Promise<number> => inside(code, (_i, sql) => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").one().n);
const opened = async (code: string): Promise<boolean> => (await listDurableObjectIds(env.MAILBOX)).some((id) => id.equals(env.MAILBOX.idFromName(code)));
const person = async (ip?: string): Promise<Client> => {
  const c = newClient();
  await register(c, ip ? { ip } : {});
  return c;
};
const challengeFor = async (c: Client, ip: string) =>
  (await (await postJson("/register", { sign_pk: toB64(c.signPk), box_pk: toB64(c.boxPk) }, { "cf-connecting-ip": ip })).json()) as { challenge: string; pow: number };
const finish = (c: Client, ch: { challenge: string; pow: number }, ip: string) =>
  postJson("/register/verify", { code: c.code, challenge: ch.challenge, nonce: solvePow(ch.challenge, ch.pow), sig: sig(c, registerMessage(ORIGIN, c.code, ch.challenge)) }, { "cf-connecting-ip": ip });
const passOf = async (c: Client): Promise<string> => String(((await (await register(c)).json()) as { pass?: unknown }).pass ?? "");
const statusOf = (r: Frame): string => (r.ok ? (r.data as { status: string }).status : String(r.error));
const connectFrom = async (c: Client, session: string, ip: string): Promise<Conn> => connect(c, session, { ip });

describe("H1: one network cannot use up the relay", () => {
  it("a network has a budget for one day, counted before any mailbox opens; another network goes on", async () => {
    const c = await person();
    const ip = "192.0.2.31";
    let refused: Response | null = null;
    // Slowly enough for the limit per minute: each batch is a different minute for the attacker.
    for (let i = 0; i < 450 && !refused; i++) {
      const r = await call(`/keys/${newClient().code}`, { headers: { "cf-connecting-ip": ip } });
      if (r.status === 429 && String(((await r.clone().json()) as { message: string }).message).includes("today")) refused = r;
      else if (r.status === 429) await sleep(100);
    }
    expect(refused, "no daily limit for one network").not.toBeNull();
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(0);
    const unknown = newClient().code;
    expect((await call(`/keys/${unknown}`, { headers: { "cf-connecting-ip": ip } })).status).toBe(429);
    expect(await opened(unknown)).toBe(false);
    expect((await call(`/keys/${c.code}`, { headers: { "cf-connecting-ip": "192.0.2.32" } })).status).toBe(200);
  }, 120_000);
});

describe("many people behind one address", () => {
  it("with the pass of a registered code, one address can do more than 300 requests in a minute; a made-up pass changes nothing", async () => {
    const a = await person();
    const pass = await passOf(a);
    const get = async (ip: string, p: string) => (await call(`/keys/${a.code}`, { headers: { "cf-connecting-ip": ip, "x-peerlink-pass": p, [HDR_CODE]: a.code } })).status;
    const all = async (ip: string, p: string) => new Set(await Promise.all(Array.from({ length: 700 }, () => get(ip, p))));
    expect([...(await all("192.0.2.61", pass))]).toEqual([200]);
    expect((await all("192.0.2.62", "not-a-pass")).has(429)).toBe(true);
  }, 60_000);
});

describe("H2: a code that nobody registered costs nothing", () => {
  it("/keys, /ws, a signed request and a message to it store nothing; /register does not even open it", async () => {
    const a = await person();
    const ac = await connect(a, "main");
    const [k, w, s, m, r] = [newClient(), newClient(), newClient(), newClient(), newClient()];
    expect((await call(`/keys/${k.code}`)).status).toBe(404);
    expect((await call(`/ws?code=${w.code}&session=x&instance=${newInstance()}`, { headers: { Upgrade: "websocket" } })).status).toBe(404);
    expect((await signedPost(s, "/op", { op: "whoami" })).status).toBe(404);
    expect(statusOf(await ac.req("send", { env: peerEnvelope(a, m, "hi") }))).toBe("unknown_code");
    expect(await challengeFor(r, randomIp())).toMatchObject({ challenge: expect.any(String), pow: 8 });
    expect(await opened(r.code)).toBe(false);
    for (const c of [k, w, s, m]) expect(await tables(c.code), c.code).toBe(0);
    ac.close();
  });

  it("a wrong signature or too little work opens no mailbox either; a good sign-up does", async () => {
    const c = newClient();
    const ip = randomIp();
    const ch = await challengeFor(c, ip);
    expect((await postJson("/register/verify", { code: c.code, challenge: ch.challenge, nonce: "x", sig: sig(newClient(), registerMessage(ORIGIN, c.code, ch.challenge)) })).status).toBe(401);
    expect((await postJson("/register/verify", { code: c.code, challenge: `${ch.challenge}x`, nonce: "x", sig: sig(c, registerMessage(ORIGIN, c.code, `${ch.challenge}x`)) })).status).toBe(401);
    expect(await opened(c.code)).toBe(false);
    expect((await finish(c, ch, ip)).status).toBe(200);
    expect(await tables(c.code)).toBeGreaterThan(5);
  });

  it("a registered code gets a pass, which is good for this code only; who leaves takes the whole database along", async () => {
    const a = await person();
    const pass = await passOf(a);
    expect(pass).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const conn = await connect(a, "main", { pass });
    expect(conn.client.code).toBe(a.code);
    // With a pass, the sign-up of the same keys needs no work; a pass of somebody else changes nothing.
    const again = async (p: string) => ((await (await postJson("/register", { sign_pk: toB64(a.signPk), box_pk: toB64(a.boxPk) }, { "x-peerlink-pass": p })).json()) as { pow: number }).pow;
    expect([await again(pass), await again(await passOf(newClient()))]).toEqual([0, 8]);
    expect((await signedPost(a, "/op", { op: "unregister" })).status).toBe(200);
    await sleep(50);
    expect(await tables(a.code)).toBe(0);
  });
});

describe("H3: one signed-up code cannot use up the relay", () => {
  it("the day ends for messages, receipts, written operations and logins; reading and confirming go on", async () => {
    const [a, b] = [await person(), await person()];
    await setLimit(a.code, { messagesPerDay: 3, opsPerDay: 4 });
    const ac = await connect(a, "main");
    const bc = await connect(b, "main");
    await bc.req("allow", { code: a.code });
    const sent: string[] = [];
    for (let i = 0; i < 5; i++) sent.push(statusOf(await ac.req("send", { env: peerEnvelope(a, b, `m${i}`) })));
    expect(sent).toEqual(["queued", "queued", "queued", "rate_limited", "rate_limited"]);
    const ops: boolean[] = [];
    for (let i = 0; i < 6; i++) ops.push((await ac.req("block", { code: newClient().code })).ok === true);
    expect(ops).toEqual([true, true, true, true, false, false]);
    expect(String((await ac.req("block", { code: newClient().code })).message)).toContain("today");
    expect((await ac.req("whoami")).ok).toBe(true);
    // Over a signed request too, and also after the object left memory.
    const asleep = () => inside(a.code, (i) => void ((i as unknown as { day: null }).day = null));
    await asleep(); // (the connection remembers the counts)
    expect((await ac.req("block", { code: newClient().code })).error).toBe("rate_limited");
    ac.close();
    await sleep(100);
    await asleep(); // (no connection: they are in a row)
    expect((await signedPost(a, "/op", { op: "allow", args: { code: b.code } })).status).toBe(429);
    bc.close();
  });

  it("the same value again writes nothing", async () => {
    const a = await person();
    const ac = await connect(a, "main");
    const x = newClient().code;
    await ac.req("allow", { code: x });
    await ac.req("set_status_sharing", { mode: "contacts" });
    const before = await inside(a.code, (i) => i.written);
    for (let i = 0; i < 5; i++) {
      await ac.req("allow", { code: x });
      await ac.req("set_status_sharing", { mode: "contacts" });
    }
    expect((await inside(a.code, (i) => i.written)) - before).toBe(0);
    ac.close();
  });

  it("a code that uses its whole day writes less than a tenth of a day of the Workers Paid plan", async () => {
    const [a, b] = [await person(), await person()];
    const ac = await connect(a, "main");
    const bc = await connect(b, "main");
    await bc.req("allow", { code: a.code });
    await ac.req("allow", { code: b.code });
    const rows = async () => (await inside(a.code, (i) => i.written)) + (await inside(b.code, (i) => i.written));
    const cost = async (n: number, one: (i: number) => Promise<unknown>): Promise<number> => {
      const before = await rows();
      for (let i = 0; i < n; i++) await one(i);
      const now = await rows();
      // (The counts go to the Directory now and then and start again at 0.)
      return now >= before ? (now - before) / n : NaN;
    };
    const seqs: number[] = [];
    const message = await cost(10, async (i) => {
      await ac.req("send", { env: peerEnvelope(a, b, `m${i}`, "main") });
      const f = await bc.next((x) => x.t === "env");
      seqs.push(f.seq as number);
      bc.ack([f.seq as number]);
      await bc.req("whoami");
    });
    const receipt = await cost(10, async (i) => {
      await ac.req("send", { env: receiptEnvelope(a, b, `01JF000000000000000000000${i}`, "done", "main") });
      const f = await bc.next((x) => x.t === "env");
      bc.ack([f.seq as number]);
      await bc.req("whoami");
    });
    const op = await cost(10, () => ac.req("block", { code: newClient().code }));
    const login = await cost(3, async (i) => (await connect(a, `s${i}`)).close());
    const l = DEFAULT_LIMITS;
    const day = l.messagesPerDay * message + l.receiptsPerDay * receipt + l.opsPerDay * op + l.loginsPerDay * login;
    console.log(`[rows] message ${message}, receipt ${receipt}, operation ${op}, login ${login}; a whole day ${Math.round(day)} = ${((day / PAID_PLAN.rowsWritten) * 100).toFixed(1)}%`);
    expect(day).toBeLessThan(PAID_PLAN.rowsWritten / 10);
    ac.close();
    bc.close();
  });

  it("logins again and again: the day ends with one sentence, and the open session stays", async () => {
    const a = await person();
    await setLimit(a.code, { loginsPerDay: 3 });
    const open = await connect(a, "s0");
    for (let i = 1; i < 3; i++) (await connect(a, `s${i}`)).close();
    const last = await connect(a, "s3").catch((e: Error) => e);
    expect(String(last)).toContain(String(CLOSE.RATE_LIMITED));
    expect((await open.req("whoami")).ok).toBe(true);
    open.close();
  });
});

describe("a helper with old keys", () => {
  it("is told to wait after 5 refused logins in an hour; the owner still comes in at once", async () => {
    const a = await person();
    const open = await connect(a, "s0");
    const wrong = { ...a, signSk: newClient().signSk };
    const said: string[] = [];
    for (let i = 0; i < 7; i++) said.push(String(await connect(wrong, "s1").catch((e: Error) => e)));
    for (const s of said.slice(0, 4)) expect(s).toContain(String(CLOSE.AUTH_FAILED));
    for (const s of said.slice(4)) {
      expect(s).toContain(String(CLOSE.RATE_LIMITED));
      // (The word that peerlink waits 10 minutes for, since 0.3.0-rc.10.)
      expect(s).toMatch(/today/);
    }
    const back = await connect(a, "s2");
    expect((await back.req("whoami")).ok).toBe(true);
    for (const c of [open, back]) c.close();
  });
});

describe("H4: a link in the wrong hands", () => {
  it("the owner cancels a link: nobody can use it; only the owner can do that", async () => {
    const [a, b] = [await person(), await person()];
    const ac = await connect(a, "main");
    const token = async () => ((await ac.req("create_invite", { payload: "p" })).data as { token: string }).token;
    const [one, two] = [await token(), await token()];
    const bc = await connect(b, "main");
    expect((await bc.req("cancel_invite", { hash: toHex(sha256(utf8(two))) })).data).toEqual({ cancelled: false });
    expect((await ac.req("cancel_invite", { hash: toHex(sha256(utf8(one))) })).data).toEqual({ cancelled: true });
    expect((await ac.req("cancel_invite", { hash: toHex(sha256(utf8(one))) })).data).toEqual({ cancelled: false });
    const accept = (t: string) => signedPost(b, "/invite/accept", { token: t, relay: ORIGIN, payload: "x" });
    expect((await accept(one)).status).toBe(410);
    expect((await accept(two)).status).toBe(200);
    ac.close();
    bc.close();
  });
});

describe("H5: the growing proof of work", () => {
  it("challenges asked all at once cost as much as one after the other", async () => {
    // Test limits: 2 free codes, then +1 bit for each 2 codes.
    const ip = "203.0.113.141";
    const people = Array.from({ length: 6 }, () => newClient());
    const all = await Promise.all(people.map((c) => challengeFor(c, ip)));
    const status: number[] = [];
    for (let i = 0; i < people.length; i++) {
      // Exactly the work that the challenge asks (a lucky number can have more).
      let nonce = 0;
      while (leadingZeroBits(sha256(powInput(all[i]!.challenge, String(nonce)))) !== all[i]!.pow) nonce++;
      const body = { code: people[i]!.code, challenge: all[i]!.challenge, nonce: String(nonce), sig: sig(people[i]!, registerMessage(ORIGIN, people[i]!.code, all[i]!.challenge)) };
      status.push((await postJson("/register/verify", body, { "cf-connecting-ip": ip })).status);
    }
    expect(status).toEqual([200, 200, 200, 401, 401, 401]);
    // A new challenge names the work of now, and then it goes on.
    const again = await challengeFor(people[5]!, ip);
    expect(again.pow).toBeGreaterThan(8);
    expect((await finish(people[5]!, again, ip)).status).toBe(200);
  });
});

describe("H6: many IPv6 networks of one customer", () => {
  it("the /64, the /56 and the /48 count together: 1, 2 and 4 times the limit", async () => {
    // Test limits: 6 new codes for one network and day. So 24 for a whole /48.
    let ok = 0;
    for (let i = 0; i < 30; i++) {
      const ip = `2001:db8:77:${(i * 256).toString(16)}::1`;
      const c = newClient();
      if ((await finish(c, await challengeFor(c, ip), ip)).status === 200) ok++;
    }
    expect(ok).toBe(24);
    const other = "2001:db8:78::1";
    const c = newClient();
    expect((await finish(c, await challengeFor(c, other), other)).status).toBe(200);
  }, 60_000);
});

/** The strangers whose request counts at this person now (the server keeps no request itself). */
const asked = (c: Client): Promise<string[]> => runInDurableObject(env.MAILBOX.getByName(c.code), (_i: Mailbox, s) => s.storage.sql.exec<{ code: string }>("SELECT code FROM strangers WHERE ts > 0").toArray().map((x) => x.code));

describe("H7: contact requests stay open for honest people", () => {
  it("one network places 2 new requests a day with one person; more messages of the same stranger are no new request", async () => {
    const r = await person();
    const ip = "198.51.100.71";
    const results: string[] = [];
    let first: Conn | null = null;
    let who: Client | null = null;
    for (let i = 0; i < 4; i++) {
      const s = await person();
      const sc = await connectFrom(s, "x", ip);
      results.push(statusOf(await sc.req("send", { env: peerEnvelope(s, r, "hi") })));
      if (i === 0) [first, who] = [sc, s];
      else sc.close();
    }
    expect(results).toEqual(["request_sent", "request_sent", "rate_limited", "rate_limited"]);
    for (let i = 0; i < 12; i++) expect(statusOf(await first!.req("send", { env: peerEnvelope(who!, r, `again ${i}`) }))).toBe("request_sent");
    // (The server keeps no request: only that these two codes asked, for the limits.)
    expect(await asked(r)).toHaveLength(2);
    const rc = await connect(r, "main");
    expect(((await rc.req("list_requests")).data as { requests: unknown[] }).requests).toEqual([]);
    // An honest person from another network.
    const h = await person();
    const hc = await connectFrom(h, "x", "198.51.100.72");
    expect(statusOf(await hc.req("send", { env: peerEnvelope(h, r, "hello") }))).toBe("request_sent");
    for (const x of [first!, rc, hc]) x.close();
  });

  it("a client cannot name another network for itself", async () => {
    const r = await person();
    const ip = "198.51.100.73";
    const results: string[] = [];
    for (let i = 0; i < 3; i++) {
      const s = await person();
      const sc = await connectFrom(s, "x", ip);
      results.push(statusOf(await sc.req("send", { env: peerEnvelope(s, r, "hi"), net: `fake${i}` })));
      sc.close();
    }
    expect(results).toEqual(["request_sent", "request_sent", "rate_limited"]);
  });

  it("a full list: the network with the most requests loses its oldest", async () => {
    const r = await person();
    await setLimit(r.code, { maxPendingRequests: 3 });
    const send = async (ip: string): Promise<{ code: string; status: string }> => {
      const s = await person();
      const sc = await connectFrom(s, "x", ip);
      const status = statusOf(await sc.req("send", { env: peerEnvelope(s, r, "hi") }));
      sc.close();
      return { code: s.code, status };
    };
    const bad = [await send("198.51.100.74"), await send("198.51.100.74")];
    const honest = [await send("198.51.100.75"), await send("198.51.100.76")];
    expect([...bad, ...honest].map((x) => x.status)).toEqual(Array(4).fill("request_sent"));
    expect((await asked(r)).sort()).toEqual([bad[1]!.code, honest[0]!.code, honest[1]!.code].sort());
  });
});

describe("H10: a block cannot be seen", () => {
  it("a stranger gets the same answers with and without a block, message after message", async () => {
    const [plain, blocking] = [await person(), await person()];
    const s = await person();
    const sc = await connect(s, "x");
    const bc = await connect(blocking, "main");
    const answers = async (to: Client): Promise<string[]> => {
      const out: string[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await sc.req("send", { env: peerEnvelope(s, to, `m${i}`) });
        out.push(JSON.stringify(r.ok ? { ...(r.data as object), id: "" } : r.error));
        if (to === blocking && i === 0) await bc.req("block", { code: s.code });
      }
      return out;
    };
    expect(await answers(blocking)).toEqual(await answers(plain));
    // The open helper got the one request from before the block, and nothing after it.
    await sleep(100);
    expect(bc.frames.filter((x) => x.t === "env")).toHaveLength(1);
    expect(((await bc.req("list_requests")).data as { requests: unknown[] }).requests).toEqual([]);
    sc.close();
    bc.close();
  });

  it("a contact who is blocked sees what a contact sees whose sessions were unshared", async () => {
    const [owner, a, b] = [await person(), await person(), await person()];
    const oc = await connect(owner, "web");
    for (const c of [a, b]) await oc.req("allow", { code: c.code });
    await oc.req("set_shares", { session: "web", codes: [a.code, b.code] });
    await oc.req("block", { code: a.code });
    await oc.req("set_shares", { session: "web", codes: [] });
    const answer = async (c: Client) => {
      const cc = await connect(c, "x");
      const r = await cc.req("send", { env: peerEnvelope(c, owner, "hi", "web") });
      const st = await cc.req("get_status", { code: owner.code, session: "web" });
      cc.close();
      return { send: { ...(r.data as object), id: "" }, status: st.data };
    };
    expect(await answer(a)).toEqual(await answer(b));
    oc.close();
  });
});

describe("the state of a session that is not shared", () => {
  it("shows in no answer: open, closed and unknown look the same; a shared one is told", async () => {
    const [owner, a] = [await person(), await person()];
    const oc = await connect(owner, "web");
    await oc.req("allow", { code: a.code });
    for (const [session, codes] of [["web", []], ["old", []], ["open", [a.code]]] as const) await oc.req("set_shares", { session, codes });
    const shared = await connect(owner, "open");
    for (const x of [oc, shared]) x.auto = true;
    const ac = await connect(a, "x");
    const ask = async (session: string | null) => {
      const d = (await ac.req("send", { env: peerEnvelope(a, owner, "hi", session) })).data as { status: string; session: string | null; hidden?: boolean };
      return [d.status, d.session, d.hidden ?? false];
    };
    expect(await ask("web")).toEqual(["queued", "web", true]);
    expect(await ask("old")).toEqual(["queued", "old", true]);
    expect(await ask(null)).toEqual(["queued", null, true]);
    expect(await ask("x-control")).toEqual(["queued", null, true]);
    expect(await ask("open")).toEqual(["delivered", "open", false]);
    // It arrives all the same.
    expect(await oc.next((f) => f.t === "env")).toBeTruthy();
    await oc.req("set_status_sharing", { mode: "invisible" });
    expect(await ask("open")).toEqual(["queued", "open", true]);
    for (const x of [oc, shared, ac]) x.close();
  });
});

describe("a code that its person gave up", () => {
  it("opens only for the same keys: other keys with the same 40-bit code never get it, and never its username", async () => {
    const a = await person();
    expect((await signedPost(a, "/op", { op: "username_claim", args: { name: `gone-${a.code.slice(3, 7).toLowerCase()}x` } })).status).toBe(200);
    expect((await signedPost(a, "/op", { op: "unregister" })).status).toBe(200);
    // The same person comes back.
    expect((await register(a)).status).toBe(200);
    expect((await signedPost(a, "/op", { op: "unregister" })).status).toBe(200);
    // Other keys that make the same code (a search over 40 bits): here the relay remembers other keys for it.
    await runInDurableObject(env.DIRECTORY.getByName(codeShard(a.code)), async (_i, state) => void state.storage.sql.exec("UPDATE left_codes SET keys = 'other' WHERE code = ?", a.code));
    const ip = randomIp();
    const r = await finish(a, await challengeFor(a, ip), ip);
    expect([r.status, ((await r.json()) as { error: string }).error]).toEqual([409, "conflict"]);
    expect(await tables(a.code)).toBe(0);
  });
});

describe("one request, one time", () => {
  it("another spelling of the same signature is the same request", async () => {
    const a = await person();
    const body = JSON.stringify({ op: "whoami" });
    const ts = Date.now();
    const s = sig(a, requestMessage("POST", ORIGIN, "/op", ts, toHex(sha256(utf8(body)))));
    const send = (text: string) => call("/op", { method: "POST", body, headers: { "content-type": "application/json", [HDR_CODE]: a.code, [HDR_TIME]: String(ts), [HDR_SIG]: text } });
    expect((await send(s)).status).toBe(200);
    // The last character before "==" holds 4 bits that no byte uses.
    const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const at = s.length - 3;
    const other = s.slice(0, at) + abc[abc.indexOf(s[at]!) ^ 1] + s.slice(at + 1);
    for (const text of [s, other, s.replace(/=+$/, ""), `${s.slice(0, 20)} ${s.slice(20)}`]) expect((await send(text)).status, JSON.stringify(text.slice(-4))).not.toBe(200);
  });
});

describe("webhooks: a repeat stays a repeat", () => {
  it("a GitHub header on a webhook of another kind changes nothing", async () => {
    const a = await person();
    const ac = await connect(a, "main");
    const url = ((await ac.req("create_hook", { name: "plain", signing: "gitlab", signing_secret: "a-test-secret-of-32-characters-00" })).data as { url_path: string }).url_path;
    const post = async (headers: Record<string, string>) => ((await (await call(url, { method: "POST", body: '{"a":1}', headers: { "x-gitlab-token": "a-test-secret-of-32-characters-00", ...headers } })).json()) as { duplicate?: boolean }).duplicate ?? false;
    expect([await post({}), await post({}), await post({ "x-github-delivery": "new-1" }), await post({ "x-github-delivery": "new-2" })]).toEqual([false, true, true, true]);
    ac.close();
  });
});

describe("file space that nobody uses", () => {
  it("one network reserves a limited part; a reservation with no upload ends after the life of its link, with no new event", async () => {
    const [r, r2] = [await person(), await person()];
    const ip = "198.51.100.91";
    const s = await person();
    const rc = await connect(r, "main");
    const r2c = await connect(r2, "main");
    for (const c of [rc, r2c]) await c.req("allow", { code: s.code });
    const sc = await connect(s, "x", { ip });
    const put = async (c: Conn, to: Client, size: number) => String((await c.req("file_put_start", { to: to.code, to_session: "main", size })).error ?? "ok");
    // Test limits: 16 MB for one network and day.
    expect([await put(sc, r, 8_000_000), await put(sc, r2, 8_000_000), await put(sc, r2, 1_000_000)]).toEqual(["ok", "ok", "files_limit"]);
    const used = () => env.DIRECTORY.getByName("global").bytesUsed();
    const before = await used();
    for (const c of [r, r2]) {
      await inside(c.code, (_i, sql) => void sql.exec("UPDATE files_in SET expires = expires - ?", 66 * 60_000));
      expect(await runDurableObjectAlarm(env.MAILBOX.getByName(c.code)), "an alarm waits for it").toBe(true);
    }
    expect(before - (await used())).toBe(16_000_000);
    for (const c of [rc, r2c, sc]) c.close();
  });

  it("many files are refused with one request", async () => {
    const a = await person();
    const ac = await connect(a, "main");
    const ids = Array.from({ length: 50 }, (_, i) => `fake${i}`);
    expect((await ac.req("file_reject", { ids, reason: "no" })).ok).toBe(true);
    expect((await ac.req("file_reject", { ids: [...ids, "one-more"], reason: "no" })).ok).toBe(false);
    ac.close();
  });
});

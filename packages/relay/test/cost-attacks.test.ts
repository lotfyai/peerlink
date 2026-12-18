// Somebody who wants to use up the month of everybody: every way to an object has a number for one day, checked before the
// object (the Worker counts by code, webhook and chat address) or inside the mailbox of the one who asks.
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { CLOSE, DEFAULT_LIMITS, HDR_CODE, HDR_PASS, type Limits } from "@peerlink/protocol";
import worker from "../src/index.ts";
import type { Mailbox } from "../src/presence.ts";
import { passFor, readPass, type Env } from "../src/util.ts";
import { chatHash, chatKeyHash, randomBytes, toB64url } from "@peerlink/protocol";
import type { Relay } from "../../chat/src/door.ts";
import { ChatDoor } from "../src/chat-entry.ts";
import { Account, CHATGPT, connectApp } from "./chat-helper.ts";
import { ORIGIN, connect, newClient, newInstance, peerEnvelope, randomIp, register, type Client, type Conn } from "./helpers.ts";

const person = async (ip?: string): Promise<Client & { pass: string }> => {
  const c = newClient();
  const r = (await (await register(c, ip ? { ip } : {})).json()) as { pass: string };
  return { ...c, pass: r.pass };
};
/** The Worker with other limits, and how often it asked for a mailbox. */
function relay(limits: Partial<Limits>) {
  const asked: string[] = [];
  const e = {
    ...env,
    LIMITS: JSON.stringify({ ...JSON.parse(env.LIMITS as unknown as string), ...limits }),
    MAILBOX: { getByName: (n: string) => (asked.push(n), env.MAILBOX.getByName(n)) },
  } as unknown as Env;
  const call = async (path: string, init: RequestInit & { ip?: string } = {}): Promise<Response> => {
    const ctx = createExecutionContext();
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", init.ip ?? randomIp());
    const r = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }) as Parameters<typeof worker.fetch>[0], e, ctx);
    await waitOnExecutionContext(ctx);
    return r;
  };
  /** Opens a connection and never logs in. Returns the close code, or 0 when it stayed open. */
  const open = async (c: Client, pass?: string): Promise<{ code: number; reason: string }> => {
    const r = await call(`/ws?code=${c.code}&session=main&instance=${newInstance()}&p=3`, { headers: { upgrade: "websocket", ...(pass ? { [HDR_PASS]: pass } : {}) } });
    const ws = r.webSocket!;
    return new Promise((done) => {
      ws.addEventListener("close", (ev) => done({ code: ev.code, reason: ev.reason }));
      ws.addEventListener("message", () => (done({ code: 0, reason: "" }), ws.close()));
      ws.accept();
    });
  };
  return { asked, call, open };
}
const inside = (code: string, f: (i: { limits: Limits }) => void) => runInDurableObject(env.MAILBOX.getByName(code), (i: Mailbox) => f(i as unknown as { limits: Limits }));
const id = (n: number) => `01KCST000000000000000000${String(n).padStart(2, "0")}`.slice(0, 26);

describe("connections that never log in", () => {
  it("from many networks, with the pass of one code: after the number of one day no mailbox is asked, and an older helper waits 10 minutes", async () => {
    const a = await person();
    const r = relay({ codeRequestsPerDay: 50 });
    const codes: number[] = [];
    let last = { code: 0, reason: "" };
    for (let i = 0; i < 70; i++) codes.push((last = await r.open(a, a.pass)).code);
    expect(codes.slice(0, 50).filter((c) => c === CLOSE.RATE_LIMITED)).toHaveLength(0);
    expect(codes.slice(50).every((c) => c === CLOSE.RATE_LIMITED)).toBe(true);
    expect(last.reason).toMatch(/today/);
    expect(r.asked).toHaveLength(50);
    // Somebody else goes on.
    const b = await person();
    expect((await r.open(b, b.pass)).code).toBe(0);
  }, 60_000);

  it("a stranger who only names the code cannot use up its number", async () => {
    const a = await person();
    const r = relay({ codeRequestsPerDay: 20 });
    for (let i = 0; i < 40; i++) await r.open(a);
    for (let i = 0; i < 40; i++) await r.open(a, "A".repeat(28));
    expect((await r.open(a, a.pass)).code).toBe(0);
  }, 60_000);

  it("other requests of the code count in the same number", async () => {
    const a = await person();
    const r = relay({ codeRequestsPerDay: 20 });
    const status: number[] = [];
    for (let i = 0; i < 25; i++) status.push((await r.call(`/keys/${a.code}`, { headers: { [HDR_CODE]: a.code, [HDR_PASS]: a.pass } })).status);
    expect(status.filter((s) => s === 200)).toHaveLength(20);
    expect(status.at(-1)).toBe(429);
  });
});

describe("the pass", () => {
  it("says since when the code exists; nobody can change that; a pass from before (no day) is an old one", async () => {
    const e = env as unknown as Env;
    const day = 86_400_000;
    const [now, code] = [Date.now(), "pl-ABCD-EFGH"];
    const [young, old] = [await passFor(e, code, now), await passFor(e, code, now - 10 * day)];
    expect(await readPass(e, code, young)).toBe("young");
    expect(await readPass(e, code, old)).toBe("old");
    expect(await readPass(e, code, young.slice(0, 24) + old.slice(24))).toBeNull();
    expect(await readPass(e, "pl-ABCD-EFGJ", young)).toBeNull();
    for (const x of ["", "x", "A".repeat(24), "A".repeat(28), young + "0"]) expect(await readPass(e, code, x)).toBeNull();
    // What helpers since 0.3.0-rc.10 take and send back.
    expect(young).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
});

describe("a webhook URL that exists", () => {
  /** A person with one webhook; `answer`: what the helper says to each request (null: the session is closed). */
  async function hookOf(answer: string | null): Promise<{ url: string; passed: () => number; code: string }> {
    const a = await person();
    const ac = await connect(a, "main");
    ac.hook = answer ?? "taken";
    let passed = 0;
    ac.ws.addEventListener("message", (ev) => void (passed += (JSON.parse(ev.data as string) as { t: string }).t === "hook" ? 1 : 0));
    const made = await ac.req("create_hook", { name: "ci", session: "main", signing: "hmac-sha256" });
    expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
    if (answer === null) {
      ac.ws.send(JSON.stringify({ t: "bye" }));
      ac.close();
      for (let i = 0; i < 150 && (await runInDurableObject(env.MAILBOX.getByName(a.code), (m: Mailbox) => (m as unknown as { sockets: () => unknown[] }).sockets().length)) > 0; i++) await new Promise((r) => setTimeout(r, 20));
    }
    return { url: (made.data as { url_path: string }).url_path, passed: () => passed, code: a.code };
  }

  it("the audit's attack: one network sends 101 false events to the address of a GitHub Actions step. The helper checks the first one; then that network is refused by the Worker alone. The mailbox is asked for the first one and to count the refused ones (the first, then 1 of 25)", async () => {
    const h = await hookOf("false");
    const r = relay({});
    const eve = "198.51.100.200";
    const status: number[] = [];
    for (let i = 0; i < 101; i++) status.push((await r.call(h.url, { method: "POST", body: "{}", ip: eve })).status);
    expect(status[0]).toBe(401);
    expect(new Set(status.slice(1))).toEqual(new Set([429]));
    expect(h.passed()).toBe(1);
    // 1 for the false event, 1 + 4 for the counts of the 100 refused ones.
    expect(r.asked.length).toBeLessThanOrEqual(6);
    // The real sender, from its own network, still gets through.
    expect((await r.call(h.url, { method: "POST", body: "{}", ip: "203.0.113.201" })).status).toBe(401);
    expect(h.passed()).toBe(2);
  });

  it("one network floods the address of a closed session: after 10 requests in a minute the Worker answers 'closed' alone, for a minute", async () => {
    const h = await hookOf(null);
    const r = relay({});
    const status: number[] = [];
    for (let i = 0; i < 60; i++) status.push((await r.call(h.url, { method: "POST", body: "{}", ip: "198.51.100.210" })).status);
    expect(new Set(status)).toEqual(new Set([503]));
    expect(r.asked.length).toBeLessThanOrEqual(10);
    // Another network asks the mailbox again.
    await r.call(h.url, { method: "POST", body: "{}", ip: "198.51.100.211" });
    expect(r.asked.length).toBeLessThanOrEqual(11);
  });

  it("the number of one day is for one network at one address: after it the mailbox is not asked for that network; another network goes on", async () => {
    const h = await hookOf("taken");
    const r = relay({ hookRequestsPerDay: 10 });
    const status: number[] = [];
    for (let i = 0; i < 15; i++) status.push((await r.call(h.url, { method: "POST", body: "{}", ip: "198.51.100.220" })).status);
    expect(status.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(status.slice(10)).toEqual([429, 429, 429, 429, 429]);
    expect(h.passed()).toBe(10);
    const asked = r.asked.length;
    expect(asked).toBeLessThanOrEqual(12);
    expect((await r.call(h.url, { method: "POST", body: "{}", ip: "198.51.100.221" })).status).toBe(200);
    expect(h.passed()).toBe(11);
  });

  it("a made-up address: the directory is asked one time a minute for it, never the mailbox", async () => {
    const r = relay({});
    for (let i = 0; i < 20; i++) expect((await r.call("/h/AAAAAAAAAAAAAAAAAAAAAZ", { method: "POST", body: "{}", ip: "198.51.100.230" })).status).toBe(404);
    expect(r.asked).toHaveLength(0);
  });
});

describe("inside a mailbox", () => {
  const two = async (ip?: string): Promise<[Client, Client, Conn, Conn]> => {
    const [a, b] = [await person(ip), await person()];
    const [ac, bc] = [await connect(a, "main", { auto: true, ...(ip ? { ip } : {}) }), await connect(b, "main", { auto: true })];
    await ac.req("allow", { code: b.code });
    await bc.req("allow", { code: a.code });
    return [a, b, ac, bc];
  };

  it("questions for a state, messages and receipts share one number: each is a call to another mailbox", async () => {
    const [a, b, ac, bc] = await two();
    await inside(a.code, (i) => (i.limits = { ...i.limits, callsPerDay: 5 }));
    for (let i = 0; i < 4; i++) expect(await ac.req("get_status", { code: b.code })).toMatchObject({ ok: true });
    expect(await ac.req("send", { env: peerEnvelope(a, b, id(1), "main") })).toMatchObject({ ok: true });
    expect(await ac.req("get_status", { code: b.code })).toMatchObject({ ok: false, error: "rate_limited", message: expect.stringContaining("requests to other people") });
    // It is the number of the one who asks: the other person goes on.
    expect(await bc.req("get_status", { code: a.code })).toMatchObject({ ok: true });
    for (const c of [ac, bc]) c.close();
  });

  it("many codes of one network share one number; another network goes on", async () => {
    const ip = "192.0.2.88";
    const [, b, ac, bc] = await two(ip);
    const [c2, , cc, dc] = await two(ip);
    const other = await two();
    for (const x of [ac, cc]) expect(x).toBeTruthy();
    for (const code of [c2.code]) await inside(code, (i) => (i.limits = { ...i.limits, networkWorkPerDay: 150, framesPerMinute: 10_000 }));
    // The first 100 of one code are told, and are under the number; the second 100 are over it.
    const ask = async (n: number) => {
      const out: unknown[] = [];
      for (let i = 0; i < n; i++) out.push((await cc.req("get_status", { code: c2.code === b.code ? b.code : other[1].code })).ok);
      return out;
    };
    await ask(210);
    await new Promise((r) => setTimeout(r, 100));
    expect(await cc.req("get_status", { code: other[1].code })).toMatchObject({ ok: false, error: "rate_limited", message: expect.stringContaining("this network") });
    expect(await other[2].req("get_status", { code: other[1].code })).toMatchObject({ ok: true });
    for (const c of [ac, bc, cc, dc, other[2], other[3]]) c.close();
  }, 60_000);

  // M6 (sixth security pass): every frame type that a client can send passes the counters before any work or early return.
  // An answer that the relay waits for (probe_ok, hook_ok, chat_ok, chat_part of a question that it asked this connection) is
  // free one time; any other one counts, and a flood ends the connection.
  it("a flood of answers that nobody waits for (hook_ok, probe_ok, chat_ok, chat_part) or of frames of no type counts: the connection ends", async () => {
    for (const t of ["hook_ok", "probe_ok", "chat_ok", "chat_part", "nonsense", "env", "auth"]) {
      const [a, , ac, bc] = await two();
      await inside(a.code, (i) => (i.limits = { ...i.limits, framesPerDay: 20, framesPerMinute: 10_000 }));
      for (let i = 0; i < 60 && !ac.closed; i++) {
        ac.ws.send(JSON.stringify({ t, n: `x${i}`, i: 0, data: "y", r: "taken" }));
        await new Promise((r) => setTimeout(r, 2));
      }
      await ac.waitClosed().catch(() => {});
      expect(ac.closed, t).toMatchObject({ code: CLOSE.RATE_LIMITED, reason: expect.stringContaining("today") });
      bc.close();
    }
  }, 60_000);

  it("the same flood in one minute ends the connection at twice the number of a minute", async () => {
    const [a, , ac, bc] = await two();
    await inside(a.code, (i) => (i.limits = { ...i.limits, framesPerMinute: 10 }));
    for (let i = 0; i < 40 && !ac.closed; i++) {
      ac.ws.send(JSON.stringify({ t: "hook_ok", n: `x${i}`, r: "taken" }));
      await new Promise((r) => setTimeout(r, 2));
    }
    await ac.waitClosed().catch(() => {});
    expect(ac.closed).toMatchObject({ code: CLOSE.RATE_LIMITED, reason: "too many frames" });
    bc.close();
  });

  it("confirmations count as frames: far over the number of one day the connection ends for today", async () => {
    const [a, , ac, bc] = await two();
    await inside(a.code, (i) => (i.limits = { ...i.limits, framesPerDay: 20 }));
    for (let i = 0; i < 60 && !ac.closed; i++) {
      ac.ack([-i - 1]);
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(ac.closed).toMatchObject({ code: CLOSE.RATE_LIMITED, reason: expect.stringContaining("today") });
    bc.close();
  });
});

describe("the address of a chat app", () => {
  /**
   * The entry for the chat Worker with other limits, and how often it asked for a mailbox and for the Directory of
   * addresses. Each call is one request of the Worker: what it tells the counters is done before the next one.
   */
  function chatDoor(limits: Partial<Limits>) {
    const [asked, directory]: [string[], string[]] = [[], []];
    const e = {
      ...env,
      LIMITS: JSON.stringify({ ...JSON.parse(env.LIMITS as unknown as string), ...limits }),
      MAILBOX: { getByName: (n: string) => (asked.push(n), env.MAILBOX.getByName(n)) },
      DIRECTORY: { getByName: (n: string) => (directory.push(n), env.DIRECTORY.getByName(n)) },
    } as unknown as Env;
    const call = async <T>(f: (door: Relay) => Promise<T>): Promise<T> => {
      const ctx = createExecutionContext();
      try {
        return await f(new ChatDoor(ctx, e) as unknown as Relay);
      } finally {
        await waitOnExecutionContext(ctx);
      }
    };
    return { asked, lookups: () => directory.filter((n) => n.startsWith("k-")), call };
  }
  const hash = () => chatHash(toB64url(randomBytes(16)));
  /** A person with one session, and a chat app that is connected and reaches it. */
  async function withApp() {
    const a = await Account.make();
    const h = await a.open("e-one", "one");
    const app = await connectApp(h);
    await h.share(app.id);
    return { a, h, app, addr: chatHash(a.apps.get(app.id)!.addr), auth: { app: app.id, keyHash: chatKeyHash(a.key(app.id)) } };
  }

  it("a miss is remembered", async () => {
    const r = chatDoor({});
    // Many addresses that nobody opened, for the sign-in page, a link for a file and a call: only the Directory is asked, never a mailbox.
    for (let i = 0; i < 10; i++) {
      const h = hash();
      expect(await r.call((d) => d.look(h))).toBeNull();
      expect(await r.call((d) => d.fileInfo(h))).toBeNull();
      await expect(r.call((d) => d.sessions(h, { app: "x".repeat(22), keyHash: "0".repeat(64) }))).rejects.toThrow(/not_found/);
    }
    expect(r.asked).toEqual([]);
    // "No such address" is remembered for 60 seconds: 30 tries of 10 addresses asked the Directory 10 times.
    expect(r.lookups()).toHaveLength(10);
    const one = hash();
    for (let i = 0; i < 50; i++) expect(await r.call((d) => d.look(one))).toBeNull();
    expect([r.lookups().length, r.asked.length]).toEqual([11, 0]);
    // A value that is no hash asks nothing at all (the chat Worker never gives the plain address).
    for (const bad of ["", "short", toB64url(randomBytes(16)), "Z".repeat(64)]) expect(await r.call((d) => d.look(bad))).toBeNull();
    expect(r.lookups()).toHaveLength(11);
  });

  it("looks have their own number", async () => {
    const { h, addr, auth } = await withApp();
    // (The sign-in itself looked at the address some times: the number of one day counts those too.)
    const r = chatDoor({ chatLooksPerDay: 12 });
    // Somebody has a copy of the address and no token: the sign-in page asks the mailbox, a small number of times a day.
    const out: string[] = [];
    for (let i = 0; i < 20; i++) out.push(await r.call((d) => d.look(addr)).then((x) => (x?.used ? "used" : "?"), (e: Error) => e.message));
    const ok = out.filter((x) => x === "used").length;
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThanOrEqual(12);
    expect(out.slice(0, ok)).toEqual(Array(ok).fill("used"));
    expect(out.slice(ok)).toEqual(Array(20 - ok).fill("rate_limited: this address was opened too often today"));
    // After the number: the mailbox is not asked.
    expect(r.asked).toHaveLength(ok);
    // The calls of the real app are not used up by it: they have their own number.
    expect((await r.call((d) => d.sessions(addr, auth))).sessions).toHaveLength(1);
    expect(r.asked).toHaveLength(ok + 1);
    await h.close();
  });

  it("a list in a loop", async () => {
    const { h, addr, auth } = await withApp();
    const r = chatDoor({ chatCallsPerDay: 10 });
    const out: string[] = [];
    for (let i = 0; i < 16; i++) out.push(await r.call((d) => d.sessions(addr, auth)).then(() => "ok", (e: Error) => e.message));
    expect(out.slice(0, 10)).toEqual(Array(10).fill("ok"));
    // After the number of one day: refused before the mailbox, so it costs a Worker request and no object.
    expect(out.slice(10)).toEqual(Array(6).fill("rate_limited: this chat app asked too often today"));
    expect(r.asked).toHaveLength(10);
    // A message and an answer count in the same number.
    await expect(r.call((d) => d.read(addr, auth, null, 0))).rejects.toThrow(/asked too often today/);
    expect(r.asked).toHaveLength(10);
    await h.close();
  });

  it("S5 of the sixth review: what cost the chat Worker a storage call for nothing has a number for one network in one day", async () => {
    const r = chatDoor({ chatMissesPerDay: 5, chatBadTokensPerDay: 3, chatRegistrationsPerDay: 2 });
    const run = async (kind: "miss" | "token" | "register", ip: string, n: number) => {
      const out: boolean[] = [];
      for (let i = 0; i < n; i++) out.push(await r.call((d) => d.net(kind, ip)));
      return out;
    };
    expect(await run("miss", "203.0.113.50", 7)).toEqual([false, false, false, false, false, true, true]);
    expect(await run("token", "203.0.113.50", 5)).toEqual([false, false, false, true, true]);
    expect(await run("register", "203.0.113.50", 3)).toEqual([false, false, true]);
    // Another network goes on; one /64 is one network, whatever address of it asks.
    expect(await run("miss", "203.0.113.51", 1)).toEqual([false]);
    expect([...(await run("miss", "2001:db8:5:1::a", 5)), ...(await run("miss", "2001:db8:5:1::b", 1))]).toEqual([false, false, false, false, false, true]);
    // A /48 has 4 times the number (20, and 6 are used above): /64s in other /56s of it, and then all of it is over.
    const wide: boolean[] = [];
    for (const n of ["100", "200", "300", "400"]) wide.push(...(await run("miss", `2001:db8:5:${n}::1`, 3)));
    wide.push(...(await run("miss", "2001:db8:5:500::1", 2)));
    expect(wide).toEqual(Array(14).fill(false));
    expect(await run("miss", "2001:db8:5:600::1", 1)).toEqual([true]);
    // Nothing else is a kind, and no mailbox is asked.
    expect(await r.call((d) => (d as unknown as { net: (k: string, ip: string) => Promise<boolean> }).net("anything", "203.0.113.52"))).toBe(false);
    expect(r.asked).toEqual([]);
  });

  it("one account, all its apps", async () => {
    const { a, h, addr, auth } = await withApp();
    const gpt = await connectApp(h, CHATGPT);
    const second = { addr: chatHash(a.apps.get(gpt.id)!.addr), auth: { app: gpt.id, keyHash: chatKeyHash(a.key(gpt.id)) } };
    // (The two sign-ins counted for the account already: under 20.)
    const r = chatDoor({ chatAccountCallsPerDay: 20, chatCallsPerDay: 10 });
    const one = (x: { addr: string; auth: { app: string; keyHash: string } }) => r.call((d) => d.sessions(x.addr, x.auth)).then(() => "ok", (e: Error) => e.message);
    const out: string[] = [];
    // 9 calls of the first app, then 9 of the second: each app stays under its own number (10), and together they reach the number of the account.
    for (let i = 0; i < 9; i++) out.push(await one({ addr, auth }));
    for (let i = 0; i < 9; i++) out.push(await one(second));
    const ok = out.filter((x) => x === "ok").length;
    expect(ok).toBeGreaterThanOrEqual(9);
    expect(ok).toBeLessThan(18);
    expect(out.slice(ok)).toEqual(Array(18 - ok).fill("rate_limited: the chat apps of this account asked too often today"));
    // After the number of the account no mailbox is asked.
    expect(r.asked).toHaveLength(ok);
    // Another account goes on.
    const other = await withApp();
    expect(await one(other)).toBe("ok");
    for (const x of [h, other.h]) await x.close();
  });
});

describe("what one address can use in a day", () => {
  it("the numbers of docs/CAPACITY.md", () => {
    const l = DEFAULT_LIMITS;
    expect(l.codeRequestsPerDay + l.callsPerDay + (1.5 * l.framesPerDay) / 20).toBe(9250);
    expect(l.networkRequestsPerDay + l.networkWorkPerDay).toBe(120_000);
    // Chat apps: one chat app, all chat apps of one account, the looks at one sign-in page; apps for one account, sessions for one app.
    expect([l.chatCallsPerDay, l.chatAccountCallsPerDay, l.chatLooksPerDay, l.mcpApps, l.chatSessionsPerApp, l.mcpMessagesPerHour, l.mcpMessagesPerDay]).toEqual([3000, 6000, 100, 10, 50, 30, 200]);
  });
});

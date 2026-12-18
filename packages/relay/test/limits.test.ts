// Relay limits: no lockout by strangers, per-code quotas, limits per network, sender limits under load.
import { afterAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { CLOSE, type Limits } from "@peerlink/protocol";
import type { Mailbox } from "../src/presence.ts";
import { networkOf } from "../src/util.ts";
import { ORIGIN, call, connect, newClient, newInstance, peerEnvelope, register, signedPost, sleep, earlyInMinute } from "./helpers.ts";

/** Lower one limit inside a Mailbox (tests only). */
async function setLimit(code: string, patch: Partial<Limits>): Promise<void> {
  await runInDurableObject(env.MAILBOX.getByName(code), async (inst: Mailbox) => {
    const i = inst as unknown as { limits: Limits };
    i.limits = { ...i.limits, ...patch };
  });
}

/** Close a socket that the relay may have closed already. */
function closeQuietly(ws: WebSocket | null): void {
  try {
    ws?.close();
  } catch {
    /* closed already */
  }
}

// Sockets and the Worker's background work (waitUntil) end before the test environment closes: otherwise the pool can
// report "Closing rpc while ... was pending" after all tests passed.
afterAll(() => sleep(500));

/** A WebSocket to /ws that never logs in. */
async function silentSocket(code: string, ip: string): Promise<WebSocket | null> {
  const q = new URLSearchParams({ code, session: "x", instance: newInstance(), p: "3" });
  const res = await call(`/ws?${q}`, { headers: { Upgrade: "websocket", "cf-connecting-ip": ip } });
  const ws = res.webSocket;
  if (!ws) return null;
  ws.accept();
  return ws;
}

describe("strangers cannot lock the owner out", () => {
  it("silent sockets that never log in do not fill the slots: the owner still connects", async () => {
    const c = newClient();
    await register(c);
    const silent: WebSocket[] = [];
    for (let i = 0; i < 25; i++) {
      const ws = await silentSocket(c.code, `198.51.100.${i}`);
      if (ws) silent.push(ws);
    }
    expect(silent.length).toBe(25);
    const owner = await connect(c, "main");
    expect((await owner.req("whoami")).ok).toBe(true);
    // At most maxPendingLogins (5) silent sockets stay open; the older ones were closed.
    const open = await runInDurableObject(env.MAILBOX.getByName(c.code), async (_i: Mailbox, state) => state.getWebSockets().length);
    expect(open).toBeLessThanOrEqual(6);
    owner.close();
    for (const ws of silent) closeQuietly(ws);
  });

  it("a socket that does not log in within the deadline is closed", async () => {
    const c = newClient();
    await register(c);
    await setLimit(c.code, { loginDeadlineMs: 200 });
    const ws = await silentSocket(c.code, "198.51.100.200");
    let closed: number | null = null;
    ws!.addEventListener("close", (e) => {
      closed = e.code;
    });
    await sleep(400);
    // The next connection sweeps the late one.
    const owner = await connect(c, "main");
    await sleep(100);
    expect(closed).toBe(CLOSE.AUTH_FAILED);
    owner.close();
    closeQuietly(ws);
  });

  it("requests that name a code from one network cannot use up that code's budget on another network", async () => {
    const c = newClient();
    await register(c);
    const spelled = c.code.toLowerCase().replace(/-/g, "");
    // The limit counts per clock minute: go on until it answers 429 (two windows at most).
    let limited = 0;
    for (let i = 0; i < 700 && !limited; i++) {
      const r = await call(`/ws?code=${spelled}&session=x&instance=${newInstance()}&p=3`, { headers: { Upgrade: "websocket", "cf-connecting-ip": "203.0.113.77" } });
      if (r.status === 429) limited++;
      else r.webSocket?.accept();
    }
    expect(limited).toBeGreaterThan(0);
    const owner = await connect(c, "main");
    expect((await owner.req("whoami")).ok).toBe(true);
    owner.close();
  });
});

describe("one code cannot use up the relay's quota", () => {
  it("frames after login are limited; far above the limit the socket is closed", async () => {
    const c = newClient();
    await register(c);
    await setLimit(c.code, { framesPerMinute: 20 });
    await earlyInMinute();
    const conn = await connect(c, "main");
    const ok = await conn.req("whoami");
    expect(ok.ok).toBe(true);
    for (let i = 0; i < 25; i++) conn.ws.send(JSON.stringify({ t: "status", status: "idle", since: Date.now() }));
    const limited = await conn.req("whoami");
    expect(limited).toMatchObject({ ok: false, error: "rate_limited" });
    for (let i = 0; i < 20; i++) conn.ws.send(JSON.stringify({ t: "status", status: "idle", since: Date.now() }));
    expect((await conn.waitClosed()).code).toBe(CLOSE.RATE_LIMITED);
  });

  it("caps contacts and open invites per code", async () => {
    const c = newClient();
    await register(c);
    await setLimit(c.code, { maxContacts: 2, maxOpenInvites: 2 });
    const conn = await connect(c, "main");
    expect((await conn.req("allow", { code: newClient().code })).ok).toBe(true);
    expect((await conn.req("allow", { code: newClient().code })).ok).toBe(true);
    expect(await conn.req("allow", { code: newClient().code })).toMatchObject({ ok: false, error: "rate_limited" });
    expect((await conn.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" })).ok).toBe(true);
    expect((await conn.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" })).ok).toBe(true);
    expect(await conn.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" })).toMatchObject({ ok: false, error: "rate_limited" });
    conn.close();
  });

  it("a full contact list, on either side, does not use up an invite link", async () => {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    const ac = await connect(a, "main");
    const { token } = (await ac.req("create_invite", { payload: "148de9c5a7a44d19e56cd9ae1a554bf67847afb0c58f6e12fa29ac7ddfca9940" })).data as { token: string };
    const accept = () => signedPost(b, "/invite/accept", { token, relay: ORIGIN, payload: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" });
    await setLimit(b.code, { maxContacts: 0 });
    expect((await accept()).status).toBe(429);
    await setLimit(b.code, { maxContacts: 5 });
    await setLimit(a.code, { maxContacts: 0 });
    expect((await accept()).status).toBe(429);
    await setLimit(a.code, { maxContacts: 5 });
    expect((await accept()).status).toBe(200);
    ac.close();
  });

  it("caps webhook events for all hooks of one code together", async () => {
    const c = newClient();
    await register(c);
    await setLimit(c.code, { hookEventsPerMinuteTotal: 3 });
    await earlyInMinute();
    const conn = await connect(c, "main");
    conn.hook = "taken";
    const paths: string[] = [];
    for (const name of ["a", "b"]) paths.push(((await conn.req("create_hook", { name, signing: "gitlab" })).data as { url_path: string }).url_path);
    const status: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await call(paths[i % 2]!, { method: "POST", body: JSON.stringify({ i }), headers: { "cf-connecting-ip": "192.0.2.90", "x-gitlab-token": "a-test-secret-of-32-characters-00" } });
      status.push([r.status, ((await r.json()) as { accepted?: boolean }).accepted]);
    }
    // (GitLab turns a webhook off after 4 failures in a row: at a limit it hears 200 with "accepted": false.)
    expect(status).toEqual([[200, undefined], [200, undefined], [200, undefined], [200, false]]);
    conn.close();
  });
});

describe("limits per network", () => {
  it("a fake signature header does not skip the per-network limit", async () => {
    const c = newClient();
    await register(c);
    let limited = 0;
    for (let i = 0; i < 700 && !limited; i++) {
      const r = await call(`/keys/${c.code}`, { headers: { "cf-connecting-ip": "192.0.2.123", "x-peerlink-signature": "fake" } });
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
  });

  it("IPv6 addresses count per /64", () => {
    expect(networkOf("2001:db8:1:2::5")).toBe("2001:db8:1:2::/64");
    expect(networkOf("2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(networkOf("192.0.2.1")).toBe("192.0.2.1");
  });
});

describe("sender limits hold for sends at the same time", () => {
  it("sends that run at the same time cannot all pass the per-minute check", async () => {
    const a = newClient();
    const b = newClient();
    await register(a);
    await register(b);
    await setLimit(a.code, { peerPerMinute: 3 });
    await earlyInMinute();
    const ac = await connect(a, "main");
    const bc = await connect(b, "main");
    await bc.req("allow", { code: a.code });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => ac.req("send", { env: peerEnvelope(a, b, `m${i}`) })));
    expect(results.filter((r) => r.ok).length).toBe(3);
    ac.close();
    bc.close();
  });
});

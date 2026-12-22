// The shared address (door.ts sharedUrl) of the directory listings: one address for every person, and a sign-in that asks
// for the one-time code of "peerlink mcp start" (code.ts) or the person's own address.
import { env as testEnv } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { chatHash } from "@peerlink/protocol";
import { normalCode } from "../src/code.ts";
import { ChatApp, ISSUER } from "./client.ts";
import { FakeRelay } from "./fake-relay.ts";

const kv = (testEnv as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV;
const SHARED = `${ISSUER}/mcp`;
let relay: FakeRelay;
let addr: string;

beforeEach(async () => {
  for (const k of (await kv.list()).keys) await kv.delete(k.name);
  relay = new FakeRelay();
  addr = relay.start();
});

/** The helper asks for a code for its new address. */
async function codeFor(a: string, app = new ChatApp(SHARED, relay)): Promise<Response> {
  return app.fetch("/code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ addr: a }) });
}
const code = async (a = addr): Promise<string> => ((await (await codeFor(a)).json()) as { code: string }).code;

describe("the shared address", () => {
  it("names itself: its 401 and its metadata point at /mcp, and a browser gets a page", async () => {
    const app = new ChatApp(SHARED, relay);
    const r = await app.fetch("/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);
    const meta = (await (await app.fetch("/.well-known/oauth-protected-resource/mcp")).json()) as { resource: string; authorization_servers: string[] };
    expect(meta).toMatchObject({ resource: SHARED, authorization_servers: [ISSUER] });
    const page = await app.fetch("/mcp", { headers: { accept: "text/html" } });
    expect(await page.text()).toContain(`<code class="cmd">${SHARED}</code>`);
  });

  it("with the code of mcp start: the page asks for it, names no account, and the app is in; the code works one time", async () => {
    const c = await code();
    expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    const app = new ChatApp(SHARED, relay);
    const first = await app.begin();
    const html = await first.clone().text();
    expect(html).toContain("<h1>Connect Claude to your peerlink</h1>");
    expect(html).toContain('<label for="code">Code or address</label>');
    expect(html).not.toContain("omar");
    expect(first.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(relay.apps.size).toBe(0);
    // Typed as a person types it: small letters, a space, O for 0.
    const p = await app.press(first, ` ${c.toLowerCase().replace("-", " ").replace(/0/g, "o")} `);
    expect(p.html).toContain("<h1>Claude is connected</h1>");
    await app.finish(p.next);
    expect(relay.addrs.get(chatHash(addr))!.used).toBe(true);
    const r = await app.tool("peerlink_list_sessions");
    expect(r.structuredContent).toMatchObject({ account: "omar", sessions: [] });
    // The code is gone: another app with it gets the page again.
    const other = new ChatApp(SHARED, relay, "Claude");
    const again = await other.press(await other.begin(), c);
    expect(again.status).toBe(400);
    expect(again.html).toContain("This code or address opens nothing.");
  });

  it("a code waits 24 hours, not longer, and the page says so", async () => {
    const r = (await (await codeFor(addr)).json()) as { expires_in: number };
    expect(r.expires_in).toBe(24 * 3600);
    const key = (await kv.list({ prefix: "code:" })).keys[0]!;
    const left = key.expiration! - Date.now() / 1000;
    expect(left).toBeGreaterThan(24 * 3600 - 120);
    expect(left).toBeLessThanOrEqual(24 * 3600 + 1);
    const app = new ChatApp(SHARED, relay);
    expect((await app.press(await app.begin(), "ZZZZ-ZZZZ")).html).toContain("A code works one time, for 24 hours.");
  });

  it("a wrong code: the page again with a new handle, and the right one then works", async () => {
    const c = await code();
    const app = new ChatApp(SHARED, relay);
    const wrong = await app.press(await app.begin(), "ZZZZ-ZZZZ");
    expect(wrong.status).toBe(400);
    expect(wrong.html).toContain('aria-invalid="true"');
    expect(relay.apps.size).toBe(0);
    const ok = await app.press(wrong.page, c);
    expect(ok.html).toContain("<h1>Claude is connected</h1>");
    await app.finish(ok.next);
    expect((await app.tool("peerlink_list_sessions")).structuredContent).toMatchObject({ account: "omar" });
  });

  it("the whole address, or its id, works in place of the code", async () => {
    const app = new ChatApp(SHARED, relay);
    const p = await app.press(await app.begin(), `${ISSUER}/m/${addr}`);
    await app.finish(p.next);
    expect((await app.tool("peerlink_list_sessions")).structuredContent).toMatchObject({ account: "omar" });
    const second = relay.start();
    const b = new ChatApp(SHARED, relay);
    await b.finish((await b.press(await b.begin(), second)).next);
    expect(relay.addrs.get(chatHash(second))!.used).toBe(true);
  });

  it("a token is good at its own address only: the shared one opens no /m/<id>, and an /m/<id> one opens no /mcp", async () => {
    const app = new ChatApp(SHARED, relay);
    await app.finish((await app.press(await app.begin(), await code())).next);
    const own = await app.fetch(`/m/${addr}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${app.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(own.status).toBe(401);
    const second = relay.start();
    const direct = new ChatApp(`${ISSUER}/m/${second}`, relay);
    await direct.finish((await direct.press(await direct.begin())).next);
    const shared = await direct.fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${direct.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(shared.status).toBe(401);
    // A made-up token: 401, no read of the store needed for one with no hash in front.
    const made = await app.fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer abc" }, body: "{}" });
    expect(made.status).toBe(401);
  });

  it("the refresh token of the shared sign-in gives a new token there", async () => {
    const app = new ChatApp(SHARED, relay);
    await app.finish((await app.press(await app.begin(), await code())).next);
    const before = app.token;
    const r = await app.exchange({ grant_type: "refresh_token", refresh_token: app.refresh });
    expect(r.status).toBe(200);
    expect(app.token).not.toBe(before);
    expect((await app.tool("peerlink_list_sessions")).structuredContent).toMatchObject({ account: "omar" });
  });

  it("a code only for an address that lets an app in; the store holds no address in plain", async () => {
    expect((await codeFor("not-an-address")).status).toBe(404);
    expect((await codeFor("A".repeat(22))).status).toBe(404);
    const c = await code();
    const keys = (await kv.list({ prefix: "code:" })).keys;
    expect(keys).toHaveLength(1);
    expect(keys[0]!.name).not.toContain(c.replace("-", ""));
    expect(await kv.get(keys[0]!.name)).not.toContain(addr);
    const app = new ChatApp(SHARED, relay);
    await app.finish((await app.press(await app.begin(), c)).next);
    expect((await kv.list({ prefix: "code:" })).keys).toHaveLength(0);
    // A used address gets no new code.
    expect((await codeFor(addr)).status).toBe(404);
  });

  it("a typed code: capitals, no space or dash, O as 0, I and L as 1; anything else is no code", () => {
    expect(normalCode("k7qm-4xpz")).toBe("K7QM4XPZ");
    expect(normalCode("O1IL 2345")).toBe("01112345");
    expect(normalCode("K7QM4XP")).toBeNull();
    expect(normalCode("K7QM-4XPU")).toBeNull();
    expect(normalCode("https://chat.test/m/x")).toBeNull();
  });
});

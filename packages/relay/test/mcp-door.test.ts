// The MCP of a session at the relay, with the real chat Worker in front of it: the owner's helper on a WebSocket, a chat
// app with the real sign-in. Only the number in the owner's session lets an app in.
import { createExecutionContext, env as testEnv } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { fromB64, fromUtf8, openSealBox, randomBytes, sealBox, toB64, toB64url, toHex, ulid, utf8, type SystemPlain } from "@peerlink/protocol";
import { xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ChatApp, ISSUER } from "../../chat/test/client.ts";
import type { Relay } from "../../chat/src/door.ts";
import { ChatDoor } from "../src/chat-entry.ts";
import type { Env } from "../src/util.ts";
import { connect, newClient, register, signedPost, type Client, type Conn } from "./helpers.ts";

const env = testEnv as unknown as Env;
/** The entrypoint as the service binding gives it. */
const door = (): Relay => new ChatDoor(createExecutionContext(), env) as unknown as Relay;
const hashOf = (id: string): string => toHex(sha256(utf8(id)));

/** The owner's helper for one session. */
class Owner {
  id = toB64url(randomBytes(16));
  keys = new Map<string, Uint8Array>();
  private constructor(
    readonly c: Client,
    readonly conn: Conn,
    readonly session: string,
  ) {}
  static async start(session: string, c = newClient()): Promise<Owner> {
    await register(c).catch(() => {});
    return new Owner(c, await connect(c, session), session);
  }
  get url(): string {
    return `${ISSUER}/s/${this.id}`;
  }
  async op(op: string, args: Record<string, unknown> = {}): Promise<any> {
    return this.conn.req(op, args);
  }
  async open(): Promise<void> {
    this.id = toB64url(randomBytes(16));
    expect((await this.op("mcp_open", { hash: hashOf(this.id), session: this.session })).ok).toBe(true);
  }
  private plain(f: any): any {
    this.conn.ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
    return JSON.parse(fromUtf8(openSealBox(fromB64(f.env.ciphertext), this.c.boxPk, this.c.boxSk)));
  }
  async asked(): Promise<SystemPlain["data"] & Record<string, any>> {
    const f: any = await this.conn.next((x: any) => x.t === "env" && x.env.kind === "system");
    const p = this.plain(f) as SystemPlain;
    expect(p.event).toBe("mcp_pair");
    return p.data as any;
  }
  async pick(q: Record<string, any>, number: number): Promise<boolean> {
    const key = randomBytes(32);
    const app = ulid();
    this.keys.set(app, key);
    const box = toB64(await sealBox(utf8(JSON.stringify({ key: toB64(key), label: "payments" })), fromB64(q.page_pk)));
    return (await this.op("mcp_pair_answer", { pair: q.pair, number, app, key_hash: toHex(sha256(key)), box })).data.ok;
  }
  async message(): Promise<{ id: string; app: string; text: string }> {
    const f: any = await this.conn.next((x: any) => x.t === "env" && x.env.kind === "mcp");
    const p = this.plain(f);
    expect(f.env.from).toBe(`mcp:${p.app}`);
    expect(f.env.session).toBe(this.session);
    // Only the app's key makes this proof.
    expect(p.proof).toBe(toHex(hmac(sha256, this.keys.get(p.app)!, utf8(`${p.id}\n${p.text}`))));
    return p;
  }
  box(app: string, text: string): string {
    const nonce = randomBytes(24);
    const ct = xsalsa20poly1305(this.keys.get(app)!, nonce).encrypt(utf8(text));
    const out = new Uint8Array(24 + ct.length);
    out.set(nonce);
    out.set(ct, 24);
    return toB64(out);
  }
}

async function connectApp(o: Owner, name = "Claude"): Promise<ChatApp> {
  const app = new ChatApp(o.url, door(), name);
  const p = await app.press(await app.begin());
  const q = await o.asked();
  expect(q.numbers.split(",").map(Number)).toContain(p.number);
  expect(await o.pick(q, p.number)).toBe(true);
  await app.finish(p.next);
  return app;
}

let o: Owner;
beforeAll(async () => {
  o = await Owner.start("shop");
  await o.open();
});

describe("a chat app and one session, through both Workers", () => {
  it("the number connects; a question arrives sealed in that session; the answer opens only for that app", async () => {
    const app = await connectApp(o);
    const asked = app.tool("ask_coding_session", { message: "Are the tests green?" });
    const m = await o.message();
    expect(m.text).toBe("Are the tests green?");
    await o.op("mcp_state", { id: m.id, state: "working" });
    await o.op("mcp_answer", { id: m.id, box: o.box(m.app, "Yes, all green.") });
    await o.op("mcp_state", { id: m.id, state: "done" });
    expect((await asked).structuredContent).toMatchObject({ state: "answered", message_id: m.id, answer: "Yes, all green." });
    // The session can also write first, to an app that it let in.
    await o.op("mcp_answer", { app: m.app, box: o.box(m.app, "The deploy is finished.") });
    expect((await app.tool("get_answer")).structuredContent.answer).toBe("The deploy is finished.");
    // What the relay stores is not readable, and it has no key.
    const id = env.MAILBOX.idFromName(o.c.code);
    const { runInDurableObject } = await import("cloudflare:test");
    const dump = await runInDurableObject(env.MAILBOX.get(id), (_i, s) => {
      let out = "";
      for (const t of ["mcp_doors", "mcp_apps", "mcp_pairs", "mcp_msgs", "mcp_answers", "envelopes"]) out += JSON.stringify(s.storage.sql.exec(`SELECT * FROM ${t}`).toArray());
      return out;
    });
    for (const secret of ["tests green", "all green", "deploy is", o.id, toB64(o.keys.get(m.app)!), toHex(o.keys.get(m.app)!)]) expect(dump.includes(secret), secret.slice(0, 10)).toBe(false);
  }, 30_000);

  it("a wrong number lets nobody in; after three in an hour the session takes no new app until it is opened again", async () => {
    const x = await Owner.start("tired");
    await x.open();
    for (let i = 0; i < 3; i++) {
      const app = new ChatApp(x.url, door());
      const p = await app.press(await app.begin());
      const q = await x.asked();
      const wrong = q.numbers.split(",").map(Number).find((n: number) => n !== p.number)!;
      expect(await x.pick(q, wrong)).toBe(false);
      // The right one after a wrong one is too late.
      expect(await x.pick(q, p.number)).toBe(false);
      expect((await app.browse(p.next)).status).toBe(403);
    }
    const app = new ChatApp(x.url, door());
    expect((await app.press(await app.begin())).status).toBe(403);
    expect((await x.op("mcp_list")).data.doors[0]).toMatchObject({ session: "tired", takes_apps: false, apps: [] });
    await x.open();
    await connectApp(x);
    expect((await x.op("mcp_list")).data.doors[0].apps).toHaveLength(1);
  }, 30_000);

  it("stop ends everything at once and touches no other session; start gives a new address", async () => {
    const a = await Owner.start("one");
    await a.open();
    const b = new (Owner as any)(a.c, await connect(a.c, "two"), "two") as Owner;
    await b.open();
    const [appA, appB] = [await connectApp(a), await connectApp(b)];
    const old = a.url;
    expect((await a.op("mcp_close", { session: "one" })).data).toEqual({ ok: true, was_open: true });
    expect((await appA.tool("coding_session_state")).isError).toBe(true);
    expect((await appB.tool("coding_session_state")).structuredContent.state).toBe("open");
    await a.open();
    expect(a.url).not.toBe(old);
    expect((await new ChatApp(old, door()).begin()).status).toBe(404);
    // The old app does not work at the new address either.
    // (Its tokens are gone since the first refusal, so the chat app offers to connect again.)
    expect((await appA.rpc("tools/list")).status).toBe(401);
  }, 30_000);

  it("the owner ends one app; new keys and leaving end all", async () => {
    const x = await Owner.start("solo");
    await x.open();
    const [a, b] = [await connectApp(x, "Claude"), await connectApp(x, "ChatGPT")];
    const apps = (await x.op("mcp_list")).data.doors[0].apps as Array<{ app: string }>;
    await x.op("mcp_app_off", { app: apps[0]!.app });
    expect([(await a.tool("coding_session_state")).isError, (await b.tool("coding_session_state")).isError]).toEqual([true, undefined]);
    expect((await signedPost(x.c, "/op", { op: "unregister", args: {} })).status).toBe(200);
    expect((await b.tool("coding_session_state")).isError).toBe(true);
    expect((await new ChatApp(x.url, door()).begin()).status).toBe(404);
  }, 30_000);

  it("a closed session: the message waits, and the chat hears it; no new app can connect", async () => {
    const x = await Owner.start("sleepy");
    await x.open();
    const app = await connectApp(x);
    x.conn.ws.close(1000, "bye");
    await new Promise((r) => setTimeout(r, 300));
    const r = await app.tool("ask_coding_session", { message: "are you there?" });
    expect(r.structuredContent.state).toBe("closed");
    const n = new ChatApp(x.url, door());
    expect((await n.press(await n.begin())).status).toBe(409);
    const back = new (Owner as any)(x.c, await connect(x.c, "sleepy"), "sleepy") as Owner;
    back.keys = x.keys;
    expect((await back.message()).text).toBe("are you there?");
  }, 30_000);

  it("limits: the same text is one message; too many messages are refused", async () => {
    const x = await Owner.start("busy");
    await x.open();
    const app = await connectApp(x);
    const relay = door();
    const key = [...x.keys.values()][0]!;
    const auth = { app: [...x.keys.keys()][0]!, keyHash: toHex(sha256(key)) };
    const ct = toB64(await sealBox(utf8("{}"), x.c.boxPk));
    const send = (n: number) => relay.send(x.id, auth, { id: ulid(), dedupe: toHex(sha256(utf8(String(n)))), ciphertext: ct });
    const first = await send(0);
    expect(await send(0)).toEqual({ id: first.id, repeated: true });
    for (let i = 1; i < 20; i++) await send(i);
    await expect(send(99)).rejects.toThrow("rate_limited");
    expect((await app.tool("ask_coding_session", { message: "one more" })).content[0].text).toContain("Too many messages");
    // Nobody else's key works here.
    await expect(relay.read(x.id, { app: auth.app, keyHash: "0".repeat(64) }, null)).rejects.toThrow("unauthorized");
    await expect(relay.read(o.id, auth, null)).rejects.toThrow("unauthorized");
  }, 30_000);

  it("the helper's operations: bad input, another person's app, and no way in over HTTP without a signature", async () => {
    const [x, y] = [await Owner.start("xx"), await Owner.start("yy")];
    await x.open();
    await connectApp(x);
    const app = (await x.op("mcp_list")).data.doors[0].apps[0].app;
    expect((await y.op("mcp_answer", { app, box: "AAAA" })).error).toBe("unauthorized");
    for (const [op, args] of [["mcp_open", { hash: "x", session: "xx" }], ["mcp_state", { id: ulid(), state: "boss" }], ["mcp_answer", { id: ulid(), box: "AAAA" }], ["mcp_pair_answer", { pair: "x", number: 1 }]] as const) expect((await x.op(op, args)).ok, op).toBe(false);
  }, 30_000);

  it("questions of chat apps use at most half of the owner's day, and an answer counts too", async () => {
    const { runInDurableObject } = await import("cloudflare:test");
    const x = await Owner.start("day");
    await x.open();
    const app = await connectApp(x);
    const inside = <T>(f: (i: any) => T): Promise<T> => runInDurableObject(env.MAILBOX.getByName(x.c.code), (i) => f(i));
    await inside((i) => (i.limits = { ...i.limits, messagesPerDay: 4 }));
    const asked = app.tool("ask_coding_session", { message: "one" });
    const m = await x.message();
    await x.op("mcp_answer", { id: m.id, box: x.box(m.app, "first") });
    expect((await asked).structuredContent.answer).toBe("first");
    expect(await inside((i) => i.day.n.messages)).toBe(2);
    expect((await app.tool("ask_coding_session", { message: "two" })).content[0].text).toContain("Too many messages");
    // Nothing stays open for the refused one, and the owner still has the other half.
    expect(await inside((i) => i.sql.exec("SELECT COUNT(*) AS n FROM mcp_msgs").one().n)).toBe(1);
    expect((await x.op("mcp_answer", { app: m.app, box: x.box(m.app, "second") })).ok).toBe(true);
  }, 30_000);

  it("an address that nobody opened: no mailbox starts for it, whoever asks", async () => {
    const { listDurableObjectIds } = await import("cloudflare:test");
    const count = async () => (await listDurableObjectIds(env.MAILBOX)).length;
    const before = await count();
    for (let i = 0; i < 5; i++) {
      const id = toB64url(randomBytes(16));
      const auth = { app: ulid(), keyHash: "0".repeat(64) };
      expect((await new ChatApp(`${ISSUER}/s/${id}`, door()).begin()).status).toBe(404);
      expect(await door().exists(id)).toBe(false);
      await expect(door().send(id, auth, { id: ulid(), dedupe: "0".repeat(64), ciphertext: "AAAA" })).rejects.toThrow("not_found");
      await expect(door().pairStart(id, { name: "x", host: "x", known: false, pagePk: "AAAA" })).rejects.toThrow("not_found");
    }
    expect(await count()).toBe(before);
  }, 30_000);
});

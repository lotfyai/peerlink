// The MCP of a session at the relay, with the real chat Worker in front of it: the owner's helper on a WebSocket, a chat
// app with the real sign-in. The address lets one app in for each start of the owner.
import { createExecutionContext, env as testEnv } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { fromB64, fromUtf8, openOutsideFile, openSealBox, randomBytes, sealBox, toB64, toB64url, toHex, ulid, utf8, type SystemPlain } from "@peerlink/protocol";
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
  /** "peerlink mcp start": a new address, or the same one for one more app. */
  async open(again = false): Promise<void> {
    if (!again) this.id = toB64url(randomBytes(16));
    expect((await this.op("mcp_open", { hash: hashOf(this.id), session: this.session, v: 2 })).ok).toBe(true);
  }
  private plain(f: any): any {
    this.conn.ws.send(JSON.stringify({ t: "ack", seqs: [f.seq] }));
    return JSON.parse(fromUtf8(openSealBox(fromB64(f.env.ciphertext), this.c.boxPk, this.c.boxSk)));
  }
  /** The notice of a new app, with its key sealed for the owner. */
  async came(): Promise<Record<string, any>> {
    const f: any = await this.conn.next((x: any) => x.t === "env" && x.env.kind === "system");
    const p = this.plain(f) as SystemPlain;
    expect(p.event).toBe("mcp_connected");
    const d = p.data as Record<string, any>;
    this.keys.set(d.app, fromB64(JSON.parse(fromUtf8(openSealBox(fromB64(d.box), this.c.boxPk, this.c.boxSk))).key));
    return d;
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
  expect((await o.came()).app_name).toBe(name);
  await app.finish(p.next);
  return app;
}

let o: Owner;
beforeAll(async () => {
  o = await Owner.start("shop");
  await o.open();
});

describe("a chat app and one session, through both Workers", () => {
  it("one press connects; a question arrives sealed in that session; the answer opens only for that app", async () => {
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
      for (const t of ["mcp_doors", "mcp_apps", "mcp_new", "mcp_msgs", "mcp_answers", "envelopes"]) out += JSON.stringify(s.storage.sql.exec(`SELECT * FROM ${t}`).toArray());
      return out;
    });
    for (const secret of ["tests green", "all green", "deploy is", o.id, toB64(o.keys.get(m.app)!), toHex(o.keys.get(m.app)!)]) expect(dump.includes(secret), secret.slice(0, 10)).toBe(false);
  }, 30_000);

  it("one start, one app: not a second one in the 10 minutes or after them; a new start takes one more at the same address", async () => {
    const x = await Owner.start("strict-door");
    await x.open();
    const a = await connectApp(x);
    expect((await new ChatApp(x.url, door(), "Eve").begin()).status).toBe(403);
    expect((await x.op("mcp_list")).data.doors[0]).toMatchObject({ session: "strict-door", new_until: 0 });
    const url = x.url;
    await x.open(true);
    expect(x.url).toBe(url);
    const b = await connectApp(x, "ChatGPT");
    for (const app of [a, b]) expect((await app.tool("coding_session_state")).structuredContent.state).toBe("open");
    expect((await x.op("mcp_list")).data.doors[0].apps).toHaveLength(2);
    // Nobody came in 10 minutes.
    await x.open(true);
    const { runInDurableObject } = (await import("cloudflare:test")) as any;
    const page = new ChatApp(x.url, door(), "Late");
    const first = await page.begin();
    await runInDurableObject(env.MAILBOX.getByName(x.c.code), (i: any) => void i.sql.exec("UPDATE mcp_new SET until = until - 600001"));
    expect((await page.press(first)).status).toBe(403);
    expect((await new ChatApp(x.url, door()).begin()).status).toBe(403);
    expect((await x.op("mcp_list")).data.doors[0].apps).toHaveLength(2);
  }, 30_000);

  it("two apps at the same moment: exactly one gets in, and the owner hears of that one only", async () => {
    const x = await Owner.start("race-door");
    for (let n = 0; n < 3; n++) {
      await x.open();
      const apps = ["A", "B", "C"].map((name) => new ChatApp(x.url, door(), name));
      const pages = await Promise.all(apps.map((a) => a.begin()));
      const r = await Promise.all(apps.map((a, i) => a.press(pages[i]!)));
      expect(r.map((p) => p.status).sort()).toEqual([200, 403, 403]);
      const won = apps[r.findIndex((p) => p.status === 200)]!;
      expect((await x.came()).app_name).toBe(won.name);
      expect((await x.op("mcp_list")).data.doors[0].apps).toHaveLength(1);
    }
  }, 30_000);

  it("an older peerlink: no new app and no wait; its connected apps keep working", async () => {
    const x = await Owner.start("old-door");
    await x.open();
    const app = await connectApp(x);
    await x.op("mcp_open", { hash: hashOf(x.id), session: x.session }); // as rc.13 opens it
    expect((await new ChatApp(x.url, door()).begin()).status).toBe(409);
    expect((await app.tool("coding_session_state")).structuredContent.state).toBe("open");
    expect((await x.op("mcp_pair_answer", { pair: "x", number: 1 })).ok).toBe(false);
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
    const a = await connectApp(x, "Claude");
    await x.open(true);
    const b = await connectApp(x, "ChatGPT");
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
    expect((await new ChatApp(x.url, door()).begin()).status).toBe(409);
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
    for (const [op, args] of [["mcp_open", { hash: "x", session: "xx" }], ["mcp_state", { id: ulid(), state: "boss" }], ["mcp_answer", { id: ulid(), box: "AAAA" }], ["mcp_open", { hash: hashOf("x"), session: "xx", label: "<b>" }]] as const) expect((await x.op(op, args)).ok, op).toBe(false);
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
      expect(await door().look(id)).toBeNull();
      await expect(door().send(id, auth, { id: ulid(), dedupe: "0".repeat(64), ciphertext: "AAAA" })).rejects.toThrow("not_found");
      await expect(door().letIn(id, { ...auth, name: "x", host: "x", known: false, box: "AAAA" })).rejects.toThrow("not_found");
    }
    expect(await count()).toBe(before);
  }, 30_000);
});

describe("links for one file", () => {
  const start = async (session: string) => {
    const x = await Owner.start(session);
    x.id = toB64url(randomBytes(16));
    expect((await x.op("mcp_open", { hash: hashOf(x.id), session, v: 2 })).ok).toBe(true);
    const app = await connectApp(x);
    const [id, key] = [...x.keys].at(-1)!;
    return { x, app, id, auth: { app: id, keyHash: toHex(sha256(key)) } };
  };
  const inside = async <T>(x: Owner, f: (i: any) => T): Promise<T> => (await import("cloudflare:test")).runInDurableObject(env.MAILBOX.getByName(x.c.code), (i) => f(i));
  const alarm = async (x: Owner) => (await import("cloudflare:test")).runDurableObjectAlarm(env.MAILBOX.getByName(x.c.code));
  const inAny = async (stub: unknown, f: (i: any) => number): Promise<number> => ((await import("cloudflare:test")) as any).runInDurableObject(stub, f);
  const bytesKept = (): Promise<number> => inAny(env.DIRECTORY.getByName("global"), (i) => i.sql.exec("SELECT n FROM ip_codes WHERE k = 'bucket:bytes'").toArray()[0]?.n ?? 0);
  const stored = async () => (await env.FILES!.list({ prefix: "f/" })).objects.length;
  const link = async (x: Owner, auth: { app: string; keyHash: string }) => {
    const l = toB64url(randomBytes(16));
    const m = { id: ulid(), file: ulid(), link: l, ciphertext: toB64(await sealBox(utf8("{}"), x.c.boxPk)) };
    await door().fileOpen(x.id, auth, m);
    return { l, ...m };
  };

  it("the file is stored first, then the session gets the message; the helper takes it, and nothing stays", async () => {
    const { x, app } = await start("files");
    const r = await app.tool("send_file", { message: "Save it" });
    const l = /\/f\/(.{22})$/.exec(r.structuredContent.link)![1]!;
    const before = await stored();
    expect((await app.fetch(`${r.structuredContent.link}/a.txt`, { method: "PUT", body: "hello" })).status).toBe(200);
    const f: any = await x.conn.next((e: any) => e.t === "env" && e.env.kind === "mcp");
    const p = JSON.parse(fromUtf8(openSealBox(fromB64(f.env.ciphertext), x.c.boxPk, x.c.boxSk)));
    expect(p.proof).toBe(toHex(hmac(sha256, x.keys.get(p.app)!, utf8(`file\n${p.file}\n${p.id}\n${p.text}`))));
    expect(await stored()).toBe(before + 1);
    const g = (await x.op("file_get", { id: p.file })).data;
    const { SELF } = await import("cloudflare:test");
    const sealed = new Uint8Array(await (await SELF.fetch(`https://relay.test${g.download}`)).arrayBuffer());
    expect(fromUtf8((await openOutsideFile(sealed, x.c.boxPk, x.c.boxSk, p.file))!.bytes)).toBe("hello");
    expect((await x.op("file_done", { id: p.file })).data.deleted).toBe(true);
    expect(await stored()).toBe(before);
    await expect(door().filePut(l, sealed)).rejects.toThrow("link_used");
    // No mailbox opened for "mcp:<app>".
    const { listDurableObjectIds } = await import("cloudflare:test");
    expect((await listDurableObjectIds(env.MAILBOX)).map(String)).not.toContain(String(env.MAILBOX.idFromName(`mcp:${p.app}`)));
  }, 30_000);

  it("another app, another address, an app that left, a wrong link: no link and no file", async () => {
    const { x, auth } = await start("strict");
    const l = await link(x, auth);
    await expect(link(o, auth)).rejects.toThrow("unauthorized");
    await expect(link(x, { ...auth, keyHash: "0".repeat(64) })).rejects.toThrow("unauthorized");
    expect(await door().fileInfo(toB64url(randomBytes(16)))).toBeNull();
    // A link is no address of a session, and an address is no link.
    expect(await door().look(l.l)).toBeNull();
    expect(await door().fileInfo(x.id)).toBeNull();
    await expect(door().read(l.l, auth, null)).rejects.toThrow("not_found");
    for (let i = 0; i < 4; i++) await link(x, auth);
    await expect(link(x, auth)).rejects.toThrow("rate_limited");
    await expect(door().filePut(l.l, new Uint8Array(12_100_000))).rejects.toThrow("file_too_big");
    expect((await door().fileInfo(l.l))!.state).toBe("open");
    await x.op("mcp_app_off", { app: auth.app });
    await expect(door().filePut(l.l, new Uint8Array(100))).rejects.toThrow("link_used");
    await alarm(x);
    expect(await inside(x, (i) => i.sql.exec("SELECT COUNT(*) AS n FROM mcp_links").one().n)).toBe(0);
    expect(await env.DIRECTORY.getByName("global").getMcp(hashOf(l.l))).toBeNull();
  }, 30_000);

  it("two senders at the same time: one file; a break in the middle leaves nothing and the link still works", async () => {
    const { x, auth } = await start("race");
    const l = await link(x, auth);
    const r = await Promise.allSettled([door().filePut(l.l, new Uint8Array(60)), door().filePut(l.l, new Uint8Array(61))]);
    expect(r.map((y) => y.status).sort()).toEqual(["fulfilled", "rejected"]);
    const m = await link(x, auth);
    const box = env.MAILBOX.getByName(x.c.code) as any;
    await box.mcpFileStart(hashOf(m.l), 70);
    await box.mcpFileBack(hashOf(m.l));
    expect(await inside(x, (i) => i.sql.exec("SELECT COUNT(*) AS n FROM files_in WHERE id = ?", m.file).one().n)).toBe(0);
    await door().filePut(m.l, new Uint8Array(70));
  }, 30_000);

  it("after its time: the link is dead and the chat hears it; a file that nobody took goes too", async () => {
    const { x, app, auth } = await start("late");
    const kept = [await stored(), await bytesKept()];
    const a = (await app.tool("send_file", { message: "x" })).structuredContent;
    const b = await link(x, auth);
    await door().filePut(b.l, new Uint8Array(80));
    await inside(x, (i) => void i.sql.exec("UPDATE mcp_links SET until = 5"));
    await inside(x, (i) => void i.sql.exec("UPDATE files_in SET expires = 5"));
    expect((await app.fetch(`${a.link}/a.txt`, { method: "PUT", body: "x" })).status).toBe(410);
    await inside(x, (i) => i.scheduleAlarm());
    await alarm(x);
    // (An alarm in the past can run by itself at the same moment.)
    await vi.waitFor(async () => expect([await stored(), await bytesKept()]).toEqual(kept), 5000);
    expect((await app.tool("get_answer", { message_id: a.message_id })).structuredContent.state).toBe("link_expired");
  }, 30_000);

  it("an older peerlink in the session: no link, so no file is lost", async () => {
    const { x, app } = await start("older");
    await x.op("mcp_list"); // as rc.13 asks it
    expect((await app.tool("send_file", { message: "x" })).content[0].text).toContain("too old to take files");
    await x.op("mcp_list", { v: 2 });
    expect((await app.tool("send_file", { message: "x" })).structuredContent.state).toBe("waiting_for_file");
  }, 30_000);

  it("a file of the session: only for an app of that session; some tries, then it is gone; leaving peerlink deletes all", async () => {
    const { x, auth } = await start("out");
    const kept = [await stored(), await bytesKept()];
    const { SELF } = await import("cloudflare:test");
    const give = async () => {
      const l = toB64url(randomBytes(16));
      const s = (await x.op("file_put_start", { to: `mcp:${auth.app}`, to_session: "out", size: 5 })).data;
      expect((await SELF.fetch(`https://relay.test${s.upload}?part=1`, { method: "PUT", body: "12345", headers: { "content-length": "5" } })).status).toBe(200);
      expect((await x.op("file_put_done", { id: s.id })).error).toBe("bad_request");
      expect((await x.op("file_put_done", { id: s.id, link: hashOf(l) })).data.state).toBe("uploaded");
      return l;
    };
    const y = await Owner.start("thief");
    expect((await y.op("file_put_start", { to: `mcp:${auth.app}`, to_session: "thief", size: 5 })).error).toBe("unauthorized");
    expect((await x.op("file_put_start", { to: `mcp:${auth.app}`, to_session: "other", size: 5 })).error).toBe("unauthorized");
    const l = await give();
    await expect(door().filePut(l, new Uint8Array(60))).rejects.toThrow("link_used");
    for (let i = 0; i < 5; i++) expect(fromUtf8(await door().fileTake(l))).toBe("12345");
    await expect(door().fileTake(l)).rejects.toThrow("link_used");
    await door().fileTaken(l);
    expect(await door().fileInfo(l)).toBeNull();
    expect([await stored(), await bytesKept()]).toEqual(kept);
    // An upload that is given up frees its room.
    const s = (await x.op("file_put_start", { to: `mcp:${auth.app}`, to_session: "out", size: 5 })).data;
    await x.op("file_put_abort", { id: s.id });
    expect(await bytesKept()).toBe(kept[1]);
    await give();
    await x.op("mcp_close", { session: "out" });
    await alarm(x);
    await vi.waitFor(async () => expect([await stored(), await bytesKept()]).toEqual(kept), 5000);
  }, 30_000);
});
